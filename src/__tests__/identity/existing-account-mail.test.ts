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

import { db } from "@/lib/db";
import { sendPlatformMail } from "@/lib/email";
import { sendExistingAccountEmail } from "@/lib/existing-account-mail";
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
});
