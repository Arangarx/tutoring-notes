/**
 * Over the daily AI cap, the tutor cannot start another session. Notes for
 * the session that was already created still reach done.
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
const TEST_SECRET = process.env.PLAYWRIGHT_TEST_SECRET ?? "playwright-test-secret";

test.describe("pilot AI cap", { tag: [TAG.SEC] }, () => {
  test("an over-cap tutor cannot start a new session, and the existing session's notes still generate", async ({
    browser,
  }) => {
    test.setTimeout(180_000);
    const adminUserId = await seedTestAdmin();
    const accountHolderId = await seedParentAccountHolder();
    const suffix = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
    const prisma = new PrismaClient();
    let studentId = "";
    try {
      await prisma.costEvent.deleteMany({
        where: {
          adminUserId,
          metadata: { path: ["pilotCapTest"], equals: true },
        },
      });
      const profile = await prisma.learnerProfile.create({
        data: {
          accountHolderId,
          displayName: `Cap child ${suffix}`,
          accessMode: "child_pin_required",
          isSelfLearner: false,
        },
      });
      const student = await prisma.student.create({
        data: {
          name: `Cap child ${suffix}`,
          adminUserId,
          learnerProfileId: profile.id,
        },
      });
      studentId = student.id;
      await prisma.learnerCredential.create({
        data: {
          learnerProfileId: profile.id,
          accountHolderId,
          username: `cap${suffix}`.toLowerCase(),
          secretHash: await bcrypt.hash("CapPin!456", 10),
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

      const tutorContext = await browser.newContext({
        storageState: authStatePath("tutor.json"),
        viewport: { width: 1280, height: 900 },
      });
      try {
        const page = await tutorContext.newPage();
        await page.goto(`/admin/students/${studentId}`, { waitUntil: "domcontentloaded" });
        const startBtn = page.getByTestId("start-whiteboard-session-btn");
        await expect(startBtn).toBeVisible();
        await startBtn.click();
        await page.waitForURL((url) => /\/whiteboard\/[^/]+\/workspace$/.test(url.pathname), {
          timeout: 45_000,
          waitUntil: "commit",
        });
        const whiteboardSessionId = page.url().match(/\/whiteboard\/([^/]+)\/workspace/)?.[1];
        expect(whiteboardSessionId).toBeTruthy();

        await prisma.costEvent.create({
          data: {
            kind: "WHISPER_TRANSCRIPTION",
            model: "whisper-1",
            estimatedCostUsd: "10.000000",
            adminUserId,
            whiteboardSessionId,
            metadata: { pilotCapTest: true },
          },
        });

        await prisma.whiteboardSession.update({
          where: { id: whiteboardSessionId! },
          data: { sessionPhase: "ACTIVE" },
        });
        await page.goto(
          `/admin/students/${studentId}/whiteboard/${whiteboardSessionId}/workspace`,
          { waitUntil: "domcontentloaded" }
        );
        await expect(page.getByTestId("wb-topbar-mic")).toBeVisible({ timeout: 45_000 });
        await expect(page.getByText(PILOT_LIMIT)).toHaveCount(0);

        const sealed = await page.request.post(
          `/api/test/whiteboard/${whiteboardSessionId}/seal-and-enqueue-notes`,
          { headers: { Authorization: `Bearer ${TEST_SECRET}` } }
        );
        expect(sealed.ok(), await sealed.text()).toBeTruthy();

        await expect
          .poll(
            async () => {
              const note = await prisma.tutorNote.findFirst({
                where: { sessionId: whiteboardSessionId! },
                select: { status: true },
              });
              return note?.status ?? null;
            },
            { timeout: 30_000 }
          )
          .toBe("done");

        const futureStart = new Date(Date.now() + 2 * 60 * 60 * 1000);
        const extra = await prisma.scheduledSession.create({
          data: {
            adminUserId,
            studentId,
            date: futureStart,
            startTime: "15:00",
            endTime: "16:00",
            startAt: futureStart,
            endAt: new Date(futureStart.getTime() + 60 * 60 * 1000),
            plannedDurationMinutes: 60,
            subject: "Cap open room",
          },
        });
        await page.goto(`/admin/students/${studentId}`, { waitUntil: "domcontentloaded" });
        await page.getByTestId(`open-scheduled-room-${extra.id}`).click();
        await expect(page.getByTestId(`open-scheduled-room-error-${extra.id}`)).toHaveText(PILOT_LIMIT);
        expect(await prisma.whiteboardSession.count({ where: { studentId } })).toBe(1);

        // Upcoming appointments offer Open room. Move them into the past so
        // Start session is the control that creates a new whiteboard session.
        const past = new Date(Date.now() - 2 * 60 * 60 * 1000);
        await prisma.scheduledSession.updateMany({
          where: { studentId },
          data: { startAt: new Date(past.getTime() - 60 * 60 * 1000), endAt: past },
        });

        await page.goto(`/admin/students/${studentId}`, { waitUntil: "domcontentloaded" });
        await page.getByTestId("start-whiteboard-session-btn").click();
        await expect(page.getByText(PILOT_LIMIT)).toBeVisible();
        expect(await prisma.whiteboardSession.count({ where: { studentId } })).toBe(1);
      } finally {
        await tutorContext.close();
      }
    } finally {
      await prisma.costEvent.deleteMany({
        where: {
          adminUserId,
          metadata: { path: ["pilotCapTest"], equals: true },
        },
      });
      await prisma.$disconnect();
    }
  });

  test("an over-cap tutor clicking Regenerate on an ended session sees the limit message", async ({
    browser,
  }) => {
    test.setTimeout(180_000);
    const adminUserId = await seedTestAdmin();
    const accountHolderId = await seedParentAccountHolder();
    const suffix = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
    const prisma = new PrismaClient();
    let studentId = "";
    try {
      await prisma.costEvent.deleteMany({
        where: {
          adminUserId,
          metadata: { path: ["pilotCapTest"], equals: true },
        },
      });
      const profile = await prisma.learnerProfile.create({
        data: {
          accountHolderId,
          displayName: `Cap regen ${suffix}`,
          accessMode: "child_pin_required",
          isSelfLearner: false,
        },
      });
      const student = await prisma.student.create({
        data: {
          name: `Cap regen ${suffix}`,
          adminUserId,
          learnerProfileId: profile.id,
        },
      });
      studentId = student.id;
      await prisma.learnerCredential.create({
        data: {
          learnerProfileId: profile.id,
          accountHolderId,
          username: `capr${suffix}`.toLowerCase(),
          secretHash: await bcrypt.hash("CapPin!456", 10),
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

      const tutorContext = await browser.newContext({
        storageState: authStatePath("tutor.json"),
        viewport: { width: 1280, height: 900 },
      });
      try {
        const page = await tutorContext.newPage();
        page.on("dialog", (dialog) => {
          void dialog.accept();
        });
        await page.goto(`/admin/students/${studentId}`, { waitUntil: "domcontentloaded" });
        const startBtn = page.getByTestId("start-whiteboard-session-btn");
        await expect(startBtn).toBeVisible();
        await startBtn.click();
        await page.waitForURL((url) => /\/whiteboard\/[^/]+\/workspace$/.test(url.pathname), {
          timeout: 45_000,
          waitUntil: "commit",
        });
        const whiteboardSessionId = page.url().match(/\/whiteboard\/([^/]+)\/workspace/)?.[1];
        expect(whiteboardSessionId).toBeTruthy();

        await prisma.whiteboardSession.update({
          where: { id: whiteboardSessionId! },
          data: { sessionPhase: "ACTIVE" },
        });

        const sealed = await page.request.post(
          `/api/test/whiteboard/${whiteboardSessionId}/seal-and-enqueue-notes`,
          { headers: { Authorization: `Bearer ${TEST_SECRET}` } }
        );
        expect(sealed.ok(), await sealed.text()).toBeTruthy();

        await expect
          .poll(
            async () => {
              const note = await prisma.tutorNote.findFirst({
                where: { sessionId: whiteboardSessionId! },
                select: { status: true },
              });
              return note?.status ?? null;
            },
            { timeout: 30_000 }
          )
          .toBe("done");

        await prisma.costEvent.create({
          data: {
            kind: "WHISPER_TRANSCRIPTION",
            model: "whisper-1",
            estimatedCostUsd: "10.000000",
            adminUserId,
            whiteboardSessionId,
            metadata: { pilotCapTest: true },
          },
        });

        await page.goto(
          `/admin/students/${studentId}/whiteboard/${whiteboardSessionId}/workspace`,
          { waitUntil: "domcontentloaded" }
        );
        await expect(page.getByTestId("wb-session-review-mode")).toBeVisible({
          timeout: 90_000,
        });
        await expect(page.getByText("Loading session notes...")).toHaveCount(0, {
          timeout: 90_000,
        });
        await expect(page.getByTestId("tutor-notes-section")).toBeVisible({ timeout: 90_000 });
        await expect(page.getByTestId("wb-regenerate-notes")).toBeVisible({ timeout: 90_000 });
        await page.getByTestId("wb-regenerate-notes").click();
        await expect(page.getByTestId("wb-regenerate-notes-error")).toHaveText(PILOT_LIMIT);
        const note = await prisma.tutorNote.findFirst({
          where: { sessionId: whiteboardSessionId! },
          select: { status: true },
        });
        expect(note?.status).toBe("done");
      } finally {
        await tutorContext.close();
      }
    } finally {
      await prisma.costEvent.deleteMany({
        where: {
          adminUserId,
          metadata: { path: ["pilotCapTest"], equals: true },
        },
      });
      await prisma.$disconnect();
    }
  });
});
