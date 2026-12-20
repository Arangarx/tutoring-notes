/**
 * @jest-environment node
 *
 * When tutor signup mail fails, the account is removed and the tutor can
 * retry. Those retries still share the hourly mail cap. A throttled retry
 * redirects to the verify page and does not return the mail-failure error.
 */

const tutorSend = jest.fn(async (..._args: unknown[]) => ({ sent: false as const }));
jest.mock("@/lib/admin-email-verify", () => ({
  __esModule: true,
  sendTutorSignupVerifyEmail: (...args: unknown[]) => tutorSend(...args),
  resendTutorSignupVerifyEmail: jest.fn(async () => undefined),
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

import { db } from "@/lib/db";
import { signup } from "@/app/signup/actions";
import { uniq } from "../helpers/unique-test-token";

const PASSWORD = "purple-kayak-window-marble-91";

function form(email: string): FormData {
  const fd = new FormData();
  fd.set("email", email);
  fd.set("password", PASSWORD);
  fd.set("passwordConfirm", PASSWORD);
  fd.set("displayName", "Mail Cap Tutor");
  return fd;
}

beforeEach(() => {
  tutorSend.mockClear();
});

afterAll(async () => {
  await db.$disconnect();
});

describe("tutor signup mail cap", () => {
  it("stops sending after the hourly cap and redirects instead of the mail-failure error", async () => {
    const email = `${uniq("tutor-signup-cap")}@example.com`;
    const results: Array<{ error?: string } | null | "redirect"> = [];
    for (let i = 0; i < 6; i++) {
      try {
        results.push(await signup(null, form(email)));
      } catch (err) {
        if (err instanceof Error && err.message.startsWith("NEXT_REDIRECT")) {
          results.push("redirect");
        } else {
          throw err;
        }
      }
    }
    expect(tutorSend).toHaveBeenCalledTimes(5);
    expect(results[5]).toBe("redirect");
    expect(
      results.slice(0, 5).every(
        (r) =>
          r !== "redirect" &&
          r?.error === "We can't send email right now. Try again in a little while."
      )
    ).toBe(true);
    await db.adminUser.deleteMany({ where: { email } });
  });
});
