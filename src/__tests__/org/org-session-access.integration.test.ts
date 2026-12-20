/**
 * @jest-environment node
 *
 * Org session access after removal or an inactive org.
 * Oracle: membership rows and the access result, not a copied mode string
 * from a previous implementation.
 */
jest.mock("next/navigation", () => ({
  __esModule: true,
  notFound: jest.fn(() => {
    throw new Error("NEXT_NOT_FOUND");
  }),
  redirect: jest.fn((url: string) => {
    throw new Error(`NEXT_REDIRECT:${url}`);
  }),
}));

const mockGetServerSession = jest.fn();
jest.mock("next-auth", () => ({
  getServerSession: (...args: unknown[]) => mockGetServerSession(...args),
}));
jest.mock("@/auth-options", () => ({ authOptions: {} }));

import { db } from "@/lib/db";
import { resolveOrgSessionAccess } from "@/lib/org-session-access";
import { assertOwnsWhiteboardSession } from "@/lib/whiteboard-scope";
import { gatedTutorSessionUser } from "../helpers/gated-tutor-session";
import { uniq } from "../helpers/unique-test-token";

function mockSession(email: string, id: string) {
  mockGetServerSession.mockResolvedValue({
    user: gatedTutorSessionUser(email, { id, name: email }),
    expires: new Date(Date.now() + 60_000).toISOString(),
  });
}

beforeEach(() => {
  mockGetServerSession.mockReset();
  jest.spyOn(console, "info").mockImplementation(() => {});
  jest.spyOn(console, "log").mockImplementation(() => {});
  jest.spyOn(console, "warn").mockImplementation(() => {});
  jest.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  jest.restoreAllMocks();
});

async function seedAdmin(label: string) {
  return db.adminUser.create({
    data: {
      email: `${uniq(label)}@example.com`,
      role: "TUTOR",
      approvalStatus: "APPROVED",
      emailVerifiedAt: new Date("2026-01-01"),
      displayName: label,
      isTestAccount: false,
    },
  });
}

async function seedOrg(status: "active" | "pending" | "suspended" = "active") {
  const owner = await seedAdmin("owner");
  const org = await db.organization.create({
    data: {
      name: `Org ${uniq("org")}`,
      status,
      timezone: "America/Denver",
      statusChangedAt: new Date(),
      createdByOperatorId: "org-operator@example.com",
      members: { create: [{ adminUserId: owner.id, roles: ["owner"] }] },
    },
  });
  return { org, owner };
}

async function seedInstructor(
  organizationId: string,
  opts?: { removedAt?: Date | null }
) {
  const admin = await seedAdmin("instructor");
  await db.organizationMember.create({
    data: {
      organizationId,
      adminUserId: admin.id,
      roles: ["instructor"],
      removedAt: opts?.removedAt ?? null,
    },
  });
  return admin;
}

async function seedOrgLearner(organizationId: string) {
  return db.student.create({
    data: {
      name: "Org Learner",
      adminUserId: null,
      organizationId,
    },
  });
}

async function seedSession(adminUserId: string, studentId: string, endedAt: Date | null) {
  return db.whiteboardSession.create({
    data: {
      adminUserId,
      studentId,
      consentAcknowledged: true,
      eventsBlobUrl: "https://blob.vercel-storage.com/events.json",
      sessionPhase: "ACTIVE",
      endedAt,
      activatedAt: new Date(),
    },
  });
}

describe("resolveOrgSessionAccess", () => {
  it("lets a current instructor of an active org open the session they taught", async () => {
    const { org } = await seedOrg("active");
    const instructor = await seedInstructor(org.id);
    const student = await seedOrgLearner(org.id);
    const session = await seedSession(instructor.id, student.id, new Date());

    const access = await resolveOrgSessionAccess({
      callerAdminUserId: instructor.id,
      sessionAdminUserId: instructor.id,
      organizationId: org.id,
      endedAt: session.endedAt,
    });
    expect(access).toEqual({ ok: true, mode: "read-write" });
  });

  it("denies a removed instructor for an ended org session they taught", async () => {
    const { org } = await seedOrg("active");
    const instructor = await seedInstructor(org.id, {
      removedAt: new Date("2026-06-01T00:00:00.000Z"),
    });
    const student = await seedOrgLearner(org.id);
    const session = await seedSession(
      instructor.id,
      student.id,
      new Date("2026-06-02T00:00:00.000Z")
    );

    const access = await resolveOrgSessionAccess({
      callerAdminUserId: instructor.id,
      sessionAdminUserId: instructor.id,
      organizationId: org.id,
      endedAt: session.endedAt,
    });
    expect(access).toEqual({ ok: false, reason: "denied" });
  });

  it("denies a removed instructor for a live org session they taught", async () => {
    const { org } = await seedOrg("active");
    const instructor = await seedInstructor(org.id, { removedAt: new Date() });
    const student = await seedOrgLearner(org.id);
    const session = await seedSession(instructor.id, student.id, null);

    const access = await resolveOrgSessionAccess({
      callerAdminUserId: instructor.id,
      sessionAdminUserId: instructor.id,
      organizationId: org.id,
      endedAt: session.endedAt,
    });
    expect(access).toEqual({ ok: false, reason: "denied" });
  });

  it("denies an instructor whose org is suspended", async () => {
    const { org } = await seedOrg("suspended");
    const instructor = await seedInstructor(org.id);
    const student = await seedOrgLearner(org.id);
    const session = await seedSession(instructor.id, student.id, new Date());

    const access = await resolveOrgSessionAccess({
      callerAdminUserId: instructor.id,
      sessionAdminUserId: instructor.id,
      organizationId: org.id,
      endedAt: session.endedAt,
    });
    expect(access).toEqual({ ok: false, reason: "denied" });
  });

  it("still lets a removed instructor open their private session with the same learner profile", async () => {
    const { org } = await seedOrg("active");
    const instructor = await seedInstructor(org.id, {
      removedAt: new Date("2026-06-01T00:00:00.000Z"),
    });
    const privateStudent = await db.student.create({
      data: { name: "Private Learner", adminUserId: instructor.id },
    });
    const session = await seedSession(instructor.id, privateStudent.id, new Date());
    mockSession(instructor.email, instructor.id);

    const owned = await assertOwnsWhiteboardSession(session.id);
    expect(owned.id).toBe(session.id);
    expect(owned.organizationId).toBeNull();
    expect(owned.orgAccess).toEqual({ kind: "personal" });
  });

  it("assertOwnsWhiteboardSession notFound for a removed instructor on the org session", async () => {
    const { org } = await seedOrg("active");
    const instructor = await seedInstructor(org.id, {
      removedAt: new Date("2026-06-01T00:00:00.000Z"),
    });
    const student = await seedOrgLearner(org.id);
    const session = await seedSession(instructor.id, student.id, new Date());
    mockSession(instructor.email, instructor.id);

    await expect(assertOwnsWhiteboardSession(session.id)).rejects.toThrow("NEXT_NOT_FOUND");
  });
});
