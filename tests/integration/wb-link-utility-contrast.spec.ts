/**
 * Tailwind utilities on links must win in both themes. A text-brand link's
 * computed color equals that theme's computed --brand. A SiteFooter link
 * stays underlined. An unlayered `a { color: inherit; text-decoration: none }`
 * beats both. The layered preflight rule does not.
 *
 * A coral CTA (`a[data-slot="button"][data-variant="accent"]`) keeps the
 * accent button foreground. The public landing CTA is that link; the page
 * has no native accent `<button>`, so the oracle is a `<button>` given the
 * same variant classes, which must also match `--primary-foreground`.
 * `transition-colors` on the variant would otherwise report the previous
 * theme's ink for a frame, so color transitions are finished before reading.
 * Light `--accent-on` equals body text, so an inherit override shows up in
 * dark, where the CTA ink is near-navy and the body is cream.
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

  test("coral CTA link matches the accent button foreground in light and dark", async ({
    browser,
  }) => {
    const context = await browser.newContext({ storageState: { cookies: [], origins: [] } });
    const page = await context.newPage();
    try {
      await page.goto("/?view=home", { waitUntil: "domcontentloaded" });
      const cta = page.getByRole("link", { name: "Create your account", exact: true });
      await expect(cta).toBeVisible({ timeout: 30_000 });
      await expect(cta).toHaveAttribute("data-slot", "button");
      await expect(cta).toHaveAttribute("data-variant", "accent");
      for (const theme of THEMES) {
        await ensureTheme(page, theme);
        await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
        await expect(cta).toBeVisible();
        await page.evaluate(() => {
          for (const animation of document.getAnimations()) {
            try {
              animation.finish();
            } catch {
              // A transition can finish between the snapshot and finish().
            }
          }
        });
        const colors = await cta.evaluate((link) => {
          const button = document.createElement("button");
          button.className = link.className;
          button.setAttribute("data-slot", "button");
          button.setAttribute("data-variant", link.getAttribute("data-variant") ?? "accent");
          document.body.appendChild(button);
          const probe = document.createElement("span");
          probe.style.color = "var(--primary-foreground)";
          document.body.appendChild(probe);
          const linkColor = getComputedStyle(link).color;
          const buttonColor = getComputedStyle(button).color;
          const tokenColor = getComputedStyle(probe).color;
          button.remove();
          probe.remove();
          return { linkColor, buttonColor, tokenColor };
        });
        expect(colors.buttonColor, `${theme} accent button color`).not.toBe("");
        expect(colors.linkColor, `${theme} coral CTA link color`).toBe(colors.buttonColor);
        expect(colors.linkColor, `${theme} coral CTA matches button foreground token`).toBe(
          colors.tokenColor
        );
      }
    } finally {
      await context.close();
    }
  });
});
