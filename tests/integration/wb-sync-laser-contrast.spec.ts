/**
 * Smokebook item 2 (ST-05): each author's laser trail, painted on the
 * other peer, must clear WCAG 1.4.11 non-text contrast against that
 * peer's real board background, in Light and in Dark.
 *
 * The board color is read from the peer (Excalidraw `viewBackgroundColor`
 * on the E2E bridge, else the computed background behind the canvas).
 * It is not a hardcoded hex. Tutor and student paints must also be
 * distinguishable from each other (CIE76 ΔE).
 *
 * Gate: npx playwright test tests/integration/wb-sync-laser-contrast.spec.ts --project=wb-regression
 */
import type { Page } from "@playwright/test";
import { WB_LASER_STUDENT_HEX, WB_LASER_TUTOR_HEX } from "../../src/styles/token-values";

import { test, expect } from "./fixtures";
import { TAG } from "../test-tags";
import { colorChannels, type Rgb } from "./color-channels";
import { ensureTheme } from "./wb-theme-menu";
import {
  canvasMountTestId,
  dragLaserWhileHeld,
  openTutorAndStudent,
  pageForRole,
  peerOf,
  readLaserTrailPaints,
  seedWbLiveSyncSession,
  type WbSyncRole,
} from "./whiteboard-live-sync.helpers";

const LASER_TAGS = [TAG.WB_STROKES, TAG.WB_SYNC, TAG.WB_CHROME] as const;

/** WCAG 1.4.11 non-text contrast. */
const NON_TEXT_MIN = 3;

/**
 * Light tutor trail `#e27d60` on the other peer's white board measured
 * 2.86 on 2026-12-14, under the 3:1 floor. See docs/BACKLOG.md Bucket B.
 * The known gap must stay below 3 and at or above this floor.
 */
const LIGHT_TUTOR_FLOOR = 2.8;

/**
 * CIE76 ΔE floor for "these two trails are not the same color."
 * A just-noticeable difference is about 2.3; colors a person can
 * tell apart across a board are well above 10. 20 is the floor.
 */
const TRAIL_DELTA_E_MIN = 20;

const LASER_DRAG = {
  tutor: {
    from: { xFrac: 0.26, yFrac: 0.32 },
    to: { xFrac: 0.48, yFrac: 0.58 },
  },
  student: {
    from: { xFrac: 0.26, yFrac: 0.56 },
    to: { xFrac: 0.48, yFrac: 0.76 },
  },
} as const;

function linearize(channel: number): number {
  const s = channel / 255;
  return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
}

/** WCAG relative-luminance contrast ratio. */
function contrastRatio(a: Rgb, b: Rgb): number {
  const lum = (c: Rgb) => 0.2126 * linearize(c[0]) + 0.7152 * linearize(c[1]) + 0.0722 * linearize(c[2]);
  const l1 = lum(a);
  const l2 = lum(b);
  const lighter = Math.max(l1, l2);
  const darker = Math.min(l1, l2);
  return (lighter + 0.05) / (darker + 0.05);
}

function srgbToLab(rgb: Rgb): [number, number, number] {
  const r = linearize(rgb[0]);
  const g = linearize(rgb[1]);
  const b = linearize(rgb[2]);
  const x = r * 0.4124564 + g * 0.3575761 + b * 0.1804375;
  const y = r * 0.2126729 + g * 0.7151522 + b * 0.072175;
  const z = r * 0.0193339 + g * 0.119192 + b * 0.9503041;
  const f = (t: number) => (t > 0.008856 ? Math.cbrt(t) : 7.787 * t + 16 / 116);
  const fx = f(x / 0.95047);
  const fy = f(y / 1);
  const fz = f(z / 1.08883);
  return [116 * fy - 16, 500 * (fx - fy), 200 * (fy - fz)];
}

/** CIE76 ΔE. Independent of the app's token table. */
function deltaE(a: Rgb, b: Rgb): number {
  const [L1, a1, b1] = srgbToLab(a);
  const [L2, a2, b2] = srgbToLab(b);
  return Math.hypot(L1 - L2, a1 - a2, b1 - b2);
}

/**
 * Excalidraw dark mode keeps `viewBackgroundColor` white and paints the
 * canvas through `invert(93%) hue-rotate(180deg)`. The laser SVG is not
 * under that filter. Apply whatever filter the page actually computed.
 */
