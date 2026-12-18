/**
 * Student delete from the student page.
 *
 * (a) An ended session's blobs leave the harness store, the tutor lands on
 *     the student list, and the consent stub remains.
 * (b) A failing blob delete shows the error and stays on the student page.
 * (c) A never-started room does not block delete.
 * (d) A running session blocks delete and the message names that session.
 */

import { PrismaClient } from "@prisma/client";
import { test, expect } from "./fixtures";
import {
  failNextBlobDeletes,
  listHarnessBlobs,
  resetBlobHarness,
  seedHarnessBlobs,
} from "../helpers/consent-harness";
import { TAG } from "../test-tags";
import { blobIntegrationEnabled, blobIntegrationSkipMessage } from "../helpers/blob-gate";
import { seedTestAdmin } from "../visual/helpers";
import { harnessBlobUrl } from "../../src/lib/blob-harness";

test.describe("student delete removes blobs and keeps the consent stub", { tag: [TAG.WB_CONSENT] }, () => {
  test.beforeEach(() => {
    test.skip(!blobIntegrationEnabled(), blobIntegrationSkipMessage());
  });

  test("deletes an ended student, leaves the list, and keeps the consent stub", async ({
    page,
    request,
    baseURL,
  }) => {
    test.setTimeout(120_000);
    await resetBlobHarness(request);
    const seeded = await seedStudentCase(baseURL ?? "", {
      phase: "ended",
      name: `Ended ${Date.now()}`,
    });
    await seedHarnessBlobs(request, [{ key: seeded.blobKey, text: "audio", contentType: "audio/webm" }]);

    await openDeleteConfirm(page, seeded.studentId);
    await page.getByRole("button", { name: "Delete", exact: true }).click();
    await expect(page).toHaveURL(/\/admin\/students$/);
    await expect(page.getByText(seeded.name, { exact: true })).toHaveCount(0);

    const left = await listHarnessBlobs(request, seeded.blobKey);
    expect(left.map((item) => item.key)).not.toContain(seeded.blobKey);

    const prisma = new PrismaClient();
    try {
      const stub = await prisma.sessionConsentSnapshot.findUnique({ where: { id: seeded.snapshotId } });
      expect(stub).not.toBeNull();
      expect(stub!.whiteboardSessionId).toBeNull();
      expect(stub!.allowAudioRecording).toBe(true);
      expect(stub!.tombstonedSessionId).toBe(seeded.sessionId);
      expect(await prisma.student.findUnique({ where: { id: seeded.studentId } })).toBeNull();
    } finally {
      await prisma.$disconnect();
    }
  });

  test("shows the error and stays on the student page when a blob delete fails", async ({
    page,
    request,
    baseURL,
  }) => {
    test.setTimeout(120_000);
    await resetBlobHarness(request);
    const seeded = await seedStudentCase(baseURL ?? "", {
      phase: "ended",
      name: `Failing ${Date.now()}`,
    });
    await seedHarnessBlobs(request, [{ key: seeded.blobKey, text: "audio", contentType: "audio/webm" }]);
    await failNextBlobDeletes(request, 1);

    await openDeleteConfirm(page, seeded.studentId);
    await page.getByRole("button", { name: "Delete", exact: true }).click();

    await expect(page.getByRole("alert")).toContainText("Could not delete every stored file");
    await expect(page).toHaveURL(new RegExp(`/admin/students/${seeded.studentId}$`));
    const left = await listHarnessBlobs(request);
    expect(left.map((item) => item.key)).toContain(seeded.blobKey);
  });

  test("deletes a student whose only room never started", async ({ page, request, baseURL }) => {
    test.setTimeout(120_000);
    await resetBlobHarness(request);
    const seeded = await seedStudentCase(baseURL ?? "", {
      phase: "pending",
      name: `Pending ${Date.now()}`,
    });

    await openDeleteConfirm(page, seeded.studentId);
    await page.getByRole("button", { name: "Delete", exact: true }).click();
    await expect(page).toHaveURL(/\/admin\/students$/);
    await expect(page.getByText(seeded.name, { exact: true })).toHaveCount(0);
  });

  test("blocks a running session and names it", async ({ page, baseURL }) => {
    test.setTimeout(120_000);
    const seeded = await seedStudentCase(baseURL ?? "", {
      phase: "active",
      name: `Running ${Date.now()}`,
    });

    await openDeleteConfirm(page, seeded.studentId);
    await page.getByRole("button", { name: "Delete", exact: true }).click();

    const alert = page.getByRole("alert");
    await expect(alert).toContainText("Mar 4, 2026");
    await expect(alert).toContainText("3:04");
    await expect(page).toHaveURL(new RegExp(`/admin/students/${seeded.studentId}$`));
  });
});

async function openDeleteConfirm(page: import("@playwright/test").Page, studentId: string): Promise<void> {
  await page.goto(`/admin/students/${studentId}`, { waitUntil: "domcontentloaded" });
  await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
  const more = page.getByRole("button", { name: "More actions" });
  const deleteStudent = page.getByRole("button", { name: "Delete student" });
  // The shell is a client component. A click before hydration focuses the
  // button and does not open the sheet. Click until the sheet's action is up.
  await expect(async () => {
    if (!(await deleteStudent.isVisible())) await more.click();
    await expect(deleteStudent).toBeVisible({ timeout: 1_000 });
  }).toPass({ timeout: 15_000 });
  await deleteStudent.click();
  await expect(page.getByRole("button", { name: "Delete", exact: true })).toBeVisible();
}

async function seedStudentCase(
  origin: string,
  args: { phase: "ended" | "pending" | "active"; name: string }
): Promise<{ studentId: string; sessionId: string; snapshotId: string; blobKey: string; name: string }> {
  const adminUserId = await seedTestAdmin();
  const prisma = new PrismaClient();
  const startedAt = new Date("2026-03-04T15:04:00.000Z");
  try {
    const student = await prisma.student.create({
      data: { name: args.name, adminUserId },
    });
    const session = await prisma.whiteboardSession.create({
      data: {
        adminUserId,
        studentId: student.id,
        consentAcknowledged: true,
        eventsBlobUrl: "https://placeholder.example/events.json",
        startedAt,
        endedAt: args.phase === "ended" ? new Date("2026-03-04T16:00:00.000Z") : null,
        sessionPhase: args.phase === "active" ? "ACTIVE" : "PENDING",
        activatedAt: args.phase === "active" ? startedAt : null,
      },
    });
    const blobKey = `sessions/${student.id}/${session.id}.webm`;
    const recordingUrl = harnessBlobUrl(origin || "http://127.0.0.1:3220", blobKey);
    if (args.phase === "ended") {
      await prisma.sessionRecording.create({
        data: {
          adminUserId,
          studentId: student.id,
          whiteboardSessionId: session.id,
          blobUrl: recordingUrl,
          mimeType: "audio/webm",
          sizeBytes: 5,
          durationSeconds: 1,
        },
      });
    }
    const snapshot = await prisma.sessionConsentSnapshot.create({
      data: {
        whiteboardSessionId: session.id,
        allowLiveSession: true,
        allowAudioRecording: true,
        allowWhiteboardRecording: true,
        allowNoteSending: true,
      },
    });
    return {
      studentId: student.id,
      sessionId: session.id,
      snapshotId: snapshot.id,
      blobKey,
      name: args.name,
    };
  } finally {
    await prisma.$disconnect();
  }
}
