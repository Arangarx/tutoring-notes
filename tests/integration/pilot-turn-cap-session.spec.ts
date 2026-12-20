/**
 * Over the daily TURN cap, the tutor cannot start another session. A session
 * that already exists still opens.
 */

import { expect, test } from "./fixtures";
import { PrismaClient } from "@prisma/client";
import bcrypt from "bcryptjs";
import { TAG } from "../test-tags";
import { seedTestAdmin } from "../visual/helpers";
import { seedParentAccountHolder } from "./identity/identity.helpers";

const { authStatePath } = require("../../scripts/pw-stack.cjs");

const PILOT_LIMIT =
  "You've reached today's usage limit for the pilot. You can start a new session tomorrow.";

async function seedCapStudent(
  prisma: PrismaClient,
  adminUserId: string,
  accountHolderId: string,
  suffix: string,
  label: string
): Promise<string> {
  const profile = await prisma.learnerProfile.create({
    data: {
      accountHolderId,
      displayName: `${label} ${suffix}`,
      accessMode: "child_pin_required",
      isSelfLearner: false,
    },
  });
  const student = await prisma.student.create({
    data: {
      name: `${label} ${suffix}`,
      adminUserId,
      learnerProfileId: profile.id,
    },
  });
  await prisma.learnerCredential.create({
    data: {
      learnerProfileId: profile.id,
      accountHolderId,
      username: `${label.replace(/\s+/g, "").slice(0, 8)}${suffix}`.toLowerCase(),
      secretHash: await bcrypt.hash("TurnPin!456", 10),
    },
  });
  await prisma.consentRecord.create({
    data: {
      learnerProfileId: profile.id,
      adminUserId,
      version: 1,
      allowLiveSession: true,
      allowAudioRecording: true,
      allowWhiteboardRecording: true,
      allowNoteSending: true,
      setByAccountHolderId: accountHolderId,
      captureMethod: "electronic",
    },
  });
  return student.id;
}

test.describe("pilot TURN cap", { tag: [TAG.SEC] }, () => {
  test("an over-cap tutor cannot start a new session, and an existing session still opens", async ({
    browser,
  }) => {
    test.setTimeout(180_000);
    const adminUserId = await seedTestAdmin();
    const accountHolderId = await seedParentAccountHolder();
    const suffix = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
    const prisma = new PrismaClient();
    const scopeKey = `turn-mint:${adminUserId}`;
    const tutorContext = await browser.newContext({
      storageState: authStatePath("tutor.json"),
      viewport: { width: 1280, height: 900 },
    });
    try {
      await prisma.authThrottle.deleteMany({ where: { scopeKey } });
      const existingStudentId = await seedCapStudent(
        prisma,
        adminUserId,
        accountHolderId,
        suffix,
        "Turn existing"
      );
      const freshStudentId = await seedCapStudent(
        prisma,
        adminUserId,
        accountHolderId,
        suffix,
        "Turn fresh"
      );

      const page = await tutorContext.newPage();
      await page.goto(`/admin/students/${existingStudentId}`, { waitUntil: "domcontentloaded" });
      await page.getByTestId("start-whiteboard-session-btn").click();
      await page.waitForURL((url) => /\/whiteboard\/[^/]+\/workspace$/.test(url.pathname), {
        timeout: 45_000,
        waitUntil: "commit",
      });
      const whiteboardSessionId = page.url().match(/\/whiteboard\/([^/]+)\/workspace/)?.[1];
      expect(whiteboardSessionId).toBeTruthy();

      await prisma.authThrottle.upsert({
        where: { scopeKey },
        create: {
          scopeKey,
          kind: "turn-mint",
          requestCount: 50,
          windowResetAt: new Date(Date.now() + 60 * 60 * 1000),
        },
        update: {
          requestCount: 50,
          windowResetAt: new Date(Date.now() + 60 * 60 * 1000),
        },
      });

      await page.goto(
        `/admin/students/${existingStudentId}/whiteboard/${whiteboardSessionId}/workspace`,
        { waitUntil: "domcontentloaded" }
      );
      await expect(page.getByTestId("wb-waiting-overlay")).toBeVisible({ timeout: 45_000 });
      await expect(page.getByText(PILOT_LIMIT)).toHaveCount(0);

      await page.goto(`/admin/students/${freshStudentId}`, { waitUntil: "domcontentloaded" });
      await page.getByTestId("start-whiteboard-session-btn").click();
      await expect(page.getByText(PILOT_LIMIT)).toBeVisible({ timeout: 45_000 });
      expect(await prisma.whiteboardSession.count({ where: { studentId: freshStudentId } })).toBe(0);
    } finally {
      await prisma.authThrottle.deleteMany({ where: { scopeKey } });
      await tutorContext.close().catch(() => undefined);
      await prisma.$disconnect();
    }
  });
});
