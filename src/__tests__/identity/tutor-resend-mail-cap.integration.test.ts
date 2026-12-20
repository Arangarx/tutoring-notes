/**
 * @jest-environment node
 *
 * Tutor resend-verification shares the hourly outbound mail cap.
 */

const resendTutor = jest.fn(async (params: { gate?: () => Promise<{ allowed: boolean }> }) => {
  if (params.gate) {
    const gate = await params.gate();
    if (!gate.allowed) return { attempted: false };
  }
  return { attempted: true };
});
jest.mock("@/lib/admin-email-verify", () => ({
  __esModule: true,
  resendTutorSignupVerifyEmail: (...args: unknown[]) =>
    resendTutor(...(args as [{ gate?: () => Promise<{ allowed: boolean }> }])),
  sendTutorSignupVerifyEmail: jest.fn(),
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
  resendTutor.mockClear();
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
    const outcomes = await Promise.all(resendTutor.mock.results.map((row) => row.value));
    expect(outcomes.filter((row) => row?.attempted).length).toBe(5);
  });
});
