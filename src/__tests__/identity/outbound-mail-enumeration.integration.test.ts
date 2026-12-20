/**
 * @jest-environment node
 *
 * Existing and unknown addresses must look the same on every outbound-mail
 * surface: status, body, redirect, and Set-Cookie, both when a cap is
 * tripped and when it is not. The IP counter increments once per attempt
 * that passes the peek, whether or not the account exists or mail is sent.
 * The global counter increments only on real sends.
 *
 * Real route handlers and resend functions run here. SMTP is stubbed.
 */

const tutorSend = jest.fn(async (..._args: unknown[]) => ({ sent: true as boolean, tokenId: "tok" }));
jest.mock("@/lib/admin-email-verify", () => {
  const actual = jest.requireActual("@/lib/admin-email-verify");
  return {
    __esModule: true,
    ...actual,
    sendTutorSignupVerifyEmail: (...args: unknown[]) => tutorSend(...args),
  };
});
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
const sendAccountHolderSignupVerifyEmail = jest.fn(async (..._args: unknown[]) => ({
  sent: true,
  tokenId: "tok",
}));
jest.mock("@/lib/account-holder-email", () => {
  const actual = jest.requireActual("@/lib/account-holder-email");
  return {
    __esModule: true,
    ...actual,
    sendAccountHolderEmail: (...args: unknown[]) => sendAccountHolderEmail(...args),
    sendAccountHolderSignupVerifyEmail: (...args: unknown[]) =>
      sendAccountHolderSignupVerifyEmail(...args),
  };
});

const platformSend = jest.fn(async (..._args: unknown[]) => ({ sent: true }));
jest.mock("@/lib/email", () => ({
  __esModule: true,
  sendPlatformMail: (...args: unknown[]) => platformSend(...args),
}));

import { NextRequest } from "next/server";
import { db } from "@/lib/db";
import { hashToken } from "@/lib/crypto/session-tokens";
import { rateLimitClientIpKey } from "@/lib/client-ip";
import { POST as ahForgot } from "@/app/api/auth/account-holder/forgot-password/route";
import { POST as tutorForgot } from "@/app/api/auth/forgot-password/route";
import { POST as tutorResend } from "@/app/api/auth/tutor/resend-verification/route";
import { POST as ahResend } from "@/app/api/auth/account-holder/resend-verification/route";
import { POST as ahSignup } from "@/app/api/auth/account-holder/signup/route";
import { signup } from "@/app/signup/actions";
import { uniq } from "../helpers/unique-test-token";

const PASSWORD = "purple-kayak-window-marble-91";
const HONEST = "We can't send email right now. Try again in a little while.";
const TRIP_IP = "203.0.113.77";

const prevGlobal = process.env.OUTBOUND_MAIL_GLOBAL_HOURLY_CAP;
const prevIp = process.env.OUTBOUND_MAIL_IP_HOURLY_CAP;

const createdThrottleKeys = new Set<string>();
const createdEmails = new Set<string>();

function jsonRequest(url: string, body: unknown, ip?: string): NextRequest {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (ip) headers["x-vercel-forwarded-for"] = ip;
  return new NextRequest(url, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
}

function form(email: string, returnTo?: string): FormData {
  const fd = new FormData();
  fd.set("email", email);
  fd.set("password", PASSWORD);
  fd.set("passwordConfirm", PASSWORD);
  fd.set("displayName", "Enum Tutor");
  if (returnTo) fd.set("returnTo", returnTo);
  return fd;
}

function ipScopeKey(ip: string): string {
  return `outbound-mail-ip:${hashToken(rateLimitClientIpKey(ip))}`;
}

function cookieHeader(res: Response): string {
  return res.headers.getSetCookie?.().join("\n") ?? res.headers.get("set-cookie") ?? "";
}

async function tripGlobal(): Promise<void> {
  process.env.OUTBOUND_MAIL_GLOBAL_HOURLY_CAP = "2";
  createdThrottleKeys.add("outbound-mail-global");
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
  const scopeKey = ipScopeKey(ip);
  createdThrottleKeys.add(scopeKey);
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
    where: { scopeKey: ipScopeKey(ip) },
  });
  return row?.requestCount ?? 0;
}

