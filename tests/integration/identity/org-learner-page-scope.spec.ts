/**
 * S2 — an org instructor opens an org learner only with an appointment or a
 * session they taught. Owners and admins keep today's page access. Nobody
 * sees another tutor's sessions on the learner page.
 *
 * Oracle: seeded rows (membership, appointment, whiteboard session ids).
 */
import { expect, test } from "@playwright/test";
import { PrismaClient } from "@prisma/client";
import bcrypt from "bcryptjs";

import { encryptTotpSecret } from "@/lib/crypto/totp-secret";
import { generateBackupCodes, storeBackupCodes } from "@/lib/two-factor-db";
import { TAG } from "../../test-tags";
import { deleteOwnedStudents } from "./harness.helpers";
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

function uniq(label: string): string {
  return `${label}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

async function signInTutor(
  page: import("@playwright/test").Page,
  email: string,
  password: string,
  totpSecret: string
): Promise<void> {
  await page.context().clearCookies();
  await loginTutorWithPassword(page, { email, password });
  await waitFor2faVerifyChallenge(page);
  await submitTotpOnVerifyPage(page, generateTotpCode(totpSecret));
  await page.waitForURL((url) => !url.pathname.includes("/2fa"), { timeout: 30_000 });
  await page.locator("[data-admin-scroll-region]").waitFor({ state: "visible", timeout: 30_000 });
}

test.describe("org learner page scope", { tag: [TAG.ORG] }, () => {
  test.use({ storageState: EMPTY_STATE });

  test("an instructor opens only a learner they booked or taught, and not another tutor's sessions", async ({
    page,
  }) => {
    test.setTimeout(240_000);
    ensureTotpEncryptionKey();
    const prisma = new PrismaClient();
    const password = "OrgScopeTutor!99";
    const passwordHash = await bcrypt.hash(password, 10);
    const l1Name = `Scope Learner One ${uniq("l1")}`;
    const l2Name = `Scope Learner Two ${uniq("l2")}`;
    let organizationId = "";
    const adminIds: string[] = [];

    async function seedTutor(label: string): Promise<{ id: string; email: string; secret: string }> {
      const email = `${uniq(label)}@test.local`;
      const secret = "JBSWY3DPEHPK3PXP";
      const user = await prisma.adminUser.create({
        data: {
          email,
          passwordHash,
          displayName: label,
          role: "TUTOR",
          approvalStatus: "APPROVED",
          isTestAccount: false,
          emailVerifiedAt: new Date("2026-01-01T00:00:00.000Z"),
        },
        select: { id: true },
      });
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
      adminIds.push(user.id);
      return { id: user.id, email, secret };
    }

    try {
      const owner = await seedTutor("owner");
      const ownerOnly = await seedTutor("owneronly");
      const instructor1 = await seedTutor("i1");
      const instructor2 = await seedTutor("i2");
      const removed = await seedTutor("removed");
      const scheduler = await seedTutor("scheduler");

      const org = await prisma.organization.create({
        data: {
          name: `PW Scope ${uniq("org")}`,
          status: "active",
          timezone: "America/Denver",
          statusChangedAt: new Date(),
          createdByOperatorId: owner.id,
        },
        select: { id: true },
      });
      organizationId = org.id;

      await prisma.organizationMember.createMany({
        data: [
          { organizationId, adminUserId: owner.id, roles: ["owner", "instructor"] },
          { organizationId, adminUserId: ownerOnly.id, roles: ["owner"] },
          { organizationId, adminUserId: instructor1.id, roles: ["instructor"] },
          { organizationId, adminUserId: instructor2.id, roles: ["instructor"] },
          {
            organizationId,
            adminUserId: removed.id,
            roles: ["instructor"],
            removedAt: new Date("2026-06-01T00:00:00.000Z"),
          },
          { organizationId, adminUserId: scheduler.id, roles: ["scheduler"] },
        ],
      });

      const learner1 = await prisma.student.create({
        data: { name: l1Name, adminUserId: null, organizationId },
        select: { id: true },
      });
      const learner2 = await prisma.student.create({
        data: { name: l2Name, adminUserId: null, organizationId },
        select: { id: true },
      });

      const past = new Date("2026-01-02T00:00:00.000Z");
      await prisma.scheduledSession.createMany({
        data: [
          {
            adminUserId: instructor1.id,
            studentId: learner1.id,
            date: past,
            startTime: "09:00",
            endTime: "10:00",
            plannedDurationMinutes: 60,
            subject: "I1 with L1",
          },
          {
            adminUserId: instructor2.id,
            studentId: learner2.id,
            date: past,
            startTime: "09:00",
            endTime: "10:00",
            plannedDurationMinutes: 60,
            subject: "I2 with L2",
          },
          {
            adminUserId: removed.id,
            studentId: learner1.id,
            date: past,
            startTime: "11:00",
            endTime: "12:00",
            plannedDurationMinutes: 60,
            subject: "Removed with L1",
          },
          {
            adminUserId: scheduler.id,
            studentId: learner1.id,
            date: past,
            startTime: "13:00",
            endTime: "14:00",
            plannedDurationMinutes: 60,
            subject: "Scheduler with L1",
          },
        ],
      });

      const i1Session = await prisma.whiteboardSession.create({
        data: {
          adminUserId: instructor1.id,
          studentId: learner1.id,
          eventsBlobUrl: "https://example.blob.vercel-storage.com/i1.json",
          sessionPhase: "ACTIVE",
          consentAcknowledged: true,
        },
        select: { id: true },
      });
      const i2OpenOnL1 = await prisma.whiteboardSession.create({
        data: {
          adminUserId: instructor2.id,
          studentId: learner1.id,
          eventsBlobUrl: "https://example.blob.vercel-storage.com/i2-open.json",
          sessionPhase: "ACTIVE",
          consentAcknowledged: true,
        },
        select: { id: true },
      });
      const i2EndedOnL1 = await prisma.whiteboardSession.create({
        data: {
          adminUserId: instructor2.id,
          studentId: learner1.id,
          eventsBlobUrl: "https://example.blob.vercel-storage.com/i2-ended.json",
          sessionPhase: "ACTIVE",
          consentAcknowledged: true,
          endedAt: new Date(),
          noteId: null,
        },
        select: { id: true },
      });
      const i2SessionOnL2 = await prisma.whiteboardSession.create({
        data: {
          adminUserId: instructor2.id,
          studentId: learner2.id,
          eventsBlobUrl: "https://example.blob.vercel-storage.com/i2-l2.json",
          sessionPhase: "ACTIVE",
          consentAcknowledged: true,
        },
        select: { id: true },
      });

      const booked = await prisma.scheduledSession.count({
        where: { adminUserId: instructor1.id, studentId: learner1.id },
      });
      const foreign = await prisma.whiteboardSession.count({
        where: { adminUserId: instructor2.id, studentId: learner1.id },
      });
      expect(booked).toBe(1);
      expect(foreign).toBe(2);

      await signInTutor(page, instructor1.email, password, instructor1.secret);

      const denied = await page.goto(`/admin/students/${learner2.id}`);
      expect(denied?.status()).toBe(404);
      expect(await page.content()).not.toContain(l2Name);

      const allowed = await page.goto(`/admin/students/${learner1.id}`);
      expect(allowed?.status()).toBe(200);
      const learnerHtml = await page.content();
      expect(learnerHtml).toContain(l1Name);
      expect(learnerHtml).toContain(i1Session.id);
      expect(learnerHtml).not.toContain(i2OpenOnL1.id);
      expect(learnerHtml).not.toContain(i2EndedOnL1.id);

      await signInTutor(page, removed.email, password, removed.secret);
      const removedRes = await page.goto(`/admin/students/${learner1.id}`);
      expect(removedRes?.status()).toBe(404);
      expect(await page.content()).not.toContain(l1Name);

      await signInTutor(page, scheduler.email, password, scheduler.secret);
      const schedulerRes = await page.goto(`/admin/students/${learner1.id}`);
      expect(schedulerRes?.status()).toBe(404);
      expect(await page.content()).not.toContain(l1Name);

      await signInTutor(page, owner.email, password, owner.secret);
      const ownerOnL2 = await page.goto(`/admin/students/${learner2.id}`);
      expect(ownerOnL2?.status()).toBe(200);
      const ownerHtml = await page.content();
      expect(ownerHtml).toContain(l2Name);
      expect(ownerHtml).not.toContain(i2SessionOnL2.id);

      await signInTutor(page, ownerOnly.email, password, ownerOnly.secret);
      const ownerOnlyRes = await page.goto(`/admin/students/${learner1.id}`);
      expect(ownerOnlyRes?.status()).toBe(404);
      expect(await page.content()).not.toContain(l1Name);
    } finally {
      if (organizationId) {
        await deleteOwnedStudents(prisma, { organizationId });
        await prisma.organization.deleteMany({ where: { id: organizationId } });
      }
      if (adminIds.length > 0) {
        await prisma.adminUser2FABackupCode.deleteMany({
          where: { twoFa: { adminUserId: { in: adminIds } } },
        });
        await prisma.adminUser2FA.deleteMany({ where: { adminUserId: { in: adminIds } } });
        await prisma.adminUser.deleteMany({ where: { id: { in: adminIds } } });
      }
      await prisma.$disconnect();
    }
  });
});
