import { expect, type Page } from "@playwright/test";

const PRIVACY_SWITCHES = [
  { key: "allowLiveSession", label: "Allow online sessions" },
  { key: "allowAudioRecording", label: "Allow session audio recording" },
  { key: "allowWhiteboardRecording", label: "Allow whiteboard recording" },
  { key: "allowNoteSending", label: "Allow session notes" },
] as const;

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
  await page.getByRole("radio", { name: "Add a new child" }).check();
  await page.getByRole("button", { name: "Connect learner" }).click();
  await page.waitForURL((url) => url.pathname === `/claim/${rawToken}/setup`, {
    timeout: 15_000,
  });

  for (const item of PRIVACY_SWITCHES) {
    const toggle = page.getByTestId(`consent-toggle-${item.key}`);
    await expect(toggle).toBeVisible();
    await expect(page.getByText(item.label).first()).toBeVisible();
    await toggle.click();
  }

  await page.getByRole("button", { name: "Save preferences" }).click();
  await expect(page.getByTestId("consent-saved-indicator")).toContainText("✓ Preferences saved", {
    timeout: 15_000,
  });
}
