/**
 * @jest-environment node
 *
 * User-mail global exhaustion must not block operator alerts. Invalid
 * emails and resends for accounts that will not be mailed do not consume
 * the global counter. One IP trips at 11 signup/resend mails; another IP
 * does not. A global trip returns the honest wait copy.
 */

const tutorSend = jest.fn(async (..._args: unknown[]) => ({ sent: true as const, tokenId: "tok" }));
jest.mock("@/lib/admin-email-verify", () => ({
  __esModule: true,
  sendTutorSignupVerifyEmail: (...args: unknown[]) => tutorSend(...args),
  resendTutorSignupVerifyEmail: jest.fn(async () => ({ attempted: true })),
}));
jest.mock("@/lib/notify-operator-new-signup", () => {
  const actual = jest.requireActual("@/lib/notify-operator-new-signup");
  return {
    __esModule: true,
    notifyOperatorsOfNewSignup: (...args: unknown[]) => actual.notifyOperatorsOfNewSignup(...args),
  };
});
jest.mock("@/lib/public-url", () => ({
  __esModule: true,
  getRequestBaseUrlSafeFromHeaders: async () => "http://localhost:3000",
  getRequestBaseUrlSafe: () => "http://localhost:3000",
  getPublicBaseUrl: () => "http://localhost:3000",
}));
jest.mock("next/navigation", () => {
  const { nextNavigationMock } = require("../helpers/next-navigation-mock");
  return nextNavigationMock({
  __esModule: true,
  redirect: (url: string) => {
    const err = new Error(`NEXT_REDIRECT ${url}`);
    throw err;
  },
  });
});

const headerMap = new Map<string, string>();
jest.mock("next/headers", () => ({
  headers: async () => ({
    get: (name: string) => headerMap.get(name.toLowerCase()) ?? null,
  }),
}));

const platformSend = jest.fn(async (..._args: unknown[]) => ({ sent: true }));
jest.mock("@/lib/email", () => ({
  __esModule: true,
  sendPlatformMail: (...args: unknown[]) => platformSend(...args),
}));
jest.mock("@/lib/operator", () => ({
  __esModule: true,
  getOperatorEmailSet: () => new Set(["ops@example.com"]),
}));

import { NextRequest } from "next/server";
import { db } from "@/lib/db";
import { signup } from "@/app/signup/actions";
import { POST as tutorResend } from "@/app/api/auth/tutor/resend-verification/route";
import { notifyOperatorsOfNewSignup } from "@/lib/notify-operator-new-signup";
import { checkOutboundMailRateLimit } from "@/lib/auth-rate-limit";
import { uniq } from "../helpers/unique-test-token";

const PASSWORD = "purple-kayak-window-marble-91";
const GLOBAL_COPY = "We can't send email right now. Try again in a little while.";

const prevGlobal = process.env.OUTBOUND_MAIL_GLOBAL_HOURLY_CAP;
const prevIp = process.env.OUTBOUND_MAIL_IP_HOURLY_CAP;

function form(email: string): FormData {
  const fd = new FormData();
  fd.set("email", email);
  fd.set("password", PASSWORD);
  fd.set("passwordConfirm", PASSWORD);
  fd.set("displayName", "Mail Cap Tutor");
  return fd;
}

async function globalCount(): Promise<number> {
  const row = await db.authThrottle.findUnique({ where: { scopeKey: "outbound-mail-global" } });
  return row?.requestCount ?? 0;
}

beforeAll(() => {
  process.env.OUTBOUND_MAIL_GLOBAL_HOURLY_CAP = "3";
  process.env.OUTBOUND_MAIL_IP_HOURLY_CAP = "10";
});

afterAll(async () => {
  if (prevGlobal === undefined) delete process.env.OUTBOUND_MAIL_GLOBAL_HOURLY_CAP;
  else process.env.OUTBOUND_MAIL_GLOBAL_HOURLY_CAP = prevGlobal;
  if (prevIp === undefined) delete process.env.OUTBOUND_MAIL_IP_HOURLY_CAP;
  else process.env.OUTBOUND_MAIL_IP_HOURLY_CAP = prevIp;
  await db.$disconnect();
});

