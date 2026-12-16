import "server-only";

/**
 * B1 tutor signup-waitlist — approval gate library.
 *
 * COST-GATING: WAITLISTED tutors MUST NOT incur any external cost
 * (Blob uploads, OpenAI/Whisper calls, whiteboard sessions).
 *
 * Log prefix: [tap] (tutor approval)
 *
 * Usage pattern on every cost chokepoint:
 *   await assertTutorApproved(adminUserId);
 *
 * The assertion runs AFTER the ownership check (assertOwnsStudent /
 * assertOwnsWhiteboardSession) so the ownership error surfaces first
 * and the approval error only fires for the session owner.
 *
 * Deferred: email notifications, self-service revocation.
 * See feat/signup-waitlist smokebook for full TODO list.
 */

import { db } from "@/lib/db";
import { normalizeEmail } from "@/lib/normalize-email";
import type { Prisma, TutorApprovalStatus } from "@prisma/client";

// ---------------------------------------------------------------------------
// Typed error so callers can distinguish approval failures from other errors
// ---------------------------------------------------------------------------

export class TutorNotApprovedError extends Error {
  readonly code = "TUTOR_NOT_APPROVED" as const;
  readonly adminUserId: string;
  readonly status: TutorApprovalStatus;

  constructor(adminUserId: string, status: TutorApprovalStatus) {
    super(
      `Tutor account is not yet approved (status=${status}). ` +
        `Please wait for an operator to approve your account.`
    );
    this.name = "TutorNotApprovedError";
    this.adminUserId = adminUserId;
    this.status = status;
  }
}

// ---------------------------------------------------------------------------
// Signup allowlist — pre-approve by normalized email
// ---------------------------------------------------------------------------

export type SignupApprovalResolution =
  | { status: "WAITLISTED" }
  | { status: "APPROVED"; approvedByAdminId: string };

/**
 * Resolve signup approval from TutorEmailAllowlist.
 * Allowlisted emails → APPROVED at create time (email verify + 2FA still required).
 */
export async function resolveSignupApproval(
  email: string
): Promise<SignupApprovalResolution> {
  const normalized = normalizeEmail(email);
  const row = await db.tutorEmailAllowlist.findUnique({
    where: { email: normalized },
    select: { createdByAdminId: true },
  });
  if (!row) {
    return { status: "WAITLISTED" };
  }
  return { status: "APPROVED", approvedByAdminId: row.createdByAdminId };
}

export type TutorEmailAllowlistEntry = {
  id: string;
  email: string;
  createdAt: Date;
};

export async function listTutorEmailAllowlist(): Promise<TutorEmailAllowlistEntry[]> {
  return db.tutorEmailAllowlist.findMany({
    select: { id: true, email: true, createdAt: true },
    orderBy: { createdAt: "asc" },
  });
}

export async function addTutorEmailAllowlistEntry(
  email: string,
  operatorId: string
): Promise<TutorEmailAllowlistEntry> {
  const normalized = normalizeEmail(email);
  const row = await db.tutorEmailAllowlist.create({
    data: {
      email: normalized,
      createdByAdminId: operatorId,
    },
    select: { id: true, email: true, createdAt: true },
  });

  console.log(
    `[tap] tap=${operatorId} action=allowlist_add email=${normalized}`
  );

  return row;
}

export async function removeTutorEmailAllowlistEntry(id: string): Promise<void> {
  await db.tutorEmailAllowlist.delete({ where: { id } });
}

// ---------------------------------------------------------------------------
// Core helpers
// ---------------------------------------------------------------------------

/**
 * Returns the current approvalStatus for an AdminUser row.
 * Returns null if the row does not exist.
 */
export async function getTutorApprovalStatus(
  adminUserId: string
): Promise<TutorApprovalStatus | null> {
  const row = await db.adminUser.findUnique({
    where: { id: adminUserId },
    select: { approvalStatus: true },
  });
  return row?.approvalStatus ?? null;
}

/**
 * Returns true iff the tutor's approvalStatus is APPROVED.
 * Returns false for WAITLISTED, REJECTED, or non-existent rows.
 */
export async function isTutorApproved(adminUserId: string): Promise<boolean> {
  const status = await getTutorApprovalStatus(adminUserId);
  return status === "APPROVED";
}

/**
 * Asserts the tutor is APPROVED.
 * Throws TutorNotApprovedError if not APPROVED (WAITLISTED, REJECTED, or row missing).
 *
 * MUST be called on every external-cost chokepoint, after ownership assertion.
 *
 * @param adminUserId - AdminUser.id of the tutor initiating the cost
 */
export async function assertTutorApproved(
  adminUserId: string,
  options?: { surface?: string }
): Promise<void> {
  const status = await getTutorApprovalStatus(adminUserId);

  if (status === "APPROVED") return;

  const effectiveStatus: TutorApprovalStatus = status ?? "WAITLISTED";

  console.log(
    `[tap] tap=${adminUserId} action=assert_rejected status=${effectiveStatus}`
  );

  const { logProductEvent } = await import("@/lib/observability/product-events");
  await logProductEvent({
    kind: "TUTOR_WAITLIST_BLOCKED",
    adminUserId,
    metadata: { surface: options?.surface ?? "tutor_approval_gate" },
  });

  throw new TutorNotApprovedError(adminUserId, effectiveStatus);
}

// ---------------------------------------------------------------------------
// Operator action: approve a tutor
// ---------------------------------------------------------------------------

export type ApproveTutorOptions = {
  /** When set, the [tap] line records which org invite caused the approval. */
  viaOrg?: { organizationId: string; inviteId: string };
  /**
   * Run the conditional update on this transaction client.
   * Product-event insert is skipped so the caller can write it after commit.
   */
  client?: Prisma.TransactionClient;
};

