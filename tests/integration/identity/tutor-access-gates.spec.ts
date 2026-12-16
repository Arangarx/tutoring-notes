/**
 * S3 — live approval, email-verify, and 2FA gates on the scope helper.
 *
 * The JWT can stay approved for minutes after the database row changes.
 * These tests flip the row without signing in again. The oracle is the
 * response Location (or the final document URL), not the token claims.
 */
import { expect, test, type Page, type APIResponse } from "@playwright/test";
import { PrismaClient } from "@prisma/client";
import bcrypt from "bcryptjs";

import { encryptTotpSecret } from "@/lib/crypto/totp-secret";
import { generateBackupCodes, storeBackupCodes } from "@/lib/two-factor-db";
import {
  ensureTotpEncryptionKey,
  generateTotpCode,
  loginTutorWithPassword,
  submitTotpOnVerifyPage,
  waitFor2faVerifyChallenge,
} from "./tutor-2fa-login.helpers";

const { applyWbRegressionLocalDatabaseEnv } = require("../../../scripts/wb-regression-local-db.cjs");
applyWbRegressionLocalDatabaseEnv();

const EMPTY_STATE = { cookies: [] as [], origins: [] as [] };

function locationPath(response: APIResponse, baseURL: string): string | null {
  const location = response.headers()["location"];
  if (!location) return null;
  return new URL(location, baseURL).pathname;
}

async function countNavigations(page: Page, url: string): Promise<{ finalPath: string; hops: number }> {
  const hops: string[] = [];
  const onResponse = (response: { url: () => string; status: () => number }) => {
    if (response.status() >= 300 && response.status() < 400) hops.push(response.url());
  };
  page.on("response", onResponse);
  await page.goto(url, { waitUntil: "commit" });
  await page.waitForLoadState("domcontentloaded");
  page.off("response", onResponse);
  return { finalPath: new URL(page.url()).pathname, hops: hops.length };
}

