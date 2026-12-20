/**
 * A WAITLISTED JWT whose database row is already APPROVED must refresh and
 * land on the student list. Middleware still trusts the token, so the page
 * calls session.update() instead of redirecting to /admin (that loop never
 * settles).
 */
import { expect, test } from "@playwright/test";
import { PrismaClient } from "@prisma/client";

import bcrypt from "bcryptjs";

import { encryptTotpSecret } from "@/lib/crypto/totp-secret";
import { generateBackupCodes, storeBackupCodes } from "@/lib/two-factor-db";

import {
  ensureTotpEncryptionKey,
  expectTutorAuthedLanding,
  generateTotpCode,
  loginTutorWithPassword,
  submitTotpOnVerifyPage,
  waitFor2faVerifyChallenge,
} from "./tutor-2fa-login.helpers";

const EMPTY_STATE = { cookies: [] as [], origins: [] as [] };

const { assertLocalDatabaseUrlForHarness } = require("../../../scripts/wb-regression-local-db.cjs");

test.describe("approval direction — stale WAITLISTED token", () => {
  test.use({ storageState: EMPTY_STATE });

  test("an approved row refreshes a waitlisted token onto /admin/students", async ({ page }) => {
    test.setTimeout(120_000);
    assertLocalDatabaseUrlForHarness();
    ensureTotpEncryptionKey();
    const prisma = new PrismaClient();
    const email = `pw-approval-dir-${Date.now()}@test.local`;
    const password = "ApprovalDir!99";
    const totpSecret = "JBSWY3DPEHPK3PXP";
    let adminUserId = "";
    try {
      const user = await prisma.adminUser.create({
        data: {
          email,
          passwordHash: await bcrypt.hash(password, 10),
          displayName: "Approval Direction",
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
          totpSecretEnc: encryptTotpSecret(totpSecret),
          enrolledAt: new Date(),
        },
        select: { id: true },
      });
      const backup = await generateBackupCodes();
      await storeBackupCodes(
        twoFa.id,
        backup.map((code) => ({ hash: code.hash }))
      );

      await loginTutorWithPassword(page, { email, password });
      await waitFor2faVerifyChallenge(page);
      await submitTotpOnVerifyPage(page, generateTotpCode(totpSecret));
      await expectTutorAuthedLanding(page);

      await prisma.adminUser.update({
        where: { id: adminUserId },
        data: { approvalStatus: "WAITLISTED" },
      });
      await refreshSessionFromDatabase(page);

      await page.goto("/admin");
      await page.waitForURL(/\/admin\/pending-approval/, { timeout: 30_000 });

      await prisma.adminUser.update({
        where: { id: adminUserId },
        data: { approvalStatus: "APPROVED" },
      });

      const hops: string[] = [];
      const onNav = (frame: { url: () => string; parentFrame: () => unknown }) => {
        if (frame.parentFrame()) return;
        hops.push(new URL(frame.url()).pathname);
      };
      page.on("framenavigated", onNav);
      await page.goto("/admin/pending-approval");
      await page.waitForURL((url) => url.pathname === "/admin/students", { timeout: 30_000 });
      page.off("framenavigated", onNav);

      expect(new URL(page.url()).pathname).toBe("/admin/students");
      expect(hops.length).toBeLessThan(6);
      await expect(page.getByTestId("approval-refresh")).toHaveCount(0);
    } finally {
      if (adminUserId) {
        await prisma.adminUser2FABackupCode.deleteMany({
          where: { twoFa: { adminUserId } },
        });
        await prisma.adminUser2FA.deleteMany({ where: { adminUserId } });
        await prisma.adminUser.deleteMany({ where: { id: adminUserId } });
      }
      await prisma.$disconnect();
    }
  });
});

async function refreshSessionFromDatabase(page: import("@playwright/test").Page): Promise<void> {
  const cookies = await page.context().cookies();
  const csrf = cookies.find((cookie) => cookie.name.includes("csrf-token"));
  if (!csrf) throw new Error("missing next-auth csrf cookie");
  const csrfToken = decodeURIComponent(csrf.value).split("|")[0];
  const res = await page.request.post("/api/auth/session", {
    data: { csrfToken, data: {} },
  });
  expect(res.ok()).toBe(true);
}
