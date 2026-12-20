/**
 * @jest-environment node
 *
 * Tutor resend-verification shares the hourly outbound mail cap.
 * The real resend function runs; SMTP is stubbed.
 */

const sendPlatformMail = jest.fn(async (..._args: unknown[]) => ({ sent: true }));
jest.mock("@/lib/email", () => ({
  __esModule: true,
  sendPlatformMail: (...args: unknown[]) => sendPlatformMail(...args),
}));
jest.mock("@/lib/public-url", () => ({
  __esModule: true,
  getRequestBaseUrlSafe: () => "http://localhost:3000",
  getPublicBaseUrl: () => "http://localhost:3000",
}));

import { NextRequest } from "next/server";
import { db } from "@/lib/db";
import { POST } from "@/app/api/auth/tutor/resend-verification/route";
import { uniq } from "../helpers/unique-test-token";

beforeEach(() => {
  sendPlatformMail.mockClear();
});

afterAll(async () => {
  await db.$disconnect();
});

describe("tutor resend-verification mail cap", () => {
  it("calls the sender at most the hourly cap", async () => {
    const email = `${uniq("tutor-resend")}@example.com`;
    await db.adminUser.create({
      data: { email, role: "TUTOR", approvalStatus: "APPROVED", emailVerifiedAt: null },
    });
    for (let i = 0; i < 6; i++) {
      const res = await POST(
        new NextRequest("http://localhost/api/auth/tutor/resend-verification", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ email }),
        })
      );
      expect(res.status).toBe(200);
    }
    expect(sendPlatformMail).toHaveBeenCalledTimes(5);
    await db.adminUserEmailToken.deleteMany({ where: { adminUser: { email } } });
    await db.adminUser.deleteMany({ where: { email } });
  });
});