test.describe("tutor access gates", () => {
  test.use({ storageState: EMPTY_STATE });

  test("a stale approved JWT cannot read audio, mint a blob, or open students after the row is waitlisted or unverified", async ({
    page,
    baseURL,
  }) => {
    test.setTimeout(180_000);
    ensureTotpEncryptionKey();
    const prisma = new PrismaClient();
    const email = `pw-gate-stale-${Date.now()}-${Math.random().toString(36).slice(2, 8)}@test.local`;
    const password = "StaleGateTutor!99";
    const secret = "JBSWY3DPEHPK3PXP";
    const origin = baseURL ?? "http://127.0.0.1:3210";
    let adminUserId = "";

    try {
      const passwordHash = await bcrypt.hash(password, 10);
      const user = await prisma.adminUser.create({
        data: {
          email,
          passwordHash,
          displayName: "Stale Gate Tutor",
          role: "TUTOR",
          approvalStatus: "APPROVED",
          isTestAccount: false,
          emailVerifiedAt: new Date("2026-01-01T00:00:00.000Z"),
        },
        select: { id: true },
      });
      adminUserId = user.id;
      const twoFa = await prisma.adminUser2FA.create({
        data: {
          adminUserId: user.id,
          method: "TOTP",
          totpSecretEnc: encryptTotpSecret(secret),
          enrolledAt: new Date(),
        },
        select: { id: true },
      });
      const backup = await generateBackupCodes();
      await storeBackupCodes(
        twoFa.id,
        backup.map((code) => ({ hash: code.hash }))
      );
      const student = await prisma.student.create({
        data: { name: "Stale Gate Student", adminUserId: user.id },
        select: { id: true },
      });
      const recording = await prisma.sessionRecording.create({
        data: {
          adminUserId: user.id,
          studentId: student.id,
          blobUrl: "https://example.blob.vercel-storage.com/stale-gate.webm",
          mimeType: "audio/webm",
          sizeBytes: 128,
          orderIndex: 0,
        },
        select: { id: true },
      });

      await loginTutorWithPassword(page, { email, password });
      await waitFor2faVerifyChallenge(page);
      await submitTotpOnVerifyPage(page, generateTotpCode(secret));
      await page.waitForURL((url) => !url.pathname.includes("/2fa"), { timeout: 30_000 });

      await prisma.adminUser.update({
        where: { id: user.id },
        data: { approvalStatus: "WAITLISTED" },
      });

      const audio = await page.request.get(`/api/audio/admin/${recording.id}`, {
        maxRedirects: 0,
      });
      expect(locationPath(audio, origin)).toBe("/admin/pending-approval");

      const mint = await page.request.post("/api/upload/blob", {
        maxRedirects: 0,
        data: { type: "blob.generate-client-token", payload: {} },
      });
      expect(locationPath(mint, origin)).toBe("/admin/pending-approval");

      const students = await countNavigations(page, "/admin/students");
      expect(students.finalPath).toBe("/admin/pending-approval");
      expect(students.hops).toBeLessThan(6);

      await prisma.adminUser.update({
        where: { id: user.id },
        data: { approvalStatus: "APPROVED" },
      });
      await page.context().clearCookies();
      await loginTutorWithPassword(page, { email, password });
      await waitFor2faVerifyChallenge(page);
      await submitTotpOnVerifyPage(page, generateTotpCode(secret));
      await page.waitForURL((url) => !url.pathname.includes("/2fa"), { timeout: 30_000 });
      await prisma.adminUser.update({
        where: { id: user.id },
        data: { emailVerifiedAt: null },
      });

      const unverified = await page.request.get(`/api/audio/admin/${recording.id}`, {
        maxRedirects: 0,
      });
      expect(locationPath(unverified, origin)).toBe("/verify-tutor-email");
      const verifyNav = await countNavigations(page, "/admin/students");
      expect(verifyNav.finalPath).toBe("/verify-tutor-email");
      expect(verifyNav.hops).toBeLessThan(6);
    } finally {
      if (adminUserId) {
        await prisma.sessionRecording.deleteMany({ where: { adminUserId } });
        await prisma.student.deleteMany({ where: { adminUserId } });
        await prisma.adminUser2FABackupCode.deleteMany({
          where: { twoFa: { adminUserId } },
        });
        await prisma.adminUser2FA.deleteMany({ where: { adminUserId } });
        await prisma.adminUser.deleteMany({ where: { id: adminUserId } });
      }
      await prisma.$disconnect();
    }
  });

  test("a credentials session that has not completed 2FA cannot mint an upload token", async ({
    page,
    baseURL,
  }) => {
    test.setTimeout(120_000);
    const prisma = new PrismaClient();
    const email = `pw-gate-2fa-${Date.now()}-${Math.random().toString(36).slice(2, 8)}@test.local`;
    const password = "NoTwofaMint!99";
    const origin = baseURL ?? "http://127.0.0.1:3210";
    let adminUserId = "";

    try {
      const user = await prisma.adminUser.create({
        data: {
          email,
          passwordHash: await bcrypt.hash(password, 10),
          displayName: "No 2FA Mint",
          role: "TUTOR",
          approvalStatus: "APPROVED",
          isTestAccount: false,
          emailVerifiedAt: new Date("2026-01-01T00:00:00.000Z"),
        },
        select: { id: true },
      });
      adminUserId = user.id;

      await loginTutorWithPassword(page, { email, password });
      await page.waitForURL(/\/admin\/settings\/2fa\/setup/, { timeout: 30_000 });

      const mint = await page.request.post("/api/upload/blob", {
        maxRedirects: 0,
        data: { type: "blob.generate-client-token", payload: {} },
      });
      expect(locationPath(mint, origin)).toBe("/admin/settings/2fa/setup");
    } finally {
      if (adminUserId) {
        await prisma.adminUser.deleteMany({ where: { id: adminUserId } });
      }
      await prisma.$disconnect();
    }
  });
});
