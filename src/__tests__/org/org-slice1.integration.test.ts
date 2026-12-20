/**
 * @jest-environment node
 *
 * Org slice 1 — operator create, membership, invites, roles.
 * Oracles are database rows and uniform denial results, not the implementation's
 * private constants. Requires ADMIN_EMAIL=org-operator@example.com and
 * OPERATOR_EMAILS including env-operator@example.com, and TEST_DATABASE_URL
 * pointed at tutoring_notes_org_test (never tutoring_notes_test).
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

jest.mock("next/cache", () => ({
  revalidatePath: jest.fn(),
}));

const mockGetServerSession = jest.fn();

jest.mock("next-auth", () => ({
  getServerSession: (...args: unknown[]) => mockGetServerSession(...args),
}));

jest.mock("@/auth-options", () => ({ authOptions: {} }));

import fs from "node:fs";
import path from "node:path";
import { generateRawToken, hashToken } from "@/lib/crypto/session-tokens";
import { db } from "@/lib/db";
import { setPlatformMailSenderForTests } from "@/lib/email";
import { sendOrgInviteEmail } from "@/lib/org-invite-mail";
import { OrgMutationError, acceptOrgInvite, assertOrgRole, createOrgInvite, getActiveOrgRoles, readOrgInviteForHolder, removeOrgMember, resolveVerifiedOrgOwner, revokeOrgInvite, setOrgMemberRoles, staffHomeLandingPath } from "@/lib/org-scope";
import { approveTutor } from "@/lib/tutor-approval-scope";
import {
  createOrganizationAction,
  revokeOrgGrantedApprovalsAction,
  saveOrganizationCapsAction,
  setOrganizationCapsAction,
  setOrganizationStatusAction,
} from "@/app/admin/orgs/actions";
import { inviteStaffAction } from "@/app/admin/organization/actions";
import { assertAdminOrNotFound } from "@/lib/impersonation";
import { startImpersonation } from "@/app/admin/actions/impersonate";
import { ImpersonationForbiddenError } from "@/lib/impersonation";
import {
  isApprovalExemptAdminPath,
  isEmailVerifyExemptAdminPath,
  is2faExemptAdminPath,
} from "@/lib/admin-routing";
import { gatedTutorSessionUser } from "../helpers/gated-tutor-session";
import { upsertAdminByEmail } from "../helpers/org-seed";
import { uniq } from "../helpers/unique-test-token";
import type { OrgRole, TutorApprovalStatus } from "@prisma/client";

const OPERATOR_EMAIL = "org-operator@example.com";
const ENV_OPERATOR_EMAIL = "env-operator@example.com";

function mockSession(
  user: { email: string; id?: string; isImpersonating?: boolean } | null
) {
  mockGetServerSession.mockResolvedValue(
    user
      ? {
          user: gatedTutorSessionUser(user.email, {
            id: user.id ?? "session-user",
            isImpersonating: user.isImpersonating ?? false,
          }),
        }
      : null
  );
}

async function seedUser(opts?: {
  email?: string;
  approvalStatus?: TutorApprovalStatus;
  emailVerifiedAt?: Date | null;
  isTestAccount?: boolean;
  role?: "TUTOR" | "ADMIN";
}) {
  // The one creator (`upsertAdminByEmail`); no display name, as before.
  return upsertAdminByEmail(opts?.email ?? `${uniq("user")}@example.com`, opts);
}

async function seedOperator() {
  return upsertAdminByEmail(OPERATOR_EMAIL, { role: "TUTOR", approvalStatus: "APPROVED" });
}

async function asOperator() {
  const operator = await seedOperator();
  mockSession({ email: operator.email, id: operator.id });
  return operator;
}

beforeEach(() => {
  mockGetServerSession.mockReset();
});

beforeAll(async () => {
  const rows = await db.$queryRaw<Array<{ name: string }>>`
    SELECT current_database() AS name
  `;
  const name = rows[0]?.name;
  if (name !== "tutoring_notes_org_test") {
    throw new Error(
      `org tests must run on tutoring_notes_org_test (current_database=${name ?? "unknown"})`
    );
  }
});

afterAll(async () => {
  await db.$disconnect();
});

async function insertDirectInvite(input: {
  organizationId: string;
  email: string;
  roles: OrgRole[];
  invitedByAdminUserId: string;
}) {
  const rawToken = generateRawToken();
  const row = await db.organizationInvite.create({
    data: {
      organizationId: input.organizationId,
      email: input.email.trim().toLowerCase(),
      roles: input.roles,
      tokenHash: hashToken(rawToken),
      expiresAt: new Date(Date.now() + 60 * 60 * 1000),
      invitedByAdminUserId: input.invitedByAdminUserId,
    },
    select: { id: true },
  });
  return { inviteId: row.id, rawToken };
}

describe("org slice 1", () => {
  it("stores instructor, not tutor, as an org role", async () => {
    const labels = await db.$queryRaw<Array<{ enumlabel: string }>>`
      SELECT e.enumlabel
      FROM pg_enum e
      JOIN pg_type t ON e.enumtypid = t.oid
      WHERE t.typname = 'OrgRole'
      ORDER BY e.enumsortorder
    `;
    const names = labels.map((row) => row.enumlabel);
    expect(names).toEqual(["owner", "admin", "scheduler", "instructor"]);
  });

  it("refuses a non-operator create and writes no organization", async () => {
    const owner = await seedUser();
    const name = uniq("no-org");
    mockSession({ email: owner.email, id: owner.id });
    await expect(
      createOrganizationAction({ name, ownerAdminUserId: owner.id })
    ).rejects.toThrow("NEXT_NOT_FOUND");
    expect(await db.organization.count({ where: { name } })).toBe(0);
    const fresh = await db.adminUser.findUnique({ where: { id: owner.id } });
    expect(fresh?.role).toBe("TUTOR");
  });

  it("stores the operator admin id, defaults status to pending, and does not grant ADMIN", async () => {
    const operator = await asOperator();
    const owner = await seedUser();
    const name = uniq("org");
    const { organizationId } = await createOrganizationAction({
      name,
      ownerAdminUserId: owner.id,
      timezone: "America/Denver",
    });
    const org = await db.organization.findUnique({ where: { id: organizationId } });
    expect(org?.status).toBe("pending");
    expect(org?.timezone).toBe("America/Denver");
    expect(org?.createdByOperatorId).toBe(operator.id);
    expect(org?.maxMembers).toBeNull();
    // Stage 2: an omitted staff-invite cap stores the starting limit, 25.
    // Unlimited is only an explicit null (asserted below), not the omitted case.
    expect(org?.dailyInviteCap).toBe(25);
    const member = await db.organizationMember.findUnique({
      where: { organizationId_adminUserId: { organizationId, adminUserId: owner.id } },
    });
    expect(member?.roles).toEqual(["owner"]);
    expect(member?.approvedViaOrg).toBe(false);
    const ownerRow = await db.adminUser.findUnique({ where: { id: owner.id } });
    expect(ownerRow?.role).toBe("TUTOR");
  });

  it("refuses a time zone outside the United States list", async () => {
    const owner = await seedUser();
    await asOperator();
    const name = uniq("utc-zone");
    await expect(
      createOrganizationAction({
        name,
        ownerAdminUserId: owner.id,
        timezone: "UTC",
      })
    ).rejects.toMatchObject({ code: "invalid_timezone" });
    expect(await db.organization.count({ where: { name } })).toBe(0);
  });

  it("stores the operator email when that email has no admin row", async () => {
    const owner = await seedUser();
    mockSession({ email: ENV_OPERATOR_EMAIL, id: "admin" });
    const name = uniq("env-org");
    const lines: string[] = [];
    const spy = jest.spyOn(console, "log").mockImplementation((msg?: unknown) => {
      lines.push(String(msg));
    });
    const { organizationId } = await createOrganizationAction({
      name,
      ownerAdminUserId: owner.id,
    });
    spy.mockRestore();
    const org = await db.organization.findUnique({ where: { id: organizationId } });
    expect(org?.createdByOperatorId).toBe(ENV_OPERATOR_EMAIL);
    expect(await db.adminUser.findUnique({ where: { email: ENV_OPERATOR_EMAIL } })).toBeNull();
    const orgLines = lines.filter((line) => line.includes("[org]"));
    expect(orgLines.join("\n")).not.toMatch(/@/);
    expect(orgLines.join("\n")).not.toContain(ENV_OPERATOR_EMAIL);
    expect(orgLines.join("\n")).toContain("actor=operator");
  });

  it("stores unlimited only when the operator passes null, and leaves an existing null row unchanged", async () => {
    const owner = await seedUser();
    await asOperator();
    const { organizationId } = await createOrganizationAction({
      name: uniq("explicit-unlimited"),
      ownerAdminUserId: owner.id,
      timezone: "America/Denver",
      dailyInviteCap: null,
    });
    const created = await db.organization.findUnique({ where: { id: organizationId } });
    expect(created?.dailyInviteCap).toBeNull();

    const legacy = await db.organization.create({
      data: {
        name: uniq("legacy-unlimited"),
        timezone: "America/Denver",
        dailyInviteCap: null,
        createdByOperatorId: "legacy-operator",
        members: { create: { adminUserId: owner.id, roles: ["owner"], approvedViaOrg: false } },
      },
      select: { id: true },
    });
    await setOrganizationStatusAction(legacy.id, "active");
    const after = await db.organization.findUnique({ where: { id: legacy.id } });
    expect(after?.dailyInviteCap).toBeNull();
    expect(after?.status).toBe("active");
  });

  it("lets only an operator write status", async () => {
    const owner = await seedUser();
    await asOperator();
    const { organizationId } = await createOrganizationAction({
      name: uniq("status"),
      ownerAdminUserId: owner.id,
    });
    mockSession({ email: owner.email, id: owner.id });
    await expect(setOrganizationStatusAction(organizationId, "active")).rejects.toThrow(
      "NEXT_NOT_FOUND"
    );
    expect((await db.organization.findUnique({ where: { id: organizationId } }))?.status).toBe(
      "pending"
    );

    await asOperator();
    await setOrganizationStatusAction(organizationId, "active");
    expect((await db.organization.findUnique({ where: { id: organizationId } }))?.status).toBe(
      "active"
    );
  });

  it("gives an org owner 404 on an operator route and blocks impersonation", async () => {
    const owner = await seedUser({ role: "TUTOR" });
    await asOperator();
    await createOrganizationAction({ name: uniq("owner-404"), ownerAdminUserId: owner.id });
    mockSession({ email: owner.email, id: owner.id });
    await expect(assertAdminOrNotFound()).rejects.toThrow("NEXT_NOT_FOUND");
    await expect(startImpersonation("00000000-0000-4000-8000-000000000099")).rejects.toBeInstanceOf(
      ImpersonationForbiddenError
    );
    expect((await db.adminUser.findUnique({ where: { id: owner.id } }))?.role).toBe("TUTOR");
  });

  it("treats a cross-org id as not found", async () => {
    const ownerA = await seedUser();
    const ownerB = await seedUser();
    await asOperator();
    const { organizationId: orgA } = await createOrganizationAction({
      name: uniq("a"),
      ownerAdminUserId: ownerA.id,
    });
    const { organizationId: orgB } = await createOrganizationAction({
      name: uniq("b"),
      ownerAdminUserId: ownerB.id,
    });
    mockSession({ email: ownerA.email, id: ownerA.id });
    await expect(assertOrgRole(orgB, ["owner"])).rejects.toThrow("NEXT_NOT_FOUND");
    mockSession({ email: ownerB.email, id: ownerB.id });
    const invite = await createOrgInvite(orgB, `${uniq("cross")}@example.com`, ["instructor"]);
    mockSession({ email: ownerA.email, id: ownerA.id });
    await expect(revokeOrgInvite(orgA, invite.inviteId)).rejects.toThrow("NEXT_NOT_FOUND");
    const row = await db.organizationInvite.findUnique({ where: { id: invite.inviteId } });
    expect(row?.revokedAt).toBeNull();
    expect(row?.organizationId).toBe(orgB);
  });

  it("denies env scope, impersonation, and a waitlisted member", async () => {
    const owner = await seedUser();
    await asOperator();
    const { organizationId } = await createOrganizationAction({
      name: uniq("deny"),
      ownerAdminUserId: owner.id,
    });

    await db.organizationMember.deleteMany({ where: { adminUser: { email: OPERATOR_EMAIL } } });
    await db.organizationInvite.deleteMany({ where: { invitedBy: { email: OPERATOR_EMAIL } } });
    await db.adminUser.deleteMany({ where: { email: OPERATOR_EMAIL } });
    mockSession({ email: OPERATOR_EMAIL, id: "admin" });
    await expect(assertOrgRole(organizationId, ["owner"])).rejects.toThrow("NEXT_NOT_FOUND");

    await seedOperator();
    mockSession({ email: owner.email, id: owner.id, isImpersonating: true });
    await expect(assertOrgRole(organizationId, ["owner"])).rejects.toThrow("NEXT_NOT_FOUND");

    await db.adminUser.update({
      where: { id: owner.id },
      data: { approvalStatus: "WAITLISTED" },
    });
    mockSession({ email: owner.email, id: owner.id });
    await expect(assertOrgRole(organizationId, ["owner"])).rejects.toThrow("NEXT_NOT_FOUND");
    await db.adminUser.update({
      where: { id: owner.id },
      data: { approvalStatus: "APPROVED" },
    });
  });

  it("returns no roles for a removed member", async () => {
    const owner = await seedUser();
    const instructor = await seedUser();
    await asOperator();
    const { organizationId } = await createOrganizationAction({
      name: uniq("removed"),
      ownerAdminUserId: owner.id,
    });
    await setOrganizationCapsAction(organizationId, { maxMembers: null, dailyInviteCap: null });
    mockSession({ email: owner.email, id: owner.id });
    const invite = await createOrgInvite(organizationId, instructor.email, ["instructor"]);
    mockSession({ email: instructor.email, id: instructor.id });
    await acceptOrgInvite(invite.rawToken);
    mockSession({ email: owner.email, id: owner.id });
    await removeOrgMember(organizationId, instructor.id);
    expect(await getActiveOrgRoles(instructor.id, organizationId)).toEqual([]);
    const row = await db.organizationMember.findUnique({
      where: { organizationId_adminUserId: { organizationId, adminUserId: instructor.id } },
    });
    expect(row?.removedAt).not.toBeNull();
  });
});

describe("org invite accept", () => {
  async function activeOrgWithInvite(opts: {
    invitee: { id: string; email: string };
    roles?: OrgRole[];
    status?: "pending" | "active" | "suspended";
  }) {
    const owner = await seedUser();
    await asOperator();
    const { organizationId } = await createOrganizationAction({
      name: uniq("inv"),
      ownerAdminUserId: owner.id,
      timezone: "America/Denver",
      maxMembers: null,
      dailyInviteCap: null,
    });
    if (opts.status && opts.status !== "pending") {
      await setOrganizationStatusAction(organizationId, opts.status);
    }
    mockSession({ email: owner.email, id: owner.id });
    const invite = await createOrgInvite(
      organizationId,
      opts.invitee.email,
      opts.roles ?? ["instructor"]
    );
    return { organizationId, owner, invite };
  }

  function spyLogs() {
    const lines: string[] = [];
    const spy = jest.spyOn(console, "log").mockImplementation((msg?: unknown) => {
      lines.push(String(msg));
    });
    return {
      lines,
      restore: () => spy.mockRestore(),
    };
  }

  it("approves a WAITLISTED tutor only when the org is active", async () => {
    const invitee = await seedUser({ approvalStatus: "WAITLISTED" });
    const { organizationId, invite } = await activeOrgWithInvite({
      invitee,
      status: "active",
    });
    const logs = spyLogs();
    mockSession({ email: invitee.email, id: invitee.id });
    const result = await acceptOrgInvite(invite.rawToken);
    logs.restore();
    expect(result).toEqual({ ok: true, refreshSession: true });

    const user = await db.adminUser.findUnique({ where: { id: invitee.id } });
    expect(user?.approvalStatus).toBe("APPROVED");
    expect(user?.approvedByAdminId).toBe(
      (await db.organizationInvite.findUnique({ where: { id: invite.inviteId } }))?.invitedByAdminUserId
    );
    const member = await db.organizationMember.findUnique({
      where: { organizationId_adminUserId: { organizationId, adminUserId: invitee.id } },
    });
    expect(member?.approvedViaOrg).toBe(true);
    expect(member?.roles).toEqual(["instructor"]);
    const text = logs.lines.join("\n");
    expect(text).toContain(`[org] org=${organizationId} action=member_added`);
    expect(text).toContain(`inv=${invite.inviteId.slice(0, 8)}`);
    expect(text).toContain("waitlist_skip=yes");
    expect(text).toContain("[tap]");
    expect(text).toContain(`approvedVia org=${organizationId} inv=${invite.inviteId.slice(0, 8)}`);
    expect(text).not.toContain(invite.rawToken);

    const events = await db.productEvent.findMany({
      where: { adminUserId: invitee.id, kind: "TUTOR_APPROVED" },
    });
    expect(events).toHaveLength(1);
  });

  it("creates membership for a pending org and does not approve", async () => {
    const invitee = await seedUser({ approvalStatus: "WAITLISTED" });
    const { organizationId, invite } = await activeOrgWithInvite({ invitee, status: "pending" });
    mockSession({ email: invitee.email, id: invitee.id });
    const result = await acceptOrgInvite(invite.rawToken);
    expect(result).toEqual({ ok: true, refreshSession: false });
    expect((await db.adminUser.findUnique({ where: { id: invitee.id } }))?.approvalStatus).toBe(
      "WAITLISTED"
    );
    const member = await db.organizationMember.findUnique({
      where: { organizationId_adminUserId: { organizationId, adminUserId: invitee.id } },
    });
    expect(member?.removedAt).toBeNull();
    expect(member?.approvedViaOrg).toBe(false);
  });

  it("creates membership for a suspended org and does not approve", async () => {
    const invitee = await seedUser({ approvalStatus: "WAITLISTED" });
    const { organizationId, invite } = await activeOrgWithInvite({
      invitee,
      status: "suspended",
    });
    const logs = spyLogs();
    mockSession({ email: invitee.email, id: invitee.id });
    await acceptOrgInvite(invite.rawToken);
    logs.restore();
    expect((await db.adminUser.findUnique({ where: { id: invitee.id } }))?.approvalStatus).toBe(
      "WAITLISTED"
    );
    expect(
      (
        await db.organizationMember.findUnique({
          where: { organizationId_adminUserId: { organizationId, adminUserId: invitee.id } },
        })
      )?.approvedViaOrg
    ).toBe(false);
    expect(logs.lines.join("\n")).toContain("waitlist_skip=no");
  });

  it("does not approve a REJECTED tutor", async () => {
    const invitee = await seedUser({ approvalStatus: "REJECTED" });
    const { invite } = await activeOrgWithInvite({ invitee, status: "active" });
    mockSession({ email: invitee.email, id: invitee.id });
    const result = await acceptOrgInvite(invite.rawToken);
    expect(result.ok).toBe(true);
    const user = await db.adminUser.findUnique({ where: { id: invitee.id } });
    expect(user?.approvalStatus).toBe("REJECTED");
    expect(user?.approvedByAdminId).toBeNull();
    expect(
      await db.productEvent.count({ where: { adminUserId: invitee.id, kind: "TUTOR_APPROVED" } })
    ).toBe(0);
  });

  it("does not re-approve after an operator revoke until a new invite is accepted", async () => {
    const invitee = await seedUser({ approvalStatus: "WAITLISTED" });
    const { organizationId, invite } = await activeOrgWithInvite({
      invitee,
      status: "active",
    });
    mockSession({ email: invitee.email, id: invitee.id });
    await acceptOrgInvite(invite.rawToken);
    expect((await db.adminUser.findUnique({ where: { id: invitee.id } }))?.approvalStatus).toBe(
      "APPROVED"
    );

    await asOperator();
    const revoked = await revokeOrgGrantedApprovalsAction(organizationId);
    expect(revoked.revoked).toBe(1);
    expect((await db.adminUser.findUnique({ where: { id: invitee.id } }))?.approvalStatus).toBe(
      "WAITLISTED"
    );

    await setOrganizationStatusAction(organizationId, "suspended");
    await setOrganizationStatusAction(organizationId, "active");
    expect((await db.adminUser.findUnique({ where: { id: invitee.id } }))?.approvalStatus).toBe(
      "WAITLISTED"
    );

    mockSession({ email: invitee.email, id: invitee.id });
    const again = await acceptOrgInvite(invite.rawToken);
    expect(again).toEqual({ ok: false, error: "invite_unavailable" });
    expect((await db.adminUser.findUnique({ where: { id: invitee.id } }))?.approvalStatus).toBe(
      "WAITLISTED"
    );
  });

  it("does not revoke an operator-approved tutor or auto-revoke on suspension", async () => {
    const viaOrg = await seedUser({ approvalStatus: "WAITLISTED" });
    const operatorApproved = await seedUser({ approvalStatus: "APPROVED" });
    const { organizationId, owner, invite } = await activeOrgWithInvite({
      invitee: viaOrg,
      status: "active",
    });
    mockSession({ email: viaOrg.email, id: viaOrg.id });
    await acceptOrgInvite(invite.rawToken);
    mockSession({ email: owner.email, id: owner.id });
    const other = await createOrgInvite(organizationId, operatorApproved.email, ["instructor"]);
    mockSession({ email: operatorApproved.email, id: operatorApproved.id });
    await acceptOrgInvite(other.rawToken);
    expect(
      (
        await db.organizationMember.findUnique({
          where: {
            organizationId_adminUserId: { organizationId, adminUserId: operatorApproved.id },
          },
        })
      )?.approvedViaOrg
    ).toBe(false);

    await asOperator();
    await revokeOrgGrantedApprovalsAction(organizationId);
    expect((await db.adminUser.findUnique({ where: { id: viaOrg.id } }))?.approvalStatus).toBe(
      "WAITLISTED"
    );
    expect(
      (await db.adminUser.findUnique({ where: { id: operatorApproved.id } }))?.approvalStatus
    ).toBe("APPROVED");

    await setOrganizationStatusAction(organizationId, "suspended");
    expect(
      (await db.adminUser.findUnique({ where: { id: operatorApproved.id } }))?.approvalStatus
    ).toBe("APPROVED");
    expect((await db.adminUser.findUnique({ where: { id: viaOrg.id } }))?.approvalStatus).toBe(
      "WAITLISTED"
    );
  });

  it("does not waitlist a tutor an operator re-approved after an org grant", async () => {
    const invitee = await seedUser({ approvalStatus: "WAITLISTED" });
    const { organizationId, invite } = await activeOrgWithInvite({
      invitee,
      status: "active",
    });
    mockSession({ email: invitee.email, id: invitee.id });
    await acceptOrgInvite(invite.rawToken);
    expect(
      (
        await db.organizationMember.findUnique({
          where: { organizationId_adminUserId: { organizationId, adminUserId: invitee.id } },
        })
      )?.approvedViaOrg
    ).toBe(true);

    const operator = await asOperator();
    expect((await revokeOrgGrantedApprovalsAction(organizationId)).revoked).toBe(1);
    expect((await db.adminUser.findUnique({ where: { id: invitee.id } }))?.approvalStatus).toBe(
      "WAITLISTED"
    );
    expect(
      (
        await db.organizationMember.findUnique({
          where: { organizationId_adminUserId: { organizationId, adminUserId: invitee.id } },
        })
      )?.approvedViaOrg
    ).toBe(false);

    await approveTutor(invitee.id, operator.id);
    expect((await db.adminUser.findUnique({ where: { id: invitee.id } }))?.approvalStatus).toBe(
      "APPROVED"
    );

    await asOperator();
    expect((await revokeOrgGrantedApprovalsAction(organizationId)).revoked).toBe(0);
    expect((await db.adminUser.findUnique({ where: { id: invitee.id } }))?.approvalStatus).toBe(
      "APPROVED"
    );
  });

  it("leaves a suspended-during-accept tutor unapproved and still a member", async () => {
    const invitee = await seedUser({ approvalStatus: "WAITLISTED" });
    const { organizationId, invite } = await activeOrgWithInvite({
      invitee,
      status: "active",
    });
    let release!: () => void;
    const locked = new Promise<void>((resolve) => {
      release = resolve;
    });
    const holder = db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "Organization" WHERE id = ${organizationId} FOR UPDATE`;
      await tx.organization.update({
        where: { id: organizationId },
        data: { status: "suspended" },
      });
      release();
      await new Promise((resolve) => setTimeout(resolve, 600));
    });
    await locked;
    mockSession({ email: invitee.email, id: invitee.id });
    const accepting = acceptOrgInvite(invite.rawToken);
    await holder;
    const result = await accepting;
    expect(result.ok).toBe(true);
    expect((await db.adminUser.findUnique({ where: { id: invitee.id } }))?.approvalStatus).toBe(
      "WAITLISTED"
    );
    expect(
      (
        await db.organizationMember.findUnique({
          where: { organizationId_adminUserId: { organizationId, adminUserId: invitee.id } },
        })
      )?.removedAt
    ).toBeNull();
    expect((await db.organization.findUnique({ where: { id: organizationId } }))?.status).toBe(
      "suspended"
    );
  });

  it("consumes a token once under two concurrent accepts", async () => {
    const invitee = await seedUser({ approvalStatus: "WAITLISTED" });
    const { organizationId, invite } = await activeOrgWithInvite({
      invitee,
      status: "active",
    });
    mockSession({ email: invitee.email, id: invitee.id });
    const [a, b] = await Promise.all([
      acceptOrgInvite(invite.rawToken),
      acceptOrgInvite(invite.rawToken),
    ]);
    const oks = [a, b].filter((result) => result.ok);
    expect(oks).toHaveLength(1);
    const members = await db.organizationMember.findMany({
      where: { organizationId, adminUserId: invitee.id },
    });
    expect(members).toHaveLength(1);
    const row = await db.organizationInvite.findUnique({ where: { id: invite.inviteId } });
    expect(row?.acceptedAt).not.toBeNull();
  });

  it("returns the same unavailable result without consuming the token", async () => {
    const invitee = await seedUser({ approvalStatus: "WAITLISTED" });
    const stranger = await seedUser();
    const missingEmail = `${uniq("nobody")}@example.com`;
    const { invite: missingInvite } = await activeOrgWithInvite({
      invitee: { id: "unused", email: missingEmail },
      status: "active",
    });
    const { invite: mismatchInvite } = await activeOrgWithInvite({
      invitee,
      status: "active",
    });
    const unverified = await seedUser({ emailVerifiedAt: null, approvalStatus: "WAITLISTED" });
    const { invite: unverifiedInvite } = await activeOrgWithInvite({
      invitee: unverified,
      status: "active",
    });
    const testAccount = await seedUser({ approvalStatus: "WAITLISTED" });
    const { invite: testInvite } = await activeOrgWithInvite({
      invitee: testAccount,
      status: "active",
    });
    await db.adminUser.update({
      where: { id: testAccount.id },
      data: { isTestAccount: true },
    });

    mockSession({ email: missingEmail, id: "no-row" });
    const noAccount = await acceptOrgInvite(missingInvite.rawToken);
    mockSession({ email: stranger.email, id: stranger.id });
    const mismatch = await acceptOrgInvite(mismatchInvite.rawToken);
    mockSession(null);
    const signedOut = await acceptOrgInvite(mismatchInvite.rawToken);
    mockSession({ email: unverified.email, id: unverified.id });
    const notVerified = await acceptOrgInvite(unverifiedInvite.rawToken);
    mockSession({ email: testAccount.email, id: testAccount.id });
    const testDenied = await acceptOrgInvite(testInvite.rawToken);
    const garbage = await acceptOrgInvite(uniq("not-a-token"));

    expect(noAccount).toEqual({ ok: false, error: "invite_unavailable" });
    expect(mismatch).toEqual(noAccount);
    expect(signedOut).toEqual(noAccount);
    expect(notVerified).toEqual(noAccount);
    expect(testDenied).toEqual(noAccount);
    expect(garbage).toEqual(noAccount);
    expect(JSON.stringify(noAccount)).not.toMatch(/account|email/i);

    for (const id of [
      missingInvite.inviteId,
      mismatchInvite.inviteId,
      unverifiedInvite.inviteId,
      testInvite.inviteId,
    ]) {
      const row = await db.organizationInvite.findUnique({ where: { id } });
      expect(row?.acceptedAt).toBeNull();
    }
    expect(
      await db.organizationMember.count({
        where: { adminUserId: { in: [invitee.id, stranger.id, unverified.id, testAccount.id] } },
      })
    ).toBe(0);
  });

  it("refuses an expired or revoked token", async () => {
    const invitee = await seedUser({ approvalStatus: "WAITLISTED" });
    const { organizationId, owner, invite } = await activeOrgWithInvite({
      invitee,
      status: "active",
    });
    await db.organizationInvite.update({
      where: { id: invite.inviteId },
      data: { expiresAt: new Date(Date.now() - 1000) },
    });
    mockSession({ email: invitee.email, id: invitee.id });
    expect(await acceptOrgInvite(invite.rawToken)).toEqual({
      ok: false,
      error: "invite_unavailable",
    });

    mockSession({ email: owner.email, id: owner.id });
    const second = await createOrgInvite(organizationId, invitee.email, ["instructor"]);
    await revokeOrgInvite(organizationId, second.inviteId);
    mockSession({ email: invitee.email, id: invitee.id });
    expect(await acceptOrgInvite(second.rawToken)).toEqual({
      ok: false,
      error: "invite_unavailable",
    });
    expect(
      await db.organizationMember.count({ where: { organizationId, adminUserId: invitee.id } })
    ).toBe(0);
  });

  it("reactivates the same membership row", async () => {
    const invitee = await seedUser({ approvalStatus: "APPROVED" });
    const { organizationId, owner, invite } = await activeOrgWithInvite({
      invitee,
      status: "active",
      roles: ["instructor"],
    });
    mockSession({ email: invitee.email, id: invitee.id });
    await acceptOrgInvite(invite.rawToken);
    const first = await db.organizationMember.findUnique({
      where: { organizationId_adminUserId: { organizationId, adminUserId: invitee.id } },
    });
    mockSession({ email: owner.email, id: owner.id });
    await removeOrgMember(organizationId, invitee.id);
    const again = await createOrgInvite(organizationId, invitee.email, ["scheduler"]);
    mockSession({ email: invitee.email, id: invitee.id });
    await acceptOrgInvite(again.rawToken);
    const rows = await db.organizationMember.findMany({
      where: { organizationId, adminUserId: invitee.id },
    });
    expect(rows).toHaveLength(1);
    expect(rows[0]?.id).toBe(first?.id);
    expect(rows[0]?.removedAt).toBeNull();
    expect(rows[0]?.roles).toEqual(["scheduler"]);
  });

  it("does not demote an active sole owner who accepts an instructor invite", async () => {
    const owner = await seedUser();
    await asOperator();
    const { organizationId } = await createOrganizationAction({
      name: uniq("sole-owner-invite"),
      ownerAdminUserId: owner.id,
      timezone: "America/Denver",
    });
    await setOrganizationStatusAction(organizationId, "active");
    const invite = await insertDirectInvite({
      organizationId,
      email: owner.email,
      roles: ["instructor"],
      invitedByAdminUserId: owner.id,
    });
    mockSession({ email: owner.email, id: owner.id });
    const result = await acceptOrgInvite(invite.rawToken);
    expect(result.ok).toBe(true);
    const member = await db.organizationMember.findUnique({
      where: { organizationId_adminUserId: { organizationId, adminUserId: owner.id } },
    });
    expect(member?.removedAt).toBeNull();
    expect(member?.roles).toEqual(["owner"]);
    expect(
      await db.organizationMember.count({
        where: { organizationId, removedAt: null, roles: { has: "owner" } },
      })
    ).toBe(1);
    expect(
      (await db.organizationInvite.findUnique({ where: { id: invite.inviteId } }))?.acceptedAt
    ).not.toBeNull();
  });

  it("does not drop the last owner when a removed owner accepts a non-owner invite", async () => {
    const owner = await seedUser();
    const admin = await seedUser();
    await asOperator();
    const { organizationId } = await createOrganizationAction({
      name: uniq("last-owner-reactivate"),
      ownerAdminUserId: owner.id,
      timezone: "America/Denver",
    });
    await setOrganizationStatusAction(organizationId, "active");
    mockSession({ email: owner.email, id: owner.id });
    const adminInvite = await createOrgInvite(organizationId, admin.email, ["admin"]);
    mockSession({ email: admin.email, id: admin.id });
    await acceptOrgInvite(adminInvite.rawToken);
    await db.organizationMember.update({
      where: { organizationId_adminUserId: { organizationId, adminUserId: owner.id } },
      data: { removedAt: new Date() },
    });
    mockSession({ email: admin.email, id: admin.id });
    const invite = await createOrgInvite(organizationId, owner.email, ["instructor"]);
    mockSession({ email: owner.email, id: owner.id });
    const result = await acceptOrgInvite(invite.rawToken);
    expect(result.ok).toBe(true);
    const member = await db.organizationMember.findUnique({
      where: { organizationId_adminUserId: { organizationId, adminUserId: owner.id } },
    });
    expect(member?.removedAt).toBeNull();
    expect(member?.roles).toContain("owner");
    expect(
      await db.organizationMember.count({
        where: { organizationId, removedAt: null, roles: { has: "owner" } },
      })
    ).toBe(1);
    expect(
      (await db.organizationInvite.findUnique({ where: { id: invite.inviteId } }))?.acceptedAt
    ).not.toBeNull();
  });

  it("refuses an invite when the inviter can no longer grant its roles", async () => {
    const owner = await seedUser();
    const successor = await seedUser();
    const invitee = await seedUser({ approvalStatus: "WAITLISTED" });
    await asOperator();
    const { organizationId } = await createOrganizationAction({
      name: uniq("stale-inviter"),
      ownerAdminUserId: owner.id,
      timezone: "America/Denver",
    });
    await setOrganizationStatusAction(organizationId, "active");
    mockSession({ email: owner.email, id: owner.id });
    const successorInvite = await createOrgInvite(organizationId, successor.email, ["owner"]);
    mockSession({ email: successor.email, id: successor.id });
    await acceptOrgInvite(successorInvite.rawToken);
    mockSession({ email: owner.email, id: owner.id });
    const invite = await createOrgInvite(organizationId, invitee.email, ["owner"]);
    mockSession({ email: successor.email, id: successor.id });
    await setOrgMemberRoles(organizationId, owner.id, ["admin"]);
    const logs = spyLogs();
    mockSession({ email: invitee.email, id: invitee.id });
    const result = await acceptOrgInvite(invite.rawToken);
    logs.restore();
    expect(result).toEqual({ ok: false, error: "invite_unavailable" });
    expect(
      (await db.organizationInvite.findUnique({ where: { id: invite.inviteId } }))?.acceptedAt
    ).toBeNull();
    expect(
      await db.organizationMember.count({ where: { organizationId, adminUserId: invitee.id } })
    ).toBe(0);
    expect(logs.lines.join("\n")).not.toContain(invite.rawToken);
  });
});

describe("org role matrix and caps", () => {
  it("enforces who may grant roles, forbids empty roles, and keeps one owner", async () => {
    const owner = await seedUser();
    const admin = await seedUser();
    const instructor = await seedUser();
    await asOperator();
    const { organizationId } = await createOrganizationAction({
      name: uniq("roles"),
      ownerAdminUserId: owner.id,
      timezone: "America/Denver",
    });
    mockSession({ email: owner.email, id: owner.id });
    const adminInvite = await createOrgInvite(organizationId, admin.email, ["admin"]);
    const instructorInvite = await createOrgInvite(organizationId, instructor.email, ["instructor"]);
    mockSession({ email: admin.email, id: admin.id });
    await acceptOrgInvite(adminInvite.rawToken);
    mockSession({ email: instructor.email, id: instructor.id });
    await acceptOrgInvite(instructorInvite.rawToken);

    mockSession({ email: admin.email, id: admin.id });
    await expect(setOrgMemberRoles(organizationId, instructor.id, ["owner"])).rejects.toBeInstanceOf(
      OrgMutationError
    );
    await expect(setOrgMemberRoles(organizationId, instructor.id, ["admin"])).rejects.toMatchObject({
      code: "role_forbidden",
    });
    await expect(setOrgMemberRoles(organizationId, admin.id, ["owner"])).rejects.toMatchObject({
      code: "self_escalation",
    });
    expect(
      (
        await db.organizationMember.findUnique({
          where: { organizationId_adminUserId: { organizationId, adminUserId: admin.id } },
        })
      )?.roles
    ).toEqual(["admin"]);

    await setOrgMemberRoles(organizationId, instructor.id, ["scheduler", "instructor"]);
    expect(
      (
        await db.organizationMember.findUnique({
          where: { organizationId_adminUserId: { organizationId, adminUserId: instructor.id } },
        })
      )?.roles.sort()
    ).toEqual(["instructor", "scheduler"]);

    mockSession({ email: instructor.email, id: instructor.id });
    await expect(
      setOrgMemberRoles(organizationId, admin.id, ["instructor"])
    ).rejects.toThrow("NEXT_NOT_FOUND");

    mockSession({ email: owner.email, id: owner.id });
    await expect(setOrgMemberRoles(organizationId, instructor.id, [])).rejects.toMatchObject({
      code: "empty_roles",
    });
    await expect(setOrgMemberRoles(organizationId, owner.id, ["instructor"])).rejects.toMatchObject({
      code: "last_owner",
    });
    expect(
      (
        await db.organizationMember.findUnique({
          where: { organizationId_adminUserId: { organizationId, adminUserId: owner.id } },
        })
      )?.roles
    ).toEqual(["owner"]);

    await setOrgMemberRoles(organizationId, admin.id, ["owner"]);
    await setOrgMemberRoles(organizationId, owner.id, ["admin"]);
    const owners = await db.organizationMember.count({
      where: { organizationId, removedAt: null, roles: { has: "owner" } },
    });
    expect(owners).toBe(1);
    expect(
      (
        await db.organizationMember.findUnique({
          where: { organizationId_adminUserId: { organizationId, adminUserId: owner.id } },
        })
      )?.roles
    ).toEqual(["admin"]);
  });

  it("enforces operator-set member and daily invite caps", async () => {
    const owner = await seedUser();
    await asOperator();
    const { organizationId } = await createOrganizationAction({
      name: uniq("caps"),
      ownerAdminUserId: owner.id,
      timezone: "America/Denver",
      maxMembers: 1,
      dailyInviteCap: null,
    });
    mockSession({ email: owner.email, id: owner.id });
    await expect(
      createOrgInvite(organizationId, `${uniq("full")}@example.com`, ["instructor"])
    ).rejects.toMatchObject({ code: "max_members" });
    expect(await db.organizationInvite.count({ where: { organizationId } })).toBe(0);

    await asOperator();
    await setOrganizationCapsAction(organizationId, { maxMembers: null, dailyInviteCap: 1 });
    mockSession({ email: owner.email, id: owner.id });
    const day = new Date("2026-06-15T18:00:00.000Z");
    await createOrgInvite(organizationId, `${uniq("day")}@example.com`, ["instructor"], day);
    await expect(
      createOrgInvite(organizationId, `${uniq("day2")}@example.com`, ["instructor"], day)
    ).rejects.toMatchObject({ code: "daily_invite_cap" });
    // 01:00Z is still the previous evening in Denver. 07:00Z is the next Denver morning.
    const nextDay = new Date("2026-06-16T07:00:00.000Z");
    const later = await createOrgInvite(
      organizationId,
      `${uniq("nextday")}@example.com`,
      ["instructor"],
      nextDay
    );
    expect(later.inviteId).toBeTruthy();

    await asOperator();
    const { organizationId: raceOrg } = await createOrganizationAction({
      name: uniq("race-cap"),
      ownerAdminUserId: owner.id,
      timezone: "America/Denver",
      dailyInviteCap: 1,
    });
    mockSession({ email: owner.email, id: owner.id });
    const raced = await Promise.allSettled([
      createOrgInvite(raceOrg, `${uniq("p1")}@example.com`, ["instructor"]),
      createOrgInvite(raceOrg, `${uniq("p2")}@example.com`, ["instructor"]),
    ]);
    expect(raced.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(await db.organizationInvite.count({ where: { organizationId: raceOrg } })).toBe(1);

    mockSession({ email: owner.email, id: owner.id });
    await expect(
      setOrganizationCapsAction(raceOrg, { maxMembers: 5, dailyInviteCap: 5 })
    ).rejects.toThrow("NEXT_NOT_FOUND");
  });

  it("refuses a test-account member", async () => {
    const testOwner = await seedUser({ isTestAccount: true });
    await asOperator();
    await expect(
      createOrganizationAction({ name: uniq("test-owner"), ownerAdminUserId: testOwner.id })
    ).rejects.toMatchObject({ code: "test_account" });
    expect(await db.organization.count({ where: { members: { some: { adminUserId: testOwner.id } } } })).toBe(
      0
    );
  });

  it("does not let org-scope reach student, share, or join scope", () => {
    for (const rel of [
      "src/lib/student-scope.ts",
      "src/lib/share-access-scope.ts",
      "src/lib/join-scope.ts",
    ]) {
      const text = fs.readFileSync(path.join(process.cwd(), rel), "utf8");
      expect(text).not.toMatch(/org-scope|assertOrgRole|getActiveOrgRoles/);
    }
  });

  it("exempts /org-invite from the waitlist, email-verify, and 2FA gates", () => {
    expect(isApprovalExemptAdminPath("/org-invite/abc")).toBe(true);
    expect(isEmailVerifyExemptAdminPath("/org-invite/abc")).toBe(true);
    expect(is2faExemptAdminPath("/org-invite/abc")).toBe(true);
    expect(isApprovalExemptAdminPath("/admin/students")).toBe(false);
  });
});

describe("stage 2 staff invite rules", () => {
  it("refuses a scheduler or instructor who invites or sets roles", async () => {
    const owner = await seedUser();
    const scheduler = await seedUser();
    const instructor = await seedUser();
    const target = await seedUser();
    await asOperator();
    const { organizationId } = await createOrganizationAction({
      name: uniq("staff-gate"),
      ownerAdminUserId: owner.id,
      timezone: "America/Denver",
    });
    mockSession({ email: owner.email, id: owner.id });
    const schedulerInvite = await createOrgInvite(organizationId, scheduler.email, ["scheduler"]);
    const instructorInvite = await createOrgInvite(organizationId, instructor.email, ["instructor"]);
    mockSession({ email: scheduler.email, id: scheduler.id });
    await acceptOrgInvite(schedulerInvite.rawToken);
    mockSession({ email: instructor.email, id: instructor.id });
    await acceptOrgInvite(instructorInvite.rawToken);

    const before = await db.organizationInvite.count({ where: { organizationId } });
    mockSession({ email: scheduler.email, id: scheduler.id });
    await expect(
      createOrgInvite(organizationId, target.email, ["instructor"])
    ).rejects.toThrow("NEXT_NOT_FOUND");
    mockSession({ email: instructor.email, id: instructor.id });
    await expect(
      createOrgInvite(organizationId, `${uniq("inst-invite")}@example.com`, ["instructor"])
    ).rejects.toThrow("NEXT_NOT_FOUND");
    await expect(
      setOrgMemberRoles(organizationId, instructor.id, ["scheduler"])
    ).rejects.toThrow("NEXT_NOT_FOUND");
    expect(await db.organizationInvite.count({ where: { organizationId } })).toBe(before);
    expect(
      (
        await db.organizationMember.findUnique({
          where: { organizationId_adminUserId: { organizationId, adminUserId: instructor.id } },
        })
      )?.roles
    ).toEqual(["instructor"]);
  });

  it("does not trust a removed inviter", async () => {
    const owner = await seedUser();
    const invitee = await seedUser({ approvalStatus: "WAITLISTED" });
    await asOperator();
    const { organizationId } = await createOrganizationAction({
      name: uniq("removed-inviter"),
      ownerAdminUserId: owner.id,
      timezone: "America/Denver",
    });
    await setOrganizationStatusAction(organizationId, "active");
    mockSession({ email: owner.email, id: owner.id });
    const invite = await createOrgInvite(organizationId, invitee.email, ["instructor"]);
    await db.organizationMember.update({
      where: { organizationId_adminUserId: { organizationId, adminUserId: owner.id } },
      data: { removedAt: new Date() },
    });
    mockSession({ email: invitee.email, id: invitee.id });
    const result = await acceptOrgInvite(invite.rawToken);
    expect(result).toEqual({ ok: false, error: "invite_unavailable" });
    expect(
      (await db.organizationInvite.findUnique({ where: { id: invite.inviteId } }))?.acceptedAt
    ).toBeNull();
    expect(
      await db.organizationMember.count({ where: { organizationId, adminUserId: invitee.id } })
    ).toBe(0);
  });

  it("does not mark an already-approved tutor as approved via the organization", async () => {
    const owner = await seedUser();
    const invitee = await seedUser({ approvalStatus: "APPROVED" });
    await asOperator();
    const { organizationId } = await createOrganizationAction({
      name: uniq("already-approved"),
      ownerAdminUserId: owner.id,
      timezone: "America/Denver",
    });
    await setOrganizationStatusAction(organizationId, "active");
    mockSession({ email: owner.email, id: owner.id });
    const invite = await createOrgInvite(organizationId, invitee.email, ["instructor"]);
    mockSession({ email: invitee.email, id: invitee.id });
    const result = await acceptOrgInvite(invite.rawToken);
    expect(result).toEqual({ ok: true, refreshSession: false });
    const member = await db.organizationMember.findUnique({
      where: { organizationId_adminUserId: { organizationId, adminUserId: invitee.id } },
    });
    expect(member?.approvedViaOrg).toBe(false);
    expect((await db.adminUser.findUnique({ where: { id: invitee.id } }))?.approvalStatus).toBe(
      "APPROVED"
    );
  });

  it("uses the same unavailable result whether or not the invited email has an account", async () => {
    const owner = await seedUser();
    const existing = await seedUser({ approvalStatus: "WAITLISTED" });
    const missingEmail = `${uniq("missing-holder")}@example.com`;
    await asOperator();
    const { organizationId } = await createOrganizationAction({
      name: uniq("oracle"),
      ownerAdminUserId: owner.id,
      timezone: "America/Denver",
    });
    mockSession({ email: owner.email, id: owner.id });
    const hit = await createOrgInvite(organizationId, existing.email, ["instructor"]);
    const miss = await createOrgInvite(organizationId, missingEmail, ["instructor"]);
    await db.organizationInvite.update({
      where: { id: hit.inviteId },
      data: { expiresAt: new Date(Date.now() - 1000) },
    });
    await db.organizationInvite.update({
      where: { id: miss.inviteId },
      data: { expiresAt: new Date(Date.now() - 1000) },
    });

    mockSession({ email: existing.email, id: existing.id });
    const hitAccept = await acceptOrgInvite(hit.rawToken);
    mockSession({ email: missingEmail, id: "no-such-admin" });
    const missAccept = await acceptOrgInvite(miss.rawToken);
    expect(hitAccept).toEqual({ ok: false, error: "invite_unavailable" });
    expect(missAccept).toEqual(hitAccept);
    expect(JSON.stringify(hitAccept)).not.toMatch(/account/i);

    const hitView = await readOrgInviteForHolder(hit.rawToken);
    const missView = await readOrgInviteForHolder(miss.rawToken);
    expect(hitView.kind).toBe("expired");
    expect(missView.kind).toBe(hitView.kind);
    expect(JSON.stringify(hitView)).not.toMatch(/account/i);
    expect(JSON.stringify(missView)).not.toMatch(/account/i);
  });

  it("does not approve members who joined while the organization was pending", async () => {
    const owner = await seedUser();
    const invitee = await seedUser({ approvalStatus: "WAITLISTED" });
    await asOperator();
    const { organizationId } = await createOrganizationAction({
      name: uniq("activate-waitlist"),
      ownerAdminUserId: owner.id,
      timezone: "America/Denver",
    });
    mockSession({ email: owner.email, id: owner.id });
    const invite = await createOrgInvite(organizationId, invitee.email, ["scheduler"]);
    mockSession({ email: invitee.email, id: invitee.id });
    await acceptOrgInvite(invite.rawToken);
    await asOperator();
    await setOrganizationStatusAction(organizationId, "active");
    expect((await db.adminUser.findUnique({ where: { id: invitee.id } }))?.approvalStatus).toBe(
      "WAITLISTED"
    );
    expect(
      (
        await db.organizationMember.findUnique({
          where: { organizationId_adminUserId: { organizationId, adminUserId: invitee.id } },
        })
      )?.approvedViaOrg
    ).toBe(false);
  });

  it("resolves a verified owner and rejects a missing or unverified email the same way", async () => {
    const verified = await seedUser();
    const unverified = await seedUser({ emailVerifiedAt: null });
    const missing = `${uniq("no-owner")}@example.com`;
    const verifiedResult = await resolveVerifiedOrgOwner(verified.email);
    const unverifiedResult = await resolveVerifiedOrgOwner(unverified.email);
    const missingResult = await resolveVerifiedOrgOwner(missing);
    expect(verifiedResult).toEqual({ ok: true, adminUserId: verified.id });
    expect(unverifiedResult).toEqual({ ok: false, error: "no_verified_account" });
    expect(missingResult).toEqual(unverifiedResult);
    const testAccount = await seedUser({ isTestAccount: true });
    expect(await resolveVerifiedOrgOwner(testAccount.email)).toEqual({
      ok: false,
      error: "test_account",
    });
  });

  it("sends the organization name and role and does not log the token or the address", async () => {
    const sent = jest.fn().mockResolvedValue({ sent: true });
    setPlatformMailSenderForTests(sent);
    const lines: string[] = [];
    const spy = jest.spyOn(console, "log").mockImplementation((msg?: unknown) => {
      lines.push(String(msg));
    });
    const token = generateRawToken();
    const address = `${uniq("mail")}@example.com`;
    try {
      const result = await sendOrgInviteEmail({
        to: address,
        organizationName: "North Studio",
        roles: ["scheduler"],
        rawToken: token,
      });
      expect(result).toEqual({ sent: true });
    } finally {
      spy.mockRestore();
      setPlatformMailSenderForTests(null);
    }
    expect(sent).toHaveBeenCalledTimes(1);
    const message = sent.mock.calls[0][0] as { subject: string; text: string; to: string };
    expect(message.subject).toContain("North Studio");
    expect(message.text).toContain("North Studio");
    expect(message.text).toContain("Scheduler");
    expect(message.text).toContain(`/org-invite/${token}`);
    expect(message.to).toBe(address);
    const orgLines = lines.filter((line) => line.includes("[org]"));
    expect(lines.join("\n")).not.toContain(token);
    expect(orgLines.join("\n")).not.toMatch(/@/);
  });

  it("revokes the invitation when the email is not sent and does not show the mail error", async () => {
    const owner = await seedUser();
    const address = `${uniq("mail-fail")}@example.com`;
    await asOperator();
    const { organizationId } = await createOrganizationAction({
      name: uniq("mail-fail-org"),
      ownerAdminUserId: owner.id,
      timezone: "America/Denver",
    });
    mockSession({ email: owner.email, id: owner.id });
    setPlatformMailSenderForTests(async () => ({ sent: false, error: "smtp-host-down" }));
    const form = new FormData();
    form.set("organizationId", organizationId);
    form.set("email", address);
    form.append("roles", "instructor");
    try {
      await expect(inviteStaffAction(form)).rejects.toThrow(/error=mail_failed/);
    } finally {
      setPlatformMailSenderForTests(null);
    }
    const invite = await db.organizationInvite.findFirst({
      where: { organizationId, email: address },
    });
    expect(invite?.revokedAt).toBeInstanceOf(Date);
    expect(invite?.acceptedAt).toBeNull();
  });
});

describe("jwt refresh after org approval", () => {
  it("session update reloads approval without waiting out the throttle", async () => {
    const invitee = await seedUser({ approvalStatus: "WAITLISTED" });
    const owner = await seedUser();
    await asOperator();
    const { organizationId } = await createOrganizationAction({
      name: uniq("jwt"),
      ownerAdminUserId: owner.id,
      timezone: "America/Denver",
    });
    await setOrganizationStatusAction(organizationId, "active");
    mockSession({ email: owner.email, id: owner.id });
    const invite = await createOrgInvite(organizationId, invitee.email, ["instructor"]);
    mockSession({ email: invitee.email, id: invitee.id });
    const accepted = await acceptOrgInvite(invite.rawToken);
    expect(accepted).toEqual({ ok: true, refreshSession: true });

    const { authOptions } = jest.requireActual("@/auth-options") as typeof import("@/auth-options");
    const jwt = authOptions.callbacks!.jwt as (params: {
      token: Record<string, unknown>;
      user?: unknown;
      account?: unknown;
      trigger?: "signIn" | "signUp" | "update";
    }) => Promise<Record<string, unknown>>;
    const base = {
      sub: invitee.id,
      approvalStatus: "WAITLISTED",
      _roleCheckedAt: Date.now(),
      role: "TUTOR",
      isTestAccount: false,
      emailVerified: true,
    };
    const throttled = await jwt({
      token: { ...base },
      user: undefined,
      account: null,
    });
    expect(throttled.approvalStatus).toBe("WAITLISTED");
    const refreshed = await jwt({
      token: { ...base },
      user: undefined,
      account: null,
      trigger: "update",
    });
    expect(refreshed.approvalStatus).toBe("APPROVED");
  });
});

function capsForm(fields: Record<string, string>): FormData {
  const form = new FormData();
  for (const [key, value] of Object.entries(fields)) form.set(key, value);
  return form;
}

async function redirectedTo(run: () => Promise<void>): Promise<string> {
  try {
    await run();
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const prefix = "NEXT_REDIRECT:";
    if (message.startsWith(prefix)) return message.slice(prefix.length);
    throw err;
  }
  throw new Error("expected a redirect");
}

describe("saveOrganizationCapsAction", () => {
  it("stores null for no daily limit, a number when given, and refuses blank or invalid input", async () => {
    const owner = await seedUser();
    await asOperator();
    const { organizationId } = await createOrganizationAction({
      name: uniq("cap-form"),
      ownerAdminUserId: owner.id,
      timezone: "America/Denver",
    });
    const back = `/admin/orgs/${organizationId}`;
    const fields = {
      organizationId,
      maxMembers: "",
      returnTo: back,
    };

    expect(
      await redirectedTo(() =>
        saveOrganizationCapsAction(
          capsForm({ ...fields, unlimited: "1", dailyInviteCap: "25" })
        )
      )
    ).toBe(back);
    expect(
      (await db.organization.findUnique({ where: { id: organizationId } }))?.dailyInviteCap
    ).toBeNull();

    expect(
      await redirectedTo(() =>
        saveOrganizationCapsAction(
          capsForm({ ...fields, unlimited: "0", dailyInviteCap: "12" })
        )
      )
    ).toBe(back);
    expect(
      (await db.organization.findUnique({ where: { id: organizationId } }))?.dailyInviteCap
    ).toBe(12);

    for (const dailyInviteCap of ["", "0", "nope", "-3", "1.5"]) {
      expect(
        await redirectedTo(() =>
          saveOrganizationCapsAction(
            capsForm({ ...fields, unlimited: "0", dailyInviteCap })
          )
        )
      ).toBe(`${back}?error=invalid_cap`);
    }
    expect(
      (await db.organization.findUnique({ where: { id: organizationId } }))?.dailyInviteCap
    ).toBe(12);
  });
});

describe("sign-in landing", () => {
  it("opens the staff home for owner, admin, or scheduler, and the student list otherwise", async () => {
    const owner = await seedUser();
    const orgAdmin = await seedUser();
    const scheduler = await seedUser();
    const instructor = await seedUser();
    const tutor = await seedUser();
    await asOperator();
    const { organizationId } = await createOrganizationAction({
      name: uniq("landing"),
      ownerAdminUserId: owner.id,
      timezone: "America/Denver",
    });

    expect(await staffHomeLandingPath(owner.id)).toBe(
      `/admin/organization/${organizationId}`
    );
    expect(await staffHomeLandingPath(tutor.id)).toBeNull();

    await db.organizationMember.createMany({
      data: [
        { organizationId, adminUserId: orgAdmin.id, roles: ["admin"], approvedViaOrg: false },
        {
          organizationId,
          adminUserId: scheduler.id,
          roles: ["scheduler"],
          approvedViaOrg: false,
        },
        {
          organizationId,
          adminUserId: instructor.id,
          roles: ["instructor"],
          approvedViaOrg: false,
        },
      ],
    });
    expect(await staffHomeLandingPath(orgAdmin.id)).toBe(
      `/admin/organization/${organizationId}`
    );
    expect(await staffHomeLandingPath(scheduler.id)).toBe(
      `/admin/organization/${organizationId}`
    );
    expect(await staffHomeLandingPath(instructor.id)).toBeNull();

    await db.organizationMember.update({
      where: { organizationId_adminUserId: { organizationId, adminUserId: owner.id } },
      data: { roles: ["owner", "instructor"] },
    });
    expect(await staffHomeLandingPath(owner.id)).toBe(
      `/admin/organization/${organizationId}`
    );

    await asOperator();
    const second = await createOrganizationAction({
      name: uniq("landing-two"),
      ownerAdminUserId: scheduler.id,
      timezone: "America/Denver",
    });
    expect(await staffHomeLandingPath(scheduler.id)).toBe("/admin/organization");

    await db.organizationMember.update({
      where: {
        organizationId_adminUserId: { organizationId, adminUserId: scheduler.id },
      },
      data: { removedAt: new Date() },
    });
    expect(await staffHomeLandingPath(scheduler.id)).toBe(
      `/admin/organization/${second.organizationId}`
    );
    expect(await staffHomeLandingPath(instructor.id)).toBeNull();
  });
});
