/**
 * A/V tile status pills sit on the always-dark tile footer.
 *
 * The local "You" pill is a rendered check: computed color, the footer's
 * alpha-composited background, and a WCAG ratio. Amber, red, blue, and the
 * hidden green "Connected" state are not driven here. No existing E2E bridge
 * sets peerConnectionState without editing live A/V. Those states are a
 * token-pair check of the CSS variables in AV_TILE_PILL_PALETTE, enumerated
 * from connection-state-mapping's public inputs — not a rendered pill, and
 * not a dump of a DOM attribute.
 *
 * Gate: npx playwright test tests/integration/wb-av-tile-pill-contrast.spec.ts --project=wb-regression --retries=0
 */
import { test, expect, type Page } from "@playwright/test";

import {
  AV_TILE_PILL_PALETTE,
  getConnectionStatePill,
  SELF_STATE,
  type ConnectionStateColor,
} from "@/components/av/connection-state-mapping";
import { TAG } from "../test-tags";
import { ensureTheme } from "./wb-theme-menu";
import {
  openTutorAndStudent,
  seedWbLiveSyncSession,
} from "./whiteboard-live-sync.helpers";

const THEMES = ["light", "dark"] as const;
type Rgb = [number, number, number];

/**
 * Inputs named by connection-state-mapping's public contract.
 * Colors come from getConnectionStatePill, not from a hardcoded palette list.
 */
const MAPPING_CASES = [
  [SELF_STATE, SELF_STATE],
  ["connected", "connected"],
  ["connecting", "checking"],
  ["new", "new"],
  ["disconnected", "disconnected"],
  ["failed", "failed"],
  ["closed", "closed"],
  ["connecting", "failed"],
] as const satisfies ReadonlyArray<
  readonly [
    RTCPeerConnectionState | typeof SELF_STATE,
    RTCIceConnectionState | typeof SELF_STATE,
  ]
>;

type TokenPair = {
  state: string;
  label: string;
  color: ConnectionStateColor;
  bg: string;
  fg: string;
};

/** States the connected harness does not render. Self ("You") is excluded. */
function unreachableTokenPairs(): TokenPair[] {
  const pairs: TokenPair[] = [];
  for (const [pc, ice] of MAPPING_CASES) {
    const pill = getConnectionStatePill(pc, ice);
    if (pill.kind === "self") continue;
    const colors = AV_TILE_PILL_PALETTE[pill.color];
    pairs.push({
      state: `${pc}/${ice}`,
      label: pill.label,
      color: pill.color,
      bg: colors.bg,
      fg: colors.fg,
    });
  }
  return pairs;
}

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

type RenderedPill = { text: string; fg: Rgb; bg: Rgb };
type TokenMeasure = { state: string; fg: Rgb; bg: Rgb; defined: string };

