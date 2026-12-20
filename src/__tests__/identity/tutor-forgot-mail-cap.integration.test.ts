/**
 * @jest-environment node
 *
 * Tutor forgot-password shares the hourly outbound mail cap. A throttled
 * request still returns the same success body.
 */

const platformSend = jest.fn(async (..._args: unknown[]) => ({ sent: true }));
jest.mock("@/lib/email", () => ({
  __esModule: true,
  sendPlatformMail: (...args: unknown[]) => platformSend(...args),
}));

import { POST } from "@/app/api/auth/forgot-password/route";
import { db } from "@/lib/db";
import { uniq } from "../helpers/unique-test-token";

beforeEach(() => {
  platformSend.mockClear();
});

afterAll(async () => {
  await db.$disconnect();
});

describe("tutor forgot-password mail cap", () => {
  it("sends at most the hourly cap and keeps the success response", async () => {
    const email = `${uniq("tutor-forgot")}@example.com`;
    await db.adminUser.create({
      data: { email, role: "TUTOR", approvalStatus: "APPROVED" },
    });
    for (let i = 0; i < 6; i++) {
      const res = await POST(
        new Request("http://localhost/api/auth/forgot-password", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ email }),
        })
      );
      expect(res.status).toBe(200);
      const body = (await res.json()) as { ok: boolean };
      expect(body.ok).toBe(true);
    }
    expect(platformSend).toHaveBeenCalledTimes(5);
    await db.passwordResetToken.deleteMany({ where: { email } });
    await db.adminUser.deleteMany({ where: { email } });
  });
});
