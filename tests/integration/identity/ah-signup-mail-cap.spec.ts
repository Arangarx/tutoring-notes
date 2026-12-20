/**
 * Six account-holder signups of one email produce at most the hourly mail cap.
 * The harness file stores one line per send. A throttled attempt still
 * returns the same success message.
 */

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, test } from "../fixtures";
import { TAG } from "../../test-tags";
import { normalizeEmail } from "@/lib/normalize-email";

const PASSWORD = "purple-kayak-window-marble-91";

function harnessLineCount(email: string): number {
  const key = createHash("sha256").update(normalizeEmail(email)).digest("hex").slice(0, 32);
  const file = path.join(tmpdir(), "tutoring-notes-harness-mail", "account-holder", `${key}.txt`);
  try {
    return readFileSync(file, "utf8")
      .split(/\r?\n/)
      .filter((line) => line.trim().length > 0).length;
  } catch {
    return 0;
  }
}

test.describe("account-holder signup mail cap", { tag: [TAG.SEC] }, () => {
  test("six signups of one email send at most the hourly cap", async ({ request }) => {
    const email = `ah-cap-${Date.now().toString(36)}@example.com`;
    const statuses: number[] = [];
    for (let i = 0; i < 6; i++) {
      const res = await request.post("/api/auth/account-holder/signup", {
        data: { email, password: PASSWORD, displayName: "Cap Parent" },
      });
      statuses.push(res.status());
    }
    expect(statuses.every((status) => status === 200)).toBe(true);
    expect(harnessLineCount(email)).toBe(5);
  });
});
