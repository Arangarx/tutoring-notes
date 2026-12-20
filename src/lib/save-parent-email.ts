/**
 * Canonical parent-email save: ownership/erasure, approval, format, daily cap.
 * `saveParentEmail` and claim-invite minting both store a new address through here.
 */

import { revalidatePath } from "next/cache";
import { db } from "@/lib/db";
import { assertOwnsMutableStudent, getStudentScope } from "@/lib/student-scope";
import { assertTutorApproved, TutorNotApprovedError } from "@/lib/tutor-approval-scope";
import { checkParentEmailSaveRateLimit } from "@/lib/auth-rate-limit";
import { normalizeEmail } from "@/lib/normalize-email";
import { PARENT_EMAIL_SAVE_CAP_MESSAGE } from "@/lib/pilot-caps";
import { isValidEmail } from "@/lib/is-valid-email";

export type SaveParentEmailResult = { ok: true } | { ok: false; error: string };

export async function saveParentEmail(
  studentId: string,
  email: string
): Promise<SaveParentEmailResult> {
  await assertOwnsMutableStudent(studentId);
  const scope = await getStudentScope();
  const adminUserId = scope.kind === "admin" ? scope.adminId : null;
  if (!adminUserId) return { ok: false, error: "You need to be signed in as a tutor." };
  try {
    await assertTutorApproved(adminUserId);
  } catch (err) {
    if (err instanceof TutorNotApprovedError) return { ok: false, error: err.message };
    throw err;
  }
  const normalized = normalizeEmail(email);
  if (!normalized || !isValidEmail(normalized)) {
    return { ok: false, error: "Enter a valid email address." };
  }
  const gate = await checkParentEmailSaveRateLimit(adminUserId);
  if (!gate.allowed) return { ok: false, error: PARENT_EMAIL_SAVE_CAP_MESSAGE };
  await db.student.update({
    where: { id: studentId },
    data: { parentEmail: normalized },
  });
  revalidatePath(`/admin/students/${studentId}`);
  return { ok: true };
}
