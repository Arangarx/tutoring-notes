/**
 * @jest-environment node
 *
 * The fixed Playwright email OTP is available only when the harness predicate
 * is on. NODE_ENV=production or VERCEL_ENV=production must not store 847291,
 * even if PLAYWRIGHT_TEST=1.
 */

import { db } from "@/lib/db";
import { hashOtpCode, sendEmailOtpChallenge } from "@/lib/otp-challenge";
import { uniq } from "../helpers/unique-test-token";

const HARNESS_CODE = "847291";

const prev = {
  NODE_ENV: process.env.NODE_ENV,
  VERCEL_ENV: process.env.VERCEL_ENV,
  PLAYWRIGHT_TEST: process.env.PLAYWRIGHT_TEST,
};

function setNodeEnv(value: string | undefined) {
  (process.env as { NODE_ENV?: string }).NODE_ENV = value;
}

afterEach(() => {
  setNodeEnv(prev.NODE_ENV);
  if (prev.VERCEL_ENV === undefined) delete process.env.VERCEL_ENV;
  else process.env.VERCEL_ENV = prev.VERCEL_ENV;
  if (prev.PLAYWRIGHT_TEST === undefined) delete process.env.PLAYWRIGHT_TEST;
  else process.env.PLAYWRIGHT_TEST = prev.PLAYWRIGHT_TEST;
});

afterAll(async () => {
  await db.$disconnect();
});

async function storedHash(): Promise<string> {
  const email = `${uniq("otp-lock")}@example.com`;
  const admin = await db.adminUser.create({
    data: { email, role: "TUTOR", approvalStatus: "APPROVED" },
  });
  await sendEmailOtpChallenge({
    adminUserId: admin.id,
    email,
    purpose: "ENROLL",
  });
  const row = await db.adminUser2FAEmailChallenge.findFirstOrThrow({
    where: { adminUserId: admin.id },
    orderBy: { createdAt: "desc" },
  });
  await db.adminUser.delete({ where: { id: admin.id } });
  return row.codeHash;
}

describe("playwright OTP production lock", () => {
  it("does not store the harness code when NODE_ENV is production", async () => {
    process.env.PLAYWRIGHT_TEST = "1";
    setNodeEnv("production");
    delete process.env.VERCEL_ENV;
    const codeHash = await storedHash();
    expect(codeHash).not.toBe(hashOtpCode(HARNESS_CODE));
  });

  it("does not store the harness code when VERCEL_ENV is production", async () => {
    process.env.PLAYWRIGHT_TEST = "1";
    setNodeEnv("test");
    process.env.VERCEL_ENV = "production";
    const codeHash = await storedHash();
    expect(codeHash).not.toBe(hashOtpCode(HARNESS_CODE));
  });

  it("still stores the harness code for the local Playwright harness", async () => {
    process.env.PLAYWRIGHT_TEST = "1";
    setNodeEnv("test");
    delete process.env.VERCEL_ENV;
    const codeHash = await storedHash();
    expect(codeHash).toBe(hashOtpCode(HARNESS_CODE));
  });
});
