import { expect, test } from "@playwright/test";

import { installPeerConnectionCapture } from "../helpers/peer-connection-stats";
import { TAG } from "../test-tags";
import { assertPreviewSpeechFixture } from "./speech-fixture";

test.describe("preview relay init", { tag: [TAG.PREVIEW] }, () => {
  test("speech fixture matches the wav script", () => {
    assertPreviewSpeechFixture();
  });

  test("init script forces iceTransportPolicy relay and keeps the caller config", async ({
    page,
  }) => {
    await installPeerConnectionCapture(page.context(), { relayOnly: true });
    await page.goto("about:blank");
    const result = await page.evaluate(async () => {
      const iceServers: RTCIceServer[] = [{ urls: "stun:stun.example.test:19302" }];
      const pc = new RTCPeerConnection({ iceServers });
      const config = pc.getConfiguration();
      const stats = await pc.getStats();
      const isInstance = pc instanceof RTCPeerConnection;
      const policy = config.iceTransportPolicy ?? "";
      const serverUrls = (config.iceServers ?? []).map((server) => server.urls);
      pc.close();
      return {
        policy,
        serverUrls,
        isInstance,
        statsWorks: typeof stats.forEach === "function" && stats.size > 0,
      };
    });
    expect(result.policy).toBe("relay");
    expect(result.isInstance).toBe(true);
    expect(result.statsWorks).toBe(true);
    expect(JSON.stringify(result.serverUrls)).toContain("stun:stun.example.test:19302");
  });
});
