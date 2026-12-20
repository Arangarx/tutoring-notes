/**
 * @jest-environment node
 *
 * The admin layout seeds a timezone on every admin page, including the
 * pages the access gate refuses. A refusal must not redirect.
 */
const redirectMock = jest.fn((url: string) => {
  throw new Error(`NEXT_REDIRECT:${url}`);
});

jest.mock("next/navigation", () => {
  const { nextNavigationMock } = require("../helpers/next-navigation-mock");
  return nextNavigationMock({
  redirect: (url: string) => redirectMock(url),
  notFound: jest.fn(),
  });
});

jest.mock("next/cache", () => ({ revalidatePath: jest.fn() }));

const getServerSession = jest.fn();
jest.mock("next-auth", () => ({
  getServerSession: (...args: unknown[]) => getServerSession(...args),
}));

jest.mock("@/auth-options", () => ({ authOptions: {} }));

jest.mock("@/lib/auth-db", () => ({
  getAdminByEmail: jest.fn(async () => ({
    id: "admin-tz",
    email: "tz-gate@test.local",
    approvalStatus: "WAITLISTED",
    emailVerifiedAt: null,
    isTestAccount: false,
  })),
}));

jest.mock("@/lib/db", () => ({
  db: { adminUser: { findUnique: jest.fn(), updateMany: jest.fn() } },
  withDbRetry: (fn: () => Promise<unknown>) => fn(),
}));

jest.mock("@/lib/billing/seed-tutor-timezone", () => ({
  seedTutorTimezoneIfUnset: jest.fn(),
}));

import { ensureTutorTimezoneFromSystem } from "@/app/admin/settings/billing/actions";

describe("ensureTutorTimezoneFromSystem", () => {
  beforeEach(() => {
    redirectMock.mockClear();
    getServerSession.mockResolvedValue({
      user: {
        id: "admin-tz",
        email: "tz-gate@test.local",
        approvalStatus: "WAITLISTED",
        twoFactorVerified: false,
        isTestAccount: false,
      },
    });
  });

  it("does not redirect when the access gate refuses the tutor", async () => {
    await expect(ensureTutorTimezoneFromSystem("America/Denver")).resolves.toBeUndefined();
    expect(redirectMock).not.toHaveBeenCalled();
  });
});