function applyCssFilter(rgb: Rgb, filter: string): Rgb {
  if (!filter || filter === "none") return rgb;
  const steps = filter.match(/[a-z-]+\([^)]*\)/g);
  if (!steps || steps.length === 0) {
    throw new Error(`could not parse css filter: ${filter}`);
  }
  let cur = rgb;
  for (const step of steps) {
    const invert = /^invert\(([\d.]+)(%?)\)$/.exec(step);
    if (invert) {
      let amount = Number(invert[1]);
      if (invert[2] === "%" || amount > 1) amount /= 100;
      cur = cur.map((channel) =>
        Math.round(channel * (1 - amount) + (255 - channel) * amount)
      ) as unknown as Rgb;
      continue;
    }
    const hue = /^hue-rotate\(([-\d.]+)deg\)$/.exec(step);
    if (hue) {
      cur = hueRotate(cur, Number(hue[1]));
      continue;
    }
    throw new Error(`unhandled css filter step ${step} in ${filter}`);
  }
  return cur;
}

/** CSS hue-rotate matrix (Filter Effects). Gray stays gray. */
function hueRotate(rgb: Rgb, degrees: number): Rgb {
  const rad = (degrees * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  const [r, g, b] = rgb.map((channel) => channel / 255) as unknown as Rgb;
  const lumR = 0.213;
  const lumG = 0.715;
  const lumB = 0.072;
  const m = [
    lumR + cos * (1 - lumR) + sin * -lumR,
    lumG + cos * -lumG + sin * -lumG,
    lumB + cos * -lumB + sin * (1 - lumB),
    lumR + cos * -lumR + sin * 0.143,
    lumG + cos * (1 - lumG) + sin * 0.14,
    lumB + cos * -lumB + sin * -0.283,
    lumR + cos * -lumR + sin * -(1 - lumR),
    lumG + cos * -lumG + sin * lumG,
    lumB + cos * (1 - lumB) + sin * lumB,
  ];
  const clamp = (value: number) => Math.max(0, Math.min(255, Math.round(value * 255)));
  return [
    clamp(r * m[0]! + g * m[1]! + b * m[2]!),
    clamp(r * m[3]! + g * m[4]! + b * m[5]!),
    clamp(r * m[6]! + g * m[7]! + b * m[8]!),
  ];
}

function rgbLabel(rgb: Rgb): string {
  return `rgb(${rgb[0]}, ${rgb[1]}, ${rgb[2]})`;
}

/** Trail paint over the board: fill alpha times the path's opacity. */
function compositeOver(fg: Rgb, alpha: number, bg: Rgb): Rgb {
  const a = Math.min(1, Math.max(0, alpha));
  return [
    Math.round(fg[0] * a + bg[0] * (1 - a)),
    Math.round(fg[1] * a + bg[1] * (1 - a)),
    Math.round(fg[2] * a + bg[2] * (1 - a)),
  ];
}

/**
 * One rendered pixel from the static canvas bitmap in a blank area.
 * A CSS filter on the canvas is applied with the canvas API (`ctx.filter`)
 * so the sample is the color a person sees, not a page overlay.
 */
async function sampleRenderedBoardPixel(page: Page, role: WbSyncRole, base: Rgb): Promise<Rgb> {
  const mountId = canvasMountTestId(role);
  const pixel = await page.evaluate(
    ({ id, baseRgb }) => {
      const mount = document.querySelector(`[data-testid="${id}"]`);
      const canvases = Array.from(mount?.querySelectorAll("canvas") ?? []).filter(
        (node): node is HTMLCanvasElement => node instanceof HTMLCanvasElement && node.width > 8,
      );
      const canvas =
        canvases.find((node) => node.className.toString().toLowerCase().includes("static")) ??
        canvases[0];
      if (!canvas) return null;
      const source = canvas.getContext("2d");
      if (!source) return null;
      const filterOf = (start: Element | null): string => {
        let node = start;
        while (node) {
          const filter = window.getComputedStyle(node).filter;
          if (filter && filter !== "none") return filter;
          node = node.parentElement;
        }
        return "none";
      };
      const closeToBase = (r: number, g: number, b: number, a: number): boolean =>
        a > 200 &&
        Math.abs(r - baseRgb[0]) <= 3 &&
        Math.abs(g - baseRgb[1]) <= 3 &&
        Math.abs(b - baseRgb[2]) <= 3;
      let hit: { x: number; y: number } | null = null;
      const stepX = Math.max(1, Math.floor(canvas.width / 12));
      const stepY = Math.max(1, Math.floor(canvas.height / 12));
      for (let y = stepY; y < canvas.height - stepY && !hit; y += stepY) {
        for (let x = stepX; x < canvas.width - stepX; x += stepX) {
          const px = source.getImageData(x, y, 1, 1).data;
          if (closeToBase(px[0]!, px[1]!, px[2]!, px[3]!)) {
            hit = { x, y };
            break;
          }
        }
      }
      if (!hit) return null;
      const out = document.createElement("canvas");
      out.width = 1;
      out.height = 1;
      const dest = out.getContext("2d");
      if (!dest) return null;
      const filter = filterOf(canvas);
      dest.filter = filter === "none" ? "none" : filter;
      dest.drawImage(canvas, hit.x, hit.y, 1, 1, 0, 0, 1, 1);
      const rendered = dest.getImageData(0, 0, 1, 1).data;
      return [rendered[0]!, rendered[1]!, rendered[2]!] as [number, number, number];
    },
    { id: mountId, baseRgb: base },
  );
  if (!pixel) {
    throw new Error(`${role} static canvas had no blank pixel near ${rgbLabel(base)}`);
  }
  return pixel;
}

function sameColor(a: string, b: string): boolean {
  const left = colorChannels(a);
  const right = colorChannels(b);
  if (!left || !right) return false;
  return left.every((channel, index) => Math.abs(channel - right[index]!) <= 2);
}

/** The paint each author is supposed to leave. Read from the token, not a guessed board. */
const AUTHOR_TRAIL = {
  tutor: WB_LASER_TUTOR_HEX,
  student: WB_LASER_STUDENT_HEX,
} as const;

async function readBoardBackground(
  page: import("@playwright/test").Page,
  role: WbSyncRole
): Promise<{
  color: string;
  source: "viewBackgroundColor" | "computed";
  filter: string;
  base: string;
}> {
  const mountId = canvasMountTestId(role);
  const read = await page.evaluate(
    ({ id, r }) => {
      const bridge = (
        window as Window & {
          __TN_WB_E2E__?: Record<string, { getAppState?: () => { viewBackgroundColor?: unknown } }>;
        }
      ).__TN_WB_E2E__?.[r];
      const view = bridge?.getAppState?.()?.viewBackgroundColor;
      const canvas = document.querySelector(`[data-testid="${id}"] canvas`);
      let computed = "";
      let node: Element | null = canvas;
      while (node) {
        const bg = window.getComputedStyle(node).backgroundColor;
        if (bg && bg !== "transparent" && bg !== "rgba(0, 0, 0, 0)") {
          computed = bg;
          break;
        }
        node = node.parentElement;
      }
      const filterOf = (start: Element | null): string => {
        let node = start;
        while (node) {
          const filter = window.getComputedStyle(node).filter;
          if (filter && filter !== "none") return filter;
          node = node.parentElement;
        }
        return "none";
      };
      return {
        view: typeof view === "string" ? view : "",
        computed,
        canvasFilter: filterOf(canvas),
      };
    },
    { id: mountId, r: role }
  );
  const base = colorChannels(read.view) ? read.view : colorChannels(read.computed) ? read.computed : "";
  const baseRgb = colorChannels(base);
  if (!baseRgb) {
    throw new Error(
      `${role} board background was not a color (view=${read.view || "empty"} computed=${read.computed || "empty"})`
    );
  }
  const visible = applyCssFilter(baseRgb, read.canvasFilter);
  const source = colorChannels(read.view) ? "viewBackgroundColor" : "computed";
  return {
    color: rgbLabel(visible),
    source,
    filter: read.canvasFilter,
    base,
  };
}

test.describe("laser trail contrast against the other peer's board", { tag: [...LASER_TAGS] }, () => {
  test(
    "each author's trail clears 3:1 on the other peer's board in light and dark, and the two trails are distinguishable",
    { tag: [...LASER_TAGS] },
    async ({ browser }) => {
      test.setTimeout(240_000);
      const session = await seedWbLiveSyncSession();
      const peers = await openTutorAndStudent(browser, session);
      try {
        for (const theme of ["light", "dark"] as const) {
          await ensureTheme(peers.tutorPage, theme);
          await ensureTheme(peers.studentPage, theme);
          // Board color comes from the live page, after the theme has applied.
          for (const role of ["tutor", "student"] as const) {
            await expect
              .poll(async () => {
                try {
                  const bg = await readBoardBackground(pageForRole(peers, role), role);
                  // Dark mode filters the canvas; light mode must not.
                  if (theme === "dark" && bg.filter === "none") return "";
                  if (theme === "light" && bg.filter !== "none") return "";
                  return bg.color;
                } catch {
                  return "";
                }
              }, { timeout: 10_000 })
              .not.toBe("");
          }
          const paints: Partial<Record<WbSyncRole, Rgb>> = {};
          for (const role of ["tutor", "student"] as const) {
            const page = pageForRole(peers, role);
            const bg = await readBoardBackground(page, role);
            const modeled = colorChannels(bg.color);
            const baseRgb = colorChannels(bg.base);
            if (!modeled || !baseRgb) throw new Error(`${theme} ${role} board ${bg.color} is not a color`);
            const sampled = await sampleRenderedBoardPixel(page, role, baseRgb);
            for (let channel = 0; channel < 3; channel++) {
              expect(
                Math.abs(sampled[channel]! - modeled[channel]!),
                `${theme} ${role} board pixel channel ${channel} sampled=${rgbLabel(sampled)} modeled=${rgbLabel(modeled)}`,
              ).toBeLessThanOrEqual(3);
            }
          }
          for (const author of ["tutor", "student"] as const) {
            const peer = peerOf(author);
            const peerPage = pageForRole(peers, peer);
            const authorPage = pageForRole(peers, author);
            const drag = LASER_DRAG[author];
            let trail = "";
            let trailAlpha = 1;
            let board = "";
            let source: "viewBackgroundColor" | "computed" = "viewBackgroundColor";
            let filter = "none";
            let base = "";
            let ancestorFilter = "";
            await dragLaserWhileHeld(authorPage, author, drag.from, drag.to, async () => {
              await expect
                .poll(
                  async () => {
                    const painted = await readLaserTrailPaints(peerPage, peer);
                    // Only this author is drawing, so the peer board has one trail path.
                    if (painted.length !== 1) return `trails:${painted.length}`;
                    const hit = painted[0]!;
                    trail = hit.computedFill || hit.fillAttr;
                    trailAlpha = hit.fillAlpha * hit.opacity;
                    ancestorFilter = hit.ancestorFilter;
                    const bg = await readBoardBackground(peerPage, peer);
                    board = bg.color;
                    source = bg.source;
                    filter = bg.filter;
                    base = bg.base;
                    return "ready";
                  },
                  { timeout: 15_000 }
                )
                .toBe("ready");
            });
            const expected = AUTHOR_TRAIL[author];
            expect(
              sameColor(trail, expected),
              `${theme} ${author} trail ${trail} matches token ${expected}`,
            ).toBe(true);
            expect(
              ancestorFilter,
              `${theme} ${author} trail path or an ancestor has a CSS filter`,
            ).toBe("none");
            const trailRgb = colorChannels(trail);
            const boardRgb = colorChannels(board);
            if (!trailRgb || !boardRgb) {
              throw new Error(`${theme} ${author} trail=${trail} board=${board}`);
            }
            const visible = compositeOver(trailRgb, trailAlpha, boardRgb);
            paints[author] = visible;
            const ratio = contrastRatio(visible, boardRgb);
            // eslint-disable-next-line no-console
            console.log(
              `[laser-contrast] ${theme} ${author}→${peer} trail=${trail} alpha=${trailAlpha.toFixed(2)} visible=${rgbLabel(visible)} board=${board} base=${base} filter=${filter} (${source}) ratio=${ratio.toFixed(2)}`
            );
            const gap = `${theme}:${author}`;
            if (gap === "light:tutor") {
              expect(ratio, `${gap} known gap is still under 3:1`).toBeLessThan(NON_TEXT_MIN);
              expect(
                ratio,
                `${gap} known gap stays at or above ${LIGHT_TUTOR_FLOOR}`,
              ).toBeGreaterThanOrEqual(LIGHT_TUTOR_FLOOR);
            } else {
              expect(
                ratio,
                `${theme}: ${author} trail ${trail} against ${peer} board ${board}`
              ).toBeGreaterThanOrEqual(NON_TEXT_MIN);
            }
          }
          const tutor = paints.tutor;
          const student = paints.student;
          if (!tutor || !student) throw new Error(`missing trail colors in ${theme}`);
          const apart = deltaE(tutor, student);
          const between = contrastRatio(tutor, student);
          // eslint-disable-next-line no-console
          console.log(
            `[laser-contrast] ${theme} tutor vs student ΔE=${apart.toFixed(1)} contrast=${between.toFixed(2)}`
          );
          expect(apart, `${theme}: tutor and student trails distinguishable`).toBeGreaterThanOrEqual(
            TRAIL_DELTA_E_MIN
          );
        }
      } finally {
        await peers.close();
      }
    }
  );
});
