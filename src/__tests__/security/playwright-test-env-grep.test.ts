/**
 * Production source must not read PLAYWRIGHT_TEST except through
 * isPlaywrightTestEnvEnabled in playwright-test-route.ts.
 * NEXT_PUBLIC_PLAYWRIGHT_TEST is a different variable and is allowed.
 */

import fs from "node:fs";
import path from "node:path";

const ROOT = path.join(process.cwd(), "src");
const ALLOWED = new Set([
  path.normalize("src/lib/playwright-test-route.ts"),
]);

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
  it("only playwright-test-route.ts reads process.env.PLAYWRIGHT_TEST", () => {
    const files: string[] = [];
    walk(ROOT, files);
    const hits: string[] = [];
    const pattern = /process\.env\.PLAYWRIGHT_TEST(?!_)/;
    for (const file of files) {
      const rel = path.relative(process.cwd(), file);
      if (ALLOWED.has(path.normalize(rel))) continue;
      const text = fs.readFileSync(file, "utf8");
      if (pattern.test(text)) hits.push(rel.replace(/\\/g, "/"));
    }
    expect(hits).toEqual([]);
  });
});
