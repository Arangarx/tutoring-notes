/**
 * @jest-environment node
 *
 * The blob read/write token becomes an Authorization header in one file.
 * Same idea as the 2FA QR grep-guard: a new fetch site must call the guard,
 * not paste the bearer itself.
 */

import fs from "node:fs";
import path from "node:path";

const SRC = path.resolve(__dirname, "../../..", "src");
const ALLOWED = path.normalize(path.join(SRC, "lib", "blob-url-guard.ts"));

function walk(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "__tests__" || entry.name === "node_modules") continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else if (/\.(ts|tsx|mjs|js)$/.test(entry.name)) out.push(full);
  }
  return out;
}

function attachesBlobBearer(source: string): boolean {
  if (!source.includes("BLOB_READ_WRITE_TOKEN")) return false;
  return /Bearer \$\{/.test(source);
}

describe("blob token attachment grep-guard", () => {
  test("Bearer blob token is built only in blob-url-guard.ts", () => {
    const offenders = walk(SRC)
      .filter((file) => path.normalize(file) !== ALLOWED)
      .filter((file) => attachesBlobBearer(fs.readFileSync(file, "utf8")))
      .map((file) => path.relative(SRC, file).replace(/\\/g, "/"));
    expect(offenders).toEqual([]);
  });
});
