import type { OrgRole, Prisma } from "@prisma/client";

/**
 * Current active org member: not removed, APPROVED, and not a test account.
 * Test-account rule: a test account is never a current active member, even
 * when the row is APPROVED. Booking, learner-page admission, and session
 * access all use this. Organization status is checked by the caller.
 */
export function currentActiveOrgMemberWhere(
  adminUserId?: string
): Prisma.OrganizationMemberWhereInput {
  return {
    ...(adminUserId ? { adminUserId } : {}),
    removedAt: null,
    adminUser: { approvalStatus: "APPROVED", isTestAccount: false },
  };
}

/** Runtime form of `currentActiveOrgMemberWhere`, plus the org must be active. */
export function isCurrentActiveOrgMember(member: {
  removedAt: Date | null;
  approved: boolean;
  testAccount: boolean;
  orgStatus: "pending" | "active" | "suspended";
}): boolean {
  return (
    member.removedAt == null &&
    member.approved &&
    !member.testAccount &&
    member.orgStatus === "active"
  );
}

/** Session and learner-page roles that may open org teaching surfaces. */
export const ORG_SESSION_ACCESS_ROLES: readonly OrgRole[] = [
  "owner",
  "admin",
  "instructor",
];

export function hasOrgSessionAccessRole(roles: readonly OrgRole[]): boolean {
  return roles.some((role) => ORG_SESSION_ACCESS_ROLES.includes(role));
}

/**
 * The one membership rule for "may teach appointments": current active member
 * who holds the instructor role. Spread it into an `OrganizationMember` where,
 * with or without a member id. It does not check the organization's status;
 * booking and entry gates do that.
 */
export function activeOrgInstructorMemberWhere(
  adminUserId?: string
): Prisma.OrganizationMemberWhereInput {
  return {
    ...currentActiveOrgMemberWhere(adminUserId),
    roles: { has: "instructor" },
  };
}

/** Owner, admin, and scheduler. Instructors are not included. */
export const STAFF_HOME_ROLES: readonly OrgRole[] = ["owner", "admin", "scheduler"];

/**
 * Staff (owner, admin, scheduler) see every organization appointment.
 * A viewer who holds none of those roles is instructor-only.
 */
export function orgAppointmentListScope(roles: readonly OrgRole[]): "staff" | "instructor" {
  return roles.some((role) => STAFF_HOME_ROLES.includes(role)) ? "staff" : "instructor";
}

/**
 * Staff ignore `?learner=`. An instructor-only viewer applies a non-empty id
 * as a row filter. An unknown or unbooked id matches nothing; callers must
 * not turn that into a different status, which would reveal whether the id exists.
 */
export function orgLearnerFilterForViewer(
  roles: readonly OrgRole[],
  learnerId: string | null | undefined
): string | undefined {
  if (orgAppointmentListScope(roles) === "staff") return undefined;
  const trimmed = typeof learnerId === "string" ? learnerId.trim() : "";
  return trimmed.length > 0 ? trimmed : undefined;
}
