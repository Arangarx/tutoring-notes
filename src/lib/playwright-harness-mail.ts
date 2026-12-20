import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { normalizeEmail } from "@/lib/normalize-email";
import { isPlaywrightHarnessActive } from "@/lib/playwright-harness";

export type HarnessMailKind =
  | "tutor-verify"
  | "org-invite"
  | "account-holder"
  | "existing-account";

function harnessMailFile(kind: HarnessMailKind, email: string): string {
  const key = createHash("sha256").update(normalizeEmail(email)).digest("hex").slice(0, 32);
  return path.join(tmpdir(), "tutoring-notes-harness-mail", kind, `${key}.txt`);
}

/** Local Playwright only. The file holds the link that platform mail would have sent. */
function harnessMailLines(kind: HarnessMailKind, email: string): string[] {
  try {
    return readFileSync(harnessMailFile(kind, email), "utf8")
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
  } catch {
    return [];
  }
}

export function writeHarnessMailUrl(kind: HarnessMailKind, email: string, url: string): void {
  if (!isPlaywrightHarnessActive()) return;
  const file = harnessMailFile(kind, email);
  mkdirSync(path.dirname(file), { recursive: true });
  const lines = harnessMailLines(kind, email);
  lines.push(url);
  writeFileSync(file, lines.join("\n"), "utf8");
}

export function readHarnessMailUrl(kind: HarnessMailKind, email: string): string | null {
  const lines = harnessMailLines(kind, email);
  return lines.length > 0 ? lines[lines.length - 1] : null;
}

export function countHarnessMailUrls(kind: HarnessMailKind, email: string): number {
  return harnessMailLines(kind, email).length;
}
