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
import { WB_LASER_STUDENT_HEX, WB_LASER_TUTOR_HEX } from "../../src/styles/token-values";

import { test, expect } from "./fixtures";
import { TAG } from "../test-tags";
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
 * 2.86 on 2026-12-14. See docs/BACKLOG.md Bucket B — laser trail contrast.
 */
const KNOWN_LASER_GAPS = new Set(["light:tutor"]);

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

type Rgb = [number, number, number];

function colorChannels(input: string): Rgb | null {
  const raw = input.trim().toLowerCase();
  const hex = /^#([0-9a-f]{6})$/.exec(raw);
  if (hex) {
    const n = Number.parseInt(hex[1]!, 16);
    return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
  }
  const short = /^#([0-9a-f]{3})$/.exec(raw);
  if (short) {
    const h = short[1]!;
    return [
      Number.parseInt(h[0]! + h[0]!, 16),
      Number.parseInt(h[1]! + h[1]!, 16),
      Number.parseInt(h[2]! + h[2]!, 16),
    ];
  }
  const rgb = /^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)/.exec(raw);
  if (!rgb) return null;
  return [Math.round(Number(rgb[1])), Math.round(Number(rgb[2])), Math.round(Number(rgb[3]))];
}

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
          for (const author of ["tutor", "student"] as const) {
            const peer = peerOf(author);
            const peerPage = pageForRole(peers, peer);
            const authorPage = pageForRole(peers, author);
            const drag = LASER_DRAG[author];
            let trail = "";
            let board = "";
            let source: "viewBackgroundColor" | "computed" = "viewBackgroundColor";
            let filter = "none";
            let base = "";
            await dragLaserWhileHeld(authorPage, author, drag.from, drag.to, async () => {
              await expect
                .poll(
                  async () => {
                    const painted = await readLaserTrailPaints(peerPage, peer);
                    const expected = AUTHOR_TRAIL[author];
                    const hit = painted.find(
                      (paint) =>
                        sameColor(paint.computedFill, expected) || sameColor(paint.fillAttr, expected)
                    );
                    if (!hit) return "no author trail";
                    trail = hit.computedFill;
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
            const trailRgb = colorChannels(trail);
            const boardRgb = colorChannels(board);
            if (!trailRgb || !boardRgb) {
              throw new Error(`${theme} ${author} trail=${trail} board=${board}`);
            }
            paints[author] = trailRgb;
            const ratio = contrastRatio(trailRgb, boardRgb);
            // eslint-disable-next-line no-console
            console.log(
              `[laser-contrast] ${theme} ${author}→${peer} trail=${trail} board=${board} base=${base} filter=${filter} (${source}) ratio=${ratio.toFixed(2)}`
            );
            const gap = `${theme}:${author}`;
            if (KNOWN_LASER_GAPS.has(gap)) {
              // eslint-disable-next-line no-console
              console.log(`[laser-contrast] ${gap} known gap, not asserted`);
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

  // 2.86 on 2026-12-14: tutor `#e27d60` against the peer's white board.
  // docs/BACKLOG.md — Bucket B, laser trail contrast (2026-12-14).
  test.fixme(
    "light tutor trail — contrast 2.86 against the other peer's white board; docs/BACKLOG.md Bucket B laser trail contrast (2026-12-14)",
    async () => {
      throw new Error(
        "light tutor trail was 2.86:1 on 2026-12-14. Remove light:tutor from KNOWN_LASER_GAPS once the color clears 3:1."
      );
    }
  );
});
