/**
 * @jest-environment node
 *
 * When the IP or global mail counter is already tripped, existing and
 * nonexistent addresses must get the same status and body. Peeking those
 * counters must not increment them. Untripped unknown addresses still get
 * the generic success body.
 */

const tutorSend = jest.fn(async (..._args: unknown[]) => ({ sent: true as const, tokenId: "tok" }));
jest.mock("@/lib/admin-email-verify", () => ({
  __esModule: true,
  sendTutorSignupVerifyEmail: (...args: unknown[]) => tutorSend(...args),
  resendTutorSignupVerifyEmail: jest.fn(async () => ({ attempted: true })),
}));
jest.mock("@/lib/notify-operator-new-signup", () => ({
  __esModule: true,
  notifyOperatorsOfNewSignup: jest.fn(async () => undefined),
}));
jest.mock("@/lib/public-url", () => ({
  __esModule: true,
  getRequestBaseUrlSafeFromHeaders: async () => "http://localhost:3000",
  getRequestBaseUrlSafe: () => "http://localhost:3000",
  getPublicBaseUrl: () => "http://localhost:3000",
}));
jest.mock("next/navigation", () => ({
  __esModule: true,
  redirect: (url: string) => {
    const err = new Error(`NEXT_REDIRECT ${url}`);
    throw err;
  },
}));

const headerMap = new Map<string, string>();
jest.mock("next/headers", () => ({
  headers: async () => ({
    get: (name: string) => headerMap.get(name.toLowerCase()) ?? null,
  }),
}));

const sendAccountHolderEmail = jest.fn(async (..._args: unknown[]) => ({ sent: true }));
const sendAccountHolderSignupVerifyEmail = jest.fn(async (..._args: unknown[]) => ({ sent: true }));
const resendAccountHolderSignupVerifyEmail = jest.fn(async (..._args: unknown[]) => undefined);
jest.mock("@/lib/account-holder-email", () => ({
  __esModule: true,
  sendAccountHolderEmail: (...args: unknown[]) => sendAccountHolderEmail(...args),
  sendAccountHolderSignupVerifyEmail: (...args: unknown[]) =>
    sendAccountHolderSignupVerifyEmail(...args),
  resendAccountHolderSignupVerifyEmail: (...args: unknown[]) =>
    resendAccountHolderSignupVerifyEmail(...args),
}));

import { NextRequest } from "next/server";
import { db } from "@/lib/db";
import { hashToken } from "@/lib/crypto/session-tokens";
import { POST as forgot } from "@/app/api/auth/account-holder/forgot-password/route";
import { POST as tutorResend } from "@/app/api/auth/tutor/resend-verification/route";
import { POST as ahResend } from "@/app/api/auth/account-holder/resend-verification/route";
import { signup } from "@/app/signup/actions";
import { uniq } from "../helpers/unique-test-token";

const PASSWORD = "purple-kayak-window-marble-91";
const HONEST = "We can't send email right now. Try again in a little while.";
const TRIP_IP = "203.0.113.77";

const prevGlobal = process.env.OUTBOUND_MAIL_GLOBAL_HOURLY_CAP;
const prevIp = process.env.OUTBOUND_MAIL_IP_HOURLY_CAP;

