import type { Page } from "@playwright/test";

/**
 * Wait until React has attached a fiber or props object to `selector`.
 * A click before that is a full document load instead of the client handler.
 */
export async function waitForReactHydration(page: Page, selector: string): Promise<void> {
  await page.waitForFunction((sel) => {
    const el = document.querySelector(sel);
    if (!el) return false;
    return Object.keys(el).some(
      (key) => key.startsWith("__reactFiber") || key.startsWith("__reactProps")
    );
  }, selector);
}