async function measureTileContrast(
  page: Page,
  tokenPairs: TokenPair[],
  selfFg: string,
): Promise<{ rendered: RenderedPill[]; selfTokenFg: Rgb; tokens: TokenMeasure[] }> {
  return page.evaluate(
    ({ pairs, greyFg }) => {
      type Rgba = { r: number; g: number; b: number; a: number };

      function parse(input: string): Rgba | null {
        const match =
          /rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)(?:[,\s/]+([\d.]+%?))?\s*\)/i.exec(
            input,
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

      const you = [...document.querySelectorAll("[data-testid^='av-tile-state-']")].find(
        (el) => (el.textContent ?? "").replace(/\s+/g, " ").trim() === "You",
      );
      if (!(you instanceof HTMLElement)) throw new Error("connected session has no You pill");
      const footer = you.parentElement;
      if (!footer) throw new Error("You pill has no footer");

      const rendered: RenderedPill[] = [];
      for (const el of document.querySelectorAll("[data-testid^='av-tile-state-']")) {
        const fg = parse(getComputedStyle(el).color);
        const bg = effectiveBackground(el);
        if (!fg) throw new Error("could not read a rendered pill color");
        rendered.push({
          text: (el.textContent ?? "").replace(/\s+/g, " ").trim(),
          fg: channels(fg),
          bg: channels(bg),
        });
      }

      const greyProbe = document.createElement("span");
      greyProbe.style.color = greyFg;
      footer.appendChild(greyProbe);
      const selfToken = parse(getComputedStyle(greyProbe).color);
      greyProbe.remove();
      if (!selfToken) throw new Error("could not resolve the grey on-dark token");

      // Token-pair check, not a rendered-pill check. The probe only resolves
      // the mapping's CSS variables on the real footer. It is not a connection-state pill.
      const tokens: TokenMeasure[] = [];
      for (const pair of pairs) {
        const token = /var\((--[\w-]+)\)/.exec(pair.fg)?.[1] ?? "";
        const defined = token
          ? getComputedStyle(document.documentElement).getPropertyValue(token).trim()
          : "";
        const probe = document.createElement("span");
        probe.textContent = pair.state;
        probe.style.fontSize = "10px";
        probe.style.fontWeight = "600";
        probe.style.background = pair.bg;
        probe.style.color = pair.fg;
        footer.appendChild(probe);
        const fg = parse(getComputedStyle(probe).color);
        const bg = effectiveBackground(probe);
        probe.remove();
        if (!fg) throw new Error(`could not resolve ${pair.state} token pair`);
        tokens.push({ state: pair.state, fg: channels(fg), bg: channels(bg), defined });
      }

      return { rendered, selfTokenFg: channels(selfToken), tokens };
    },
    { pairs: tokenPairs, greyFg: selfFg },
  );
}

test.describe("A/V tile status pill contrast", { tag: [TAG.WB_AV, TAG.WB_CHROME] }, () => {
  test("the rendered You pill and unreached state token pairs are at least 4.5:1 in light and dark", async ({
    browser,
  }) => {
    test.setTimeout(180_000);
    const tokenPairs = unreachableTokenPairs();
    const session = await seedWbLiveSyncSession();
    const peers = await openTutorAndStudent(browser, session);
    try {
      const you = peers.tutorPage.locator("[data-testid^='av-tile-state-']", { hasText: "You" });
      await expect(you.first()).toBeVisible({ timeout: 60_000 });
      await expect(peers.tutorPage.locator("[data-av-pill-palette]")).toHaveCount(0);
      for (const theme of THEMES) {
        await ensureTheme(peers.tutorPage, theme);
        await expect(peers.tutorPage.locator("html")).toHaveAttribute("data-theme", theme);
        const measured = await measureTileContrast(
          peers.tutorPage,
          tokenPairs,
          AV_TILE_PILL_PALETTE.grey.fg,
        );
        const renderedYou = measured.rendered.find((pill) => pill.text === "You");
        expect(renderedYou, `${theme} rendered You pill`).toBeTruthy();
        const youRatio = contrastRatio(renderedYou!.fg, renderedYou!.bg);
        expect(
          youRatio,
          `${theme} rendered You ${youRatio.toFixed(2)}:1`,
        ).toBeGreaterThanOrEqual(4.5);
        expect(renderedYou!.fg, `${theme} You uses the grey on-dark color`).toEqual(
          measured.selfTokenFg,
        );
        for (const pill of measured.rendered) {
          const ratio = contrastRatio(pill.fg, pill.bg);
          expect(
            ratio,
            `${theme} rendered "${pill.text}" ${ratio.toFixed(2)}:1`,
          ).toBeGreaterThanOrEqual(4.5);
        }
        expect(measured.tokens, `${theme} token pairs`).toHaveLength(tokenPairs.length);
        for (let i = 0; i < tokenPairs.length; i += 1) {
          const spec = tokenPairs[i]!;
          const pair = measured.tokens[i]!;
          expect(pair.defined, `${theme} ${spec.state} token`).not.toBe("");
          const ratio = contrastRatio(pair.fg, pair.bg);
          // Token-pair check, not a rendered-pill check.
          expect(
            ratio,
            `${theme} token-pair ${spec.state} ${spec.label} (${spec.color}) ${ratio.toFixed(2)}:1`,
          ).toBeGreaterThanOrEqual(4.5);
        }
      }
    } finally {
      await peers.close();
    }
  });
});
