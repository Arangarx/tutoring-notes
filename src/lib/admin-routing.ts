/**
 * SEC-1 follow-up — role-based post-login routing.
 *
 * Role model:
 *   ADMIN, not impersonating  → real-admin-home (/admin dashboard + Log-in-as)
 *   ADMIN, impersonating      → tutor-experience (/admin/students + workspace)
 *   TUTOR (real or test acct) → tutor-experience (/admin/students + workspace)
 *   Legacy env-only (sub=admin) → tutor-experience (unchanged from Dispatch C)
 *   Unauthenticated           → unauthenticated
 *
 * The key change from Dispatch C: session mode is now determined by `role`,
 * NOT by `!isTestAccount`. `isTestAccount` is still load-bearing for the
 * credentials-login gate and the test-account list, but it no longer drives
 * routing.
 */

import { isEnvAdminId } from "@/lib/env-admin-id";

export type AdminSessionMode = "real-admin-home" | "tutor-experience" | "unauthenticated";

/** Minimal session fields used for admin routing (JWT or NextAuth session). */
export type AdminRoutingSession = {
  sub?: string;
  isImpersonating?: boolean;
  isTestAccount?: boolean;
  /** AdminRole enum value from Prisma. Present on DB-backed sessions after role migration. */
  role?: string;
};

/** Paths that belong to the tutor experience; blocked for real-admin-home sessions. */
export const TUTOR_EXPERIENCE_PATH_PREFIXES = [
  "/admin/students",
  "/admin/outbox",
] as const;

export function getAdminSessionMode(token: AdminRoutingSession | null): AdminSessionMode {
  if (!token?.sub) return "unauthenticated";

  // Impersonating sessions (any role) land in tutor workspace.
  if (token.isImpersonating === true) return "tutor-experience";

  // Legacy env-only Credentials login (no DB row, no role field). Keep existing behaviour.
  if (isEnvAdminId(token.sub)) return "tutor-experience";

  // Role-based routing for DB-backed sessions.
  // A missing role field means the token was minted before this migration
  // (e.g. an existing session cookie). Fall back to isTestAccount-based
  // heuristic for backward compat: a real non-test session without a role
  // is treated as ADMIN (preserving the pre-migration admin behaviour until
  // the token refreshes and picks up the role from the DB).
  if (token.role === "TUTOR") return "tutor-experience";
  if (token.role === "ADMIN") return "real-admin-home";

  // Fallback for tokens minted before the role migration.
  if (token.isTestAccount === true) return "tutor-experience";
  return "real-admin-home";
}

export function isTutorExperiencePath(pathname: string): boolean {
  return TUTOR_EXPERIENCE_PATH_PREFIXES.some(
    (prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`)
  );
}

export function tutorExperienceLandingPath(): string {
  return "/admin/students";
}

export function realAdminHomePath(): string {
  return "/admin";
}

// ---------------------------------------------------------------------------
// Middleware path-guard predicates (exported for unit-testability)
// ---------------------------------------------------------------------------

/**
 * Paths that are exempt from the B1 WAITLISTED approval gate.
 *
 * WAITLISTED tutors may only visit these paths; everything else redirects to
 * /admin/pending-approval. 2FA setup is intentionally NOT exempt here —
 * WAITLISTED users should never reach the 2FA flow (the 2FA gate must also
 * exempt /admin/pending-approval so the two gates don't ping-pong).
 * /org-invite is included so the accept page stays outside that redirect.
 */
/** Org invite accept lives outside /admin so the waitlist redirect cannot swallow it. */
export function isOrgInvitePath(pathname: string): boolean {
  return pathname === "/org-invite" || pathname.startsWith("/org-invite/");
}

export function isApprovalExemptAdminPath(pathname: string): boolean {
  return (
    pathname === "/admin/pending-approval" ||
    pathname.startsWith("/admin/pending-approval/") ||
    pathname.startsWith("/api/auth/") ||
    isOrgInvitePath(pathname)
  );
}

/**
 * Paths that are exempt from the 2FA enrollment gate.
 *
 * KEY INVARIANT: /admin/pending-approval must be exempt here.
 * Without this, a WAITLISTED user (redirected to /admin/pending-approval by the
 * approval gate above) would immediately be redirected to /admin/settings/2fa/setup
 * by the 2FA gate, and /admin/settings/2fa/setup would bounce back to
 * /admin/pending-approval via the approval gate → infinite loop (W1/TFA1 bug).
 * The WAITLISTED gate takes precedence: defer 2FA enrollment until after approval.
 */
export function is2faExemptAdminPath(pathname: string): boolean {
  return (
    pathname.startsWith("/admin/settings/2fa/setup") ||
    pathname.startsWith("/admin/settings/2fa/verify") ||
    // Must be exempt to prevent pending-approval ↔ 2fa/setup redirect loop.
    pathname === "/admin/pending-approval" ||
    pathname.startsWith("/admin/pending-approval/") ||
    isOrgInvitePath(pathname)
  );
}

/**
 * Paths exempt from the tutor email-verify gate.
 *
 * Precedence (when the middleware gate is on): approval → email-verify → 2FA.
 * /admin/pending-approval must be exempt from all three so WAITLISTED users
 * cannot ping-pong (W1/TFA1, now 3-way). The confirm page lives outside /admin
 * (`/verify-tutor-email`, `/verify-email`) so `waitForURL(/admin…)` cannot
 * silently pass a verify redirect.
 */
export function isEmailVerifyExemptAdminPath(pathname: string): boolean {
  return (
    pathname === "/admin/pending-approval" ||
    pathname.startsWith("/admin/pending-approval/") ||
    pathname.startsWith("/api/auth/") ||
    isOrgInvitePath(pathname)
  );
}

/** JWT fields the email-verify middleware gate reads. */
export type EmailVerifyGateToken = {
  sub?: string;
  emailVerified?: boolean;
  isImpersonating?: boolean;
};

/**
 * Whether /admin traffic should bounce to /verify-tutor-email.
 *
 * Precedence is enforced by the caller (approval gate runs first).
 * Missing `emailVerified` is grandfathered (cookie minted before the claim);
 * only an explicit `false` redirects. Env-only `sub=admin` and impersonation
 * are exempt. `isTestAccount` is NOT an exemption — seed `emailVerifiedAt`.
 */
export function shouldRedirectToTutorEmailVerify(
  pathname: string,
  token: EmailVerifyGateToken
): boolean {
  if (isEmailVerifyExemptAdminPath(pathname)) return false;
  if (isEnvAdminId(token.sub)) return false;
  if (token.isImpersonating === true) return false;
  return token.emailVerified === false;
}
