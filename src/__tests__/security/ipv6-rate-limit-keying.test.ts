/**
 * Middleware IP buckets and the learner IP bucket must key IPv6 on the
 * same /64 helper used by outbound mail.
 */

import fs from "node:fs";
import path from "node:path";

describe("IPv6 /64 rate-limit keying", () => {
  it("middleware keys the client IP with rateLimitClientIpKey and has no local getClientIp wrapper", () => {
    const text = fs.readFileSync(path.join(process.cwd(), "src/middleware.ts"), "utf8");
    expect(text).toContain("rateLimitClientIpKey");
    expect(text).not.toMatch(/function getClientIp\s*\(/);
  });

  it("learner PIN IP bucket keys with rateLimitClientIpKey", () => {
    const text = fs.readFileSync(
      path.join(process.cwd(), "src/lib/learner-pin-rate-limit.ts"),
      "utf8"
    );
    expect(text).toContain("rateLimitClientIpKey");
    expect(text).toMatch(/learner_ip:\$\{rateLimitClientIpKey\(/);
  });
});
