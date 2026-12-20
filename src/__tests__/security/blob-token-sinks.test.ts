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

function stripComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'])\/\/.*$/gm, "$1");
}

/**
 * True when this file builds an Authorization header from the blob token,
 * including `Bearer ${...}`, `"Bearer " + token`, and `env.BLOB_READ_WRITE_TOKEN`.
 */
export function attachesBlobBearer(source: string): boolean {
  const code = stripComments(source);
  if (!/BLOB_READ_WRITE_TOKEN/.test(code)) return false;

  const bound: string[] = [];
  for (const match of code.matchAll(
    /(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:process\.env|env)\.BLOB_READ_WRITE_TOKEN\b/g
  )) {
    bound.push(match[1].replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  }
  const tokenRef = String.raw`(?:process\.env|env)\.BLOB_READ_WRITE_TOKEN`;
  const ref = bound.length > 0 ? `${tokenRef}|${bound.join("|")}` : tokenRef;
  const patterns = [
    new RegExp(String.raw`Authorization\s*[:=][^\n;]{0,240}(?:${ref})`),
    new RegExp(String.raw`Bearer\s*\$\{[^\n;]{0,160}(?:${ref})`),
    new RegExp(String.raw`["'\`]Bearer ["'\`]\s*\+\s*(?:${ref})`),
  ];
  return patterns.some((pattern) => pattern.test(code));
}

describe("blob token attachment grep-guard", () => {
  test("catches concatenated and env-qualified Authorization headers", () => {
    expect(
      attachesBlobBearer(
        'const token = process.env.BLOB_READ_WRITE_TOKEN;\nheaders.Authorization = "Bearer " + token;'
      )
    ).toBe(true);
    expect(
      attachesBlobBearer('headers.Authorization = `Bearer ${env.BLOB_READ_WRITE_TOKEN}`;')
    ).toBe(true);
    expect(
      attachesBlobBearer('const token = env.BLOB_READ_WRITE_TOKEN;\nput(path, body, { token });')
    ).toBe(false);
  });

  test("Bearer blob token is built only in blob-url-guard.ts", () => {
    const offenders = walk(SRC)
      .filter((file) => path.normalize(file) !== ALLOWED)
      .filter((file) => attachesBlobBearer(fs.readFileSync(file, "utf8")))
      .map((file) => path.relative(SRC, file).replace(/\\/g, "/"));
    expect(offenders).toEqual([]);
  });
});
