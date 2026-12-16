import { notFound, redirect } from "next/navigation";
import { getServerSession } from "next-auth";
import { authOptions } from "@/auth-options";
import { evaluateAdminAccessGate } from "@/lib/admin-routing";
import { getAdminByEmail } from "@/lib/auth-db";
import { db, withDbRetry } from "@/lib/db";
import { assertStudentNotErased } from "@/lib/erasure/assert-student-not-erased";
import { isEnvAdminEmail } from "@/lib/env-admin";
import { isEnvAdminId } from "@/lib/env-admin-id";

/** `pre-2fa` still enforces approval and email-verify. Enrollment uses it. */
export type StudentScopeGate = "full" | "pre-2fa";

/** Who is viewing the admin UI — DB-backed tutor, legacy env-only login, or nobody. */
export type StudentScope =
  | { kind: "admin"; adminId: string; email: string }
  | { kind: "env"; email: string }
  | { kind: "none" };

export async function getStudentScope(options?: {
  gate?: StudentScopeGate;
}): Promise<StudentScope> {
  const session = await getServerSession(authOptions);
  const email = session?.user?.email?.trim().toLowerCase();
  if (!email) return { kind: "none" };

  const admin = await withDbRetry(() => getAdminByEmail(email), { label: "getStudentScope" });
  if (!admin) {
    if (isEnvAdminEmail(email)) return { kind: "env", email };
    return { kind: "none" };
  }

  const user = session?.user;
  if (isEnvAdminId(user?.id)) {
    return { kind: "admin", adminId: admin.id, email: admin.email };
  }

  const gate = options?.gate ?? "full";
  const decision = evaluateAdminAccessGate({
    sub: user?.id,
    approvalStatus: admin.approvalStatus,
    emailVerified: admin.emailVerifiedAt != null,
    isTestAccount: user?.isTestAccount === true,
    isImpersonating: user?.isImpersonating === true,
    twoFactorVerified: gate === "pre-2fa" ? true : user?.twoFactorVerified === true,
  });
  if (!decision.ok) {
    console.log(
      `[tap] tap=${admin.id} action=gate_rejected reason=${decision.reason} surface=scope`
    );
    redirect(decision.redirect);
  }

  return { kind: "admin", adminId: admin.id, email: admin.email };
}

/** Use in server components / actions that must have a logged-in tutor or env admin. */
export async function requireStudentScope(options?: {
  gate?: StudentScopeGate;
}): Promise<Exclude<StudentScope, { kind: "none" }>> {
  const scope = await getStudentScope(options);
  if (scope.kind === "none") redirect("/login");
  return scope;
}

/** Prisma `where` for listing/creating students for this scope. */
export function envOnlyNullOwnerWhere(): { adminUserId: null; organizationId: null } {
  return { adminUserId: null, organizationId: null };
}

/**
 * Env-admin outbox filter. EmailMessage has no organizationId, so this is not
 * the student helper and must not be a spread of it.
 */
export function envOnlyEmailMessageWhere(): { adminUserId: null } {
  return { adminUserId: null };
}

export function studentsWhereForScope(
  scope: Exclude<StudentScope, { kind: "none" }>
): { adminUserId: string } | { adminUserId: null; organizationId: null } {
  if (scope.kind === "admin") return { adminUserId: scope.adminId };
  return envOnlyNullOwnerWhere();
}

export function canAccessStudentRow(
  scope: Exclude<StudentScope, { kind: "none" }>,
  student: { adminUserId: string | null; organizationId: string | null }
): boolean {
  if (scope.kind === "admin") return student.adminUserId === scope.adminId;
  return student.adminUserId === null && student.organizationId === null;
}

/** Call at the start of server actions that mutate a student by id. */
export async function assertOwnsStudent(studentId: string): Promise<void> {
  const scope = await requireStudentScope();
  const student = await withDbRetry(
    () =>
      db.student.findUnique({
        where: { id: studentId },
        select: { adminUserId: true, organizationId: true },
      }),
    { label: "assertOwnsStudent" }
  );
  if (!student || !canAccessStudentRow(scope, student)) notFound();
}

/**
 * Ownership + erasure guard for student-scoped mutations and content mints.
 *
 * Calls assertOwnsStudent first (multi-tenant ownership), then
 * assertStudentNotErased (erasure access suspension — tombstone OR active
 * ErasureJob). Aligns the tutor-content gate with the session-start gate
 * so the same predicate covers all tutor-facing affordances (ER-3 BLOCKER H).
 *
 * Use this instead of assertOwnsStudent on every action that creates,
 * updates, or deletes student content (notes, share links, audio uploads,
 * claim-invite mints, etc.).
 */
export async function assertOwnsMutableStudent(studentId: string): Promise<void> {
  await assertOwnsStudent(studentId);
  await assertStudentNotErased(studentId);
}
