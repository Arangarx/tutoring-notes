import { expect, test } from "@playwright/test";

import {
  LEGACY_PRODUCTION_HOST,
  PRODUCTION_CANONICAL_HOST,
} from "../../src/lib/seo/canonical-host";
import { installPeerConnectionCapture } from "../helpers/peer-connection-stats";
import { TAG } from "../test-tags";
import { assertPreviewSpeechFixture } from "./speech-fixture";
import {
  PREVIEW_BASE_URL,
  assertGuardedContextsHadNoProductionContact,
  assertNoProductionContact,
  createPreviewContext,
  isProductionHost,
} from "./preview-browser";

test.describe("preview relay init", { tag: [TAG.PREVIEW] }, () => {
  test.afterEach(() => {
    assertGuardedContextsHadNoProductionContact();
  });

  test("production host guard blocks canonical, www, and the legacy vercel host", () => {
    expect(isProductionHost(PRODUCTION_CANONICAL_HOST)).toBe(true);
    expect(isProductionHost(`www.${PRODUCTION_CANONICAL_HOST}`)).toBe(true);
    expect(isProductionHost(`WWW.${PRODUCTION_CANONICAL_HOST}:443`)).toBe(true);
    expect(isProductionHost(LEGACY_PRODUCTION_HOST)).toBe(true);
    expect(isProductionHost(`${PRODUCTION_CANONICAL_HOST}.`)).toBe(true);
    expect(isProductionHost(`preview.${PRODUCTION_CANONICAL_HOST}`)).toBe(false);
    expect(isProductionHost(`assets.${PRODUCTION_CANONICAL_HOST}`)).toBe(false);
    expect(isProductionHost(`${PRODUCTION_CANONICAL_HOST}.evil.example`)).toBe(false);
    expect(isProductionHost(new URL(PREVIEW_BASE_URL).hostname)).toBe(false);
    expect(isProductionHost("localhost")).toBe(false);
  });

  test("speech fixture matches the wav script", () => {
    assertPreviewSpeechFixture();
  });

  test("init script forces iceTransportPolicy relay and keeps the caller config", async ({
    browser,
  }) => {
    const context = await createPreviewContext(browser);
    try {
      await installPeerConnectionCapture(context, { relayOnly: true });
      const page = await context.newPage();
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
    } finally {
      assertNoProductionContact(context);
      await context.close();
    }
  });
});

test.describe("preview production fetch is blocked in the browser", { tag: [TAG.PREVIEW] }, () => {
  test("fetch of the production origin never leaves the client and is named by the guard", async ({
    browser,
  }) => {
    const context = await createPreviewContext(browser);
    const page = await context.newPage();
    await page.goto("about:blank");
    const outcome = await page.evaluate(async (url) => {
      try {
        await fetch(url);
        return "opened";
      } catch {
        return "blocked";
      }
    }, `https://${PRODUCTION_CANONICAL_HOST}/`);
    expect(outcome).toBe("blocked");
    await context.close();
    expect(() => assertGuardedContextsHadNoProductionContact()).toThrow(PRODUCTION_CANONICAL_HOST);
  });
});
