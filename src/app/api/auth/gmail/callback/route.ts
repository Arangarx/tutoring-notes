import { NextRequest, NextResponse } from "next/server";
import { db } from "@/lib/db";
import { env } from "@/lib/env";
import { isGmailConnectAllowedForEmail } from "@/lib/gmail-connect-allowed";
import { getAdminByEmail } from "@/lib/auth-db";
import { resolveOAuthAdminUserId } from "@/lib/env-admin";
import { beginOAuthCallback, clearOAuthConnectCookie } from "@/lib/oauth-connect-state";
import { GMAIL_OAUTH_RETURN_TO } from "@/lib/gmail-oauth-return";

export async function GET(request: NextRequest) {
  const started = await beginOAuthCallback(request, {
    provider: "gmail",
    fallbackReturnTo: GMAIL_OAUTH_RETURN_TO,
  });
  if (!started.ok) return started.response;
  const { baseUrl, sessionEmail, sessionUser, returnTo, code, error } = started;

  if (error) {
    return clearOAuthConnectCookie(
      NextResponse.redirect(new URL(`${returnTo}?error=gmail_denied`, baseUrl))
    );
  }

  if (!isGmailConnectAllowedForEmail(sessionEmail)) {
    return clearOAuthConnectCookie(
      NextResponse.redirect(new URL(`${returnTo}?error=gmail_connect_not_allowlisted`, baseUrl))
    );
  }
  if (!code || !env.GOOGLE_CLIENT_ID || !env.GOOGLE_CLIENT_SECRET) {
    return clearOAuthConnectCookie(
      NextResponse.redirect(new URL(`${returnTo}?error=missing_code_or_config`, baseUrl))
    );
  }

  const adminUser = await getAdminByEmail(sessionEmail);
  const adminUserId = resolveOAuthAdminUserId(sessionUser, adminUser);
  if (adminUserId === undefined) {
    return clearOAuthConnectCookie(NextResponse.redirect(new URL("/login", baseUrl)));
  }

  const redirectUri = `${baseUrl}/api/auth/gmail/callback`;
  const tokenRes = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      code,
      client_id: env.GOOGLE_CLIENT_ID,
      client_secret: env.GOOGLE_CLIENT_SECRET,
      redirect_uri: redirectUri,
      grant_type: "authorization_code",
    }),
  });
  if (!tokenRes.ok) {
    const err = await tokenRes.text();
    console.error("[gmail/callback] token exchange failed:", err);
    return clearOAuthConnectCookie(
      NextResponse.redirect(new URL(`${returnTo}?error=token_exchange_failed`, baseUrl))
    );
  }
  const tokens = await tokenRes.json();
  const refreshToken = tokens.refresh_token;
  if (!refreshToken) {
    return clearOAuthConnectCookie(
      NextResponse.redirect(new URL(`${returnTo}?error=no_refresh_token`, baseUrl))
    );
  }

  const accessToken = tokens.access_token;
  const userInfoRes = await fetch("https://www.googleapis.com/oauth2/v2/userinfo", {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  const userInfo = userInfoRes.ok ? await userInfoRes.json() : null;
  const email = userInfo?.email ?? sessionEmail ?? "unknown@gmail.com";

  if (typeof (db as { oAuthEmailConnection?: { create: unknown } }).oAuthEmailConnection?.create !== "function") {
    return clearOAuthConnectCookie(
      NextResponse.redirect(new URL(`${returnTo}?error=db_not_ready`, baseUrl))
    );
  }
  try {
    await db.oAuthEmailConnection.deleteMany({ where: { provider: "gmail", adminUserId } });
    await db.oAuthEmailConnection.create({
      data: { provider: "gmail", refreshToken, email, adminUserId },
    });
  } catch {
    return clearOAuthConnectCookie(
      NextResponse.redirect(new URL(`${returnTo}?error=db_not_ready`, baseUrl))
    );
  }

  return clearOAuthConnectCookie(NextResponse.redirect(new URL(`${returnTo}?connected=gmail`, baseUrl)));
}
