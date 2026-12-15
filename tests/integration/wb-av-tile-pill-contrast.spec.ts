/**
 * A/V tile status pills sit on the always-dark tile footer. Every palette
 * color, including states the connected tile hides, must be ≥4.5:1 in both
 * themes. The ratio is WCAG contrast of the computed colors, not a fixed hex.
 *
 * Gate: npx playwright test tests/integration/wb-av-tile-pill-contrast.spec.ts --project=wb-regression --retries=0
 */
import { test, expect, type Page } from "@playwright/test";

import { TAG } from "../test-tags";
import { ensureTheme } from "./wb-theme-menu";
import {
  openTutorAndStudent,
  seedWbLiveSyncSession,
} from "./whiteboard-live-sync.helpers";

const THEMES = ["light", "dark"] as const;
type Rgb = [number, number, number];

function linearize(channel: number): number {
  const s = channel / 255;
  return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
}

function contrastRatio(a: Rgb, b: Rgb): number {
  const lum = (c: Rgb) =>
    0.2126 * linearize(c[0]) + 0.7152 * linearize(c[1]) + 0.0722 * linearize(c[2]);
  const lighter = Math.max(lum(a), lum(b));
  const darker = Math.min(lum(a), lum(b));
  return (lighter + 0.05) / (darker + 0.05);
}

type PillMeasure = {
  name: string;
  fg: Rgb;
  bg: Rgb;
  defined: string;
};

type LiveMeasure = {
  text: string;
  fg: Rgb;
  bg: Rgb;
};

async function measureTilePills(page: Page): Promise<{
  palette: PillMeasure[];
  live: LiveMeasure[];
}> {
  const measured = await page.evaluate(() => {
    type Rgba = { r: number; g: number; b: number; a: number };

    function parse(input: string): Rgba | null {
      const match =
        /rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)(?:[,\s/]+([\d.]+%?))?\s*\)/i.exec(
          input
        );
      if (!match) return null;
      const alphaRaw = match[4];
      let a = alphaRaw == null ? 1 : Number(alphaRaw.replace("%", ""));
      if (alphaRaw?.endsWith("%")) a /= 100;
      return { r: Number(match[1]), g: Number(match[2]), b: Number(match[3]), a };
    }

    function over(fg: Rgba, bg: Rgba): Rgba {
      const a = fg.a + bg.a * (1 - fg.a);
      if (a === 0) return { r: 0, g: 0, b: 0, a: 0 };
      return {
        r: (fg.r * fg.a + bg.r * bg.a * (1 - fg.a)) / a,
        g: (fg.g * fg.a + bg.g * bg.a * (1 - fg.a)) / a,
        b: (fg.b * fg.a + bg.b * bg.a * (1 - fg.a)) / a,
        a,
      };
    }

    function effectiveBackground(el: Element): Rgba {
      const layers: Rgba[] = [];
      let node: Element | null = el;
      while (node) {
        const bg = parse(getComputedStyle(node).backgroundColor);
        if (bg && bg.a > 0) layers.push(bg);
        if (bg && bg.a >= 0.99) break;
        node = node.parentElement;
      }
      let acc: Rgba = { r: 255, g: 255, b: 255, a: 1 };
      for (let i = layers.length - 1; i >= 0; i -= 1) acc = over(layers[i]!, acc);
      return acc;
    }

    function channels(color: Rgba): [number, number, number] {
      return [Math.round(color.r), Math.round(color.g), Math.round(color.b)];
    }

    const tile = document.querySelector("[data-av-pill-palette]");
    if (!(tile instanceof HTMLElement)) throw new Error("connected session has no A/V tile");
    const palette = JSON.parse(tile.dataset.avPillPalette ?? "{}") as Record<
      string,
      { bg: string; fg: string }
    >;
    const footer = tile.querySelector("[data-testid^='av-tile-label-']")?.parentElement;
    if (!footer) throw new Error("A/V tile has no footer");

    const painted: PillMeasure[] = [];
    for (const [name, colors] of Object.entries(palette)) {
      const token = /var\((--[\w-]+)\)/.exec(colors.fg)?.[1] ?? "";
      const defined = token
        ? getComputedStyle(document.documentElement).getPropertyValue(token).trim()
        : "";
      const probe = document.createElement("span");
      probe.textContent = name;
      probe.style.fontSize = "10px";
      probe.style.fontWeight = "600";
      probe.style.background = colors.bg;
      probe.style.color = colors.fg;
      footer.appendChild(probe);
      const fg = parse(getComputedStyle(probe).color);
      const bg = effectiveBackground(probe);
      probe.remove();
      if (!fg) throw new Error(`could not read ${name} pill color`);
      painted.push({ name, fg: channels(fg), bg: channels(bg), defined });
    }

    const live: LiveMeasure[] = [];
    for (const el of document.querySelectorAll("[data-testid^='av-tile-state-']")) {
      const fg = parse(getComputedStyle(el).color);
      const bg = effectiveBackground(el);
      if (!fg) throw new Error("could not read a live pill color");
      live.push({
        text: (el.textContent ?? "").replace(/\s+/g, " ").trim(),
        fg: channels(fg),
        bg: channels(bg),
      });
    }
    return { palette: painted, live };
  });
  return measured;
}

test.describe("A/V tile status pill contrast", { tag: [TAG.WB_AV, TAG.WB_CHROME] }, () => {
  test("every pill color on a connected tile is at least 4.5:1 in light and dark", async ({
    browser,
  }) => {
    test.setTimeout(180_000);
    const session = await seedWbLiveSyncSession();
    const peers = await openTutorAndStudent(browser, session);
    try {
      const you = peers.tutorPage.locator("[data-testid^='av-tile-state-']", { hasText: "You" });
      await expect(you.first()).toBeVisible({ timeout: 60_000 });
      for (const theme of THEMES) {
        await ensureTheme(peers.tutorPage, theme);
        await expect(peers.tutorPage.locator("html")).toHaveAttribute("data-theme", theme);
        const { palette, live } = await measureTilePills(peers.tutorPage);
        expect(palette.map((pill) => pill.name).sort()).toEqual(
          ["amber", "blue", "green", "grey", "red"]
        );
        const grey = palette.find((pill) => pill.name === "grey");
        expect(grey, "grey pill").toBeTruthy();
        for (const pill of palette) {
          expect(pill.defined, `${theme} ${pill.name} token`).not.toBe("");
          const ratio = contrastRatio(pill.fg, pill.bg);
          expect(ratio, `${theme} ${pill.name} ${ratio.toFixed(2)}:1`).toBeGreaterThanOrEqual(4.5);
        }
        expect(live.length, `${theme} live pills`).toBeGreaterThan(0);
        for (const pill of live) {
          const ratio = contrastRatio(pill.fg, pill.bg);
          expect(ratio, `${theme} live "${pill.text}" ${ratio.toFixed(2)}:1`).toBeGreaterThanOrEqual(
            4.5
          );
          if (pill.text === "You") {
            expect(pill.fg, `${theme} You uses the grey on-dark color`).toEqual(grey!.fg);
          }
        }
      }
    } finally {
      await peers.close();
    }
  });
});
