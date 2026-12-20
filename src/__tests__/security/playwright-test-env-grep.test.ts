/**
 * Production source must not read PLAYWRIGHT_TEST except through
 * isPlaywrightTestEnvEnabled in playwright-test-env.ts.
 * playwright-test-route.ts may still read PLAYWRIGHT_TEST for the route guard.
 * NEXT_PUBLIC_PLAYWRIGHT_TEST is a different variable and is allowed.
 *
 * Dot access, bracket access, and destructuring all count.
 */

import fs from "node:fs";
import path from "node:path";

const ROOT = path.join(process.cwd(), "src");
const ALLOWED = new Set([
  path.normalize("src/lib/playwright-test-env.ts"),
  path.normalize("src/lib/playwright-test-route.ts"),
]);

const PLAYWRIGHT_TEST_READS = [
  /process\.env\.PLAYWRIGHT_TEST(?!_)/,
  /process\.env\s*\[\s*['"`]PLAYWRIGHT_TEST['"`]\s*\]/,
  /\{\s*[\s\S]*?\bPLAYWRIGHT_TEST\b[\s\S]*?\}\s*=\s*process\.env\b/,
];

export function sourceReadsPlaywrightTestEnv(source: string): boolean {
  return PLAYWRIGHT_TEST_READS.some((pattern) => pattern.test(source));
}

function walk(dir: string, out: string[]): void {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "__tests__" || entry.name === "node_modules") continue;
      walk(full, out);
      continue;
    }
    if (!entry.name.endsWith(".ts") && !entry.name.endsWith(".tsx")) continue;
    if (entry.name.endsWith(".test.ts") || entry.name.endsWith(".test.tsx")) continue;
    out.push(full);
  }
}

describe("PLAYWRIGHT_TEST reads", () => {
  it("only the Playwright harness modules read process.env.PLAYWRIGHT_TEST", () => {
    const files: string[] = [];
    walk(ROOT, files);
    const hits: string[] = [];
    for (const file of files) {
      const rel = path.relative(process.cwd(), file);
      if (ALLOWED.has(path.normalize(rel))) continue;
      const text = fs.readFileSync(file, "utf8");
      if (sourceReadsPlaywrightTestEnv(text)) hits.push(rel.replace(/\\/g, "/"));
    }
    expect(hits).toEqual([]);
  });

  it.each([
    ["dot access", "if (process.env.PLAYWRIGHT_TEST === \"1\") return true;"],
    ["bracket double quotes", "const on = process.env[\"PLAYWRIGHT_TEST\"];"],
    ["bracket single quotes", "const on = process.env['PLAYWRIGHT_TEST'];"],
    ["destructure", "const { PLAYWRIGHT_TEST } = process.env;"],
    ["destructure rename", "const { PLAYWRIGHT_TEST: flag } = process.env;"],
    ["destructure multiline", "const {\n  PLAYWRIGHT_TEST,\n} = process.env;"],
  ])("catches %s", (_label, source) => {
    expect(sourceReadsPlaywrightTestEnv(source)).toBe(true);
  });

  it.each([
    ["secret suffix", "process.env.PLAYWRIGHT_TEST_SECRET"],
    ["public prefix", "process.env.NEXT_PUBLIC_PLAYWRIGHT_TEST"],
    ["bracket secret", "process.env[\"PLAYWRIGHT_TEST_SECRET\"]"],
    ["destructure public", "const { NEXT_PUBLIC_PLAYWRIGHT_TEST } = process.env;"],
  ])("ignores %s", (_label, source) => {
    expect(sourceReadsPlaywrightTestEnv(source)).toBe(false);
  });
});