async function tutorSignupOutcome(email: string, returnTo?: string): Promise<string> {
  try {
    const result = await signup(null, form(email, returnTo));
    return JSON.stringify(result);
  } catch (err) {
    if (err instanceof Error && err.message.startsWith("NEXT_REDIRECT ")) {
      return err.message;
    }
    throw err;
  }
}

function verifyRedirect(returnTo?: string): string {
  if (!returnTo) return "NEXT_REDIRECT /verify-tutor-email";
  return `NEXT_REDIRECT /verify-tutor-email?${new URLSearchParams({ returnTo }).toString()}`;
}

beforeAll(() => {
  process.env.OUTBOUND_MAIL_GLOBAL_HOURLY_CAP = "100000";
  process.env.OUTBOUND_MAIL_IP_HOURLY_CAP = "10";
});

afterAll(async () => {
  if (prevGlobal === undefined) delete process.env.OUTBOUND_MAIL_GLOBAL_HOURLY_CAP;
  else process.env.OUTBOUND_MAIL_GLOBAL_HOURLY_CAP = prevGlobal;
  if (prevIp === undefined) delete process.env.OUTBOUND_MAIL_IP_HOURLY_CAP;
  else process.env.OUTBOUND_MAIL_IP_HOURLY_CAP = prevIp;
  await db.$disconnect();
});

beforeEach(() => {
  process.env.OUTBOUND_MAIL_GLOBAL_HOURLY_CAP = "100000";
  headerMap.clear();
  headerMap.set("x-vercel-forwarded-for", TRIP_IP);
  tutorSend.mockClear();
  sendAccountHolderEmail.mockClear();
  sendAccountHolderSignupVerifyEmail.mockClear();
  platformSend.mockClear();
  createdThrottleKeys.clear();
  createdEmails.clear();
  createdThrottleKeys.add("outbound-mail-global");
  createdThrottleKeys.add(ipScopeKey(TRIP_IP));
});

afterEach(async () => {
  if (createdThrottleKeys.size > 0) {
    await db.authThrottle.deleteMany({
      where: { scopeKey: { in: [...createdThrottleKeys] } },
    });
  }
  const emails = [...createdEmails];
  if (emails.length > 0) {
    await db.accountHolderEmailToken.deleteMany({
      where: { accountHolder: { email: { in: emails } } },
    });
    await db.learnerProfile.deleteMany({
      where: { accountHolder: { email: { in: emails } } },
    });
    await db.accountHolder.deleteMany({ where: { email: { in: emails } } });
    await db.adminUserEmailToken.deleteMany({
      where: { adminUser: { email: { in: emails } } },
    });
    await db.passwordResetToken.deleteMany({ where: { email: { in: emails } } });
    await db.adminUser.deleteMany({ where: { email: { in: emails } } });
  }
});

