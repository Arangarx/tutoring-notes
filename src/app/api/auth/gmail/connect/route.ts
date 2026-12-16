import { getServerSession } from "next-auth";
import { NextRequest, NextResponse } from "next/server";
import { authOptions } from "@/auth-options";
import { env } from "@/lib/env";
import { isGmailConnectAllowedForEmail } from "@/lib/gmail-connect-allowed";
import { beginOAuthConnect } from "@/lib/oauth-connect-state";
import { getRequestBaseUrlSafe } from "@/lib/public-url";
import { getStudentScope } from "@/lib/student-scope";

const GMAIL_SCOPES = [
  "https://www.googleapis.com/auth/gmail.send",
  "https://www.googleapis.com/auth/userinfo.email",
].join(" ");

const GMAIL_RETURN = "/admin/settings/email";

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
  const sessionEmail = session.user.email;
  if (!isGmailConnectAllowedForEmail(sessionEmail)) {
    return NextResponse.redirect(
      new URL("/admin/settings/email?error=gmail_connect_not_allowlisted", baseUrl)
    );
  }
  const clientId = env.GOOGLE_CLIENT_ID;
  const clientSecret = env.GOOGLE_CLIENT_SECRET;
  if (!clientId || !clientSecret || !process.env.NEXTAUTH_SECRET) {
    return NextResponse.redirect(
      new URL("/admin/settings/email?error=google_oauth_not_configured", baseUrl)
    );
  }
  const redirectUri = `${baseUrl}/api/auth/gmail/callback`;
  const begun = await beginOAuthConnect({
    provider: "gmail",
    adminUserId: sessionUserId,
    returnTo: GMAIL_RETURN,
    allowedReturnTo: [GMAIL_RETURN],
    fallback: GMAIL_RETURN,
    secret: process.env.NEXTAUTH_SECRET,
  });
  const url = new URL("https://accounts.google.com/o/oauth2/v2/auth");
  url.searchParams.set("client_id", clientId);
  url.searchParams.set("redirect_uri", redirectUri);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("scope", GMAIL_SCOPES);
  url.searchParams.set("access_type", "offline");
  url.searchParams.set("prompt", "consent");
  url.searchParams.set("state", begun.state);
  const response = NextResponse.redirect(url.toString());
  response.cookies.set(begun.cookie.name, begun.cookie.value, begun.cookie.options);
  return response;
}
