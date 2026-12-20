/**
 * @jest-environment node
 *
 * Existing-account mail copy branches on realm and verified state.
 * Independent oracle: the URLs a recipient can actually open.
 */

jest.mock("@/lib/email", () => ({
  __esModule: true,
  sendPlatformMail: jest.fn(async () => ({ sent: true })),
}));

import { NextRequest } from "next/server";
import { db } from "@/lib/db";
import { sendPlatformMail } from "@/lib/email";
import { sendExistingAccountEmail } from "@/lib/existing-account-mail";
import { POST as accountHolderSignup } from "@/app/api/auth/account-holder/signup/route";
import { uniq } from "../helpers/unique-test-token";

const send = sendPlatformMail as jest.MockedFunction<typeof sendPlatformMail>;
const BASE = "https://app.example.com";
const createdEmails: string[] = [];

async function cleanup() {
  if (createdEmails.length === 0) return;
  await db.adminUser.deleteMany({ where: { email: { in: createdEmails } } });
  await db.accountHolder.deleteMany({ where: { email: { in: createdEmails } } });
  createdEmails.length = 0;
}

beforeEach(() => {
  send.mockClear();
});

afterEach(cleanup);
afterAll(async () => {
  await cleanup();
  await db.$disconnect();
});

describe("sendExistingAccountEmail copy", () => {
  it("verified tutor mail links to /login and /forgot-password", async () => {
    const email = `${uniq("exist-tutor-ok")}@example.com`;
    createdEmails.push(email);
    await db.adminUser.create({
      data: {
        email,
        role: "TUTOR",
        approvalStatus: "APPROVED",
        emailVerifiedAt: new Date(),
        passwordHash: "hash",
      },
    });
    await sendExistingAccountEmail({ email, baseUrl: BASE });
    expect(send).toHaveBeenCalledTimes(1);
    const payload = send.mock.calls[0]![0] as { text: string };
    expect(payload.text).toContain(`${BASE}/login`);
    expect(payload.text).toContain(`${BASE}/forgot-password`);
    expect(payload.text).not.toContain("/verify-tutor-email");
    expect(payload.text).not.toContain("/account/login");
  });

  it("verified Google-only tutor mail tells the recipient to sign in with Google", async () => {
    const email = `${uniq("exist-tutor-google")}@example.com`;
    createdEmails.push(email);
    await db.adminUser.create({
      data: {
        email,
        role: "TUTOR",
        approvalStatus: "APPROVED",
        emailVerifiedAt: new Date(),
        passwordHash: null,
      },
    });
    await sendExistingAccountEmail({ email, baseUrl: BASE });
    const payload = send.mock.calls[0]![0] as { text: string };
    expect(payload.text).toContain(`${BASE}/login`);
    expect(payload.text).toMatch(/sign in with Google/i);
    expect(payload.text).not.toContain(`${BASE}/forgot-password`);
    expect(payload.text).not.toContain("/verify-tutor-email");
  });

  it("unverified tutor mail links to the verify/resend path", async () => {
    const email = `${uniq("exist-tutor-unv")}@example.com`;
    createdEmails.push(email);
    await db.adminUser.create({
      data: {
        email,
        role: "TUTOR",
        approvalStatus: "APPROVED",
        emailVerifiedAt: null,
      },
    });
    await sendExistingAccountEmail({ email, baseUrl: BASE });
    const payload = send.mock.calls[0]![0] as { text: string };
    expect(payload.text).toContain(`${BASE}/verify-tutor-email`);
    expect(payload.text).not.toContain(`${BASE}/forgot-password`);
  });

  it("verified account-holder mail links to /account/login", async () => {
    const email = `${uniq("exist-ah-ok")}@example.com`;
    createdEmails.push(email);
    await db.accountHolder.create({
      data: { email, passwordHash: "hash", emailVerifiedAt: new Date() },
    });
    await sendExistingAccountEmail({ email, baseUrl: BASE });
    const payload = send.mock.calls[0]![0] as { text: string; subject: string };
    expect(payload.subject).toMatch(/account already exists/i);
    expect(payload.text).toContain(`${BASE}/account/login`);
    expect(payload.text).toContain(`${BASE}/account/forgot-password`);
    expect(payload.text).not.toContain("/verify-tutor-email");
  });

  it("unverified account-holder mail links to /account/login for confirm/resend", async () => {
    const email = `${uniq("exist-ah-unv")}@example.com`;
    createdEmails.push(email);
    await db.accountHolder.create({
      data: { email, passwordHash: "hash", emailVerifiedAt: null },
    });
    await sendExistingAccountEmail({ email, baseUrl: BASE });
    const payload = send.mock.calls[0]![0] as { text: string };
    expect(payload.text).toContain(`${BASE}/account/login`);
    expect(payload.text).toMatch(/confirm your email|request a new link/i);
  });

  it("verified passwordless account-holder mail links to /account/login without a reset pitch", async () => {
    const email = `${uniq("exist-ah-nopw")}@example.com`;
    createdEmails.push(email);
    await db.accountHolder.create({
      data: { email, passwordHash: null, emailVerifiedAt: new Date() },
    });
    await sendExistingAccountEmail({ email, baseUrl: BASE });
    const payload = send.mock.calls[0]![0] as { text: string };
    expect(payload.text).toContain(`${BASE}/account/login`);
    expect(payload.text).not.toContain(`${BASE}/account/forgot-password`);
    expect(payload.text).not.toMatch(/sign in with Google/i);
  });

  it("unverified Google-only tutor mail uses the verify path, not Google sign-in", async () => {
    const email = `${uniq("exist-tutor-unv-google")}@example.com`;
    createdEmails.push(email);
    await db.adminUser.create({
      data: {
        email,
        role: "TUTOR",
        approvalStatus: "APPROVED",
        emailVerifiedAt: null,
        passwordHash: null,
      },
    });
    await sendExistingAccountEmail({ email, baseUrl: BASE });
    const payload = send.mock.calls[0]![0] as { text: string };
    expect(payload.text).toContain(`${BASE}/verify-tutor-email`);
    expect(payload.text).not.toMatch(/sign in with Google/i);
    expect(payload.text).not.toContain(`${BASE}/forgot-password`);
  });

  it("tombstoned account-holder mail does not pitch Google or password reset", async () => {
    const email = `${uniq("exist-ah-tomb")}@example.com`;
    createdEmails.push(email);
    await db.accountHolder.create({
      data: {
        email,
        passwordHash: "hash",
        emailVerifiedAt: new Date(),
        tombstonedAt: new Date(),
      },
    });
    await sendExistingAccountEmail({ email, baseUrl: BASE });
    expect(send).toHaveBeenCalledTimes(1);
    const payload = send.mock.calls[0]![0] as { text: string };
    expect(payload.text).toMatch(/no longer active|deleted|closed/i);
    expect(payload.text).not.toMatch(/sign in with Google/i);
    expect(payload.text).not.toContain(`${BASE}/account/forgot-password`);
    expect(payload.text).not.toContain(`${BASE}/account/login`);
  });

  it("purged account-holder mail does not pitch Google sign-in", async () => {
    const email = `${uniq("exist-ah-purged")}@example.com`;
    createdEmails.push(email);
    await db.accountHolder.create({
      data: {
        email,
        passwordHash: null,
        emailVerifiedAt: new Date(),
        tombstonedAt: new Date(),
        displayName: "Deleted account",
      },
    });
    await sendExistingAccountEmail({ email, baseUrl: BASE });
    const payload = send.mock.calls[0]![0] as { text: string };
    expect(payload.text).toMatch(/no longer active|deleted|closed/i);
    expect(payload.text).not.toMatch(/sign in with Google/i);
    expect(payload.text).not.toContain(`${BASE}/account/login`);
  });
});

