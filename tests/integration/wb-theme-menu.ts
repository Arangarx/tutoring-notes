import { expect, type Locator, type Page } from "@playwright/test";

/**
 * Choose Light or Dark the way a person does: the Theme menu
 * (icon button, tooltip `Theme: …`, items Light / Dark / System).
 * Pages with no menu (login, signup) persist the same `mynk-theme`
 * key the menu writes, set from the marketing header, then return.
 */
export async function ensureTheme(page: Page, mode: "light" | "dark"): Promise<void> {
  const label = mode === "light" ? "Light" : "Dark";
  const toggle = await findThemeToggle(page);
  if (!toggle) {
    // Login and signup have no Theme menu. The marketing header does, and
    // it writes the same localStorage key the menu uses everywhere else.
    const back = page.url();
    await gotoRetry(page, "/");
    await clickTheme(page, mode);
    await gotoRetry(page, back);
    await expect(page.locator("html")).toHaveAttribute("data-theme", mode, { timeout: 10_000 });
    return;
  }
  if ((await toggle.getAttribute("title")) === `Theme: ${label}`) {
    await expect(page.locator("html")).toHaveAttribute("data-theme", mode, { timeout: 10_000 });
    return;
  }
  await clickTheme(page, mode, toggle);
}

export async function gotoRetry(page: Page, url: string): Promise<void> {
  let last: unknown;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      await page.goto(url, { waitUntil: "domcontentloaded" });
      return;
    } catch (err) {
      last = err;
      const message = err instanceof Error ? err.message : String(err);
      if (!message.includes("ERR_ABORTED") || attempt === 2) throw err;
    }
  }
  throw last;
}

async function findThemeToggle(page: Page): Promise<Locator | null> {
  const overlay = page.getByTestId("wb-waiting-overlay");
  if ((await overlay.count()) > 0 && (await overlay.isVisible())) {
    const inOverlay = overlay.getByTestId("wb-theme-toggle");
    if ((await inOverlay.count()) > 0 && (await inOverlay.first().isVisible())) {
      return inOverlay.first();
    }
  }
  const wb = page.getByTestId("wb-theme-toggle");
  const wbCount = await wb.count();
  for (let i = 0; i < wbCount; i++) {
    if (await wb.nth(i).isVisible()) return wb.nth(i);
  }
  const buttons = page.locator('button[title^="Theme:"]');
  const count = await buttons.count();
  for (let i = 0; i < count; i++) {
    if (await buttons.nth(i).isVisible()) return buttons.nth(i);
  }
  return null;
}

async function clickTheme(
  page: Page,
  mode: "light" | "dark",
  toggle?: Locator
): Promise<void> {
  const label = mode === "light" ? "Light" : "Dark";
  const button = toggle ?? (await findThemeToggle(page));
  if (!button) throw new Error("Theme menu is not on the page");
  await expect(button).toBeVisible({ timeout: 15_000 });
  const item = page.getByRole("menuitemradio", { name: label, exact: true });
  // A click before hydration is discarded and the menu never opens.
  await button.click();
  try {
    await expect(item.first()).toBeVisible({ timeout: 2_000 });
  } catch {
    await button.click();
    await expect(item.first()).toBeVisible({ timeout: 5_000 });
  }
  const itemCount = await item.count();
  let clicked = false;
  for (let i = 0; i < itemCount; i++) {
    if (await item.nth(i).isVisible()) {
      await item.nth(i).click();
      clicked = true;
      break;
    }
  }
  if (!clicked) await item.first().click();
  await expect(page.locator("html")).toHaveAttribute("data-theme", mode, { timeout: 10_000 });
}