function jsonRequest(url: string, body: unknown, ip?: string): NextRequest {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (ip) headers["x-vercel-forwarded-for"] = ip;
  return new NextRequest(url, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
}

function form(email: string): FormData {
  const fd = new FormData();
  fd.set("email", email);
  fd.set("password", PASSWORD);
  fd.set("passwordConfirm", PASSWORD);
  fd.set("displayName", "Enum Tutor");
  return fd;
}

async function tripGlobal(): Promise<void> {
  await db.authThrottle.upsert({
    where: { scopeKey: "outbound-mail-global" },
    create: {
      scopeKey: "outbound-mail-global",
      kind: "outbound-mail-global",
      requestCount: 2,
      windowResetAt: new Date(Date.now() + 60 * 60 * 1000),
    },
    update: {
      requestCount: 2,
      windowResetAt: new Date(Date.now() + 60 * 60 * 1000),
    },
  });
}

async function tripIp(ip: string): Promise<void> {
  const scopeKey = `outbound-mail-ip:${hashToken(ip)}`;
  await db.authThrottle.upsert({
    where: { scopeKey },
    create: {
      scopeKey,
      kind: "outbound-mail-ip",
      requestCount: 10,
      windowResetAt: new Date(Date.now() + 60 * 60 * 1000),
    },
    update: {
      requestCount: 10,
      windowResetAt: new Date(Date.now() + 60 * 60 * 1000),
    },
  });
}

async function globalCount(): Promise<number> {
  const row = await db.authThrottle.findUnique({ where: { scopeKey: "outbound-mail-global" } });
  return row?.requestCount ?? 0;
}

async function ipCount(ip: string): Promise<number> {
  const row = await db.authThrottle.findUnique({
    where: { scopeKey: `outbound-mail-ip:${hashToken(ip)}` },
  });
  return row?.requestCount ?? 0;
}

beforeAll(() => {
  process.env.OUTBOUND_MAIL_GLOBAL_HOURLY_CAP = "2";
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
  headerMap.clear();
  headerMap.set("x-vercel-forwarded-for", TRIP_IP);
  tutorSend.mockClear();
  sendAccountHolderEmail.mockClear();
  await db.authThrottle.deleteMany({
    where: {
      OR: [
        { scopeKey: "outbound-mail-global" },
        { scopeKey: { startsWith: "outbound-mail:" } },
        { scopeKey: { startsWith: "outbound-mail-ip:" } },
      ],
    },
  });
});

describe("outbound mail enumeration oracle", () => {
  it("returns identical forgot-password status and body for existing and unknown emails when the global counter is tripped", async () => {
    const existing = `${uniq("forgot-known")}@example.com`;
    await db.accountHolder.create({
      data: { email: existing, passwordHash: "hash", emailVerifiedAt: new Date() },
    });
    await tripGlobal();
    const before = await globalCount();

    const known = await forgot(
      jsonRequest("http://localhost/api/auth/account-holder/forgot-password", { email: existing }, TRIP_IP)
    );
    const unknown = await forgot(
      jsonRequest(
        "http://localhost/api/auth/account-holder/forgot-password",
        { email: `${uniq("forgot-miss")}@example.com` },
        TRIP_IP
      )
    );

    const knownBody = await known.json();
    const unknownBody = await unknown.json();
    expect(known.status).toBe(unknown.status);
    expect(knownBody).toEqual(unknownBody);
    expect(known.status).toBe(503);
    expect(knownBody).toEqual({ ok: false, error: HONEST });
    expect(await globalCount()).toBe(before);
    await db.accountHolder.deleteMany({ where: { email: existing } });
  });

  it("returns identical tutor resend status and body for existing and unknown emails when the IP counter is tripped", async () => {
    const existing = `${uniq("tutor-resend-known")}@example.com`;
    await db.adminUser.create({
      data: { email: existing, role: "TUTOR", approvalStatus: "APPROVED", emailVerifiedAt: null },
    });
    await tripIp(TRIP_IP);
    const before = await ipCount(TRIP_IP);

    const known = await tutorResend(
      jsonRequest("http://localhost/api/auth/tutor/resend-verification", { email: existing }, TRIP_IP)
    );
    const unknown = await tutorResend(
      jsonRequest(
        "http://localhost/api/auth/tutor/resend-verification",
        { email: `${uniq("tutor-resend-miss")}@example.com` },
        TRIP_IP
      )
    );

    const knownBody = await known.json();
    const unknownBody = await unknown.json();
    expect(known.status).toBe(unknown.status);
    expect(knownBody).toEqual(unknownBody);
    expect(known.status).toBe(503);
    expect(knownBody).toEqual({ ok: false, error: HONEST });
    expect(await ipCount(TRIP_IP)).toBe(before);
    await db.adminUser.deleteMany({ where: { email: existing } });
  });

  it("returns identical account-holder resend status and body for existing and unknown emails when the global counter is tripped", async () => {
    const existing = `${uniq("ah-resend-known")}@example.com`;
    await db.accountHolder.create({
      data: { email: existing, passwordHash: "hash", emailVerifiedAt: null },
    });
    await tripGlobal();
    const before = await globalCount();

    const known = await ahResend(
      jsonRequest(
        "http://localhost/api/auth/account-holder/resend-verification",
        { email: existing },
        TRIP_IP
      )
    );
    const unknown = await ahResend(
      jsonRequest(
        "http://localhost/api/auth/account-holder/resend-verification",
        { email: `${uniq("ah-resend-miss")}@example.com` },
        TRIP_IP
      )
    );

    const knownBody = await known.json();
    const unknownBody = await unknown.json();
    expect(known.status).toBe(unknown.status);
    expect(knownBody).toEqual(unknownBody);
    expect(known.status).toBe(503);
    expect(knownBody).toEqual({ ok: false, error: HONEST });
    expect(await globalCount()).toBe(before);
    await db.accountHolder.deleteMany({ where: { email: existing } });
  });

  it("returns the same tutor-signup error for existing and new emails when the global counter is tripped", async () => {
    const existing = `${uniq("signup-known")}@example.com`;
    await db.adminUser.create({
      data: { email: existing, role: "TUTOR", approvalStatus: "APPROVED" },
    });
    await tripGlobal();
    const before = await globalCount();

    const known = await signup(null, form(existing));
    const unknown = await signup(null, form(`${uniq("signup-miss")}@example.com`));

    expect(known).toEqual(unknown);
    expect(known).toEqual({ error: HONEST });
    expect(await globalCount()).toBe(before);
    expect(tutorSend).not.toHaveBeenCalled();
    await db.adminUser.deleteMany({ where: { email: existing } });
  });

  it("keeps untripped unknown forgot-password and resend on the generic success body", async () => {
    const forgotRes = await forgot(
      jsonRequest(
        "http://localhost/api/auth/account-holder/forgot-password",
        { email: `${uniq("forgot-open")}@example.com` },
        TRIP_IP
      )
    );
    expect(forgotRes.status).toBe(200);
    expect(await forgotRes.json()).toEqual({
      message: "If that email is registered, you'll receive a reset link.",
    });

    const resendRes = await tutorResend(
      jsonRequest(
        "http://localhost/api/auth/tutor/resend-verification",
        { email: `${uniq("resend-open")}@example.com` },
        TRIP_IP
      )
    );
    expect(resendRes.status).toBe(200);
    const resendBody = (await resendRes.json()) as { ok: boolean };
    expect(resendBody.ok).toBe(true);
  });
});
