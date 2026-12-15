/**
 * Tailwind utilities on links must win in both themes. A text-brand link's
 * computed color equals that theme's computed --brand. A SiteFooter link
 * stays underlined. An unlayered `a { color: inherit; text-decoration: none }`
 * beats both. The layered preflight rule does not.
 *
 * Gate: npx playwright test tests/integration/wb-link-utility-contrast.spec.ts --project=wb-regression --retries=0
 */
import { test, expect } from "@playwright/test";

import { TAG } from "../test-tags";
import { ensureTheme } from "./wb-theme-menu";

const THEMES = ["light", "dark"] as const;

test.describe("link utility color", { tag: [TAG.WB_CHROME] }, () => {
  test("text-brand matches computed --brand and the footer link stays underlined in light and dark", async ({
    browser,
  }) => {
    const context = await browser.newContext({ storageState: { cookies: [], origins: [] } });
    const page = await context.newPage();
    try {
      await page.goto("/login", { waitUntil: "domcontentloaded" });
      await expect(page.locator("#email")).toBeVisible({ timeout: 30_000 });
      const signUp = page.getByRole("link", { name: "Sign up" });
      await expect(signUp).toBeVisible();
      for (const theme of THEMES) {
        await ensureTheme(page, theme);
        await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
        await expect(signUp).toBeVisible();
        const colors = await page.evaluate(() => {
          const link = [...document.querySelectorAll("a")].find(
            (anchor) => anchor.textContent?.trim() === "Sign up",
          );
          const probe = document.createElement("span");
          probe.style.color = "var(--brand)";
          document.body.appendChild(probe);
          const brand = getComputedStyle(probe).color;
          probe.remove();
          const footerLink = document.querySelector("footer a");
          return {
            link: link ? getComputedStyle(link).color : "",
            brand,
            footerDecoration: footerLink ? getComputedStyle(footerLink).textDecorationLine : "",
          };
        });
        expect(colors.link, `${theme} Sign up computed color`).toBe(colors.brand);
        expect(colors.footerDecoration, `${theme} footer link decoration`).toContain("underline");
      }
    } finally {
      await context.close();
    }
  });
});