describe("outbound mail enumeration oracle", () => {
  it("returns identical account-holder forgot-password status, body, and cookies for existing and unknown emails when the global counter is tripped", async () => {
    const existing = `${uniq("forgot-known")}@example.com`;
    createdEmails.add(existing);
    await db.accountHolder.create({
      data: { email: existing, passwordHash: "hash", emailVerifiedAt: new Date() },
    });
    await tripGlobal();
    const before = await globalCount();

    const known = await ahForgot(
      jsonRequest("http://localhost/api/auth/account-holder/forgot-password", { email: existing }, TRIP_IP)
    );
    const unknownEmail = `${uniq("forgot-miss")}@example.com`;
    const unknown = await ahForgot(
      jsonRequest(
        "http://localhost/api/auth/account-holder/forgot-password",
        { email: unknownEmail },
        TRIP_IP
      )
    );

    const knownBody = await known.json();
    const unknownBody = await unknown.json();
    expect(known.status).toBe(unknown.status);
    expect(knownBody).toEqual(unknownBody);
    expect(cookieHeader(known)).toBe(cookieHeader(unknown));
    expect(known.status).toBe(503);
    expect(knownBody).toEqual({ ok: false, error: HONEST });
    expect(await globalCount()).toBe(before);
  });

  it("returns identical tutor resend status, body, and cookies for existing and unknown emails when the IP counter is tripped", async () => {
    const existing = `${uniq("tutor-resend-known")}@example.com`;
    createdEmails.add(existing);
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
    expect(cookieHeader(known)).toBe(cookieHeader(unknown));
    expect(known.status).toBe(503);
    expect(knownBody).toEqual({ ok: false, error: HONEST });
    expect(await ipCount(TRIP_IP)).toBe(before);
  });

  it("returns identical account-holder resend status, body, and cookies for existing and unknown emails when the global counter is tripped", async () => {
    const existing = `${uniq("ah-resend-known")}@example.com`;
    createdEmails.add(existing);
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
    expect(cookieHeader(known)).toBe(cookieHeader(unknown));
    expect(known.status).toBe(503);
    expect(knownBody).toEqual({ ok: false, error: HONEST });
    expect(await globalCount()).toBe(before);
  });

  it("returns the same tutor-signup error for existing and new emails when the global counter is tripped", async () => {
    const existing = `${uniq("signup-known")}@example.com`;
    createdEmails.add(existing);
    await db.adminUser.create({
      data: { email: existing, role: "TUTOR", approvalStatus: "APPROVED" },
    });
    await tripGlobal();
    const before = await globalCount();

    const known = await signup(null, form(existing));
    const unknownEmail = `${uniq("signup-miss")}@example.com`;
    createdEmails.add(unknownEmail);
    const unknown = await signup(null, form(unknownEmail));

    expect(known).toEqual(unknown);
    expect(known).toEqual({ error: HONEST });
    expect(await globalCount()).toBe(before);
    expect(tutorSend).not.toHaveBeenCalled();
  });

  it("returns identical account-holder signup status, body, and cookies for existing and unknown emails when the IP counter is tripped", async () => {
    const existing = `${uniq("ah-signup-known")}@example.com`;
    createdEmails.add(existing);
    await db.accountHolder.create({
      data: { email: existing, passwordHash: "hash", emailVerifiedAt: new Date() },
    });
    await tripIp(TRIP_IP);

    const known = await ahSignup(
      jsonRequest(
        "http://localhost/api/auth/account-holder/signup",
        { email: existing, password: PASSWORD, displayName: "Enum AH" },
        TRIP_IP
      )
    );
    const unknownEmail = `${uniq("ah-signup-miss")}@example.com`;
    createdEmails.add(unknownEmail);
    const unknown = await ahSignup(
      jsonRequest(
        "http://localhost/api/auth/account-holder/signup",
        { email: unknownEmail, password: PASSWORD, displayName: "Enum AH" },
        TRIP_IP
      )
    );

    const knownBody = await known.json();
    const unknownBody = await unknown.json();
    expect(known.status).toBe(unknown.status);
    expect(knownBody).toEqual(unknownBody);
    expect(cookieHeader(known)).toBe(cookieHeader(unknown));
    expect(known.status).toBe(503);
    expect(knownBody).toEqual({ ok: false, error: HONEST });
  });

  it("returns identical tutor forgot-password status, body, and cookies for existing and unknown emails when the global counter is tripped", async () => {
    const existing = `${uniq("tutor-forgot-known")}@example.com`;
    createdEmails.add(existing);
    await db.adminUser.create({
      data: { email: existing, role: "TUTOR", approvalStatus: "APPROVED" },
    });
    await tripGlobal();

    const known = await tutorForgot(
      jsonRequest("http://localhost/api/auth/forgot-password", { email: existing }, TRIP_IP)
    );
    const unknown = await tutorForgot(
      jsonRequest(
        "http://localhost/api/auth/forgot-password",
        { email: `${uniq("tutor-forgot-miss")}@example.com` },
        TRIP_IP
      )
    );

    expect(known.status).toBe(unknown.status);
    expect(await known.json()).toEqual(await unknown.json());
    expect(cookieHeader(known)).toBe(cookieHeader(unknown));
    expect(known.status).toBe(503);
  });

  it("keeps untripped existing and unknown account-holder forgot-password on the same success body", async () => {
    const existing = `${uniq("forgot-open-known")}@example.com`;
    createdEmails.add(existing);
    await db.accountHolder.create({
      data: { email: existing, passwordHash: "hash", emailVerifiedAt: new Date() },
    });
    const unknownEmail = `${uniq("forgot-open")}@example.com`;

    const known = await ahForgot(
      jsonRequest("http://localhost/api/auth/account-holder/forgot-password", { email: existing }, TRIP_IP)
    );
    const unknown = await ahForgot(
      jsonRequest(
        "http://localhost/api/auth/account-holder/forgot-password",
        { email: unknownEmail },
        TRIP_IP
      )
    );
    expect(known.status).toBe(200);
    expect(unknown.status).toBe(200);
    expect(await known.json()).toEqual(await unknown.json());
    expect(cookieHeader(known)).toBe(cookieHeader(unknown));
  });

  it("keeps untripped existing and unknown tutor resend on the same success body", async () => {
    const existing = `${uniq("resend-open-known")}@example.com`;
    createdEmails.add(existing);
    await db.adminUser.create({
      data: { email: existing, role: "TUTOR", approvalStatus: "APPROVED", emailVerifiedAt: null },
    });
    const known = await tutorResend(
      jsonRequest("http://localhost/api/auth/tutor/resend-verification", { email: existing }, TRIP_IP)
    );
    const unknown = await tutorResend(
      jsonRequest(
        "http://localhost/api/auth/tutor/resend-verification",
        { email: `${uniq("resend-open")}@example.com` },
        TRIP_IP
      )
    );
    expect(known.status).toBe(200);
    expect(unknown.status).toBe(200);
    expect(await known.json()).toEqual(await unknown.json());
    expect(cookieHeader(known)).toBe(cookieHeader(unknown));
  });

  it("keeps untripped existing and unknown account-holder resend on the same success body", async () => {
    const existing = `${uniq("ah-resend-open-known")}@example.com`;
    createdEmails.add(existing);
    await db.accountHolder.create({
      data: { email: existing, passwordHash: "hash", emailVerifiedAt: null },
    });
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
        { email: `${uniq("ah-resend-open")}@example.com` },
        TRIP_IP
      )
    );
    expect(known.status).toBe(200);
    expect(unknown.status).toBe(200);
    expect(await known.json()).toEqual(await unknown.json());
    expect(cookieHeader(known)).toBe(cookieHeader(unknown));
  });

  it("redirects existing and new tutor signup to the same verify-tutor-email page when untripped", async () => {
    const existing = `${uniq("signup-open-known")}@example.com`;
    createdEmails.add(existing);
    await db.adminUser.create({
      data: { email: existing, role: "TUTOR", approvalStatus: "APPROVED", passwordHash: "unchanged" },
    });
    const unknownEmail = `${uniq("signup-open-miss")}@example.com`;
    createdEmails.add(unknownEmail);

    const known = await tutorSignupOutcome(existing);
    const unknown = await tutorSignupOutcome(unknownEmail);
    expect(known).toBe(unknown);
    expect(known).toBe("NEXT_REDIRECT /verify-tutor-email");

    const unchanged = await db.adminUser.findUnique({ where: { email: existing } });
    expect(unchanged?.passwordHash).toBe("unchanged");
    expect(platformSend).toHaveBeenCalled();
    const mailed = platformSend.mock.calls.map((call) => call[0] as { to: string; text: string });
    expect(mailed.some((row) => row.to === existing && /already have an account/i.test(row.text))).toBe(
      true
    );
  });

  it("returns identical untripped account-holder signup status and body for existing and unknown emails", async () => {
    const existing = `${uniq("ah-signup-open-known")}@example.com`;
    createdEmails.add(existing);
    await db.accountHolder.create({
      data: { email: existing, passwordHash: "hash", emailVerifiedAt: new Date() },
    });
    const unknownEmail = `${uniq("ah-signup-open-miss")}@example.com`;
    createdEmails.add(unknownEmail);

    const known = await ahSignup(
      jsonRequest(
        "http://localhost/api/auth/account-holder/signup",
        { email: existing, password: PASSWORD, displayName: "Enum AH" },
        TRIP_IP
      )
    );
    const unknown = await ahSignup(
      jsonRequest(
        "http://localhost/api/auth/account-holder/signup",
        { email: unknownEmail, password: PASSWORD, displayName: "Enum AH" },
        TRIP_IP
      )
    );
    expect(known.status).toBe(200);
    expect(unknown.status).toBe(200);
    expect(await known.json()).toEqual(await unknown.json());
    expect(cookieHeader(known)).toBe(cookieHeader(unknown));
  });

  it("returns identical untripped tutor forgot-password status and body for existing and unknown emails", async () => {
    const existing = `${uniq("tutor-forgot-open-known")}@example.com`;
    createdEmails.add(existing);
    await db.adminUser.create({
      data: { email: existing, role: "TUTOR", approvalStatus: "APPROVED" },
    });
    const known = await tutorForgot(
      jsonRequest("http://localhost/api/auth/forgot-password", { email: existing }, TRIP_IP)
    );
    const unknown = await tutorForgot(
      jsonRequest(
        "http://localhost/api/auth/forgot-password",
        { email: `${uniq("tutor-forgot-open")}@example.com` },
        TRIP_IP
      )
    );
    expect(known.status).toBe(200);
    expect(unknown.status).toBe(200);
    expect(await known.json()).toEqual(await unknown.json());
    expect(cookieHeader(known)).toBe(cookieHeader(unknown));
  });

  it("increments the IP counter once per attempt for existing and unknown addresses, and increments global only on real sends", async () => {
    const restoreGlobal = process.env.OUTBOUND_MAIL_GLOBAL_HOURLY_CAP;
    const restoreIp = process.env.OUTBOUND_MAIL_IP_HOURLY_CAP;
    process.env.OUTBOUND_MAIL_GLOBAL_HOURLY_CAP = "1000";
    try {
    const existingAh = `${uniq("ip-ah")}@example.com`;
    const unknownAh = `${uniq("ip-ah-miss")}@example.com`;
    createdEmails.add(existingAh);
    await db.accountHolder.create({
      data: { email: existingAh, passwordHash: "hash", emailVerifiedAt: new Date() },
    });

    const ipBefore = await ipCount(TRIP_IP);
    const globalBefore = await globalCount();

    await ahForgot(
      jsonRequest("http://localhost/api/auth/account-holder/forgot-password", { email: existingAh }, TRIP_IP)
    );
    expect(await ipCount(TRIP_IP)).toBe(ipBefore + 1);
    expect(await globalCount()).toBe(globalBefore + 1);

    await ahForgot(
      jsonRequest("http://localhost/api/auth/account-holder/forgot-password", { email: unknownAh }, TRIP_IP)
    );
    expect(await ipCount(TRIP_IP)).toBe(ipBefore + 2);
    expect(await globalCount()).toBe(globalBefore + 1);

    const existingTutor = `${uniq("ip-tutor")}@example.com`;
    createdEmails.add(existingTutor);
    await db.adminUser.create({
      data: {
        email: existingTutor,
        role: "TUTOR",
        approvalStatus: "APPROVED",
        emailVerifiedAt: null,
      },
    });
    await tutorResend(
      jsonRequest(
        "http://localhost/api/auth/tutor/resend-verification",
        { email: existingTutor },
        TRIP_IP
      )
    );
    expect(await ipCount(TRIP_IP)).toBe(ipBefore + 3);
    expect(await globalCount()).toBe(globalBefore + 2);

    await tutorResend(
      jsonRequest(
        "http://localhost/api/auth/tutor/resend-verification",
        { email: `${uniq("ip-tutor-miss")}@example.com` },
        TRIP_IP
      )
    );
    expect(await ipCount(TRIP_IP)).toBe(ipBefore + 4);
    expect(await globalCount()).toBe(globalBefore + 2);

    const existingAhResend = `${uniq("ip-ah-resend")}@example.com`;
    createdEmails.add(existingAhResend);
    await db.accountHolder.create({
      data: { email: existingAhResend, passwordHash: "hash", emailVerifiedAt: null },
    });
    await ahResend(
      jsonRequest(
        "http://localhost/api/auth/account-holder/resend-verification",
        { email: existingAhResend },
        TRIP_IP
      )
    );
    expect(await ipCount(TRIP_IP)).toBe(ipBefore + 5);
    expect(await globalCount()).toBe(globalBefore + 3);

    await ahResend(
      jsonRequest(
        "http://localhost/api/auth/account-holder/resend-verification",
        { email: `${uniq("ip-ah-resend-miss")}@example.com` },
        TRIP_IP
      )
    );
    expect(await ipCount(TRIP_IP)).toBe(ipBefore + 6);
    expect(await globalCount()).toBe(globalBefore + 3);

    const newTutor = `${uniq("ip-signup")}@example.com`;
    createdEmails.add(newTutor);
    await tutorSignupOutcome(newTutor);
    expect(await ipCount(TRIP_IP)).toBe(ipBefore + 7);
    expect(await globalCount()).toBe(globalBefore + 4);

    const existingSignup = `${uniq("ip-signup-known")}@example.com`;
    createdEmails.add(existingSignup);
    await db.adminUser.create({
      data: { email: existingSignup, role: "TUTOR", approvalStatus: "APPROVED" },
    });
    await tutorSignupOutcome(existingSignup);
    expect(await ipCount(TRIP_IP)).toBe(ipBefore + 8);
    expect(await globalCount()).toBe(globalBefore + 5);

    const newAh = `${uniq("ip-ah-signup")}@example.com`;
    createdEmails.add(newAh);
    await ahSignup(
      jsonRequest(
        "http://localhost/api/auth/account-holder/signup",
        { email: newAh, password: PASSWORD, displayName: "Enum AH" },
        TRIP_IP
      )
    );
    expect(await ipCount(TRIP_IP)).toBe(ipBefore + 9);
    expect(await globalCount()).toBe(globalBefore + 6);

    await ahSignup(
      jsonRequest(
        "http://localhost/api/auth/account-holder/signup",
        { email: existingAh, password: PASSWORD, displayName: "Enum AH" },
        TRIP_IP
      )
    );
    expect(await ipCount(TRIP_IP)).toBe(ipBefore + 10);
    expect(await globalCount()).toBe(globalBefore + 7);

    process.env.OUTBOUND_MAIL_IP_HOURLY_CAP = "20";
    const existingTutorForgot = `${uniq("ip-tutor-forgot")}@example.com`;
    createdEmails.add(existingTutorForgot);
    await db.adminUser.create({
      data: { email: existingTutorForgot, role: "TUTOR", approvalStatus: "APPROVED" },
    });
    await tutorForgot(
      jsonRequest("http://localhost/api/auth/forgot-password", { email: existingTutorForgot }, TRIP_IP)
    );
    expect(await ipCount(TRIP_IP)).toBe(ipBefore + 11);
    expect(await globalCount()).toBe(globalBefore + 8);

    await tutorForgot(
      jsonRequest(
        "http://localhost/api/auth/forgot-password",
        { email: `${uniq("ip-tutor-forgot-miss")}@example.com` },
        TRIP_IP
      )
    );
    expect(await ipCount(TRIP_IP)).toBe(ipBefore + 12);
    expect(await globalCount()).toBe(globalBefore + 8);

    } finally {
      if (restoreGlobal === undefined) delete process.env.OUTBOUND_MAIL_GLOBAL_HOURLY_CAP;
      else process.env.OUTBOUND_MAIL_GLOBAL_HOURLY_CAP = restoreGlobal;
      if (restoreIp === undefined) delete process.env.OUTBOUND_MAIL_IP_HOURLY_CAP;
      else process.env.OUTBOUND_MAIL_IP_HOURLY_CAP = restoreIp;
    }
  });

  it.each([undefined, "/admin/students"] as const)(
    "redirects existing, new, and email-capped tutor signup to the same verify URL (returnTo=%s)",
    async (returnTo) => {
      const existing = `${uniq("signup-rt-known")}@example.com`;
      createdEmails.add(existing);
      await db.adminUser.create({
        data: { email: existing, role: "TUTOR", approvalStatus: "APPROVED", passwordHash: "unchanged" },
      });
      const fresh = `${uniq("signup-rt-new")}@example.com`;
      createdEmails.add(fresh);

      const known = await tutorSignupOutcome(existing, returnTo);
      const unknown = await tutorSignupOutcome(fresh, returnTo);
      expect(known).toBe(unknown);
      expect(known).toBe(verifyRedirect(returnTo));

      const prevEmailCap = process.env.OUTBOUND_MAIL_HOURLY_CAP;
      const prevGlobalCap = process.env.OUTBOUND_MAIL_GLOBAL_HOURLY_CAP;
      process.env.OUTBOUND_MAIL_HOURLY_CAP = "0";
      process.env.OUTBOUND_MAIL_GLOBAL_HOURLY_CAP = "1000";
      try {
        const cappedExisting = `${uniq("signup-rt-cap-known")}@example.com`;
        createdEmails.add(cappedExisting);
        await db.adminUser.create({
          data: { email: cappedExisting, role: "TUTOR", approvalStatus: "APPROVED" },
        });
        const cappedNew = `${uniq("signup-rt-cap-new")}@example.com`;
        createdEmails.add(cappedNew);
        const cappedKnown = await tutorSignupOutcome(cappedExisting, returnTo);
        const cappedUnknown = await tutorSignupOutcome(cappedNew, returnTo);
        expect(cappedKnown).toBe(cappedUnknown);
        expect(cappedKnown).toBe(verifyRedirect(returnTo));
      } finally {
        if (prevEmailCap === undefined) delete process.env.OUTBOUND_MAIL_HOURLY_CAP;
        else process.env.OUTBOUND_MAIL_HOURLY_CAP = prevEmailCap;
        if (prevGlobalCap === undefined) delete process.env.OUTBOUND_MAIL_GLOBAL_HOURLY_CAP;
        else process.env.OUTBOUND_MAIL_GLOBAL_HOURLY_CAP = prevGlobalCap;
      }
    }
  );

  it.each([undefined, "/admin/students"] as const)(
    "returns the same mail-unavailable error for existing and new tutor signup when send fails (returnTo=%s)",
    async (returnTo) => {
      tutorSend.mockResolvedValueOnce({ sent: false, tokenId: "tok" });
      platformSend.mockResolvedValueOnce({ sent: false });

      const existing = `${uniq("signup-fail-known")}@example.com`;
      createdEmails.add(existing);
      await db.adminUser.create({
        data: { email: existing, role: "TUTOR", approvalStatus: "APPROVED", passwordHash: "unchanged" },
      });
      const fresh = `${uniq("signup-fail-new")}@example.com`;
      createdEmails.add(fresh);

      const known = await signup(null, form(existing, returnTo));
      const unknown = await signup(null, form(fresh, returnTo));
      expect(known).toEqual(unknown);
      expect(known).toEqual({ error: HONEST });
      expect(await db.adminUser.findUnique({ where: { email: fresh } })).toBeNull();
      const unchanged = await db.adminUser.findUnique({ where: { email: existing } });
      expect(unchanged?.passwordHash).toBe("unchanged");
    }
  );

  it("returns identical account-holder signup status and body for existing and new emails when send fails", async () => {
    sendAccountHolderSignupVerifyEmail.mockResolvedValueOnce({ sent: false, tokenId: "tok" });
    platformSend.mockResolvedValueOnce({ sent: false });

    const existing = `${uniq("ah-signup-fail-known")}@example.com`;
    createdEmails.add(existing);
    await db.accountHolder.create({
      data: { email: existing, passwordHash: "hash", emailVerifiedAt: new Date() },
    });
    const fresh = `${uniq("ah-signup-fail-new")}@example.com`;
    createdEmails.add(fresh);

    const known = await ahSignup(
      jsonRequest(
        "http://localhost/api/auth/account-holder/signup",
        { email: existing, password: PASSWORD, displayName: "Enum AH" },
        TRIP_IP
      )
    );
    const unknown = await ahSignup(
      jsonRequest(
        "http://localhost/api/auth/account-holder/signup",
        { email: fresh, password: PASSWORD, displayName: "Enum AH" },
        TRIP_IP
      )
    );

    const knownBody = await known.json();
    const unknownBody = await unknown.json();
    expect(known.status).toBe(unknown.status);
    expect(knownBody).toEqual(unknownBody);
    expect(known.status).toBe(503);
    expect(knownBody).toEqual({ ok: false, error: HONEST });
    expect(await db.accountHolder.findUnique({ where: { email: fresh } })).toBeNull();
  });

  it("treats a retry after a failed new account-holder signup as a new account", async () => {
    sendAccountHolderSignupVerifyEmail.mockResolvedValueOnce({ sent: false, tokenId: "tok" });
    const fresh = `${uniq("ah-signup-retry")}@example.com`;
    createdEmails.add(fresh);

    const failed = await ahSignup(
      jsonRequest(
        "http://localhost/api/auth/account-holder/signup",
        { email: fresh, password: PASSWORD, displayName: "Enum AH" },
        TRIP_IP
      )
    );
    expect(failed.status).toBe(503);
    expect(await db.accountHolder.findUnique({ where: { email: fresh } })).toBeNull();

    sendAccountHolderSignupVerifyEmail.mockResolvedValueOnce({ sent: true, tokenId: "tok" });
    const retry = await ahSignup(
      jsonRequest(
        "http://localhost/api/auth/account-holder/signup",
        { email: fresh, password: PASSWORD, displayName: "Enum AH" },
        TRIP_IP
      )
    );
    expect(retry.status).toBe(200);
    expect(await retry.json()).toEqual({
      message: "If that email is registered, you'll receive an email. Check your inbox.",
    });
    expect(await db.accountHolder.findUnique({ where: { email: fresh } })).not.toBeNull();
    expect(sendAccountHolderSignupVerifyEmail).toHaveBeenCalledTimes(2);
    expect(platformSend).not.toHaveBeenCalled();
  });

  it("returns identical account-holder signup status and body for existing and new emails when the email cap is tripped", async () => {
    const prevEmailCap = process.env.OUTBOUND_MAIL_HOURLY_CAP;
    process.env.OUTBOUND_MAIL_HOURLY_CAP = "0";
    try {
      const existing = `${uniq("ah-signup-cap-known")}@example.com`;
      createdEmails.add(existing);
      await db.accountHolder.create({
        data: { email: existing, passwordHash: "hash", emailVerifiedAt: new Date() },
      });
      const fresh = `${uniq("ah-signup-cap-new")}@example.com`;
      createdEmails.add(fresh);

      const known = await ahSignup(
        jsonRequest(
          "http://localhost/api/auth/account-holder/signup",
          { email: existing, password: PASSWORD, displayName: "Enum AH" },
          TRIP_IP
        )
      );
      const unknown = await ahSignup(
        jsonRequest(
          "http://localhost/api/auth/account-holder/signup",
          { email: fresh, password: PASSWORD, displayName: "Enum AH" },
          TRIP_IP
        )
      );
      expect(known.status).toBe(unknown.status);
      expect(await known.json()).toEqual(await unknown.json());
      expect(known.status).toBe(200);
      expect(await db.accountHolder.findUnique({ where: { email: fresh } })).toBeNull();
    } finally {
      if (prevEmailCap === undefined) delete process.env.OUTBOUND_MAIL_HOURLY_CAP;
      else process.env.OUTBOUND_MAIL_HOURLY_CAP = prevEmailCap;
    }
  });
});
