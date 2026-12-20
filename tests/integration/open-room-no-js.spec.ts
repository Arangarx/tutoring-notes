/**
 * Open room is a native form post so it still works with JavaScript disabled.
 */

import { expect, test } from "./fixtures";
import { PrismaClient } from "@prisma/client";
import { TAG } from "../test-tags";
import { seedTestAdmin } from "../visual/helpers";
import { seedParentAccountHolder } from "./identity/identity.helpers";

const { authStatePath } = require("../../scripts/pw-stack.cjs");

test.describe("Open room without JavaScript", { tag: [TAG.SEC, TAG.WB_CHROME] }, () => {
  test("submits the Open room form and lands in the workspace", async ({ browser }) => {
    test.setTimeout(120_000);
    const adminUserId = await seedTestAdmin();
    const accountHolderId = await seedParentAccountHolder();
    const suffix = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
    const prisma = new PrismaClient();
    try {
      const profile = await prisma.learnerProfile.create({
        data: {
          accountHolderId,
          displayName: `NoJS child ${suffix}`,
          accessMode: "child_pin_required",
          isSelfLearner: false,
        },
      });
      const student = await prisma.student.create({
        data: {
          name: `NoJS child ${suffix}`,
          adminUserId,
          learnerProfileId: profile.id,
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
      const start = new Date(Date.now() + 30 * 60 * 1000);
      const appointment = await prisma.scheduledSession.create({
        data: {
          adminUserId,
          studentId: student.id,
          date: start,
          startTime: "15:00",
          endTime: "16:00",
          startAt: start,
          endAt: new Date(start.getTime() + 60 * 60 * 1000),
          plannedDurationMinutes: 60,
          subject: "No JS open room",
        },
      });

      const context = await browser.newContext({
        storageState: authStatePath("tutor.json"),
        javaScriptEnabled: false,
        viewport: { width: 1280, height: 900 },
      });
      try {
        const page = await context.newPage();
        await page.goto(`/admin/students/${student.id}`, { waitUntil: "domcontentloaded" });
        await page.getByTestId(`open-scheduled-room-${appointment.id}`).click();
        await expect(page).toHaveURL(new RegExp(`/admin/students/${student.id}/whiteboard/.+/workspace`));
      } finally {
        await context.close();
      }
    } finally {
      await prisma.$disconnect();
    }
  });
});
