/**
 * Lightweight regression tests for src/app/globals.css + src/styles/tokens.css.
 *
 * These guard against three failure modes that have repeatedly caused
 * dark-mode UI bugs (Sarah's recording-share card was invisible / mis-sized
 * across multiple sessions):
 *
 *   1. Inline styles all over the admin UI reference CSS variables named
 *      var(--color-muted), var(--color-border), var(--color-primary),
 *      var(--color-success-*), var(--color-error). Those variables MUST be
 *      defined via tokens.css legacy aliases.
 *
 *   2. The global `input { width: 100%; padding: 10px 12px; ... }` rule
 *      also matches <input type="checkbox">. Without an override, checkboxes
 *      stretch to fill their flex container and push adjacent label text past
 *      the edge of the card.
 *
 *   3. `color-scheme` follows [data-theme] on <html> (resolved by JS)
 *      so native form controls match the active theme.
 */

import { readFileSync } from "fs";
import { dirname, join, relative, resolve } from "path";

const GLOBALS = readFileSync(
  join(__dirname, "..", "..", "app", "globals.css"),
  "utf8"
);
const TOKENS = readFileSync(
  join(__dirname, "..", "..", "styles", "tokens.css"),
  "utf8"
);
const TYPOGRAPHY = readFileSync(
  join(__dirname, "..", "..", "styles", "typography.css"),
  "utf8"
);
const CSS = `${GLOBALS}\n${TOKENS}\n${TYPOGRAPHY}`;

describe("tokens.css — legacy variable definitions", () => {
  const REQUIRED_VARS = [
    "--color-muted",
    "--color-border",
    "--color-primary",
    "--color-success",
    "--color-success-bg",
    "--color-success-border",
    "--color-error",
    "--color-warning",
    "--color-warning-bg",
    "--color-warning-border",
    "--surface-base",
    "--surface-1",
    "--meter-loud",
  ];

  test.each(REQUIRED_VARS)("defines %s", (varName) => {
    const re = new RegExp(`${varName}\\s*:`, "m");
    expect(re.test(CSS)).toBe(true);
  });
});

describe("globals.css — checkbox/radio sizing override", () => {
  test("includes input[type=\"checkbox\"] override resetting width and padding", () => {
    const checkboxBlockMatch = GLOBALS.match(
      /input\[type="checkbox"\][^{]*\{[^}]*\}/
    );
    expect(checkboxBlockMatch).not.toBeNull();
    const block = checkboxBlockMatch![0];
    expect(block).toMatch(/width\s*:\s*auto/);
    expect(block).toMatch(/padding\s*:\s*0/);
  });

  test("checkbox override applies to radio too", () => {
    expect(GLOBALS).toMatch(/input\[type="radio"\]/);
  });
});

describe("tokens.css — theme + color-scheme", () => {
  test("declares color-scheme: light on :root default", () => {
    expect(TOKENS).toMatch(/:root[\s\S]*color-scheme\s*:\s*light\b/);
  });

  test("declares color-scheme: dark on [data-theme=dark]", () => {
    expect(TOKENS).toMatch(
      /\[data-theme="dark"\][\s\S]*color-scheme\s*:\s*dark\b/
    );
  });

  test("does not use prefers-color-scheme media for dark palette (JS resolves system)", () => {
    expect(TOKENS).not.toMatch(/@media\s*\(prefers-color-scheme:\s*dark\)/);
  });

  test("supports explicit data-theme light and dark overrides", () => {
    expect(TOKENS).toMatch(/\[data-theme="light"\]/);
    expect(TOKENS).toMatch(/\[data-theme="dark"\]/);
  });

  test("declares accent-color so checkmark / radio dot is visible", () => {
    expect(TOKENS).toMatch(/accent-color\s*:/);
  });
});

