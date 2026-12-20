/**
 * Existing-account notice for tutor and account-holder signup.
 * One sender: realm picks the sign-in path; unverified accounts get the
 * verify/resend path instead of a password-reset pitch.
 */

import { db } from "@/lib/db";
import { sendPlatformMail } from "@/lib/email";
import { isPlaywrightHarnessActive } from "@/lib/playwright-harness";
import { writeHarnessMailUrl } from "@/lib/playwright-harness-mail";
import { normalizeEmail } from "@/lib/normalize-email";

export type ExistingAccountRealm = "tutor" | "account_holder";

function copyFor(params: {
  origin: string;
  realm: ExistingAccountRealm;
  verified: boolean;
}): { subject: string; text: string; actionUrl: string } {
  const { origin, realm, verified } = params;
  if (realm === "tutor") {
    if (!verified) {
      const verify = `${origin}/verify-tutor-email`;
      return {
        subject: "You already have a Mynk account",
        text: `You already have an account. Confirm your email or request a new link at ${verify}.\n\nIf you did not try to create an account, you can ignore this email.`,
        actionUrl: verify,
      };
    }
    const signIn = `${origin}/login`;
    const reset = `${origin}/forgot-password`;
    return {
      subject: "You already have a Mynk account",
      text: `You already have an account. Sign in at ${signIn} or reset your password at ${reset}.\n\nIf you did not try to create an account, you can ignore this email.`,
      actionUrl: signIn,
    };
  }
  const signIn = `${origin}/account/login`;
  if (!verified) {
    return {
      subject: "Your Mynk account already exists",
      text: `It looks like you already have a Mynk account. Confirm your email or request a new link from ${signIn}.\n\nIf you forgot your password, you can reset it at: ${origin}/account/forgot-password`,
      actionUrl: signIn,
    };
  }
  return {
    subject: "Your Mynk account already exists",
    text: `It looks like you already have a Mynk account. Try logging in instead: ${signIn}\n\nIf you forgot your password, you can reset it at: ${origin}/account/forgot-password`,
    actionUrl: signIn,
  };
}

async function lookupAccount(
  email: string
): Promise<{ realm: ExistingAccountRealm; verified: boolean } | null> {
  const admin = await db.adminUser.findUnique({
    where: { email },
    select: { emailVerifiedAt: true },
  });
  if (admin) {
    return { realm: "tutor", verified: Boolean(admin.emailVerifiedAt) };
  }
  const holder = await db.accountHolder.findUnique({
    where: { email },
    select: { emailVerifiedAt: true },
  });
  if (holder) {
    return { realm: "account_holder", verified: Boolean(holder.emailVerifiedAt) };
  }
  return null;
}

/** Counted like any other gated send. Does not create or change the account. */
export async function sendExistingAccountEmail(params: {
  email: string;
  baseUrl: string;
}): Promise<{ sent: boolean; error?: string }> {
  const email = normalizeEmail(params.email);
  const account = await lookupAccount(email);
  if (!account) {
    return { sent: false, error: "No existing account." };
  }
  const origin = params.baseUrl.replace(/\/$/, "");
  const copy = copyFor({ origin, realm: account.realm, verified: account.verified });

  if (isPlaywrightHarnessActive()) {
    writeHarnessMailUrl("existing-account", email, copy.actionUrl);
    return { sent: true };
  }

  const result = await sendPlatformMail({
    to: email,
    subject: copy.subject,
    text: copy.text,
  });
  return result.sent ? { sent: true } : { sent: false, error: result.error };
}