beforeEach(async () => {
  tutorSend.mockClear();
  platformSend.mockClear();
  headerMap.clear();
  await db.authThrottle.deleteMany({
    where: {
      OR: [
        { scopeKey: "outbound-mail-global" },
        { scopeKey: "outbound-mail-operator" },
        { scopeKey: { startsWith: "outbound-mail:" } },
        { scopeKey: { startsWith: "outbound-mail-ip:" } },
      ],
    },
  });
});

describe("outbound mail self-DoS", () => {
  it("lets an operator alert through after the user-mail global counter is exhausted", async () => {
    for (let i = 0; i < 3; i++) {
      const allowed = await checkOutboundMailRateLimit("ah-signup", `${uniq("fill")}@example.com`);
      expect(allowed.allowed).toBe(true);
    }
    const blocked = await checkOutboundMailRateLimit("tutor-resend", `${uniq("blocked")}@example.com`);
    expect(blocked.allowed).toBe(false);

    await notifyOperatorsOfNewSignup({
      email: `${uniq("ops")}@example.com`,
      displayName: "New Tutor",
      method: "credentials",
    });
    expect(platformSend).toHaveBeenCalledTimes(1);
  });

  it("does not consume counters for an invalid email", async () => {
    const before = await globalCount();
    const result = await signup(null, form("not-an-email"));
    expect(result?.error).toMatch(/valid email/i);
    expect(await globalCount()).toBe(before);
    expect(tutorSend).not.toHaveBeenCalled();

    const resend = await tutorResend(
      new NextRequest("http://localhost/api/auth/tutor/resend-verification", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ email: "not-an-email" }),
      })
    );
    expect(resend.status).toBe(200);
    expect(await globalCount()).toBe(before);
  });

  it("does not consume the global counter when resend finds no account", async () => {
    const before = await globalCount();
    const res = await tutorResend(
      new NextRequest("http://localhost/api/auth/tutor/resend-verification", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ email: `${uniq("missing")}@example.com` }),
      })
    );
    expect(res.status).toBe(200);
    expect(await globalCount()).toBe(before);
  });

  it("trips the IP limit on the 11th mail from one IP and not from another IP", async () => {
    const restoreGlobal = process.env.OUTBOUND_MAIL_GLOBAL_HOURLY_CAP;
    process.env.OUTBOUND_MAIL_GLOBAL_HOURLY_CAP = "1000";
    try {
    headerMap.set("x-vercel-forwarded-for", "203.0.113.10");
    const results: Array<{ error?: string } | null | "redirect"> = [];
    for (let i = 0; i < 11; i++) {
      try {
        results.push(await signup(null, form(`${uniq(`ip-a-${i}`)}@example.com`)));
      } catch (err) {
        if (err instanceof Error && err.message.startsWith("NEXT_REDIRECT")) results.push("redirect");
        else throw err;
      }
    }
    expect(results[10]).not.toBe("redirect");
    expect(tutorSend).toHaveBeenCalledTimes(10);

    headerMap.set("x-vercel-forwarded-for", "203.0.113.20");
    tutorSend.mockClear();
    try {
      await signup(null, form(`${uniq("ip-b")}@example.com`));
    } catch (err) {
      if (!(err instanceof Error && err.message.startsWith("NEXT_REDIRECT"))) throw err;
    }
    expect(tutorSend).toHaveBeenCalledTimes(1);
    } finally {
      if (restoreGlobal === undefined) delete process.env.OUTBOUND_MAIL_GLOBAL_HOURLY_CAP;
      else process.env.OUTBOUND_MAIL_GLOBAL_HOURLY_CAP = restoreGlobal;
    }
  });

  it("returns the honest wait copy when the global counter trips", async () => {
    for (let i = 0; i < 3; i++) {
      try {
        await signup(null, form(`${uniq(`g-${i}`)}@example.com`));
      } catch (err) {
        if (!(err instanceof Error && err.message.startsWith("NEXT_REDIRECT"))) throw err;
      }
    }
    const blocked = await signup(null, form(`${uniq("g-block")}@example.com`));
    expect(blocked).toEqual({ error: GLOBAL_COPY });
  });
});