/**
 * Approve a WAITLISTED tutor.
 * Conditional updateMany: only a row still WAITLISTED changes (count 0 = no-op).
 * REJECTED and operator-revoked races that leave a non-WAITLISTED status stay put.
 *
 * Caller MUST run requireOperator() before calling this, except the org-invite
 * accept path which passes the inviter id and checks org status in the same transaction.
 *
 * @param adminUserId  - AdminUser.id of the tutor to approve
 * @param operatorId   - AdminUser.id stored on approvedByAdminId (operator, or the inviter)
 */
/**
 * Credentials signup stays WAITLISTED until the confirm link is consumed.
 * An allowlisted address is approved in that same transaction.
 */
export async function applyAllowlistApprovalOnVerify(
  adminUserId: string,
  email: string,
  tx: Prisma.TransactionClient
): Promise<void> {
  const approval = await resolveSignupApproval(email);
  if (approval.status !== "APPROVED") return;
  const result = await approveTutor(adminUserId, approval.approvedByAdminId, { client: tx });
  if (!result.approved) return;
  console.log(
    `[tap] tap=${adminUserId} action=allowlist_signup_approved via=email_verified`
  );
}

export async function approveTutor(
  adminUserId: string,
  operatorId: string,
  options?: ApproveTutorOptions
): Promise<{ approved: boolean }> {
  const client = options?.client ?? db;
  const result = await client.adminUser.updateMany({
    where: { id: adminUserId, approvalStatus: "WAITLISTED" },
    data: {
      approvalStatus: "APPROVED",
      approvedAt: new Date(),
      approvedByAdminId: operatorId,
    },
  });

  if (result.count !== 1) {
    return { approved: false };
  }

  const via = options?.viaOrg
    ? ` approvedVia org=${options.viaOrg.organizationId} inv=${options.viaOrg.inviteId.slice(0, 8)}`
    : "";
  console.log(
    `[tap] tap=${adminUserId} action=approved byOperator=${operatorId}${via}`
  );

  if (!options?.client) {
    const { logProductEvent } = await import("@/lib/observability/product-events");
    await logProductEvent({
      kind: "TUTOR_APPROVED",
      adminUserId,
      metadata: { operatorId },
    });
  }

  return { approved: true };
}

/**
 * Reject a WAITLISTED tutor.
 * Sets approvalStatus=REJECTED. Idempotent if already REJECTED.
 *
 * Caller MUST run requireOperator() before calling this.
 */
export async function rejectTutor(
  adminUserId: string,
  operatorId: string
): Promise<void> {
  const existing = await db.adminUser.findUnique({
    where: { id: adminUserId },
    select: { approvalStatus: true },
  });

  if (!existing) {
    throw new Error(`Tutor account not found: ${adminUserId}`);
  }

  if (existing.approvalStatus === "REJECTED") {
    console.log(
      `[tap] tap=${adminUserId} action=reject_idempotent byOperator=${operatorId}`
    );
    return;
  }

  await db.adminUser.update({
    where: { id: adminUserId },
    data: {
      approvalStatus: "REJECTED",
      approvedAt: null,
      approvedByAdminId: null,
    },
  });

  console.log(
    `[tap] tap=${adminUserId} action=rejected byOperator=${operatorId}`
  );
}

export type RevokeTutorApprovalOptions = {
  /** Run the status update on this transaction client. */
  client?: Prisma.TransactionClient;
  /**
   * When true, only a row that is still APPROVED changes.
   * Any other status is left alone and is not logged.
   */
  onlyIfApproved?: boolean;
};

/**
 * Revoke an APPROVED tutor's access.
 * Sets approvalStatus=WAITLISTED so the operator can re-approve later.
 * Does not delete the AdminUser row.
 *
 * Caller MUST run requireOperator() before calling this.
 * This is the only writer of a revoke (approval status back to WAITLISTED).
 */
export async function revokeTutorApproval(
  adminUserId: string,
  operatorId: string,
  options?: RevokeTutorApprovalOptions
): Promise<{ revoked: boolean }> {
  const client = options?.client ?? db;
  const data = {
    approvalStatus: "WAITLISTED" as const,
    approvedAt: null,
    approvedByAdminId: null,
  };
  if (options?.onlyIfApproved) {
    const result = await client.adminUser.updateMany({
      where: { id: adminUserId, approvalStatus: "APPROVED" },
      data,
    });
    if (result.count !== 1) return { revoked: false };
  } else {
    await client.adminUser.update({
      where: { id: adminUserId },
      data,
    });
  }

  console.log(
    `[tap] tap=${adminUserId} action=revoked to=WAITLISTED byOperator=${operatorId}`
  );
  return { revoked: true };
}

// ---------------------------------------------------------------------------
// Operator query: list WAITLISTED tutors
// ---------------------------------------------------------------------------

export type WaitlistedTutor = {
  id: string;
  email: string;
  displayName: string | null;
  createdAt: Date;
};

export async function listWaitlistedTutors(): Promise<WaitlistedTutor[]> {
  return db.adminUser.findMany({
    where: { approvalStatus: "WAITLISTED", isTestAccount: false },
    select: {
      id: true,
      email: true,
      displayName: true,
      createdAt: true,
    },
    orderBy: { createdAt: "asc" },
  });
}

export type ApprovedTutor = WaitlistedTutor;

export async function listApprovedTutors(): Promise<ApprovedTutor[]> {
  return db.adminUser.findMany({
    where: { approvalStatus: "APPROVED", isTestAccount: false },
    select: {
      id: true,
      email: true,
      displayName: true,
      createdAt: true,
    },
    orderBy: { createdAt: "asc" },
  });
}
