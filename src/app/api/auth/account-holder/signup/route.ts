/**
 * POST /api/auth/account-holder/signup
 *
 * Anti-enumeration: existing and new emails share the same HTTP 200 body.
 * Invalid input returns 400. Mail-gate or send failure returns 503.
 * If the email exists: sends a "looks like you already have an account" email.
 * If new: creates AccountHolder + sends verification email.
 */

import { NextRequest, NextResponse } from "next/server";
import { db } from "@/lib/db";
import { findEmailRealmPresence } from "@/lib/cross-realm-email";
import { normalizeEmail } from "@/lib/normalize-email";
import { hashAccountHolderPassword } from "@/lib/account-holder-auth";
import { sendAccountHolderSignupVerifyEmail } from "@/lib/account-holder-email";
import { sendExistingAccountEmail } from "@/lib/existing-account-mail";
import { getPublicBaseUrl, getRequestBaseUrlSafe } from "@/lib/public-url";
import { validatePasswordStrength, MIN_PASSWORD_LENGTH } from "@/lib/password-strength";
import {
  gateUserOutboundMail,
  isHonestMailUnavailable,
  outboundMailAttemptOrUnavailable,
  outboundMailUnavailableResponse,
  trustedIpFromRequest,
} from "@/lib/outbound-mail-gate";
import { isValidEmail } from "@/lib/is-valid-email";

const OK_RESPONSE = {
  message: "If that email is registered, you'll receive an email. Check your inbox.",
};

export async function POST(req: NextRequest) {
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "invalid_request" }, { status: 400 });
  }

  const { email, password, displayName, isSelfLearner, returnTo } = body as {
    email?: string;
    password?: string;
    displayName?: string;
    isSelfLearner?: boolean;
    returnTo?: string;
  };

  const normalizedEmail = normalizeEmail(email ?? "");

  if (!normalizedEmail || !isValidEmail(normalizedEmail)) {
    return NextResponse.json({ error: "invalid_email" }, { status: 400 });
  }
  if (!password || password.length < MIN_PASSWORD_LENGTH) {
    return NextResponse.json({ error: "password_too_short" }, { status: 400 });
  }
  const strengthCheck = validatePasswordStrength(password);
  if (!strengthCheck.ok) {
    return NextResponse.json({ error: "password_too_weak" }, { status: 400 });
  }

  const clientIp = trustedIpFromRequest(req);
  const blocked = await outboundMailAttemptOrUnavailable(clientIp);
  if (blocked) return blocked;

  const mailGate = await gateUserOutboundMail("ah-signup", normalizedEmail);
  if (!mailGate.allowed) {
    if (isHonestMailUnavailable(mailGate)) {
      return outboundMailUnavailableResponse();
    }
    return NextResponse.json(OK_RESPONSE);
  }

  const presence = await findEmailRealmPresence(normalizedEmail);

  if (presence.inAccountHolder || presence.inAdmin) {
    const base = getPublicBaseUrl();
    const mailed = await sendExistingAccountEmail({
      email: normalizedEmail,
      baseUrl: base,
      presence,
    });
    if (!mailed.sent) {
      console.error(`[ahx] action=duplicate_notice_send_fail email=${normalizedEmail}`);
      return outboundMailUnavailableResponse();
    }
    return NextResponse.json(OK_RESPONSE);
  }

  const passwordHash = await hashAccountHolderPassword(password);
  const selfLearner = isSelfLearner === true;
  const accountHolder = await db.accountHolder.create({
    data: {
      email: normalizedEmail,
      passwordHash,
      displayName: displayName?.trim() || null,
      isSelfLearner: selfLearner,
    },
  });

  if (selfLearner) {
    const selfName = displayName?.trim() || normalizedEmail.split("@")[0] || "Me";
    await db.learnerProfile.create({
      data: {
        accountHolderId: accountHolder.id,
        displayName: selfName,
        isSelfLearner: true,
        accessMode: "account_holder_session",
      },
    });
    console.log(`[ahx] ahx=${accountHolder.id} action=self_learner_profile_created`);
  }

  const base = getRequestBaseUrlSafe(req);
  const safeReturn =
    returnTo && /^\/[a-zA-Z0-9\-/_?=&%]+$/.test(returnTo) ? returnTo : null;

  const mailed = await sendAccountHolderSignupVerifyEmail({
    accountHolderId: accountHolder.id,
    email: normalizedEmail,
    baseUrl: base,
    returnTo: safeReturn,
  });

  if (!mailed.sent) {
    await db.learnerProfile.deleteMany({ where: { accountHolderId: accountHolder.id } });
    await db.accountHolder.delete({ where: { id: accountHolder.id } });
    console.error(`[ahx] ahx=${accountHolder.id} action=signup_verify_send_fail`);
    return outboundMailUnavailableResponse();
  }

  console.log(`[ahx] ahx=${accountHolder.id} action=signup email=${normalizedEmail}`);

  return NextResponse.json(OK_RESPONSE);
}
