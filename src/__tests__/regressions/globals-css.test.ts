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

import { readdirSync, readFileSync, statSync } from "fs";
import { dirname, join, relative, resolve } from "path";
import postcss, { type Rule } from "postcss";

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
 * Bare type selector `a` (including `a:hover` and `h1,a`). Not a longer ident
 * (`article`), a class (`.a`), an id (`#a`), or an `a` that only appears
 * inside `:not(...)`.
 */
function splitSelectorList(selector: string): string[] {
  const parts: string[] = [];
  let start = 0;
  let paren = 0;
  let bracket = 0;
  let quote: string | null = null;
  for (let i = 0; i < selector.length; i++) {
    const ch = selector[i];
    if (quote) {
      if (ch === "\\") {
        i++;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === "(") paren++;
    else if (ch === ")" && paren > 0) paren--;
    else if (ch === "[") bracket++;
    else if (ch === "]" && bracket > 0) bracket--;
    else if (ch === "," && paren === 0 && bracket === 0) {
      parts.push(selector.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(selector.slice(start));
  return parts;
}

function stripNotPseudos(selector: string): string {
  const lower = selector.toLowerCase();
  let out = "";
  let i = 0;
  while (i < selector.length) {
    if (lower.startsWith(":not(", i)) {
      i += 4;
      let depth = 0;
      for (; i < selector.length; i++) {
        if (selector[i] === "(") depth++;
        else if (selector[i] === ")") {
          depth--;
          if (depth === 0) {
            i++;
            break;
          }
        }
      }
      continue;
    }
    out += selector[i];
    i++;
  }
  return out;
}

/** Pull the argument lists of :is() and :where() out so a type selector inside them is visible. */
function unwrapGroupingPseudos(selector: string): string {
  const lower = selector.toLowerCase();
  let out = "";
  let i = 0;
  while (i < selector.length) {
    const isIs = lower.startsWith(":is(", i);
    const isWhere = lower.startsWith(":where(", i);
    if (isIs || isWhere) {
      const openAt = i + (isIs ? 4 : 7);
      let depth = 1;
      let j = openAt;
      for (; j < selector.length && depth > 0; j++) {
        if (selector[j] === "(") depth++;
        else if (selector[j] === ")") depth--;
      }
      const inner = selector.slice(openAt, Math.max(openAt, j - 1));
      out += ` ${unwrapGroupingPseudos(inner)} `;
      i = j;
      continue;
    }
    out += selector[i];
    i++;
  }
  return out;
}

function complexSelectorHasBareAnchor(selector: string): boolean {
  const stripped = unwrapGroupingPseudos(stripNotPseudos(selector)).trim();
  if (!stripped) return false;
  return /(?:^|[\s>+~|,])a(?![a-zA-Z0-9_-])/i.test(stripped);
}

function selectorListHasBareAnchor(selector: string): boolean {
  return splitSelectorList(selector).some((part) => complexSelectorHasBareAnchor(part));
}

function declarationSetsAnchorPaint(rule: Rule): boolean {
  for (const node of rule.nodes ?? []) {
    if (node.type !== "decl") continue;
    const prop = node.prop.toLowerCase();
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

function insideAtRule(rule: Rule, nameTest: (name: string) => boolean): boolean {
  let parent: { type: string; name?: string; parent?: unknown } | undefined = rule.parent;
  while (parent) {
    if (parent.type === "atrule" && parent.name && nameTest(parent.name)) return true;
    parent = parent.parent as typeof parent;
  }
  return false;
}

/**
 * Unlayered style rules whose selector list contains a bare `a` type selector
 * and that set `color` or `text-decoration*`. Rules inside `@layer` (or a
 * stylesheet imported into a layer) are omitted: layered author styles lose
 * to utilities and to unlayered component classes such as `.btn`.
 * `@keyframes` selectors are not element selectors.
 */
function findUnlayeredAnchorPaint(css: string, inheritedLayer: boolean): string[] {
  if (inheritedLayer) return [];
  const root = postcss.parse(css);
  const violations: string[] = [];
  root.walkRules((rule) => {
    if (insideAtRule(rule, (name) => name.toLowerCase() === "layer")) return;
    if (insideAtRule(rule, (name) => /keyframes$/i.test(name))) return;
    if (!selectorListHasBareAnchor(rule.selector)) return;
    if (!declarationSetsAnchorPaint(rule)) return;
    violations.push(rule.selector.replace(/\s+/g, " ").trim().slice(0, 240));
  });
  return violations;
}

function importSpecifier(params: string): string | null {
  const trimmed = params.trim();
  const urlFn = /^url\(\s*(?:"([^"]*)"|'([^']*)'|([^)"'\s]+))\s*\)/i.exec(trimmed);
  if (urlFn) {
    const spec = urlFn[1] || urlFn[2] || urlFn[3] || "";
    return spec.trim() || null;
  }
  const quoted = /^(?:"([^"]*)"|'([^']*)')/.exec(trimmed);
  if (quoted) return quoted[1] ?? quoted[2] ?? null;
  const bare = /^([^)\s"';]+)/.exec(trimmed);
  return bare?.[1] ?? null;
}

function relativeStylesheetImports(
  css: string
): { spec: string; layered: boolean }[] {
  const root = postcss.parse(css);
  const out: { spec: string; layered: boolean }[] = [];
  root.walkAtRules("import", (at) => {
    const spec = importSpecifier(at.params);
    if (!spec || !spec.startsWith(".")) return;
    out.push({ spec, layered: /\blayer\s*\(/i.test(at.params) });
  });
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
  let css: string;
  try {
    css = readFileSync(abs, "utf8");
  } catch {
    return [];
  }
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

/** Global CSS imported from src `.ts`/`.tsx`, excluding `*.module.css`. */
function cssFilesImportedFromSrc(srcRoot: string): string[] {
  const found = new Set<string>();
  const stack = [srcRoot];
  const importRe = /import\s+["']([^"']+\.css)["']/g;
  while (stack.length > 0) {
    const dir = stack.pop();
    if (!dir) continue;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === "node_modules") continue;
        stack.push(full);
        continue;
      }
      if (!entry.name.endsWith(".ts") && !entry.name.endsWith(".tsx")) continue;
      const text = readFileSync(full, "utf8");
      importRe.lastIndex = 0;
      let match: RegExpExecArray | null;
      while ((match = importRe.exec(text))) {
        const spec = match[1];
        if (!spec || spec.endsWith(".module.css")) continue;
        let abs: string | null = null;
        if (spec.startsWith("@/")) abs = join(srcRoot, spec.slice(2));
        else if (spec.startsWith(".")) abs = resolve(dirname(full), spec);
        if (!abs) continue;
        try {
          if (!statSync(abs).isFile()) continue;
        } catch {
          continue;
        }
        found.add(abs);
      }
    }
  }
  return [...found];
}

describe("globals.css — coral CTA link safety", () => {
  // Button-styled links (coral CTA, `data-slot="button"`, `.btn`) must keep
  // their button text color. Tailwind preflight already sets
  // `a { color: inherit; text-decoration: inherit }` in `@layer base`, and a
  // layered rule loses to utilities and to unlayered `.btn`. An unlayered `a`
  // rule would beat those utilities. Do not require the removed
  // `a:not([data-slot="button"])` selector.
  test("button-styled links are not repainted by an unlayered a color rule", () => {
    const srcRoot = join(__dirname, "..", "..");
    const entries = cssFilesImportedFromSrc(srcRoot);
    const normalized = entries.map((file) => file.replace(/\\/g, "/"));
    expect(normalized.some((file) => file.endsWith("src/app/globals.css"))).toBe(true);
    expect(normalized.some((file) => file.endsWith("src/components/ui/native-select.css"))).toBe(
      true
    );
    const seen = new Set<string>();
    const violations = entries.flatMap((file) =>
      collectUnlayeredAnchorPaint(file, false, seen)
    );
    expect(violations).toEqual([]);
  });

  test("btn.btn-primary alias matches coral CTA foreground token", () => {
    expect(GLOBALS).toMatch(/\.btn\.btn-primary[\s\S]*color:\s*var\(--accent-on\)/);
  });
});

describe("unlayered anchor paint fixtures", () => {
  test("flags a{color:red}", () => {
    expect(findUnlayeredAnchorPaint("a{color:red}", false)).toEqual(["a"]);
  });

  test("flags a inside an unlayered media query", () => {
    expect(findUnlayeredAnchorPaint("@media(x){a{color:red}}", false)).toEqual(["a"]);
  });

  test("allows the same rule inside @layer", () => {
    expect(findUnlayeredAnchorPaint("@layer base{@media(x){a{color:red}}}", false)).toEqual([]);
  });

  test("ignores braces inside comments and strings", () => {
    const css = "/* a{color:red} { */\n.ok{content:\"a{color:red}\";color:blue}";
    expect(findUnlayeredAnchorPaint(css, false)).toEqual([]);
  });

  test("flags a comma-joined type selector without spaces", () => {
    expect(findUnlayeredAnchorPaint("h1,a{color:red}", false)).toEqual(["h1,a"]);
  });

  test("does not treat :not(a) as an anchor type selector", () => {
    expect(findUnlayeredAnchorPaint(":not(a){color:red}", false)).toEqual([]);
  });

  test("flags an anchor wrapped in :is() or :where()", () => {
    expect(findUnlayeredAnchorPaint(":is(a){color:red}", false)).toEqual([":is(a)"]);
    expect(findUnlayeredAnchorPaint(":is(a, b){color:red}", false)).toEqual([":is(a, b)"]);
    expect(findUnlayeredAnchorPaint(":where(a){text-decoration:underline}", false)).toEqual([
      ":where(a)",
    ]);
  });

  test("does not flag :is() or :where() that name no anchor", () => {
    expect(findUnlayeredAnchorPaint(":is(.btn){color:red}", false)).toEqual([]);
    expect(findUnlayeredAnchorPaint(":where(span){color:red}", false)).toEqual([]);
  });

  test("follows unquoted and url() imports and marks layer()", () => {
    expect(relativeStylesheetImports("@import url(./a.css) layer(base);")).toEqual([
      { spec: "./a.css", layered: true },
    ]);
    expect(relativeStylesheetImports("@import ./bare.css;")).toEqual([
      { spec: "./bare.css", layered: false },
    ]);
    expect(relativeStylesheetImports('@import url("./quoted.css");')).toEqual([
      { spec: "./quoted.css", layered: false },
    ]);
    expect(relativeStylesheetImports('@import "../styles/tokens.css" layer(theme);')).toEqual([
      { spec: "../styles/tokens.css", layered: true },
    ]);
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
