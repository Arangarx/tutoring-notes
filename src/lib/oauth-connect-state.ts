/**
 * Signed nonce for Gmail and Calendar connect.
 *
 * The browser only sees the nonce. returnTo lives in the HttpOnly cookie so a
 * crafted state query cannot choose the redirect host.
 *
 * Log prefix: [oac] provider=<gmail|calendar> action=<action> adminUserId=<id>
 */

import { getServerSession } from "next-auth";
import { NextRequest, NextResponse } from "next/server";
import { authOptions } from "@/auth-options";
import { getRequestBaseUrlSafe } from "@/lib/public-url";
import { getStudentScope } from "@/lib/student-scope";
import {
  b64urlDecode,
  b64urlEncode,
  hmacSha256Hex,
  parseCookieHeaderValue,
  randomHex,
  timingSafeEqualHex,
} from "@/lib/signed-cookie";
import { safeOAuthReturnTo } from "@/lib/calendar/calendar-oauth-return";

const OAUTH_CONNECT_TTL_MS = 10 * 60 * 1000;

export type OAuthConnectProvider = "gmail" | "calendar";

export type OAuthConnectFailure =
  | "state_missing"
  | "state_mismatch"
  | "state_expired"
  | "session_mismatch";

export function oauthConnectCookieName(): string {
  return process.env.NODE_ENV === "production"
    ? "__Secure-mynk_oauth_connect"
    : "mynk_oauth_connect";
}

export function clearOAuthConnectCookie(response: NextResponse): NextResponse {
  response.cookies.set(oauthConnectCookieName(), "", oauthConnectCookieOptions(0));
  return response;
}

export function oauthConnectCookieOptions(maxAgeSeconds: number) {
  return {
    httpOnly: true,
    sameSite: "lax" as const,
    secure: process.env.NODE_ENV === "production",
    path: "/",
    maxAge: maxAgeSeconds,
  };
}

type ConnectPayload = {
  nonce: string;
  provider: OAuthConnectProvider;
  adminUserId: string;
  returnTo: string;
  exp: number;
};

function oacLog(
  provider: OAuthConnectProvider,
  action: string,
  adminUserId: string
): void {
  console.log(
    `[oac] provider=${provider} action=${action} adminUserId=${adminUserId}`
  );
}

export async function beginOAuthConnect(input: {
  provider: OAuthConnectProvider;
  adminUserId: string;
  returnTo: string;
  allowedReturnTo: readonly string[];
  fallback: string;
  secret: string;
  nowMs?: number;
}): Promise<{
  state: string;
  cookie: { name: string; value: string; options: ReturnType<typeof oauthConnectCookieOptions> };
}> {
  const now = input.nowMs ?? Date.now();
  const nonce = randomHex(16);
  const returnTo = safeOAuthReturnTo(input.returnTo, {
    allowed: input.allowedReturnTo,
    fallback: input.fallback,
  });
  const payload: ConnectPayload = {
    nonce,
    provider: input.provider,
    adminUserId: input.adminUserId,
    returnTo,
    exp: now + OAUTH_CONNECT_TTL_MS,
  };
  const encoded = b64urlEncode(JSON.stringify(payload));
  const sig = await hmacSha256Hex(encoded, input.secret);
  oacLog(input.provider, "state_issued", input.adminUserId);
  return {
    state: nonce,
    cookie: {
      name: oauthConnectCookieName(),
      value: `${encoded}.${sig}`,
      options: oauthConnectCookieOptions(Math.floor(OAUTH_CONNECT_TTL_MS / 1000)),
    },
  };
}

function readPayload(token: string, secret: string): Promise<ConnectPayload | "mismatch"> {
  const dot = token.lastIndexOf(".");
  if (dot < 1) return Promise.resolve("mismatch");
  const payloadB64 = token.slice(0, dot);
  const providedSig = token.slice(dot + 1);
  return hmacSha256Hex(payloadB64, secret).then((expected) => {
    if (!timingSafeEqualHex(providedSig, expected)) return "mismatch";
    try {
      const parsed = JSON.parse(b64urlDecode(payloadB64)) as ConnectPayload;
      if (
        typeof parsed.nonce !== "string" ||
        (parsed.provider !== "gmail" && parsed.provider !== "calendar") ||
        typeof parsed.adminUserId !== "string" ||
        typeof parsed.returnTo !== "string" ||
        typeof parsed.exp !== "number"
      ) {
        return "mismatch";
      }
      return parsed;
    } catch {
      return "mismatch";
    }
  });
}

