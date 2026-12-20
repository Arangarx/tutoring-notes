/**
 * @jest-environment node
 *
 * resolveOrgStudentAccess. One organization per case. Oracle: membership,
 * appointment, and taught-session rows, not a copied visibility string.
 */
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

const mockGetServerSession = jest.fn();
jest.mock("next-auth", () => ({
  getServerSession: (...args: unknown[]) => mockGetServerSession(...args),
}));
jest.mock("@/auth-options", () => ({ authOptions: {} }));

import { db } from "@/lib/db";
import { resolveOrgStudentAccess } from "@/lib/org-session-access";
import { uniq } from "../helpers/unique-test-token";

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

async function seedAdmin(
  label: string,
  opts?: { approvalStatus?: "APPROVED" | "WAITLISTED"; isTestAccount?: boolean }
) {
  return db.adminUser.create({
    data: {
      email: `${uniq(label)}@example.com`,
      role: "TUTOR",
      approvalStatus: opts?.approvalStatus ?? "APPROVED",
      emailVerifiedAt: new Date("2026-01-01"),
      displayName: label,
      isTestAccount: opts?.isTestAccount ?? false,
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

async function seedMember(
  organizationId: string,
  roles: Array<"owner" | "admin" | "scheduler" | "instructor">,
  opts?: { removedAt?: Date | null; approvalStatus?: "APPROVED" | "WAITLISTED" }
) {
  const admin = await seedAdmin(roles.join("-"), { approvalStatus: opts?.approvalStatus });
  await db.organizationMember.create({
    data: {
      organizationId,
      adminUserId: admin.id,
      roles,
      removedAt: opts?.removedAt ?? null,
    },
  });
  return admin;
}

async function seedLearner(organizationId: string) {
  return db.student.create({
    data: { name: "Org Learner", adminUserId: null, organizationId },
  });
}

async function seedTaught(adminUserId: string, studentId: string) {
  return db.whiteboardSession.create({
    data: {
      adminUserId,
      studentId,
      consentAcknowledged: true,
      eventsBlobUrl: "https://blob.vercel-storage.com/events.json",
      sessionPhase: "ACTIVE",
      endedAt: new Date(),
      activatedAt: new Date(),
    },
  });
}

async function seedAppointment(adminUserId: string, studentId: string) {
  return db.scheduledSession.create({
    data: {
      adminUserId,
      studentId,
      date: new Date("2026-10-20T00:00:00.000Z"),
      startTime: "16:00",
      endTime: "17:00",
      startAt: new Date("2026-10-20T22:00:00.000Z"),
      endAt: new Date("2026-10-20T23:00:00.000Z"),
      plannedDurationMinutes: 60,
      subject: "Algebra",
    },
  });
}

type Case = {
  name: string;
  orgStatus?: "active" | "pending" | "suspended";
  roles: Array<"owner" | "admin" | "scheduler" | "instructor">;
  removedAt?: Date | null;
  approvalStatus?: "APPROVED" | "WAITLISTED";
  taught?: boolean;
  appointment?: boolean;
  deletedAppointment?: boolean;
  expectOk: boolean;
  visibility?: "all" | "own";
};

const CASES: Case[] = [
  {
    name: "instructor with session only",
    roles: ["instructor"],
    taught: true,
    expectOk: true,
    visibility: "own",
  },
  {
    name: "appointment only",
    roles: ["instructor"],
    appointment: true,
    expectOk: true,
    visibility: "own",
  },
  {
    name: "deleted appointment",
    roles: ["instructor"],
    deletedAppointment: true,
    expectOk: false,
  },
  {
    name: "removed with a session",
    roles: ["instructor"],
    removedAt: new Date("2026-06-01T00:00:00.000Z"),
    taught: true,
    expectOk: false,
  },
  {
    name: "removed with an appointment",
    roles: ["instructor"],
    removedAt: new Date("2026-06-01T00:00:00.000Z"),
    appointment: true,
    expectOk: false,
  },
  {
    name: "scheduler-only",
    roles: ["scheduler"],
    taught: true,
    expectOk: false,
  },
  {
    name: "owner-only",
    roles: ["owner"],
    expectOk: true,
    visibility: "all",
  },
  {
    name: "suspended org",
    orgStatus: "suspended",
    roles: ["instructor"],
    taught: true,
    expectOk: false,
  },
  {
    name: "pending org",
    orgStatus: "pending",
    roles: ["instructor"],
    taught: true,
    expectOk: false,
  },
  {
    name: "not-APPROVED tutor",
    roles: ["instructor"],
    approvalStatus: "WAITLISTED",
    taught: true,
    expectOk: false,
  },
];

describe("resolveOrgStudentAccess", () => {
  it.each(CASES)("$name", async (row) => {
    const { org } = await seedOrg(row.orgStatus ?? "active");
    const member = await seedMember(org.id, row.roles, {
      removedAt: row.removedAt,
      approvalStatus: row.approvalStatus,
    });
    const student = await seedLearner(org.id);
    if (row.taught) await seedTaught(member.id, student.id);
    if (row.appointment) await seedAppointment(member.id, student.id);
    if (row.deletedAppointment) {
      const appointment = await seedAppointment(member.id, student.id);
      await db.scheduledSession.delete({ where: { id: appointment.id } });
    }

    const access = await resolveOrgStudentAccess({
      callerAdminUserId: member.id,
      studentId: student.id,
      organizationId: org.id,
    });
    if (row.expectOk) {
      expect(access).toEqual({ ok: true, visibility: row.visibility });
    } else {
      expect(access).toEqual({ ok: false });
    }
  });
});
