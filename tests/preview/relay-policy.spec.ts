import { expect, test } from "@playwright/test";

import { TAG } from "../test-tags";
import { RELAY_ONLY_INIT_SCRIPT } from "./relay-only-init";

test.describe("preview relay init", { tag: [TAG.PREVIEW] }, () => {
  test("init script forces iceTransportPolicy relay", async ({ page }) => {
    await page.addInitScript({ content: RELAY_ONLY_INIT_SCRIPT });
    await page.goto("about:blank");
    const policy = await page.evaluate(() => {
      const pc = new RTCPeerConnection();
      const value = pc.getConfiguration().iceTransportPolicy ?? "";
      pc.close();
      return value;
    });
    expect(policy).toBe("relay");
  });
});
