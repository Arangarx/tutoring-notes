import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";
import { getToken } from "next-auth/jwt";
import { rateLimit } from "@/lib/rate-limit";
import { apiRateBucketForPath } from "@/lib/security/api-rate-buckets";
import {
  buildContentSecurityPolicy,
  buildPermissionsPolicy,
} from "@/lib/security/csp";
import {
  getAdminSessionMode,
  is2faExemptAdminPath,
  isApprovalExemptAdminPath,
  isTutorExperiencePath,
  realAdminHomePath,
  shouldRedirectToTutorEmailVerify,
} from "@/lib/admin-routing";
import {
  LAST_ORGANIZATION_COOKIE,
  lastOrganizationCookieValue,
  organizationIdFromPath,
} from "@/lib/last-organization";
import { applySignupIntentCookieToResponse } from "@/lib/signup-intent";
import { isPlaywrightHarnessActive } from "@/lib/playwright-harness";
import {
  productionCanonicalRedirect,
  shouldNoindexHost,
} from "@/lib/seo/canonical-host";
import { isEnvAdminId } from "@/lib/env-admin-id";

// ---------------------------------------------------------------------------
// Security headers — applied to every response
// ---------------------------------------------------------------------------
//
// CSP is built once at module load from WHITEBOARD_SYNC_URL so dev / preview
// / production each emit the right `connect-src` for the live whiteboard
// relay without code edits. See `src/lib/security/csp.ts` for per-directive
// rationale (script-src/media-src/connect-src history lives there).
//
// `Permissions-Policy` is widened **site-wide** to
// `camera=(self), microphone=(self), geolocation=()`. We previously
// emitted a per-pathname policy (tight on non-AV routes, wide on
// workspace + student-join), but Next.js App Router server-action
// redirects perform a CLIENT-SIDE navigation that reuses the existing
// document — and Permissions-Policy is per-document, so the workspace
// would inherit whichever policy the source page (e.g. student-detail
// page, `camera=()`) had set, blocking `getUserMedia({video:true})`
// until the user did a hard refresh. See `buildPermissionsPolicy`
// JSDoc in `src/lib/security/csp.ts` for the full reasoning. The
// regression is pinned in `src/__tests__/regressions/csp-headers.test.ts`.
const CONTENT_SECURITY_POLICY = buildContentSecurityPolicy({
  whiteboardSyncUrl: process.env.WHITEBOARD_SYNC_URL,
});

const staticSecurityHeaders: Record<string, string> = {
  "X-Frame-Options": "DENY",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "strict-origin-when-cross-origin",
  "X-DNS-Prefetch-Control": "on",
  "Strict-Transport-Security": "max-age=63072000; includeSubDomains; preload",
  "Content-Security-Policy": CONTENT_SECURITY_POLICY,
};

function addSecurityHeaders(
  response: NextResponse,
  pathname: string,
  host?: string
): NextResponse {
  for (const [key, value] of Object.entries(staticSecurityHeaders)) {
    response.headers.set(key, value);
  }
  response.headers.set(
    "Permissions-Policy",
    buildPermissionsPolicy(pathname)
  );
  if (host && shouldNoindexHost(host)) {
    response.headers.set("X-Robots-Tag", "noindex, nofollow");
  }
  return response;
}

// ---------------------------------------------------------------------------
// Rate-limit configurations per route group
// ---------------------------------------------------------------------------
const AUTH_RATE_LIMIT = { max: 10, windowMs: 60_000 };       // 10 req/min (login / password-reset)
// 2FA verify/setup gets its own bucket so a legit smoke session (mistype +
// code rotation + reload) doesn't exhaust the shared login budget.
// 20/min is still strong brute-force protection: 10^6 codes ÷ 20/min = 34+ days.
const TOTP_RATE_LIMIT = { max: 20, windowMs: 60_000 };       // 20 req/min (2FA verify + setup)
const SETUP_RATE_LIMIT = { max: 5, windowMs: 60_000 };       // 5 req/min (initial onboarding setup)

