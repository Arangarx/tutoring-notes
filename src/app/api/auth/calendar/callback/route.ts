import { getServerSession } from "next-auth";
import { NextRequest, NextResponse } from "next/server";
import { authOptions } from "@/auth-options";
import { db } from "@/lib/db";
import { env } from "@/lib/env";
import { getAdminByEmail } from "@/lib/auth-db";
import { getRequestBaseUrlSafe } from "@/lib/public-url";
import { syncUpcomingUnsyncedScheduledSessions } from "@/lib/calendar/google-calendar-connect-backfill";
import { DEFAULT_CALENDAR_OAUTH_RETURN_TO } from "@/lib/calendar/calendar-oauth-return";
import { resolveOAuthAdminUserId } from "@/lib/env-admin";
import {
  clearOAuthConnectCookie,
  consumeOAuthConnect,
  oauthConnectCookieName,
} from "@/lib/oauth-connect-state";
import { parseCookieHeaderValue } from "@/lib/signed-cookie";
import { getStudentScope } from "@/lib/student-scope";

export async function GET(request: NextRequest) {
  const baseUrl = getRequestBaseUrlSafe(request);
  const session = await getServerSession(authOptions);
  const sessionEmail = session?.user?.email;
  if (!sessionEmail) {
    return NextResponse.redirect(new URL("/login", baseUrl));
  }
  const scope = await getStudentScope();
  if (scope.kind === "none") {
    return NextResponse.redirect(new URL("/login", baseUrl));
  }
  const sessionUserId = session.user.id;
  if (!sessionUserId) {
    return NextResponse.redirect(new URL("/login", baseUrl));
  }

  const secret = process.env.NEXTAUTH_SECRET;
  if (!secret) {
    return clearOAuthConnectCookie(
      NextResponse.redirect(
        new URL(`${DEFAULT_CALENDAR_OAUTH_RETURN_TO}?error=google_oauth_not_configured`, baseUrl)
      )
    );
  }

  const searchParams = request.nextUrl.searchParams;
  const code = searchParams.get("code");
  const error = searchParams.get("error");
  const state = searchParams.get("state");
  const consumed = await consumeOAuthConnect({
    cookieValue: parseCookieHeaderValue(request.headers.get("cookie"), oauthConnectCookieName()),
    stateParam: state,
    provider: "calendar",
    sessionAdminUserId: sessionUserId,
    secret,
  });
  if (!consumed.ok) {
    return clearOAuthConnectCookie(
      NextResponse.redirect(
        new URL(`${DEFAULT_CALENDAR_OAUTH_RETURN_TO}?error=oauth_state`, baseUrl)
      )
    );
  }
  const returnTo = consumed.returnTo;

  const adminUser = await getAdminByEmail(sessionEmail);
  const adminUserId = resolveOAuthAdminUserId(session.user, adminUser);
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
  const email = userInfo?.email ?? session.user?.email ?? "unknown@gmail.com";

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