describe("account-holder signup existing-account lookup", () => {
  it("returns the same 200 body for a tombstoned holder as for a fresh email", async () => {
    const tombEmail = `${uniq("exist-ah-tomb-signup")}@example.com`;
    const freshEmail = `${uniq("exist-ah-fresh-signup")}@example.com`;
    createdEmails.push(tombEmail, freshEmail);
    await db.accountHolder.create({
      data: {
        email: tombEmail,
        passwordHash: "hash",
        emailVerifiedAt: new Date(),
        tombstonedAt: new Date(),
      },
    });

    const tombRes = await accountHolderSignup(
      new NextRequest("https://app.example.com/api/auth/account-holder/signup", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          email: tombEmail,
          password: "Horse-Battery!Staple42",
        }),
      })
    );
    const freshRes = await accountHolderSignup(
      new NextRequest("https://app.example.com/api/auth/account-holder/signup", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          email: freshEmail,
          password: "Horse-Battery!Staple42",
        }),
      })
    );
    expect(tombRes.status).toBe(200);
    expect(freshRes.status).toBe(200);
    expect(await tombRes.json()).toEqual(await freshRes.json());
    expect(await db.accountHolder.count({ where: { email: tombEmail } })).toBe(1);
    const fresh = await db.accountHolder.findUnique({ where: { email: freshEmail } });
    if (fresh) {
      await db.accountHolderEmailToken.deleteMany({ where: { accountHolderId: fresh.id } });
      await db.learnerProfile.deleteMany({ where: { accountHolderId: fresh.id } });
    }
  });

  it("looks up realm presence once when the email already exists", async () => {
    const email = `${uniq("exist-ah-once")}@example.com`;
    createdEmails.push(email);
    await db.accountHolder.create({
      data: { email, passwordHash: "hash", emailVerifiedAt: new Date() },
    });
    const adminLookups = jest.spyOn(db.adminUser, "findUnique");
    const holderLookups = jest.spyOn(db.accountHolder, "findUnique");
    const res = await accountHolderSignup(
      new NextRequest("https://app.example.com/api/auth/account-holder/signup", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          email,
          password: "Horse-Battery!Staple42",
        }),
      })
    );
    expect(res.status).toBe(200);
    expect(adminLookups).toHaveBeenCalledTimes(1);
    expect(holderLookups).toHaveBeenCalledTimes(1);
    adminLookups.mockRestore();
    holderLookups.mockRestore();
  });
});