describe("globals.css — imports token layer", () => {
  test("imports tokens.css", () => {
    expect(GLOBALS).toMatch(/@import\s+["'].*tokens\.css["']/);
  });

  test("imports typography.css", () => {
    expect(GLOBALS).toMatch(/@import\s+["'].*typography\.css["']/);
  });
});

describe("tokens.css — Mynka Blue dark (no legacy purple)", () => {
  test("dark blocks use Mynka Blue brand, not legacy #7c5cff", () => {
    expect(TOKENS).toMatch(/\[data-theme="dark"\][\s\S]*--brand:\s*#7ea4b1/i);
    expect(TOKENS).not.toMatch(/#7c5cff/i);
  });

  test("light accent-on is Option A dark text on coral", () => {
    expect(TOKENS).toMatch(
      /:root[\s\S]*--accent-on:\s*#15203a/i
    );
  });

  test("dark accent-on is near-navy on coral CTA", () => {
    expect(TOKENS).toMatch(
      /\[data-theme="dark"\][\s\S]*--accent-on:\s*#051a24/i
    );
  });
});

/**
 * Type selector `a` (including `a:hover`, `div > a`, `:is(a)`). Not a longer
 * ident (`article`, `textarea`), a class (`.card`), or an id (`#nav`).
 */
function selectorTargetsAnchor(selector: string): boolean {
  return /(?:^|[\s>+~|(])a(?![a-zA-Z0-9_-])/i.test(selector);
}

function declarationSetsAnchorPaint(decls: string): boolean {
  let depth = 0;
  let start = 0;
  const chunks: string[] = [];
  for (let i = 0; i < decls.length; i++) {
    const ch = decls[i];
    if (ch === "(" || ch === "[") depth++;
    else if ((ch === ")" || ch === "]") && depth > 0) depth--;
    else if (ch === ";" && depth === 0) {
      chunks.push(decls.slice(start, i));
      start = i + 1;
    }
  }
  chunks.push(decls.slice(start));
  for (const chunk of chunks) {
    const body = chunk.trim();
    if (!body) continue;
    let colon = -1;
    let parenDepth = 0;
    for (let i = 0; i < body.length; i++) {
      const ch = body[i];
      if (ch === "(" || ch === "[") parenDepth++;
      else if ((ch === ")" || ch === "]") && parenDepth > 0) parenDepth--;
      else if (ch === ":" && parenDepth === 0) {
        colon = i;
        break;
      }
    }
    if (colon < 0) continue;
    const prop = body.slice(0, colon).trim().toLowerCase();
    if (
      prop === "color" ||
      prop === "text-decoration" ||
      prop.startsWith("text-decoration-")
    ) {
      return true;
    }
  }
  return false;
}

type CssFrame = {
  kind: "layer" | "keyframes" | "at" | "rule";
  selector: string;
  check: boolean;
  decls: string;
};

/**
 * Unlayered style rules whose selector targets `a` and that set `color` or
 * `text-decoration`. Rules inside `@layer` (or a stylesheet imported into a
 * layer) are omitted: layered author styles lose to utilities and to
 * unlayered component classes such as `.btn`. `@keyframes` names are not
 * element selectors.
 */
function findUnlayeredAnchorPaint(css: string, inheritedLayer: boolean): string[] {
  const violations: string[] = [];
  const stack: CssFrame[] = [];
  let layerDepth = inheritedLayer ? 1 : 0;
  const layerFloor = layerDepth;
  let keyframesDepth = 0;
  let buf = "";
  let i = 0;

  const pushBuf = (text: string) => {
    buf += text;
    const top = stack[stack.length - 1];
    if (top?.check) top.decls += text;
  };

  while (i < css.length) {
    const c = css[i];
    const next = css[i + 1];

    if (c === "/" && next === "*") {
      const end = css.indexOf("*/", i + 2);
      i = end < 0 ? css.length : end + 2;
      pushBuf(" ");
      continue;
    }

    if (c === '"' || c === "'") {
      const quote = c;
      let j = i + 1;
      while (j < css.length) {
        if (css[j] === "\\") {
          j += 2;
          continue;
        }
        if (css[j] === quote) {
          j++;
          break;
        }
        if (css[j] === "\n") break;
        j++;
      }
      pushBuf(css.slice(i, j));
      i = j;
      continue;
    }

    if (c === "\\") {
      const literal = css.slice(i, Math.min(i + 2, css.length));
      pushBuf(literal);
      i += literal.length;
      continue;
    }

    if (c === "{") {
      const prelude = buf.trim();
      buf = "";
      const isLayer = /^@layer\b/i.test(prelude);
      const isKeyframes = /^@(-webkit-|-moz-)?keyframes\b/i.test(prelude);
      const isAt = prelude.startsWith("@");
      const kind: CssFrame["kind"] = isLayer
        ? "layer"
        : isKeyframes
          ? "keyframes"
          : isAt
            ? "at"
            : "rule";
      if (isLayer) layerDepth++;
      if (isKeyframes) keyframesDepth++;
      const targetsAnchor =
        selectorTargetsAnchor(prelude) ||
        (prelude.includes("&") &&
          stack.some(
            (frame) => frame.kind === "rule" && selectorTargetsAnchor(frame.selector)
          ));
      stack.push({
        kind,
        selector: prelude,
        check:
          kind === "rule" &&
          layerDepth === 0 &&
          keyframesDepth === 0 &&
          targetsAnchor,
        decls: "",
      });
      i++;
      continue;
    }

    if (c === "}") {
      const frame = stack.pop();
      if (frame?.check && declarationSetsAnchorPaint(frame.decls)) {
        violations.push(frame.selector.replace(/\s+/g, " ").trim().slice(0, 240));
      }
      if (frame?.kind === "layer") layerDepth = Math.max(layerFloor, layerDepth - 1);
      if (frame?.kind === "keyframes") keyframesDepth = Math.max(0, keyframesDepth - 1);
      buf = "";
      i++;
      continue;
    }

    if (c === ";") {
      buf = "";
      const top = stack[stack.length - 1];
      if (top?.check) top.decls += c;
      i++;
      continue;
    }

    pushBuf(c);
    i++;
  }

  return violations;
}

function relativeStylesheetImports(
  css: string
): { spec: string; layered: boolean }[] {
  const stripped = css.replace(/\/\*[\s\S]*?\*\//g, " ");
  const re = /@import\s+(?:url\(\s*)?["']([^"']+)["'][^;]*;/gi;
  const out: { spec: string; layered: boolean }[] = [];
  let match: RegExpExecArray | null;
  while ((match = re.exec(stripped))) {
    const spec = match[1];
    if (!spec.startsWith(".")) continue;
    out.push({ spec, layered: /\blayer\s*\(/i.test(match[0]) });
  }
  return out;
}

function collectUnlayeredAnchorPaint(
  filePath: string,
  inheritedLayer: boolean,
  seen: Set<string>
): string[] {
  const abs = resolve(filePath);
  if (seen.has(abs)) return [];
  seen.add(abs);
  const css = readFileSync(abs, "utf8");
  const repoRoot = join(__dirname, "..", "..", "..");
  const rel = relative(repoRoot, abs).replace(/\\/g, "/");
  const violations = findUnlayeredAnchorPaint(css, inheritedLayer).map(
    (selector) => `${rel}: ${selector}`
  );
  for (const imported of relativeStylesheetImports(css)) {
    violations.push(
      ...collectUnlayeredAnchorPaint(
        resolve(dirname(abs), imported.spec),
        inheritedLayer || imported.layered,
        seen
      )
    );
  }
  return violations;
}

describe("globals.css — coral CTA link safety", () => {
  // Button-styled links (coral CTA, `data-slot="button"`, `.btn`) must keep
  // their button text color. Tailwind preflight already sets
  // `a { color: inherit; text-decoration: inherit }` in `@layer base`, and a
  // layered rule loses to utilities and to unlayered `.btn`. An unlayered `a`
  // rule would beat those utilities. Do not require the removed
  // `a:not([data-slot="button"])` selector.
  test("button-styled links are not repainted by an unlayered a color rule", () => {
    const start = join(__dirname, "..", "..", "app", "globals.css");
    expect(collectUnlayeredAnchorPaint(start, false, new Set())).toEqual([]);
  });

  test("btn.btn-primary alias matches coral CTA foreground token", () => {
    expect(GLOBALS).toMatch(/\.btn\.btn-primary[\s\S]*color:\s*var\(--accent-on\)/);
  });
});

describe("typography.css — brand utility classes", () => {
  test("defines wordmark, heading, ai-prose, label-mono", () => {
    expect(TYPOGRAPHY).toMatch(/\.wordmark\b/);
    expect(TYPOGRAPHY).toMatch(/\.heading\b/);
    expect(TYPOGRAPHY).toMatch(/\.ai-prose\b/);
    expect(TYPOGRAPHY).toMatch(/\.label-mono\b/);
  });
});
