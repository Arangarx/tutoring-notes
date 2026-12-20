import { NextRequest, NextResponse } from "next/server";
import { db } from "@/lib/db";
import { env } from "@/lib/env";
import { getAdminByEmail } from "@/lib/auth-db";
import { syncUpcomingUnsyncedScheduledSessions } from "@/lib/calendar/google-calendar-connect-backfill";
import { DEFAULT_CALENDAR_OAUTH_RETURN_TO } from "@/lib/calendar/calendar-oauth-return";
import { resolveOAuthAdminUserId } from "@/lib/env-admin";
import { beginOAuthCallback, clearOAuthConnectCookie } from "@/lib/oauth-connect-state";

export async function GET(request: NextRequest) {
  const started = await beginOAuthCallback(request, {
    provider: "calendar",
    fallbackReturnTo: DEFAULT_CALENDAR_OAUTH_RETURN_TO,
  });
  if (!started.ok) return started.response;
  const { baseUrl, sessionEmail, sessionUser, returnTo, code, error } = started;

  const adminUser = await getAdminByEmail(sessionEmail);
  const adminUserId = resolveOAuthAdminUserId(sessionUser, adminUser);
  if (adminUserId === undefined) {
    return clearOAuthConnectCookie(NextResponse.redirect(new URL("/login", baseUrl)));
  }

  if (error) {
    return clearOAuthConnectCookie(
      NextResponse.redirect(new URL(`${returnTo}?error=calendar_denied`, baseUrl))
    );
  }

  if (!code || !env.GOOGLE_CLIENT_ID || !env.GOOGLE_CLIENT_SECRET) {
    return clearOAuthConnectCookie(
      NextResponse.redirect(new URL(`${returnTo}?error=missing_code_or_config`, baseUrl))
    );
  }

  const redirectUri = `${baseUrl}/api/auth/calendar/callback`;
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
    console.error("[calendar/callback] token exchange failed:", err);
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

  if (
    typeof (db as { oAuthCalendarConnection?: { create: unknown } }).oAuthCalendarConnection?.create !==
    "function"
  ) {
    return clearOAuthConnectCookie(
      NextResponse.redirect(new URL(`${returnTo}?error=db_not_ready`, baseUrl))
    );
  }
  try {
    await db.$transaction(async (tx) => {
      if (adminUserId) {
        await tx.oAuthCalendarConnection.upsert({
          where: {
            provider_adminUserId: { provider: "google", adminUserId },
          },
          create: {
            provider: "google",
            refreshToken,
            email,
            adminUserId,
            reconnectRequiredAt: null,
          },
          update: {
            refreshToken,
            email,
            reconnectRequiredAt: null,
          },
        });
      } else {
        await tx.oAuthCalendarConnection.deleteMany({
          where: { provider: "google", adminUserId: null },
        });
        await tx.oAuthCalendarConnection.create({
          data: {
            provider: "google",
            refreshToken,
            email,
            adminUserId: null,
          },
        });
      }
    });
  } catch {
    return clearOAuthConnectCookie(
      NextResponse.redirect(new URL(`${returnTo}?error=db_not_ready`, baseUrl))
    );
  }

  if (adminUserId) {
    try {
      await syncUpcomingUnsyncedScheduledSessions(adminUserId, refreshToken);
    } catch (err) {
      console.error("[gcw] connect_backfill failed:", err);
    }
  }

  return clearOAuthConnectCookie(
    NextResponse.redirect(new URL(`${returnTo}?connected=google_calendar`, baseUrl))
  );
}
