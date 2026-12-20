/**
 * POST /api/students/[studentId]/claim-invites
 *
 * Tutor mints a claim invite for a student. Requires AdminUser (NextAuth) session.
 * Stores SHA-256 hash of the raw token (§6.4 hash-only storage).
 */

import { NextRequest, NextResponse } from "next/server";
import { db } from "@/lib/db";
import { requireStudentScope, tutorApiScopeDenial } from "@/lib/student-scope";
import { assertStudentNotErasedApi } from "@/lib/erasure/assert-student-not-erased";
import { mintStudentClaimInvite, reinviteTargetKind } from "@/lib/claim-invite-service";
import { normalizeEmail } from "@/lib/normalize-email";
import { PARENT_EMAIL_SAVE_CAP_MESSAGE } from "@/lib/pilot-caps";
import { rosterPendingDisplayLabel } from "@/lib/roster-invite-target";
import { saveParentEmail } from "@/lib/save-parent-email";
import { isValidEmail } from "@/lib/is-valid-email";

export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ studentId: string }> }
) {
  const denied = await tutorApiScopeDenial();
  if (denied) return denied;
  const scope = await requireStudentScope();
  if (scope.kind !== "admin") {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }

  const adminUserId = scope.adminId;
  const { studentId } = await params;

  const student = await db.student.findUnique({
    where: { id: studentId },
    select: {
      id: true,
      adminUserId: true,
      learnerProfileId: true,
      parentEmail: true,
      name: true,
    },
  });

  if (!student || student.adminUserId !== adminUserId) {
    return NextResponse.json({ error: "not_found" }, { status: 404 });
  }

  if (student.learnerProfileId) {
    return NextResponse.json(
      { error: "student_already_claimed" },
      { status: 409 }
    );
  }

  const erasureBlockedResponse = await assertStudentNotErasedApi(studentId);
  if (erasureBlockedResponse) return erasureBlockedResponse;

  let body: { inviteEmail?: string } = {};
  try {
    body = (await req.json()) as { inviteEmail?: string };
  } catch {
    body = {};
  }

  let recipientEmail = student.parentEmail?.trim() ?? "";
  if (!recipientEmail) {
    recipientEmail = normalizeEmail(String(body.inviteEmail ?? ""));
    if (!isValidEmail(recipientEmail)) {
      return NextResponse.json({ error: "missing_invite_email" }, { status: 422 });
    }
    const saved = await saveParentEmail(studentId, recipientEmail);
    if (!saved.ok) {
      const status = saved.error === PARENT_EMAIL_SAVE_CAP_MESSAGE ? 429 : 400;
      return NextResponse.json({ error: saved.error }, { status });
    }
  }

  const inviteLabel = rosterPendingDisplayLabel({
    ...student,
    parentEmail: recipientEmail,
  });

  try {
    const minted = await mintStudentClaimInvite({
      studentId,
      adminUserId,
      recipientEmail,
      targetKind: await reinviteTargetKind(student),
      studentDisplayName: inviteLabel,
      sendEmail: true,
    });

    return NextResponse.json({
      inviteLink: minted.inviteLink,
      emailSent: minted.emailSent,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : "";
    if (message === "too_many_pending_invites") {
      return NextResponse.json(
        { error: "too_many_pending_invites" },
        { status: 429 }
      );
    }
    if (message === "tutor_daily_claim_cap") {
      return NextResponse.json({ error: "tutor_daily_claim_cap" }, { status: 429 });
    }
    throw err;
  }
}
