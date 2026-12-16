import { getServerSession } from "next-auth";
import { NextRequest, NextResponse } from "next/server";
import { authOptions } from "@/auth-options";
import { env } from "@/lib/env";
import { getRequestBaseUrlSafe } from "@/lib/public-url";
import {
  DEFAULT_CALENDAR_OAUTH_RETURN_TO,
  safeCalendarOAuthReturnTo,
} from "@/lib/calendar/calendar-oauth-return";
import { beginOAuthConnect } from "@/lib/oauth-connect-state";
import { getStudentScope } from "@/lib/student-scope";

const CALENDAR_SCOPES = [
  "https://www.googleapis.com/auth/calendar.events.owned",
  "https://www.googleapis.com/auth/userinfo.email",
].join(" ");

const CALENDAR_RETURNS = [DEFAULT_CALENDAR_OAUTH_RETURN_TO, "/admin/schedule"] as const;

export async function GET(request: NextRequest) {
  const baseUrl = getRequestBaseUrlSafe(request);
  const session = await getServerSession(authOptions);
  if (!session?.user?.email) {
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
  const clientId = env.GOOGLE_CLIENT_ID;
  const clientSecret = env.GOOGLE_CLIENT_SECRET;
  if (!clientId || !clientSecret || !process.env.NEXTAUTH_SECRET) {
    return NextResponse.redirect(
      new URL("/admin/settings/integrations?error=google_oauth_not_configured", baseUrl)
    );
  }
  const redirectUri = `${baseUrl}/api/auth/calendar/callback`;
  const returnTo = safeCalendarOAuthReturnTo(request.nextUrl.searchParams.get("returnTo"));
  const begun = await beginOAuthConnect({
    provider: "calendar",
    adminUserId: sessionUserId,
    returnTo,
    allowedReturnTo: CALENDAR_RETURNS,
    fallback: DEFAULT_CALENDAR_OAUTH_RETURN_TO,
    secret: process.env.NEXTAUTH_SECRET,
  });
  const url = new URL("https://accounts.google.com/o/oauth2/v2/auth");
  url.searchParams.set("client_id", clientId);
  url.searchParams.set("redirect_uri", redirectUri);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("scope", CALENDAR_SCOPES);
  url.searchParams.set("access_type", "offline");
  url.searchParams.set("prompt", "consent");
  url.searchParams.set("state", begun.state);
  const response = NextResponse.redirect(url.toString());
  response.cookies.set(begun.cookie.name, begun.cookie.value, begun.cookie.options);
  return response;
}