function getClientIp(req: NextRequest): string {
  return (
    req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ??
    req.headers.get("x-real-ip") ??
    "unknown"
  );
}

function rateLimitResponse(
  retryAfterMs: number,
  pathname: string,
  host: string
): NextResponse {
  const retryAfterSec = Math.ceil(retryAfterMs / 1000);
  // All rate-limited paths are API endpoints — return JSON so callers handle
  // the 429 inline. The round-1 standalone HTML page for page GETs is gone:
  // page GETs are no longer rate-limited (they're not the brute-force vector).
  return addSecurityHeaders(
    NextResponse.json(
      { error: "Too many requests. Please try again later." },
      {
        status: 429,
        headers: { "Retry-After": String(retryAfterSec) },
      }
    ),
    pathname,
    host
  );
}

// ---------------------------------------------------------------------------
// Middleware
// ---------------------------------------------------------------------------
export async function middleware(req: NextRequest) {
  const { pathname } = req.nextUrl;
  const ip = getClientIp(req);
  const requestHost =
    req.headers.get("x-forwarded-host") ?? req.headers.get("host") ?? "";
  const requestProto =
    req.headers.get("x-forwarded-proto") ??
    req.nextUrl.protocol.replace(":", "");

  // Production aliases (tutoring-notes.vercel.app, www, http) → usemynk.com.
  // Preview / local must not redirect — see productionCanonicalRedirect tests.
  const aliasRedirect = productionCanonicalRedirect({
    host: requestHost,
    pathname,
    search: req.nextUrl.search,
    proto: requestProto,
    vercelEnv: process.env.VERCEL_ENV,
  });
  if (aliasRedirect) {
    return addSecurityHeaders(
      NextResponse.redirect(aliasRedirect, 308),
      pathname,
      requestHost
    );
  }

  const headersFor = (response: NextResponse, path: string) =>
    addSecurityHeaders(response, path, requestHost);

  // --- Rate limiting on sensitive endpoints ---
  //
  // Scope: credential-submit POST endpoints ONLY — not page GETs, not CSRF
  // fetches, not session reads.  Rationale: the brute-force vector is the
  // submit, not the page load.  Blocking GET /login or GET /api/auth/csrf
  // prevents the login page from rendering the form at all, forcing a
  // standalone error card (smoke failure, 2304f9e round-1).  The CSRF token
  // endpoint (/api/auth/csrf) being blocked makes NextAuth's signIn() fail
  // unexpectedly and redirect to its default /api/auth/error "Error" card
  // instead of returning an error object the form can display inline.
  if (
    !isPlaywrightHarnessActive() &&
    (pathname === "/api/auth/callback/credentials" ||
      pathname === "/api/auth/account-holder/login")
  ) {
    const rl = rateLimit(`auth:${ip}`, AUTH_RATE_LIMIT.max, AUTH_RATE_LIMIT.windowMs);
    if (!rl.allowed) return rateLimitResponse(rl.retryAfterMs, pathname, requestHost);
  } else if (
    !isPlaywrightHarnessActive() &&
    (pathname.startsWith("/admin/settings/2fa/verify") ||
      pathname.startsWith("/admin/settings/2fa/setup") ||
      pathname.startsWith("/admin/settings/2fa"))
  ) {
    const rl = rateLimit(`2fa:${ip}`, TOTP_RATE_LIMIT.max, TOTP_RATE_LIMIT.windowMs);
    if (!rl.allowed) return rateLimitResponse(rl.retryAfterMs, pathname, requestHost);
  } else if (pathname.startsWith("/api/")) {
    // TEST-ONLY bypass: when isPlaywrightHarnessActive() (WB_E2E_HARNESS=1 locally),
    // skip all per-IP middleware API rate limits. The identity-e2e suite runs 16
    // serial specs against one dev-server isolate (127.0.0.1) and exhausts shared
    // buckets (share-link public-events, learner login, etc.) without this guard.
    // WB_E2E_HARNESS=1 is set ONLY by the Playwright webServer command in
    // playwright.config.ts; isPlaywrightHarnessActive() also requires !VERCEL so the
    // bypass stays inert on Vercel even if the env var were misconfigured. The
    // credential-based Neon-backed rate limits (LearnerLoginThrottle) still apply.
    if (!isPlaywrightHarnessActive()) {
      const bucket = apiRateBucketForPath(pathname);
      const rl = rateLimit(`${bucket.prefix}:${ip}`, bucket.max, bucket.windowMs);
      if (!rl.allowed) return rateLimitResponse(rl.retryAfterMs, pathname, requestHost);
    }
  } else if (
    !isPlaywrightHarnessActive() &&
    pathname === "/setup"
  ) {
    const rl = rateLimit(`setup:${ip}`, SETUP_RATE_LIMIT.max, SETUP_RATE_LIMIT.windowMs);
    if (!rl.allowed) return rateLimitResponse(rl.retryAfterMs, pathname, requestHost);
  }

  // --- Admin route protection ---
  if (pathname.startsWith("/admin")) {
    const token = await getToken({ req, secret: process.env.NEXTAUTH_SECRET });
    // Every legitimate tutor, admin, impersonation, and env-admin token has
    // sub (env admin is sub="admin"; learner and parent sessions use their
    // own cookies). A missing sub is the deleted-account fail-closed token.
    if (!token || !token.sub) {
      const loginUrl = req.nextUrl.clone();
      loginUrl.pathname = "/login";
      loginUrl.searchParams.set("callbackUrl", pathname);
      return headersFor(NextResponse.redirect(loginUrl), pathname);
    }

    const mode = getAdminSessionMode({
      sub: token.sub,
      isImpersonating: token.isImpersonating as boolean | undefined,
      isTestAccount: token.isTestAccount as boolean | undefined,
      role: token.role as string | undefined,
    });

    // ---------------------------------------------------------------------------
    // B1 approval gate
    //
    // WAITLISTED tutors can only see /admin/pending-approval (+ login / signout).
    // Exemptions: isTestAccount, impersonating sessions, env-only admin, pending-approval page itself.
    // approvalStatus is absent for the env-only admin (sub="admin") and legacy sessions —
    // treat absent as APPROVED (safe default: those were approved before this feature shipped).
    // ---------------------------------------------------------------------------
    if (!isApprovalExemptAdminPath(pathname)) {
      const approvalStatus = token.approvalStatus as string | undefined;
      const isTestAccount = (token.isTestAccount as boolean | undefined) ?? false;
      const isImpersonating = (token.isImpersonating as boolean | undefined) ?? false;
      const isEnvAdmin = isEnvAdminId(typeof token.sub === "string" ? token.sub : undefined);

      if (
        !isTestAccount &&
        !isImpersonating &&
        !isEnvAdmin &&
        (approvalStatus === "WAITLISTED" || approvalStatus === "REJECTED")
      ) {
        console.log(
          `[tap] sub=${token.sub ?? "?"} action=middleware_redirect_pending pathname=${pathname}`
        );
        const pendingUrl = req.nextUrl.clone();
        pendingUrl.pathname = "/admin/pending-approval";
        pendingUrl.search = "";
        return headersFor(NextResponse.redirect(pendingUrl), pathname);
      }
    }

    // ---------------------------------------------------------------------------
    // Tutor email-verify gate (confirm-link). After approval, before 2FA.
    // Redirect target is /verify-tutor-email (outside /admin) so waitForURL(/admin)
    // cannot silently pass a verify bounce.
    // ---------------------------------------------------------------------------
    if (
      shouldRedirectToTutorEmailVerify(pathname, {
        sub: token.sub,
        emailVerified: token.emailVerified as boolean | undefined,
        isImpersonating: token.isImpersonating as boolean | undefined,
      })
    ) {
      console.log(
        `[evf] evf=middleware adminUserId=${token.sub ?? "?"} action=redirect_verify pathname=${pathname}`
      );
      const verifyUrl = req.nextUrl.clone();
      verifyUrl.pathname = "/verify-tutor-email";
      verifyUrl.search = "";
      return headersFor(NextResponse.redirect(verifyUrl), pathname);
    }

    // ---------------------------------------------------------------------------
    // 2FA gate (Identity Phase 1)
    //
    // Non-test TUTOR/ADMIN must complete 2FA before accessing /admin/*.
    // Exemptions:
    //   - isTestAccount=true accounts (impersonation targets) — always exempt
    //   - Impersonating sessions (the real admin already passed 2FA as themselves)
    //   - The 2FA setup and verify routes themselves (must be reachable unenrolled)
    //   - env-only admin (sub="admin", no DB row — no 2FA support in V1)
    // ---------------------------------------------------------------------------
    if (!is2faExemptAdminPath(pathname)) {
      const isTestAccount = token.isTestAccount as boolean | undefined;
      const isImpersonating = token.isImpersonating as boolean | undefined;
      const isEnvAdmin = isEnvAdminId(typeof token.sub === "string" ? token.sub : undefined);
      const twoFactorVerified = token.twoFactorVerified as boolean | undefined;

      // Real non-test, non-impersonating, non-env-admin accounts must pass 2FA.
      if (!isTestAccount && !isImpersonating && !isEnvAdmin) {
        if (!twoFactorVerified) {
          // We can't query the DB in middleware (edge-compatible), so we check twoFactorVerified
          // from the JWT. If it's false/absent, redirect to the appropriate 2FA route.
          // The 2FA setup page itself checks enrollment status and redirects to verify if enrolled.
          const setupUrl = req.nextUrl.clone();
          setupUrl.pathname = "/admin/settings/2fa/setup";
          setupUrl.search = "";
          return headersFor(NextResponse.redirect(setupUrl), pathname);
        }
      }
    }

    // ADMIN (not impersonating) is blocked from tutor-only paths → redirect to dashboard.
    if (mode === "real-admin-home" && isTutorExperiencePath(pathname)) {
      console.log(
        `[imp] route=${realAdminHomePath()} mode=real-admin-home blocked=${pathname} role=${token.role ?? "unknown"}`
      );
      const home = req.nextUrl.clone();
      home.pathname = realAdminHomePath();
      home.search = "";
      return headersFor(NextResponse.redirect(home), pathname);
    }

    // Tutor landing stays on the /admin page. This layer cannot see organization
    // roles, so it must not send every tutor to the student list. The page sends
    // an owner, admin, or scheduler to the staff home, and everyone else to students.
  }

  // --- AccountHolder route protection (cookie-presence only — UX redirect) ---
  // Full DB validation happens in the route handler. This is a fast redirect
  // to avoid loading a full server component just to 401 an unauthenticated user.
  // SECURITY NOTE: the handler-level check is the authoritative gate.
  if (pathname.startsWith("/account/") && !isPublicAccountPath(pathname)) {
    const ahCookie = req.cookies.get("mynk_ah_session");
    if (!ahCookie) {
      const loginUrl = req.nextUrl.clone();
      loginUrl.pathname = "/account/login";
      loginUrl.searchParams.set("returnTo", pathname);
      return headersFor(NextResponse.redirect(loginUrl), pathname);
    }
  }

  // --- /join/* intentionally NOT redirected here — page is the authoritative gate ---
  //
  // DO NOT add a server-side redirect for unauthenticated /join/[sessionId] requests.
  //
  // The whiteboard E2E encryption key lives ONLY in the URL fragment (#k=<key>).
  // HTTP spec: fragments are never sent to the server, so middleware and server
  // components NEVER see the #k= value. A middleware redirect to /students/login
  // before the page renders destroys the key permanently — the student arrives at
  // login with no way to recover it, and the board cannot decrypt after auth.
  //
  // The correct path: middleware passes /join/* through → /join/[sessionId]/page.tsx
  // renders → no valid session → the page returns <JoinAuthGate />, a CLIENT
  // component that does not auto-redirect:
  //   1. Reads window.location.hash and saves it to sessionStorage keyed by sessionId.
  //   2. Shows a Sign in link. A self-learner link points at
  //      /account/login?returnTo=/join/<id>. A child session offers both
  //      /students/login and /account/login, each with that returnTo.
  //      Following the link is a normal same-tab navigation, so sessionStorage
  //      is intact when the student returns after login.
  // JoinHashRestorer restores the hash from sessionStorage on the authenticated
  // return visit before the board key-read effect fires.
  //
  // Security: /join/[sessionId]/page.tsx is the real gate — it calls
  // getLearnerSessionFromHeaders() and assertIsSessionParticipant(), both of which
  // call notFound() on any mismatch. Middleware is not needed as a security layer
  // here; see the /s/* block below for the same "page is authoritative" pattern.

  // --- Notes share page protection (NOTES_AUTH_WALL flag — cookie-presence only) ---
  //
  // When the wall is ON (default: env unset or any value other than "false"/"0") and
  // neither an AccountHolder nor a learner session cookie is present, redirect to
  // parent login. This is a UX fast-path that avoids rendering the full page before
  // redirecting; the authoritative gate is assertCanAccessShareLink in each handler.
  //
  // Set NOTES_AUTH_WALL=false (or =0) ONLY in local dev to preserve anonymous /s/* access.
  const _notesAuthWallVal = process.env.NOTES_AUTH_WALL;
  const _notesWallOn = _notesAuthWallVal !== "false" && _notesAuthWallVal !== "0";
  if (pathname.startsWith("/s/") && _notesWallOn) {
    const ahCookie = req.cookies.get("mynk_ah_session");
    const learnerCookie = req.cookies.get("mynk_learner_session");
    if (!ahCookie && !learnerCookie) {
      const loginUrl = req.nextUrl.clone();
      loginUrl.pathname = "/account/login";
      loginUrl.searchParams.set("returnTo", pathname);
      loginUrl.searchParams.set("source", "notes_email");
      return headersFor(NextResponse.redirect(loginUrl), pathname);
    }
  }

  // --- All other routes: pass through with security headers ---
  const response = headersFor(NextResponse.next(), pathname);

  // Signup-intent cookie: proves OAuth started from /signup (not /login).
  if (pathname === "/signup") {
    const secret = process.env.NEXTAUTH_SECRET;
    if (secret) {
      await applySignupIntentCookieToResponse(response, secret);
    }
  }

  const openedOrganizationId = organizationIdFromPath(pathname);
  if (openedOrganizationId) {
    const token = await getToken({ req, secret: process.env.NEXTAUTH_SECRET });
    if (token?.sub) {
      response.cookies.set(
        LAST_ORGANIZATION_COOKIE,
        lastOrganizationCookieValue(token.sub, openedOrganizationId),
        {
          httpOnly: true,
          sameSite: "lax",
          path: "/",
          secure: process.env.NODE_ENV === "production",
          maxAge: 60 * 60 * 24 * 400,
        }
      );
    }
  }

  return response;
}

// Paths that are publicly accessible under /account/* without a session cookie.
function isPublicAccountPath(pathname: string): boolean {
  const publicPaths = [
    "/account/login",
    "/account/signup",
    "/account/forgot-password",
    "/account/reset-password",
  ];
  // /claim/* and /verify-email are at the root, not under /account/
  return publicPaths.some((p) => pathname === p || pathname.startsWith(p + "?"));
}

export const config = {
  matcher: [
    /*
     * Match all request paths except:
     * - _next/static (static files)
     * - _next/image (image optimization)
     * - favicon.ico
     * - public assets
     * sitemap.xml + robots.txt stay in the matcher so production
     * vercel.app aliases 308 to usemynk.com (Search Console).
     */
    "/((?!_next/static|_next/image|favicon\\.ico).*)",
  ],
};
