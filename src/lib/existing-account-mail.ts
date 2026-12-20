/**
 * Existing-account notice for tutor and account-holder signup.
 * One sender: realm picks the sign-in path; unverified accounts get the
 * verify/resend path instead of a password-reset pitch. Google-only
 * accounts are told to sign in with Google.
 */

import {
  findEmailRealmPresence,
  type EmailRealmPresence,
} from "@/lib/cross-realm-email";
import { sendPlatformMail } from "@/lib/email";
import { isPlaywrightHarnessActive } from "@/lib/playwright-harness";
import { writeHarnessMailUrl } from "@/lib/playwright-harness-mail";
import { normalizeEmail } from "@/lib/normalize-email";

export type ExistingAccountRealm = "tutor" | "account_holder";

function copyFor(params: {
  origin: string;
  realm: ExistingAccountRealm;
  verified: boolean;
  hasPassword: boolean;
  erased: boolean;
}): { subject: string; text: string; actionUrl: string } {
  const { origin, realm, verified, hasPassword, erased } = params;
  const tutor = realm === "tutor";
  const signIn = tutor ? `${origin}/login` : `${origin}/account/login`;
  const reset = tutor ? `${origin}/forgot-password` : `${origin}/account/forgot-password`;
  const verify = tutor ? `${origin}/verify-tutor-email` : signIn;
  const subject = tutor
    ? "You already have a Mynk account"
    : "Your Mynk account already exists";
  const ignore = "If you did not try to create an account, you can ignore this email.";

  if (erased) {
    return {
      subject,
      text: `This account is no longer active.\n\n${ignore}`,
      actionUrl: origin,
    };
  }

  if (!verified) {
    const text = tutor
      ? `You already have an account. Confirm your email or request a new link at ${verify}.\n\n${ignore}`
      : `It looks like you already have a Mynk account. Confirm your email or request a new link from ${signIn}.\n\nIf you forgot your password, you can reset it at: ${reset}`;
    return { subject, text, actionUrl: verify };
  }

  if (!hasPassword) {
    const google = tutor
      ? `You already have an account. Sign in with Google at ${signIn}.\n\n${ignore}`
      : `It looks like you already have a Mynk account. Sign in at ${signIn}.`;
    return { subject, text: google, actionUrl: signIn };
  }

  const text = tutor
    ? `You already have an account. Sign in at ${signIn} or reset your password at ${reset}.\n\n${ignore}`
    : `It looks like you already have a Mynk account. Try logging in instead: ${signIn}\n\nIf you forgot your password, you can reset it at: ${reset}`;
  return { subject, text, actionUrl: signIn };
}

/** Counted like any other gated send. Does not create or change the account. */
export async function sendExistingAccountEmail(params: {
  email: string;
  baseUrl: string;
  presence?: EmailRealmPresence;
}): Promise<{ sent: boolean; error?: string }> {
  const email = normalizeEmail(params.email);
  const presence = params.presence ?? (await findEmailRealmPresence(email));
  const realm: ExistingAccountRealm | null = presence.inAdmin
    ? "tutor"
    : presence.inAccountHolder
      ? "account_holder"
      : null;
  if (!realm) {
    return { sent: false, error: "No existing account." };
  }
  const origin = params.baseUrl.replace(/\/$/, "");
  const erased =
    realm === "account_holder" &&
    (presence.accountHolderTombstoned || /@erased\.invalid$/i.test(email));
  const copy = copyFor({
    origin,
    realm,
    verified: realm === "tutor" ? presence.adminEmailVerified : presence.accountHolderEmailVerified,
    hasPassword: realm === "tutor" ? presence.adminHasPassword : presence.accountHolderHasPassword,
    erased,
  });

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
