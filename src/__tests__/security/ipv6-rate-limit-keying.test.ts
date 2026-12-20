/**
 * @jest-environment node
 *
 * Middleware, the learner IP bucket, and feedback share one /64 key for IPv6.
 * Two addresses in the same /64 share a bucket; a different /64 does not.
 */

jest.mock("next-auth/jwt", () => ({
  getToken: jest.fn(async () => null),
}));

const headerMap = new Map<string, string>();
jest.mock("next/headers", () => ({
  headers: async () => ({
    get: (name: string) => headerMap.get(name.toLowerCase()) ?? null,
  }),
}));
jest.mock("next/cache", () => ({
  revalidatePath: jest.fn(),
}));
jest.mock("@/lib/db", () => {
  const actual = jest.requireActual("@/lib/db");
  return {
    ...actual,
    db: {
      ...actual.db,
      feedbackItem: {
        create: jest.fn(async () => ({ id: "fb" })),
      },
      learnerLoginThrottle: {
        findUnique: jest.fn(async () => null),
      },
    },
  };
});

import { NextRequest } from "next/server";
import { middleware } from "@/middleware";
import { checkLearnerPinCooldown } from "@/lib/learner-pin-rate-limit";
import { submitFeedback } from "@/app/feedback/actions";

let prefixSeq = 0;
function uniqueHextet(): string {
  prefixSeq += 1;
  return prefixSeq.toString(16).padStart(4, "0");
}

function loginReq(ip: string): NextRequest {
  return new NextRequest("http://localhost/api/auth/callback/credentials", {
    method: "POST",
    headers: { "x-vercel-forwarded-for": ip },
  });
}

function feedbackForm(): FormData {
  const fd = new FormData();
  fd.set("kind", "FEEDBACK");
  fd.set("message", "ipv6 bucket");
  return fd;
}

describe("IPv6 /64 rate-limit keying", () => {
  it("middleware login limiter shares one bucket for two addresses in the same /64", async () => {
    const prefix = `2001:db8:${uniqueHextet()}:1`;
    const a = `${prefix}::1`;
    const b = `${prefix}:ffff::9`;
    for (let i = 0; i < 10; i++) {
      const res = await middleware(loginReq(i % 2 === 0 ? a : b));
      expect(res.status).not.toBe(429);
    }
    const blocked = await middleware(loginReq(a));
    expect(blocked.status).toBe(429);
  });

  it("middleware login limiter keeps different /64 prefixes in separate buckets", async () => {
    const group = uniqueHextet();
    const a = `2001:db8:${group}:1::1`;
    const other = `2001:db8:${group}:2::1`;
    for (let i = 0; i < 10; i++) {
      expect((await middleware(loginReq(a))).status).not.toBe(429);
    }
    expect((await middleware(loginReq(a))).status).toBe(429);
    expect((await middleware(loginReq(other))).status).not.toBe(429);
  });

  it("learner IP bucket shares one /64 and separates a different /64", async () => {
    const group = uniqueHextet();
    const a = `2001:db8:${group}:1::1`;
    const b = `2001:db8:${group}:1:ffff::2`;
    const other = `2001:db8:${group}:2::1`;
    const cred = `ipv6-family-${group}:kid`;
    for (let i = 0; i < 30; i++) {
      const result = await checkLearnerPinCooldown(cred, i % 2 === 0 ? a : b);
      expect(result.inCooldown).toBe(false);
    }
    expect((await checkLearnerPinCooldown(cred, a)).inCooldown).toBe(true);
    expect((await checkLearnerPinCooldown(cred, other)).inCooldown).toBe(false);
  });

  it("feedback counts two addresses in the same /64 against one bucket", async () => {
    const group = uniqueHextet();
    const a = `2001:db8:${group}:1::1`;
    const b = `2001:db8:${group}:1:ffff::2`;
    const other = `2001:db8:${group}:2::1`;
    for (let i = 0; i < 5; i++) {
      headerMap.set("x-vercel-forwarded-for", i % 2 === 0 ? a : b);
      expect(await submitFeedback(null, feedbackForm())).toEqual({ ok: true });
    }
    headerMap.set("x-vercel-forwarded-for", a);
    expect(await submitFeedback(null, feedbackForm())).toEqual({
      ok: false,
      error: "Too many submissions. Try again in an hour.",
    });
    headerMap.set("x-vercel-forwarded-for", other);
    expect(await submitFeedback(null, feedbackForm())).toEqual({ ok: true });
  });
});
