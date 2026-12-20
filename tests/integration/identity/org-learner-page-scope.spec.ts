/**
 * S2 — an org instructor opens an org learner only with an appointment or a
 * session they taught. Owners and admins of an active org see every tutor's
 * sessions. A removed tutor, or a tutor in an inactive org, does not.
 * Andrew 2026-12-18: that cutoff also covers the org session workspace,
 * review, and replay URLs. Private sessions with the same learner stay open.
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
  expandStudentSessionDisclosure,
  OPEN_SESSIONS_DISCLOSURE_TESTID,
} from "../student-session-disclosure.helpers";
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
      await expandStudentSessionDisclosure(page, OPEN_SESSIONS_DISCLOSURE_TESTID);
      expect(await page.content()).toContain(i2SessionOnL2.id.slice(0, 8));
      await expect(page.locator(`a[href*="${i2SessionOnL2.id}"]`)).toHaveCount(0);
      await expect(page.getByText("Taught by i2")).toBeVisible();

      await signInTutor(page, ownerOnly.email, password, ownerOnly.secret);
      const ownerOnlyRes = await page.goto(`/admin/students/${learner1.id}`);
      expect(ownerOnlyRes?.status()).toBe(200);
      const ownerOnlyHtml = await page.content();
      expect(ownerOnlyHtml).toContain(l1Name);
      await expandStudentSessionDisclosure(page, OPEN_SESSIONS_DISCLOSURE_TESTID);
      const ownerOnlyOpenHtml = await page.content();
      expect(ownerOnlyOpenHtml).toContain(i1Session.id.slice(0, 8));
      expect(ownerOnlyOpenHtml).toContain(i2OpenOnL1.id.slice(0, 8));
      await expect(page.locator(`a[href*="${i1Session.id}"]`)).toHaveCount(0);
      await expect(page.locator(`a[href*="${i2OpenOnL1.id}"]`)).toHaveCount(0);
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

  test.describe("learner page access cases", () => {
    test.setTimeout(180_000);
    const password = "OrgScopeTutor!99";
    let prisma: PrismaClient;
    let passwordHash = "";
    const adminIds: string[] = [];
    let organizationId = "";
    let quietOrgId = "";
    const extraStudentIds: string[] = [];
    const profileIds: string[] = [];
    const accountHolderIds: string[] = [];
    let owner: { id: string; email: string; secret: string };
    let taughtOnly: { id: string; email: string; secret: string };
    let bookedOnly: { id: string; email: string; secret: string };
    let cancelledOnly: { id: string; email: string; secret: string };
    let removedTaught: { id: string; email: string; secret: string };
    let removedPrivate: { id: string; email: string; secret: string };
    let inactiveTutor: { id: string; email: string; secret: string };
    let other: { id: string; email: string; secret: string };
    let learner: { id: string; name: string };
    let quietLearner: { id: string; name: string };
    let sharedOrg: { id: string };
    let privateStudent: { id: string };
    let taughtEnded: { id: string };
    let taughtOpen: { id: string };
    let otherSession: { id: string };
    let removedOrgSession: { id: string };
    let removedSharedSession: { id: string };
    let privateSession: { id: string };
    let quietSession: { id: string };
    let booked: { id: string };

    test.beforeAll(async () => {
    ensureTotpEncryptionKey();
    prisma = new PrismaClient();
    passwordHash = await bcrypt.hash(password, 10);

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

      owner = await seedTutor("edge-owner");
      taughtOnly = await seedTutor("taught-only");
      bookedOnly = await seedTutor("booked-only");
      cancelledOnly = await seedTutor("cancelled-only");
      removedTaught = await seedTutor("removed-taught");
      removedPrivate = await seedTutor("removed-private");
      inactiveTutor = await seedTutor("inactive-tutor");
      other = await seedTutor("other-tutor");

      const org = await prisma.organization.create({
        data: {
          name: `PW Edge ${uniq("org")}`,
          status: "active",
          timezone: "America/Denver",
          statusChangedAt: new Date(),
          createdByOperatorId: owner.id,
        },
        select: { id: true },
      });
      organizationId = org.id;
      const quiet = await prisma.organization.create({
        data: {
          name: `PW Quiet ${uniq("org")}`,
          status: "suspended",
          timezone: "America/Denver",
          statusChangedAt: new Date("2020-01-01T00:00:00.000Z"),
          createdByOperatorId: owner.id,
        },
        select: { id: true },
      });
      quietOrgId = quiet.id;

      await prisma.organizationMember.createMany({
        data: [
          { organizationId, adminUserId: owner.id, roles: ["owner", "instructor"] },
          { organizationId, adminUserId: taughtOnly.id, roles: ["instructor"] },
          { organizationId, adminUserId: bookedOnly.id, roles: ["instructor"] },
          { organizationId, adminUserId: cancelledOnly.id, roles: ["instructor"] },
          {
            organizationId,
            adminUserId: removedTaught.id,
            roles: ["instructor"],
            removedAt: new Date("2026-06-01T00:00:00.000Z"),
          },
          {
            organizationId,
            adminUserId: removedPrivate.id,
            roles: ["instructor"],
            removedAt: new Date("2026-06-01T00:00:00.000Z"),
          },
          { organizationId: quietOrgId, adminUserId: inactiveTutor.id, roles: ["instructor"] },
          { organizationId, adminUserId: other.id, roles: ["instructor"] },
        ],
      });

      learner = await prisma.student.create({
        data: { name: `Edge Learner ${uniq("el")}`, adminUserId: null, organizationId },
        select: { id: true, name: true },
      });
      quietLearner = await prisma.student.create({
        data: { name: `Quiet Learner ${uniq("ql")}`, adminUserId: null, organizationId: quietOrgId },
        select: { id: true, name: true },
      });

      const ah = await prisma.accountHolder.create({
        data: { email: `${uniq("ah")}@test.local`, emailVerifiedAt: new Date() },
        select: { id: true },
      });
      accountHolderIds.push(ah.id);
      const profile = await prisma.learnerProfile.create({
        data: { accountHolderId: ah.id, displayName: "Shared Learner", isSelfLearner: false },
        select: { id: true },
      });
      profileIds.push(profile.id);
      sharedOrg = await prisma.student.create({
        data: {
          name: "Shared Org Learner",
          adminUserId: null,
          organizationId,
          learnerProfileId: profile.id,
        },
        select: { id: true },
      });
      privateStudent = await prisma.student.create({
        data: {
          name: "Shared Private Learner",
          adminUserId: removedPrivate.id,
          learnerProfileId: profile.id,
        },
        select: { id: true },
      });
      extraStudentIds.push(privateStudent.id);

      const past = new Date("2026-02-02T00:00:00.000Z");
      booked = await prisma.scheduledSession.create({
        data: {
          adminUserId: bookedOnly.id,
          studentId: learner.id,
          date: past,
          startTime: "09:00",
          endTime: "10:00",
          plannedDurationMinutes: 60,
          subject: "Booked only",
        },
        select: { id: true },
      });
      const cancelled = await prisma.scheduledSession.create({
        data: {
          adminUserId: cancelledOnly.id,
          studentId: learner.id,
          date: past,
          startTime: "11:00",
          endTime: "12:00",
          plannedDurationMinutes: 60,
          subject: "Will cancel",
        },
        select: { id: true },
      });
      await prisma.scheduledSession.delete({ where: { id: cancelled.id } });

      taughtEnded = await prisma.whiteboardSession.create({
        data: {
          adminUserId: taughtOnly.id,
          studentId: learner.id,
          eventsBlobUrl: "https://example.blob.vercel-storage.com/taught-ended.json",
          sessionPhase: "ACTIVE",
          consentAcknowledged: true,
          endedAt: new Date("2026-12-01T00:00:00.000Z"),
        },
        select: { id: true },
      });
      taughtOpen = await prisma.whiteboardSession.create({
        data: {
          adminUserId: taughtOnly.id,
          studentId: learner.id,
          eventsBlobUrl: "https://example.blob.vercel-storage.com/taught-open.json",
          sessionPhase: "ACTIVE",
          consentAcknowledged: true,
        },
        select: { id: true },
      });
      otherSession = await prisma.whiteboardSession.create({
        data: {
          adminUserId: other.id,
          studentId: learner.id,
          eventsBlobUrl: "https://example.blob.vercel-storage.com/other.json",
          sessionPhase: "ACTIVE",
          consentAcknowledged: true,
        },
        select: { id: true },
      });
      const taughtNote = await prisma.sessionNote.create({
        data: {
          studentId: learner.id,
          date: new Date("2026-02-03T00:00:00.000Z"),
          topics: "Taught note",
          homework: "hw",
          nextSteps: "next",
        },
        select: { id: true },
      });
      await prisma.whiteboardSession.update({
        where: { id: taughtOpen.id },
        data: { noteId: taughtNote.id },
      });
      const otherNote = await prisma.sessionNote.create({
        data: {
          studentId: learner.id,
          date: new Date("2026-02-04T00:00:00.000Z"),
          topics: "Other note",
          homework: "hw",
          nextSteps: "next",
        },
        select: { id: true },
      });
      await prisma.whiteboardSession.update({
        where: { id: otherSession.id },
        data: { noteId: otherNote.id },
      });
      removedOrgSession = await prisma.whiteboardSession.create({
        data: {
          adminUserId: removedTaught.id,
          studentId: learner.id,
          eventsBlobUrl: "https://example.blob.vercel-storage.com/removed.json",
          sessionPhase: "ACTIVE",
          consentAcknowledged: true,
          endedAt: new Date("2026-01-15T00:00:00.000Z"),
        },
        select: { id: true },
      });
      removedSharedSession = await prisma.whiteboardSession.create({
        data: {
          adminUserId: removedPrivate.id,
          studentId: sharedOrg.id,
          eventsBlobUrl: "https://example.blob.vercel-storage.com/removed-shared.json",
          sessionPhase: "ACTIVE",
          consentAcknowledged: true,
          endedAt: new Date("2026-01-20T00:00:00.000Z"),
        },
        select: { id: true },
      });
      privateSession = await prisma.whiteboardSession.create({
        data: {
          adminUserId: removedPrivate.id,
          studentId: privateStudent.id,
          eventsBlobUrl: "https://example.blob.vercel-storage.com/private.json",
          sessionPhase: "ACTIVE",
          consentAcknowledged: true,
        },
        select: { id: true },
      });
      quietSession = await prisma.whiteboardSession.create({
        data: {
          adminUserId: inactiveTutor.id,
          studentId: quietLearner.id,
          eventsBlobUrl: "https://example.blob.vercel-storage.com/quiet.json",
          sessionPhase: "ACTIVE",
          consentAcknowledged: true,
          endedAt: new Date("2026-01-10T00:00:00.000Z"),
        },
        select: { id: true },
      });
    });

    test.afterAll(async () => {
      if (extraStudentIds.length > 0) {
        await prisma.student.deleteMany({ where: { id: { in: extraStudentIds } } });
      }
      if (organizationId) {
        await deleteOwnedStudents(prisma, { organizationId });
        await prisma.organization.deleteMany({ where: { id: organizationId } });
      }
      if (quietOrgId) {
        await deleteOwnedStudents(prisma, { organizationId: quietOrgId });
        await prisma.organization.deleteMany({ where: { id: quietOrgId } });
      }
      if (profileIds.length > 0) {
        await prisma.learnerProfile.deleteMany({ where: { id: { in: profileIds } } });
      }
      if (accountHolderIds.length > 0) {
        await prisma.accountHolder.deleteMany({ where: { id: { in: accountHolderIds } } });
      }
      if (adminIds.length > 0) {
        await prisma.adminUser2FABackupCode.deleteMany({
          where: { twoFa: { adminUserId: { in: adminIds } } },
        });
        await prisma.adminUser2FA.deleteMany({ where: { adminUserId: { in: adminIds } } });
        await prisma.adminUser.deleteMany({ where: { id: { in: adminIds } } });
      }
      await prisma.$disconnect();
    });

    test("instructor with session only", async ({ page }) => {
      await signInTutor(page, taughtOnly.email, password, taughtOnly.secret);
      const taughtRes = await page.goto(`/admin/students/${learner.id}`);
      expect(taughtRes?.status()).toBe(200);
      const taughtHtml = await page.content();
      expect(taughtHtml).toContain(taughtOpen.id);
      expect(taughtHtml).not.toContain(otherSession.id);
      await expect(page.getByText("1 note")).toBeVisible();
      await page.getByTestId("student-ended-needs-review-disclosure").click();
      await expect(page.locator(`a[href*="${taughtEnded.id}"]`)).toBeVisible();
    });

    test("appointment only", async ({ page }) => {
      await signInTutor(page, bookedOnly.email, password, bookedOnly.secret);
      const bookedRes = await page.goto(`/admin/students/${learner.id}`);
      expect(bookedRes?.status()).toBe(200);
      expect(await page.content()).toContain(learner.name);
      expect(booked.id).toBeTruthy();
    });

    test("deleted appointment", async ({ page }) => {
      await signInTutor(page, cancelledOnly.email, password, cancelledOnly.secret);
      const cancelledRes = await page.goto(`/admin/students/${learner.id}`);
      expect(cancelledRes?.status()).toBe(404);
    });

    test("removed with a session", async ({ page }) => {
      await signInTutor(page, removedTaught.email, password, removedTaught.secret);
      const removedRes = await page.goto(`/admin/students/${learner.id}`);
      expect(removedRes?.status()).toBe(404);
      expect(await page.content()).not.toContain(removedOrgSession.id);
    });

    test("removed with a private session stays open", async ({ page }) => {
      await signInTutor(page, removedPrivate.email, password, removedPrivate.secret);
      const orgDenied = await page.goto(`/admin/students/${sharedOrg.id}`);
      expect(orgDenied?.status()).toBe(404);
      expect(await page.content()).not.toContain(removedSharedSession.id);
      const privateRes = await page.goto(`/admin/students/${privateStudent.id}`);
      expect(privateRes?.status()).toBe(200);
      const privateHtml = await page.content();
      expect(privateHtml).toContain(privateSession.id);
      expect(privateHtml).not.toContain(removedSharedSession.id);
    });

    test("suspended org", async ({ page }) => {
      await signInTutor(page, inactiveTutor.email, password, inactiveTutor.secret);
      const quietRes = await page.goto(`/admin/students/${quietLearner.id}`);
      expect(quietRes?.status()).toBe(404);
      expect(await page.content()).not.toContain(quietSession.id);
    });

    test("owner sees another tutor's session without a link", async ({ page }) => {
      await signInTutor(page, owner.email, password, owner.secret);
      const ownerRes = await page.goto(`/admin/students/${learner.id}`);
      expect(ownerRes?.status()).toBe(200);
      await expandStudentSessionDisclosure(page, OPEN_SESSIONS_DISCLOSURE_TESTID);
      const ownerHtml = await page.content();
      expect(ownerHtml).toContain(otherSession.id.slice(0, 8));
      await expect(page.locator(`a[href*="${otherSession.id}"]`)).toHaveCount(0);
      await expect(page.getByText("Taught by other-tutor")).toBeVisible();
      await expect(page.getByText("2 notes")).toBeVisible();
    });

    test("owner on the notes page sees the note without links or audio for another tutor's session", async ({
      page,
    }) => {
      const otherNote = await prisma.sessionNote.findFirstOrThrow({
        where: { studentId: learner.id, topics: "Other note" },
        select: { id: true },
      });
      const otherRecording = await prisma.sessionRecording.create({
        data: {
          adminUserId: other.id,
          studentId: learner.id,
          whiteboardSessionId: otherSession.id,
          noteId: otherNote.id,
          blobUrl: "https://example.blob.vercel-storage.com/other-note.webm",
          mimeType: "audio/webm",
          sizeBytes: 64,
          orderIndex: 0,
        },
      });
      await signInTutor(page, owner.email, password, owner.secret);
      const notesRes = await page.goto(`/admin/students/${learner.id}/notes`);
      expect(notesRes?.status()).toBe(200);
      await expect(page.getByText("Other note")).toBeVisible();
      await expect(page.locator(`a[href*="${otherSession.id}"]`)).toHaveCount(0);
      await expect(page.locator(`audio[src="/api/audio/admin/${otherRecording.id}"]`)).toHaveCount(0);
      await expect(page.getByText("Taught by other-tutor")).toBeVisible();

      await signInTutor(page, other.email, password, other.secret);
      const ownNotes = await page.goto(`/admin/students/${learner.id}/notes`);
      expect(ownNotes?.status()).toBe(200);
      await expect(page.getByText("Other note")).toBeVisible();
      await expect(page.locator(`a[href*="${otherSession.id}"]`)).not.toHaveCount(0);
    });
  });

  test("a removed instructor opening an org session workspace is denied, and their private session stays open", async ({
    page,
  }) => {
    test.setTimeout(240_000);
    ensureTotpEncryptionKey();
    const prisma = new PrismaClient();
    const password = "OrgScopeTutor!99";
    const passwordHash = await bcrypt.hash(password, 10);
    const adminIds: string[] = [];
    let organizationId = "";
    let quietOrgId = "";
    const extraStudentIds: string[] = [];
    const profileIds: string[] = [];
    const accountHolderIds: string[] = [];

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
      const owner = await seedTutor("ws-owner");
      const removed = await seedTutor("ws-removed");
      const inactiveTutor = await seedTutor("ws-inactive");

      const org = await prisma.organization.create({
        data: {
          name: `PW Workspace ${uniq("org")}`,
          status: "active",
          timezone: "America/Denver",
          statusChangedAt: new Date(),
          createdByOperatorId: owner.id,
        },
        select: { id: true },
      });
      organizationId = org.id;
      const quiet = await prisma.organization.create({
        data: {
          name: `PW Workspace Quiet ${uniq("org")}`,
          status: "suspended",
          timezone: "America/Denver",
          statusChangedAt: new Date("2020-01-01T00:00:00.000Z"),
          createdByOperatorId: owner.id,
        },
        select: { id: true },
      });
      quietOrgId = quiet.id;

      await prisma.organizationMember.createMany({
        data: [
          { organizationId, adminUserId: owner.id, roles: ["owner", "instructor"] },
          {
            organizationId,
            adminUserId: removed.id,
            roles: ["instructor"],
            removedAt: new Date("2026-06-01T00:00:00.000Z"),
          },
          { organizationId: quietOrgId, adminUserId: inactiveTutor.id, roles: ["instructor"] },
        ],
      });

      const orgLearner = await prisma.student.create({
        data: { name: `Workspace Org Learner ${uniq("wol")}`, adminUserId: null, organizationId },
        select: { id: true },
      });
      const quietLearner = await prisma.student.create({
        data: {
          name: `Workspace Quiet Learner ${uniq("wql")}`,
          adminUserId: null,
          organizationId: quietOrgId,
        },
        select: { id: true },
      });

      const ah = await prisma.accountHolder.create({
        data: { email: `${uniq("ws-ah")}@test.local`, emailVerifiedAt: new Date() },
        select: { id: true },
      });
      accountHolderIds.push(ah.id);
      const profile = await prisma.learnerProfile.create({
        data: { accountHolderId: ah.id, displayName: "Private Learner", isSelfLearner: false },
        select: { id: true },
      });
      profileIds.push(profile.id);
      const privateStudent = await prisma.student.create({
        data: {
          name: "Workspace Private Learner",
          adminUserId: removed.id,
          learnerProfileId: profile.id,
        },
        select: { id: true },
      });
      extraStudentIds.push(privateStudent.id);

      const orgSession = await prisma.whiteboardSession.create({
        data: {
          adminUserId: removed.id,
          studentId: orgLearner.id,
          eventsBlobUrl: "https://example.blob.vercel-storage.com/ws-org.json",
          sessionPhase: "ACTIVE",
          consentAcknowledged: true,
          endedAt: new Date("2026-01-15T00:00:00.000Z"),
        },
        select: { id: true },
      });
      const quietSession = await prisma.whiteboardSession.create({
        data: {
          adminUserId: inactiveTutor.id,
          studentId: quietLearner.id,
          eventsBlobUrl: "https://example.blob.vercel-storage.com/ws-quiet.json",
          sessionPhase: "ACTIVE",
          consentAcknowledged: true,
          endedAt: new Date("2026-01-10T00:00:00.000Z"),
        },
        select: { id: true },
      });
      const privateSession = await prisma.whiteboardSession.create({
        data: {
          adminUserId: removed.id,
          studentId: privateStudent.id,
          eventsBlobUrl: "https://example.blob.vercel-storage.com/ws-private.json",
          sessionPhase: "ACTIVE",
          consentAcknowledged: true,
          endedAt: new Date("2026-01-16T00:00:00.000Z"),
        },
        select: { id: true },
      });

      await signInTutor(page, removed.email, password, removed.secret);

      await page.goto(`/admin/students/${orgLearner.id}/whiteboard/${orgSession.id}/workspace`);
      await expect(page.getByRole("heading", { name: "Not found" })).toBeVisible();
      await expect(page.getByTestId("wb-session-review-mode")).toHaveCount(0);
      await expect(page.getByTestId("tutor-whiteboard-canvas-mount")).toHaveCount(0);

      await page.goto(`/admin/students/${orgLearner.id}/whiteboard/${orgSession.id}`);
      await expect(page.getByRole("heading", { name: "Not found" })).toBeVisible();

      await page.goto(
        `/admin/students/${orgLearner.id}/whiteboard/${orgSession.id}/workspace?surface=replay`
      );
      await expect(page.getByRole("heading", { name: "Not found" })).toBeVisible();

      const privateWorkspace = await page.goto(
        `/admin/students/${privateStudent.id}/whiteboard/${privateSession.id}/workspace`
      );
      expect(privateWorkspace?.status()).toBe(200);
      await expect(page.getByTestId("wb-session-review-mode")).toBeVisible({ timeout: 45_000 });

      await signInTutor(page, inactiveTutor.email, password, inactiveTutor.secret);
      await page.goto(`/admin/students/${quietLearner.id}/whiteboard/${quietSession.id}/workspace`);
      await expect(page.getByRole("heading", { name: "Not found" })).toBeVisible();
    } finally {
      if (extraStudentIds.length > 0) {
        await prisma.student.deleteMany({ where: { id: { in: extraStudentIds } } });
      }
      if (organizationId) {
        await deleteOwnedStudents(prisma, { organizationId });
        await prisma.organization.deleteMany({ where: { id: organizationId } });
      }
      if (quietOrgId) {
        await deleteOwnedStudents(prisma, { organizationId: quietOrgId });
        await prisma.organization.deleteMany({ where: { id: quietOrgId } });
      }
      if (profileIds.length > 0) {
        await prisma.learnerProfile.deleteMany({ where: { id: { in: profileIds } } });
      }
      if (accountHolderIds.length > 0) {
        await prisma.accountHolder.deleteMany({ where: { id: { in: accountHolderIds } } });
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
