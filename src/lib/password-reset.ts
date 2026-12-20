import { createHash, randomBytes } from "node:crypto";
import { db } from "@/lib/db";
import { getAdminByEmail, hasAdminUsers, updateAdminPassword } from "@/lib/auth-db";
import { sendPlatformMail } from "@/lib/email";
import {
  beginOutboundMailAttempt,
  gateUserOutboundMail,
  trustedIpFromIncomingHeaders,
} from "@/lib/outbound-mail-gate";
import { isValidEmail } from "@/lib/is-valid-email";
import { getPublicBaseUrl } from "@/lib/public-url";
import { validatePasswordStrength } from "@/lib/password-strength";
import { revokeAllAdminTrustedDevices } from "@/lib/admin-trusted-device";

const TOKEN_BYTES = 32;
const RESET_TTL_MS = 60 * 60 * 1000; // 1 hour

export function hashResetToken(rawToken: string): string {
  return createHash("sha256").update(rawToken, "utf8").digest("hex");
}

export function generateRawResetToken(): string {
  return randomBytes(TOKEN_BYTES).toString("hex");
}

/**
 * If DB admin exists for email, creates token and sends reset email.
 * Returns whether an email was attempted (caller still uses generic UX).
 */
export async function requestPasswordReset(email: string): Promise<{
  emailed: boolean;
  mailUnavailable?: boolean;
}> {
  const normalized = email.trim().toLowerCase();
  if (!normalized || !isValidEmail(normalized)) return { emailed: false };

  const clientIp = await trustedIpFromIncomingHeaders();
  if ((await beginOutboundMailAttempt(clientIp)).unavailable) {
    return { emailed: false, mailUnavailable: true };
  }

  const hasDb = await hasAdminUsers();
  if (!hasDb) return { emailed: false };

  const admin = await getAdminByEmail(normalized);
  if (!admin) return { emailed: false };

  const mailGate = await gateUserOutboundMail("tutor-forgot", normalized);
  if (!mailGate.allowed) {
    return { emailed: false, mailUnavailable: mailGate.scope === "global" };
  }

  await db.passwordResetToken.deleteMany({
    where: { email: normalized, usedAt: null },
  });

  const raw = generateRawResetToken();
  const tokenHash = hashResetToken(raw);
  const expiresAt = new Date(Date.now() + RESET_TTL_MS);

  await db.passwordResetToken.create({
    data: { email: normalized, tokenHash, expiresAt },
  });

  const base = getPublicBaseUrl();
  const url = `${base}/reset-password?token=${encodeURIComponent(raw)}`;

  const result = await sendPlatformMail({
    to: normalized,
    subject: "Reset your Tutoring Notes password",
    text: `We received a request to reset the password for this account.\n\nOpen this link (valid for one hour):\n${url}\n\nIf you did not ask for this, you can ignore this email.`,
  });

  if (!result.sent) {
    await db.passwordResetToken.deleteMany({
      where: { tokenHash, usedAt: null },
    });
    console.error("[pwd] action=reset_send_fail");
    return { emailed: false };
  }

  return { emailed: true };
}

/** Read-only: email tied to a valid, unused, unexpired reset token (for password-manager username anchor). */
export async function getEmailForValidResetToken(rawToken: string): Promise<string | null> {
  const trimmed = rawToken.trim();
  if (!trimmed) return null;

  const tokenHash = hashResetToken(trimmed);
  const row = await db.passwordResetToken.findUnique({
    where: { tokenHash },
  });

  if (!row || row.usedAt || row.expiresAt.getTime() < Date.now()) {
    return null;
  }

  return row.email;
}

export async function completePasswordReset(
  rawToken: string,
  newPassword: string
): Promise<{ ok: true } | { ok: false; error: string }> {
  const trimmed = newPassword.trim();
  const strengthCheck = validatePasswordStrength(trimmed);
  if (!strengthCheck.ok) {
    return {
      ok: false,
      error: strengthCheck.feedback || "Password must be at least 10 characters and not too simple.",
    };
  }

  const tokenHash = hashResetToken(rawToken.trim());
  const row = await db.passwordResetToken.findUnique({
    where: { tokenHash },
  });

  if (!row || row.usedAt) {
    return { ok: false, error: "This reset link is invalid or was already used." };
  }
  if (row.expiresAt.getTime() < Date.now()) {
    return { ok: false, error: "This reset link has expired. Request a new one." };
  }

  await updateAdminPassword(row.email, trimmed);
  await db.passwordResetToken.update({
    where: { id: row.id },
    data: { usedAt: new Date() },
  });
  await db.passwordResetToken.deleteMany({
    where: { email: row.email, usedAt: null },
  });

  // Account-recovery cascade: revoke all trusted devices so the attacker who
  // triggered a reset (or a legitimate user recovering a compromised account)
  // cannot skip TOTP on existing sessions. A failure here must NOT abort the
  // reset itself — log and continue so the user is not locked out.
  try {
    const admin = await getAdminByEmail(row.email);
    if (admin) {
      const revokedCount = await revokeAllAdminTrustedDevices(admin.id);
      console.log(
        `[tfa] adminUserId=${admin.id} action=password_reset_cascade count=${revokedCount}`
      );
    }
  } catch (err) {
    console.error("[tfa] adminUserId=unknown action=password_reset_cascade_error", err);
  }

  return { ok: true };
}
