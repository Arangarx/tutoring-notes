/**
 * @jest-environment node
 *
 * Happy-path coverage for the 2FA, erasure, and dev-tools server actions
 * whose signed-out redirects are locked in gate-redirect-propagation.test.ts.
 * Oracle: the action's success payload and the row it wrote, not an internal
 * helper.
 *
 * Lives outside src/__tests__/security because security:check runs that
 * folder against a dummy database.
 */

const mockGetServerSession = jest.fn();
jest.mock("next-auth", () => ({
  getServerSession: (...args: unknown[]) => mockGetServerSession(...args),
}));
jest.mock("@/auth-options", () => ({ authOptions: {} }));
jest.mock("next/cache", () => ({
  revalidatePath: jest.fn(),
  revalidateTag: jest.fn(),
}));

import { randomBytes } from "node:crypto";
import { db } from "@/lib/db";
import { listTrustedDevices, startTotpEnrollment } from "@/app/admin/settings/2fa/actions";
import { requestErasureByAdminAction } from "@/app/admin/erasure/actions";
import { actionCreateTutorFixture } from "@/app/admin/dev-tools/actions";
import { gatedTutorServerSession } from "../helpers/gated-tutor-session";
import { uniq } from "../helpers/unique-test-token";
import { hashAccountHolderPassword } from "@/lib/account-holder-auth";

const prevTotpKey = process.env.TOTP_ENCRYPTION_KEY;

beforeAll(() => {
  process.env.TOTP_ENCRYPTION_KEY = randomBytes(32).toString("base64url");
});

afterAll(async () => {
  if (prevTotpKey === undefined) delete process.env.TOTP_ENCRYPTION_KEY;
  else process.env.TOTP_ENCRYPTION_KEY = prevTotpKey;
  await db.$disconnect();
});

beforeEach(() => {
  mockGetServerSession.mockReset();
  jest.spyOn(console, "error").mockImplementation(() => {});
  jest.spyOn(console, "warn").mockImplementation(() => {});
  jest.spyOn(console, "log").mockImplementation(() => {});
});
afterEach(() => jest.restoreAllMocks());

async function seedTutor(role: "ADMIN" | "TUTOR" = "TUTOR") {
  return db.adminUser.create({
    data: {
      email: `${uniq("gate")}@example.com`,
      role,
      approvalStatus: "APPROVED",
      emailVerifiedAt: new Date("2026-01-01"),
    },
  });
}

describe("admin gate happy paths", () => {
  it("startTotpEnrollment returns a local QR data URI for a signed-in tutor", async () => {
    const tutor = await seedTutor();
    mockGetServerSession.mockResolvedValue(gatedTutorServerSession(tutor.email));

    const result = await startTotpEnrollment();

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.qrDataUri.startsWith("data:image/")).toBe(true);
    expect(result.secret.length).toBeGreaterThan(0);
    const row = await db.adminUser2FA.findUnique({ where: { adminUserId: tutor.id } });
    expect(row?.method).toBe("TOTP");
    expect(row?.totpSecretEnc).toBeTruthy();
  });

  it("listTrustedDevices returns an empty list for a signed-in tutor with no devices", async () => {
    const tutor = await seedTutor();
    mockGetServerSession.mockResolvedValue(gatedTutorServerSession(tutor.email));

    const result = await listTrustedDevices();

    expect(result).toEqual({ ok: true, devices: [] });
  });

  it("requestErasureByAdminAction creates a job for an ADMIN with the confirm phrase", async () => {
    const admin = await seedTutor("ADMIN");
    mockGetServerSession.mockResolvedValue(gatedTutorServerSession(admin.email));
    const ah = await db.accountHolder.create({
      data: {
        email: `${uniq("ah")}@example.com`,
        emailVerifiedAt: new Date(),
        passwordHash: await hashAccountHolderPassword("password123"),
        displayName: "Erase Parent",
      },
    });
    const profile = await db.learnerProfile.create({
      data: {
        accountHolderId: ah.id,
        displayName: "Erase Learner",
      },
    });

    const result = await requestErasureByAdminAction(
      { kind: "learner_profile", learnerProfileId: profile.id },
      "DELETE"
    );

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const job = await db.erasureJob.findUnique({ where: { id: result.jobId } });
    expect(job).not.toBeNull();
    expect(job?.scopeId).toBe(profile.id);
  });

  it("actionCreateTutorFixture creates a fixture tutor for an ADMIN", async () => {
    const admin = await seedTutor("ADMIN");
    mockGetServerSession.mockResolvedValue(gatedTutorServerSession(admin.email));

    const result = await actionCreateTutorFixture();

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const fixture = await db.adminUser.findUnique({ where: { id: result.adminUserId } });
    expect(fixture?.isTestFixture).toBe(true);
    expect(fixture?.email).toBe(result.email);
  });
});
