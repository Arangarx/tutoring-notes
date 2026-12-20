/**
 * S4 — Gmail's OAuth error redirect must stay on our origin.
 * The state query used to carry returnTo. The oracle is the Location
 * host parsed as a URL, not a string prefix check.
 */
import { expect, test } from "@playwright/test";

const { authStatePath } = require("../../../scripts/pw-stack.cjs");

test.describe("gmail oauth return", () => {
  test.use({ storageState: authStatePath("tutor.json") });

  test("a hostile returnTo in the Gmail callback state stays on our origin", async ({
    page,
    baseURL,
  }) => {
    const state = Buffer.from(JSON.stringify({ returnTo: "//evil.com" })).toString("base64url");
    const response = await page.request.get(
      `/api/auth/gmail/callback?error=x&state=${encodeURIComponent(state)}`,
      { maxRedirects: 0 }
    );
    const location = response.headers()["location"];
    expect(location, "callback must redirect").toBeTruthy();
    const landed = new URL(location!, baseURL);
    const ours = new URL(baseURL!);
    expect(landed.host).toBe(ours.host);
  });
});
