/**
 * @jest-environment node
 *
 * Outbound account-holder mail is capped per email per hour. Six signup
 * attempts send at most the cap. A throttled attempt returns the same
 * success body as a real send.
 */

const sendAccountHolderEmail = jest.fn(async (..._args: unknown[]) => ({ sent: true }));
const sendAccountHolderSignupVerifyEmail = jest.fn(async (..._args: unknown[]) => ({ sent: true }));
const resendAccountHolderSignupVerifyEmail = jest.fn(async (...args: unknown[]) => {
  const params = args[0] as { gate?: () => Promise<{ allowed: boolean }> };
  if (params.gate) {
    const gate = await params.gate();
    if (!gate.allowed) return { attempted: false };
  }
  return { attempted: true };
});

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
import { POST as signup } from "@/app/api/auth/account-holder/signup/route";
import { POST as forgot } from "@/app/api/auth/account-holder/forgot-password/route";
import { POST as resend } from "@/app/api/auth/account-holder/resend-verification/route";
import { uniq } from "../helpers/unique-test-token";

const PASSWORD = "purple-kayak-window-marble-91";

function jsonRequest(url: string, body: unknown): NextRequest {
  return new NextRequest(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

beforeEach(() => {
  sendAccountHolderEmail.mockClear();
  sendAccountHolderSignupVerifyEmail.mockClear();
  resendAccountHolderSignupVerifyEmail.mockClear();
});

afterAll(async () => {
  await db.$disconnect();
});

describe("outbound account-holder mail cap", () => {
  it("sends at most the hourly cap across six signups of one email", async () => {
    const email = `${uniq("ah-signup-cap")}@example.com`;
    const statuses: number[] = [];
    for (let i = 0; i < 6; i++) {
      const res = await signup(
        jsonRequest("http://localhost/api/auth/account-holder/signup", {
          email,
          password: PASSWORD,
          displayName: "Mail Cap",
        })
      );
      statuses.push(res.status);
    }
    const sends =
      sendAccountHolderEmail.mock.calls.length +
      sendAccountHolderSignupVerifyEmail.mock.calls.length;
    expect(sends).toBe(5);
    expect(statuses[5]).toBe(200);
    await db.learnerProfile.deleteMany({
      where: { accountHolder: { email } },
    });
    await db.accountHolder.deleteMany({ where: { email } });
    await db.authThrottle.deleteMany({
      where: { kind: { in: ["ah-signup", "outbound-mail"] } },
    });
  });

  it("sends at most the hourly cap across six forgot-password requests", async () => {
    const email = `${uniq("ah-forgot-cap")}@example.com`;
    const account = await db.accountHolder.create({
      data: {
        email,
        passwordHash: "hash",
        emailVerifiedAt: new Date(),
      },
    });
    for (let i = 0; i < 6; i++) {
      const res = await forgot(
        jsonRequest("http://localhost/api/auth/account-holder/forgot-password", { email })
      );
      expect(res.status).toBe(200);
    }
    expect(sendAccountHolderEmail).toHaveBeenCalledTimes(5);
    await db.accountHolderEmailToken.deleteMany({ where: { accountHolderId: account.id } });
    await db.accountHolder.delete({ where: { id: account.id } });
  });

  it("sends at most the hourly cap across six resend-verification requests", async () => {
    const email = `${uniq("ah-resend-cap")}@example.com`;
    await db.accountHolder.create({
      data: { email, passwordHash: "hash", emailVerifiedAt: null },
    });
    for (let i = 0; i < 6; i++) {
      const res = await resend(
        jsonRequest("http://localhost/api/auth/account-holder/resend-verification", { email })
      );
      expect(res.status).toBe(200);
    }
    const outcomes = await Promise.all(
      resendAccountHolderSignupVerifyEmail.mock.results.map((row) => row.value)
    );
    expect(outcomes.filter((row) => row?.attempted).length).toBe(5);
    await db.accountHolder.deleteMany({ where: { email } });
  });
});
