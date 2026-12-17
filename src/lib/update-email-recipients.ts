import { db } from "@/lib/db";
import { normalizeEmail } from "@/lib/normalize-email";

/**
 * Emails an update may be sent to: the stored parent address, the connected
 * account holder's email, and any pending claim-invite target.
 */
export async function storedUpdateRecipientEmails(studentId: string): Promise<Set<string>> {
  const student = await db.student.findUnique({
    where: { id: studentId },
    select: {
      parentEmail: true,
      learnerProfile: { select: { accountHolder: { select: { email: true } } } },
    },
  });
  const emails = new Set<string>();
  const add = (value: string | null | undefined) => {
    const normalized = normalizeEmail(value ?? "");
    if (normalized) emails.add(normalized);
  };
  add(student?.parentEmail);
  add(student?.learnerProfile?.accountHolder?.email);
  const invites = await db.studentClaimInvite.findMany({
    where: {
      studentId,
      claimedAt: null,
      revokedAt: null,
      expiresAt: { gt: new Date() },
    },
    select: { intendedEmail: true },
  });
  for (const invite of invites) add(invite.intendedEmail);
  return emails;
}
