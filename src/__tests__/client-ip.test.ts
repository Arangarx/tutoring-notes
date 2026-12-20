/**
 * Client IP comes from platform-set headers only. A spoofed first hop of
 * x-forwarded-for is ignored when x-vercel-forwarded-for or x-real-ip is
 * present. IPv6 rate-limit keys use the /64 prefix; IPv4 is unchanged.
 */

import {
  getClientIpFromHeaders,
  getTrustedPlatformClientIp,
  rateLimitClientIpKey,
} from "@/lib/client-ip";

describe("client IP from trusted headers", () => {
  it("ignores a spoofed x-forwarded-for when x-vercel-forwarded-for is present", () => {
    const headers = new Headers({
      "x-forwarded-for": "198.51.100.1, 203.0.113.9",
      "x-vercel-forwarded-for": "203.0.113.50",
      "x-real-ip": "203.0.113.51",
    });
    expect(getTrustedPlatformClientIp(headers)).toBe("203.0.113.50");
    expect(getClientIpFromHeaders(headers)).toBe("203.0.113.50");
  });

  it("ignores a spoofed x-forwarded-for when only x-real-ip is present", () => {
    const headers = new Headers({
      "x-forwarded-for": "198.51.100.1",
      "x-real-ip": "203.0.113.51",
    });
    expect(getTrustedPlatformClientIp(headers)).toBe("203.0.113.51");
    expect(getClientIpFromHeaders(headers)).toBe("203.0.113.51");
  });

  it("does not use the first hop of x-forwarded-for when trusted headers are absent", () => {
    const headers = new Headers({
      "x-forwarded-for": "198.51.100.1",
    });
    expect(getTrustedPlatformClientIp(headers)).toBeNull();
    expect(getClientIpFromHeaders(headers)).toBe("unknown");
  });
});

describe("rate-limit IP key", () => {
  it("leaves an IPv4 address unchanged", () => {
    expect(rateLimitClientIpKey("203.0.113.10")).toBe("203.0.113.10");
  });

  it("keys an IPv6 address on its /64 prefix", () => {
    expect(rateLimitClientIpKey("2001:db8:abcd:0012:0000:0000:0000:0001")).toBe(
      "2001:db8:abcd:12::/64"
    );
    expect(rateLimitClientIpKey("2001:db8:abcd:12:ffff:ffff:ffff:ffff")).toBe(
      "2001:db8:abcd:12::/64"
    );
  });

  it("treats IPv4-mapped IPv6 as IPv4", () => {
    expect(rateLimitClientIpKey("::ffff:203.0.113.10")).toBe("203.0.113.10");
    expect(rateLimitClientIpKey("::ffff:cb00:710a")).toBe("203.0.113.10");
  });

  it("strips an IPv6 zone ID before keying the /64 prefix", () => {
    expect(rateLimitClientIpKey("2001:db8:abcd:12::1%eth0")).toBe("2001:db8:abcd:12::/64");
    expect(rateLimitClientIpKey("2001:db8:abcd:12:ffff::2%25eth0")).toBe(
      "2001:db8:abcd:12::/64"
    );
  });
});
