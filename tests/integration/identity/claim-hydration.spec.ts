import { expect, test } from "@playwright/test";

import { ensureParentForClaimWizard, seedUnclaimedClaimInvite } from "./claim-wizard.helpers";
const { authStatePath } = require("../../../scripts/pw-stack.cjs");

const PARENT_STATE = authStatePath("parent.json");

test.describe("claim interstitial hydration", () => {
  test.use({ storageState: PARENT_STATE });

  test("a radio click before hydration enables Connect learner", async ({ page }) => {
    await ensureParentForClaimWizard();
    const invite = await seedUnclaimedClaimInvite();

    let releaseJs: (() => void) | undefined;
    const held = new Promise<void>((resolve) => {
      releaseJs = resolve;
    });
    await page.route("**/_next/static/**/*.js", async (route) => {
      await held;
      await route.continue();
    });

    const navigation = page.goto(`/claim/${invite.rawToken}`, { waitUntil: "commit" });
    await page.getByTestId("claim-interstitial").waitFor({ state: "visible", timeout: 20_000 });
    await page.getByRole("radio", { name: "Add a new child" }).click();
    releaseJs?.();
    await navigation;
    await page.unroute("**/_next/static/**/*.js");

    await expect(page.getByRole("button", { name: "Connect learner" })).toBeEnabled({
      timeout: 15_000,
    });
    await page.getByRole("button", { name: "Connect learner" }).click();
    await page.waitForURL((url) => url.pathname === `/claim/${invite.rawToken}/setup`, {
      timeout: 15_000,
    });
  });
});
