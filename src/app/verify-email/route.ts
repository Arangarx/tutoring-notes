/**
 * GET /verify-email?token=<rawToken>&type=ah|admin[&returnTo=<path>]
 *
 * type=ah — AccountHolder signup/email-change (session + handoff cookie).
 * type=admin — tutor confirm-link. No auto-session. Success → teaching sign-in URL with verified=1.
 */

import { NextRequest, NextResponse } from "next/server";
import { db } from "@/lib/db";
import { hashToken } from "@/lib/crypto/session-tokens";
import {
  createAccountHolderSession,
  revokeAllAccountHolderSessions,
} from "@/lib/account-holder-session";
import { createHandoffToken } from "@/lib/crypto/handoff-token";
import { consumeTutorSignupVerifyToken } from "@/lib/admin-email-verify";
import { safeRelativeReturnPath } from "@/lib/safe-return-path";
import { teachingSignInHref } from "@/lib/teaching-account-href";

export async function GET(req: NextRequest) {
  const { searchParams } = req.nextUrl;
  const rawToken = searchParams.get("token") ?? "";
  const type = searchParams.get("type") ?? "";
  const returnToRaw = searchParams.get("returnTo") ?? "";
  const origin = req.nextUrl.origin;

  if (type === "admin") {
    return handleAdminVerify(origin, rawToken, returnToRaw);
  }

  if (type !== "ah" || !rawToken) {
    return NextResponse.redirect(`${origin}/account/signup?error=link_invalid`);
  }

  const tokenHash = hashToken(rawToken.trim());
  const now = new Date();

  const tokenRow = await db.accountHolderEmailToken.findUnique({
    where: { tokenHash },
    include: { accountHolder: true },
  });

  if (!tokenRow || tokenRow.purpose !== "SIGNUP_VERIFY") {
    return NextResponse.redirect(`${origin}/account/signup?error=link_invalid`);
  }

  if (tokenRow.consumedAt) {
    // Token already consumed. Determine whether this is an idempotent success
    // replay (link-scanner / email-client prefetch consumed the token before the
    // human clicked) or a genuinely invalid re-use.
    //
    // Idempotent replay conditions (ALL must hold):
    //   1. Account is now verified (emailVerifiedAt set) — the consume worked.
    //   2. Token is still within its TTL (replay window is bounded).
    // If any condition fails → return link_already_used.
    if (
      tokenRow.accountHolder.emailVerifiedAt &&
      tokenRow.expiresAt >= now
    ) {
      // A replay does not sign anyone in. Only the first consume mints a session.
      console.log(
        `[ahx] ahx=${tokenRow.accountHolderId} action=verify_email_replay_no_session`
      );
      return NextResponse.redirect(`${origin}/account/login?notice=verified`);
    } else {
      // Genuinely invalid: consumed + account not verified, or token expired.
      console.log(
        `[ahx] ahx=${tokenRow.accountHolderId} action=verify_email_already_used`
      );
      return NextResponse.redirect(
        `${origin}/account/login?notice=link_already_used`
      );
    }
  }

  if (tokenRow.expiresAt < now) {
    console.log(`[ahx] ahx=${tokenRow.accountHolderId} action=verify_email_expired`);
    return NextResponse.redirect(`${origin}/account/signup?error=link_expired`);
  }

  const accountHolder = tokenRow.accountHolder;

  // Mark token consumed and set emailVerifiedAt in one transaction.
  // Skipped for idempotent replay (tokenRow.consumedAt already set).
  if (!tokenRow.consumedAt) {
    await db.$transaction([
      db.accountHolder.update({
        where: { id: accountHolder.id },
        data: { emailVerifiedAt: now },
      }),
      db.accountHolderEmailToken.update({
        where: { id: tokenRow.id },
        data: { consumedAt: now },
      }),
    ]);
  }

  console.log(`[ahx] ahx=${accountHolder.id} action=email_verified`);

  // Q2-A: revoke any prior sessions for this account before creating a new one.
  // This is verify-only hygiene — login does NOT revoke (multi-device friendly).
  const revokedCount = await revokeAllAccountHolderSessions(accountHolder.id);
  if (revokedCount > 0) {
    console.log(
      `[ahx] ahx=${accountHolder.id} action=verify_revoke_prior_sessions count=${revokedCount}`
    );
  }

  // Create new session (Q1-A: no Set-Cookie here — the cookie is set by /auth/verify-done)
  const deviceInfo = req.headers.get("user-agent")?.substring(0, 128) ?? null;
  const { rawToken: sessionToken } = await createAccountHolderSession(
    accountHolder.id,
    deviceInfo
  );

  // Sanitize returnTo: only relative paths starting with /
  const safeReturn =
    returnToRaw && /^\/[a-zA-Z0-9\-/_?=&%]*$/.test(returnToRaw) ? returnToRaw : null;

  // Q1-A: mint a short-lived HMAC-signed handoff token; embed the raw session token
  // so /auth/verify-done can set the cookie on a clean same-site GET response.
  const handoffSecret =
    process.env.AH_SESSION_HMAC_SECRET ?? process.env.NEXTAUTH_SECRET ?? "";
  if (!handoffSecret) {
    console.error(`[ahx] ahx=${accountHolder.id} action=verify_handoff_error reason=no_secret`);
    return NextResponse.redirect(`${origin}/account/login?error=internal`);
  }

  const handoff = createHandoffToken(
    sessionToken,
    accountHolder.id,
    safeReturn,
    handoffSecret
  );

  // Redirect same-site — NO Set-Cookie on this response.
  // The cookie is established by /auth/verify-done on the next request.
  const verifyDoneUrl = new URL(`${origin}/auth/verify-done`);
  verifyDoneUrl.searchParams.set("t", handoff);

  console.log(`[ahx] ahx=${accountHolder.id} action=verify_redirecting_to_verify_done`);
  return NextResponse.redirect(verifyDoneUrl.toString());
}

function tutorEmailConfirmRetryUrl(origin: string, error: string, returnToRaw: string): string {
  const url = new URL("/verify-tutor-email", origin);
  url.searchParams.set("error", error);
  const safeReturn = safeRelativeReturnPath(returnToRaw);
  if (safeReturn) url.searchParams.set("returnTo", safeReturn);
  return url.toString();
}

async function handleAdminVerify(origin: string, rawToken: string, returnToRaw: string) {
  if (!rawToken.trim()) {
    return NextResponse.redirect(tutorEmailConfirmRetryUrl(origin, "link_invalid", returnToRaw));
  }

  const result = await consumeTutorSignupVerifyToken(rawToken);
  if (!result.ok) {
    const code =
      result.reason === "expired"
        ? "link_expired"
        : result.reason === "already_used"
          ? "link_already_used"
          : "link_invalid";
    return NextResponse.redirect(tutorEmailConfirmRetryUrl(origin, code, returnToRaw));
  }

  const safeReturn = safeRelativeReturnPath(returnToRaw);
  const admin = await db.adminUser.findUnique({
    where: { id: result.adminUserId },
    select: { email: true },
  });
  const login = new URL(teachingSignInHref(safeReturn, admin?.email), origin);
  login.searchParams.set("verified", "1");
  return NextResponse.redirect(login.toString());
}
