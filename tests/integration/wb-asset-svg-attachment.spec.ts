/**
 * SVG assets downloaded through the board proxy are attachments.
 * A script in the SVG must not run on our origin when the URL is opened.
 */
import { expect, test } from "@playwright/test";

import { seedHarnessBlobs } from "../helpers/consent-harness";
import { seedStartFixture } from "../helpers/consent-start-fixture";
import { currentHarnessOrigin } from "../helpers/consent-board-fixture";
import { TAG } from "../test-tags";

const SVG = `<svg xmlns="http://www.w3.org/2000/svg"><script>window.__svgXss=1</script></svg>`;

test.describe("whiteboard SVG asset attachment", { tag: [TAG.WB_ASSETS] }, () => {
  test("an SVG under the session prefix downloads and does not run its script", async ({
    page,
    request,
    baseURL,
  }) => {
    const fixture = await seedStartFixture({
      record: {
        allowLiveSession: true,
        allowAudioRecording: true,
        allowWhiteboardRecording: true,
        allowNoteSending: true,
      },
      snapshot: true,
    });
    try {
      const key = `whiteboard-sessions/${fixture.studentId}/${fixture.whiteboardSessionId}/xss.svg`;
      await seedHarnessBlobs(request, [{ key, text: SVG, contentType: "image/svg+xml" }]);
      const blobUrl = `${currentHarnessOrigin()}/api/test/blob/object/${key.split("/").map(encodeURIComponent).join("/")}`;
      const assetPath = `/api/whiteboard/${fixture.whiteboardSessionId}/tutor-asset?u=${encodeURIComponent(blobUrl)}`;

      const res = await request.get(assetPath);
      expect(res.status()).toBe(200);
      const disposition = res.headers()["content-disposition"] ?? "";
      expect(disposition.startsWith("attachment")).toBe(true);
      expect(res.headers()["x-content-type-options"]).toBe("nosniff");

      const downloadPromise = page.waitForEvent("download", { timeout: 15_000 });
      await page.goto(new URL(assetPath, baseURL).toString()).catch((err: unknown) => {
        const message = err instanceof Error ? err.message : String(err);
        if (!message.includes("Download is starting")) throw err;
      });
      const download = await downloadPromise;
      expect(download.suggestedFilename().length).toBeGreaterThan(0);
      const ran = await page.evaluate(() => (window as unknown as { __svgXss?: number }).__svgXss).catch(() => undefined);
      expect(ran).toBeUndefined();
    } finally {
      await fixture.cleanup();
    }
  });
});
