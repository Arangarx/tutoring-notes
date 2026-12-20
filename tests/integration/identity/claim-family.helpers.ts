import { expect, type Page } from "@playwright/test";

const PRIVACY_SWITCHES = [
  { key: "allowLiveSession", label: "Allow online sessions" },
  { key: "allowAudioRecording", label: "Allow session audio recording" },
  { key: "allowWhiteboardRecording", label: "Allow whiteboard recording" },
  { key: "allowNoteSending", label: "Allow session notes" },
] as const;

/** The claim setup page for this invite token. */
export function claimSetupUrl(rawToken: string): (url: URL) => boolean {
  return (url) => url.pathname === `/claim/${rawToken}/setup`;
}

/**
 * On the claim interstitial: check one choice and press Connect learner.
 * `choice` defaults to "Add a new child". `exact` is for a child whose name
 * is a prefix of another option. `until` is where that connect lands.
 */
export async function connectClaimChoice(
  page: Page,
  options: {
    until: RegExp | ((url: URL) => boolean);
    choice?: string;
    exact?: boolean;
  }
): Promise<void> {
  const choice = options.choice ?? "Add a new child";
  const radio = page.getByRole("radio", options.exact ? { name: choice, exact: true } : { name: choice });
  const connect = page.getByRole("button", { name: "Connect learner" });
  // The interstitial is in the SSR HTML. A check that lands before React
  // hydrates marks the native radio and leaves Connect disabled. After
  // hydration the radio can stay checked while selectedAction is still null,
  // and Playwright check() is then a no-op. Clear it and check again so the
  // hydrated onChange runs.
  await expect(async () => {
    if (await connect.isEnabled()) return;
    if (await radio.isChecked()) {
      await radio.evaluate((el) => {
        (el as HTMLInputElement).checked = false;
      });
    }
    await radio.check();
    await expect(connect).toBeEnabled({ timeout: 2_000 });
  }).toPass({ timeout: 20_000 });
  await connect.click();
  await page.waitForURL(options.until, { timeout: 15_000 });
}

/**
 * Signed-in family: Connect learner as a new child, turn the privacy switches
 * on, and save. The visible copy is the claim and consent pages.
 */
export async function claimNewChildAndSavePrivacy(page: Page, rawToken: string): Promise<void> {
  const interstitial = page.getByTestId("claim-interstitial");
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      await page.goto(`/claim/${rawToken}`, { waitUntil: "domcontentloaded", timeout: 45_000 });
      await interstitial.waitFor({ state: "visible", timeout: 20_000 });
      break;
    } catch (error) {
      if (attempt === 2) throw error;
    }
  }
  await connectClaimChoice(page, { until: claimSetupUrl(rawToken) });

  for (const item of PRIVACY_SWITCHES) {
    const toggle = page.getByTestId(`consent-toggle-${item.key}`);
    await expect(toggle).toBeVisible();
    await expect(page.getByText(item.label).first()).toBeVisible();
    await toggle.click();
    await expect(toggle).toBeChecked();
  }

  await page.getByRole("button", { name: "Save preferences" }).click();
  await expect(page.getByTestId("consent-saved-indicator")).toContainText("✓ Preferences saved", {
    timeout: 15_000,
  });
}
