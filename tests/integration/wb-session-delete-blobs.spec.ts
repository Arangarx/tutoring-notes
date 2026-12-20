/**
 * Session delete from the notes dialog removes the blobs the recording wrote.
 *
 * Oracle: the harness store listing (`/api/test/blob/state`) is empty after
 * the tutor confirms delete, and the replay events route is 404. The listing
 * is the store, not the action's return value.
 *
 * The tutor note is marked done after End so the dialog (shown only once notes
 * are done) is reachable without waiting on the notes model. The blobs come
 * from the real record-and-end path.
 */

import { PrismaClient } from "@prisma/client";
import { test, expect } from "./fixtures";
import { listHarnessBlobs, resetBlobHarness } from "../helpers/consent-harness";
import { seedWbLiveSyncSession } from "./whiteboard-live-sync.helpers";
import { TAG } from "../test-tags";
import { blobIntegrationEnabled, blobIntegrationSkipMessage } from "../helpers/blob-gate";

const { assertLocalDatabaseUrlForHarness } = require("../../scripts/wb-regression-local-db.cjs");

test.describe("session delete removes recording blobs", { tag: [TAG.WB_RECORDING] }, () => {
  test("record, end, delete from the notes dialog, store is empty and replay is 404", async ({
    page,
    request,
  }) => {
    test.setTimeout(240_000);
    test.skip(!blobIntegrationEnabled(), blobIntegrationSkipMessage());

    await resetBlobHarness(request);
    const { studentId, whiteboardSessionId } = await seedWbLiveSyncSession();

    await page.goto(
      `/admin/students/${studentId}/whiteboard/${whiteboardSessionId}/workspace`,
      { waitUntil: "domcontentloaded" }
    );
    await expect(page.getByTestId("tutor-whiteboard-canvas-mount")).toBeVisible({
      timeout: 90_000,
    });
    await page.waitForTimeout(2_000);

    const canvas = page.locator('[data-testid="tutor-whiteboard-canvas-mount"] canvas').first();
    await canvas.waitFor({ state: "visible", timeout: 60_000 });
    await page.keyboard.press("r");
    const box = await canvas.boundingBox();
    if (!box) throw new Error("Excalidraw canvas has no bounding box");
    await page.mouse.move(box.x + 80, box.y + 80);
    await page.mouse.down();
    await page.mouse.move(box.x + 180, box.y + 160);
    await page.mouse.up();
    await page.waitForTimeout(4_000);

    await page.getByTestId("wb-end-session").click();
    const confirmEnd = page.getByTestId("wb-end-session-confirm-yes");
    if (await confirmEnd.isVisible({ timeout: 5_000 }).catch(() => false)) {
      await confirmEnd.click();
    }
    await expect(page.getByTestId("wb-session-review-mode")).toBeVisible({ timeout: 120_000 });

    await expect
      .poll(async () => (await listHarnessBlobs(request)).length, { timeout: 60_000 })
      .toBeGreaterThan(0);

    assertLocalDatabaseUrlForHarness();
    const prisma = new PrismaClient();
    try {
      await prisma.tutorNote.upsert({
        where: { sessionId: whiteboardSessionId },
        create: {
          sessionId: whiteboardSessionId,
          status: "done",
          content: JSON.stringify({
            topics: "Recorded line",
            assessment: "",
            nextSteps: "",
            links: "",
          }),
          generatedAt: new Date(),
        },
        update: { status: "done", generatedAt: new Date() },
      });
    } finally {
      await prisma.$disconnect();
    }

    await page.reload({ waitUntil: "domcontentloaded" });
    await expect(page.getByTestId("tutor-notes-section")).toBeVisible({ timeout: 45_000 });
    await page.getByTestId("wb-delete-session").click();
    await page.getByTestId("wb-delete-confirm-yes").click();
    await expect(page).toHaveURL(new RegExp(`/admin/students/${studentId}(?:\\?|$)`), {
      timeout: 45_000,
    });

    expect(await listHarnessBlobs(request)).toEqual([]);
    const replay = await page.request.get(`/api/whiteboard/${whiteboardSessionId}/events`);
    expect(replay.status()).toBe(404);
  });
});
