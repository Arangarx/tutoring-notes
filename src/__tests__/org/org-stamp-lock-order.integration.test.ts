/**
 * @jest-environment node
 *
 * Org stamp loops must lock open sessions in ascending id order, the same
 * order `deleteWhiteboardSessionRows` uses. The oracle is the sorted session
 * ids, not the findMany implementation.
 */

const stampOrder: string[] = [];

jest.mock("next/navigation", () => {
  const { nextNavigationMock } = require("../helpers/next-navigation-mock");
  return nextNavigationMock({
  __esModule: true,
  notFound: jest.fn(() => {
    throw new Error("NEXT_NOT_FOUND");
  }),
  redirect: jest.fn((url: string) => {
    throw new Error(`NEXT_REDIRECT:${url}`);
  }),
  });
});
jest.mock("next/cache", () => ({ __esModule: true, revalidatePath: jest.fn() }));
const mockGetServerSession = jest.fn();
jest.mock("next-auth", () => ({ getServerSession: (...args: unknown[]) => mockGetServerSession(...args) }));
jest.mock("@/auth-options", () => ({ authOptions: {} }));
jest.mock("next/server", () => ({ ...jest.requireActual("next/server"), after: jest.fn() }));

jest.mock("@/lib/whiteboard/stale-session-stamp", () => {
  const actual = jest.requireActual<typeof import("@/lib/whiteboard/stale-session-stamp")>(
    "@/lib/whiteboard/stale-session-stamp"
  );
  return {
    ...actual,
    stampStaleWhiteboardSessionEnd: async (
      ...args: Parameters<typeof actual.stampStaleWhiteboardSessionEnd>
    ) => {
      stampOrder.push(args[1]);
      return actual.stampStaleWhiteboardSessionEnd(...args);
    },
  };
});

import { db } from "@/lib/db";
import { env } from "@/lib/env";
import { removeOrgMember, setOrganizationStatus } from "@/lib/org-scope";
import { gatedTutorSessionUser } from "../helpers/gated-tutor-session";
import { uniq } from "../helpers/unique-test-token";

async function seedInstructor() {
  return db.adminUser.create({
    data: {
      email: `${uniq("lock")}@example.com`,
      role: "TUTOR",
      approvalStatus: "APPROVED",
      emailVerifiedAt: new Date("2026-01-01"),
      displayName: "Lock Tutor",
      isTestAccount: false,
    },
  });
}

async function seedOpenOrgSession(organizationId: string, instructorId: string, id: string) {
  const ah = await db.accountHolder.create({
    data: { email: `${uniq("lockah")}@example.com`, emailVerifiedAt: new Date() },
  });
  const profile = await db.learnerProfile.create({
    data: { accountHolderId: ah.id, displayName: "Lock Learner" },
  });
  const student = await db.student.create({
    data: {
      name: "Lock Learner",
      adminUserId: null,
      organizationId,
      learnerProfileId: profile.id,
    },
  });
  await db.whiteboardSession.create({
    data: {
      id,
      adminUserId: instructorId,
      studentId: student.id,
      consentAcknowledged: true,
      eventsBlobUrl: "https://blob.vercel-storage.com/events.json",
      sessionPhase: "ACTIVE",
      activatedAt: new Date(),
    },
  });
}

beforeEach(() => {
  stampOrder.length = 0;
  mockGetServerSession.mockReset();
  jest.spyOn(console, "log").mockImplementation(() => {});
  jest.spyOn(console, "info").mockImplementation(() => {});
});
afterEach(() => jest.restoreAllMocks());
afterAll(async () => {
  await db.$disconnect();
});

describe("org stamp loop lock order", () => {
  it("stamps open sessions in ascending id order", async () => {
    const owner = await seedInstructor();
    const org = await db.organization.create({
      data: {
        name: `Lock org ${uniq("org")}`,
        status: "active",
        timezone: "America/Denver",
        statusChangedAt: new Date(),
        createdByOperatorId: "org-operator@example.com",
        members: { create: [{ adminUserId: owner.id, roles: ["owner", "instructor"] }] },
      },
    });
    const token = uniq("sid");
    const inserted = [`sess_z_${token}`, `sess_a_${token}`, `sess_m_${token}`];
    for (const id of inserted) {
      await seedOpenOrgSession(org.id, owner.id, id);
    }
    const email = env.ADMIN_EMAIL;
    if (!email) throw new Error("ADMIN_EMAIL is required to suspend an organization");
    mockGetServerSession.mockResolvedValue({
      user: gatedTutorSessionUser(email, { id: "operator-session", name: email }),
      expires: new Date(Date.now() + 60_000).toISOString(),
    });

    await setOrganizationStatus(org.id, "suspended", "now");

    expect(stampOrder).toEqual([...inserted].sort());
  });

  it("stamps a removed instructor's open sessions in ascending id order", async () => {
    const owner = await seedInstructor();
    const instructor = await seedInstructor();
    const org = await db.organization.create({
      data: {
        name: `Lock org ${uniq("org")}`,
        status: "active",
        timezone: "America/Denver",
        statusChangedAt: new Date(),
        createdByOperatorId: "org-operator@example.com",
        members: {
          create: [
            { adminUserId: owner.id, roles: ["owner"] },
            { adminUserId: instructor.id, roles: ["instructor"] },
          ],
        },
      },
    });
    const token = uniq("sid");
    const inserted = [`sess_z_${token}`, `sess_a_${token}`, `sess_m_${token}`];
    for (const id of inserted) {
      await seedOpenOrgSession(org.id, instructor.id, id);
    }
    mockGetServerSession.mockResolvedValue({
      user: gatedTutorSessionUser(owner.email, { id: owner.id, name: owner.displayName }),
      expires: new Date(Date.now() + 60_000).toISOString(),
    });

    await removeOrgMember(org.id, instructor.id, "now");

    expect(stampOrder).toEqual([...inserted].sort());
  });
});
