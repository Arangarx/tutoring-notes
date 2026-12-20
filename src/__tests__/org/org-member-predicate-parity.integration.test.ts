/**
 * @jest-environment node
 *
 * Prisma where-form and runtime membership checks agree over a matrix of
 * member rows. Oracle: the seeded row fields, not a copied predicate.
 */
import { db } from "@/lib/db";
import {
  currentActiveOrgMemberWhere,
  isCurrentActiveOrgMember,
} from "@/lib/org-appointment-scope";
import { uniq } from "../helpers/unique-test-token";

type MatrixRow = {
  removed: boolean;
  approvalStatus: "APPROVED" | "WAITLISTED" | "REJECTED";
  testAccount: boolean;
  expected: boolean;
};

const MATRIX: MatrixRow[] = [
  { removed: false, approvalStatus: "APPROVED", testAccount: false, expected: true },
  { removed: true, approvalStatus: "APPROVED", testAccount: false, expected: false },
  { removed: false, approvalStatus: "WAITLISTED", testAccount: false, expected: false },
  { removed: false, approvalStatus: "REJECTED", testAccount: false, expected: false },
  { removed: false, approvalStatus: "APPROVED", testAccount: true, expected: false },
  { removed: true, approvalStatus: "WAITLISTED", testAccount: true, expected: false },
];

describe("currentActiveOrgMemberWhere parity", () => {
  it("the Prisma where-form and the runtime membership check agree on every matrix row", async () => {
    const owner = await db.adminUser.create({
      data: {
        email: `${uniq("parity-owner")}@example.com`,
        role: "TUTOR",
        approvalStatus: "APPROVED",
        emailVerifiedAt: new Date("2026-01-01"),
        isTestAccount: false,
      },
    });
    const org = await db.organization.create({
      data: {
        name: `Org ${uniq("parity")}`,
        status: "active",
        timezone: "America/Denver",
        createdByOperatorId: "org-operator@example.com",
        members: { create: [{ adminUserId: owner.id, roles: ["owner"] }] },
      },
    });

    for (const row of MATRIX) {
      const admin = await db.adminUser.create({
        data: {
          email: `${uniq("parity-m")}@example.com`,
          role: "TUTOR",
          approvalStatus: row.approvalStatus,
          emailVerifiedAt: new Date("2026-01-01"),
          isTestAccount: row.testAccount,
        },
      });
      const member = await db.organizationMember.create({
        data: {
          organizationId: org.id,
          adminUserId: admin.id,
          roles: ["instructor"],
          removedAt: row.removed ? new Date("2026-06-01T00:00:00.000Z") : null,
        },
      });
      const found = await db.organizationMember.findFirst({
        where: { id: member.id, ...currentActiveOrgMemberWhere() },
        select: { id: true },
      });
      expect(found != null).toBe(row.expected);
      expect(
        isCurrentActiveOrgMember({
          removedAt: member.removedAt,
          approved: row.approvalStatus === "APPROVED",
          testAccount: row.testAccount,
          orgStatus: "active",
        })
      ).toBe(row.expected);
    }
  });
});