export async function consumeOAuthConnect(input: {
  cookieValue: string | undefined;
  stateParam: string | null;
  provider: OAuthConnectProvider;
  sessionAdminUserId: string;
  secret: string;
  nowMs?: number;
}): Promise<{ ok: true; returnTo: string } | { ok: false; reason: OAuthConnectFailure }> {
  const now = input.nowMs ?? Date.now();
  if (!input.cookieValue || !input.stateParam) {
    oacLog(input.provider, "state_missing", input.sessionAdminUserId);
    return { ok: false, reason: "state_missing" };
  }
  const payload = await readPayload(input.cookieValue, input.secret);
  if (payload === "mismatch") {
    oacLog(input.provider, "state_mismatch", input.sessionAdminUserId);
    return { ok: false, reason: "state_mismatch" };
  }
  if (now > payload.exp) {
    oacLog(input.provider, "state_expired", input.sessionAdminUserId);
    return { ok: false, reason: "state_expired" };
  }
  if (payload.nonce !== input.stateParam || payload.provider !== input.provider) {
    oacLog(input.provider, "state_mismatch", input.sessionAdminUserId);
    return { ok: false, reason: "state_mismatch" };
  }
  if (payload.adminUserId !== input.sessionAdminUserId) {
    oacLog(input.provider, "session_mismatch", input.sessionAdminUserId);
    return { ok: false, reason: "session_mismatch" };
  }
  oacLog(input.provider, "state_ok", input.sessionAdminUserId);
  return { ok: true, returnTo: payload.returnTo };
}

/**
 * Shared Gmail/Calendar callback preamble: session, scope, user id, secret,
 * consume. Callers keep the provider-specific token exchange after this.
 */
export async function beginOAuthCallback(
  request: NextRequest,
  input: { provider: OAuthConnectProvider; fallbackReturnTo: string }
): Promise<
  | { ok: false; response: NextResponse }
  | {
      ok: true;
      baseUrl: string;
      sessionEmail: string;
      sessionUser: { id?: string | null; email?: string | null };
      returnTo: string;
      code: string | null;
      error: string | null;
    }
> {
  const baseUrl = getRequestBaseUrlSafe(request);
  const session = await getServerSession(authOptions);
  const sessionEmail = session?.user?.email;
  if (!sessionEmail) {
    return { ok: false, response: NextResponse.redirect(new URL("/login", baseUrl)) };
  }
  const scope = await getStudentScope();
  if (scope.kind === "none") {
    return { ok: false, response: NextResponse.redirect(new URL("/login", baseUrl)) };
  }
  const sessionUserId = session.user.id;
  if (!sessionUserId) {
    return { ok: false, response: NextResponse.redirect(new URL("/login", baseUrl)) };
  }

  const secret = process.env.NEXTAUTH_SECRET;
  if (!secret) {
    return {
      ok: false,
      response: clearOAuthConnectCookie(
        NextResponse.redirect(
          new URL(`${input.fallbackReturnTo}?error=google_oauth_not_configured`, baseUrl)
        )
      ),
    };
  }

  const searchParams = request.nextUrl.searchParams;
  const consumed = await consumeOAuthConnect({
    cookieValue: parseCookieHeaderValue(request.headers.get("cookie"), oauthConnectCookieName()),
    stateParam: searchParams.get("state"),
    provider: input.provider,
    sessionAdminUserId: sessionUserId,
    secret,
  });
  if (!consumed.ok) {
    return {
      ok: false,
      response: clearOAuthConnectCookie(
        NextResponse.redirect(new URL(`${input.fallbackReturnTo}?error=oauth_state`, baseUrl))
      ),
    };
  }

  return {
    ok: true,
    baseUrl,
    sessionEmail,
    sessionUser: session.user,
    returnTo: consumed.returnTo,
    code: searchParams.get("code"),
    error: searchParams.get("error"),
  };
}
