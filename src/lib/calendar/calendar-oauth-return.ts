/**
 * Safe post-OAuth landing paths. Open-redirect guard: a path must be in the
 * caller's allowlist. Query and hash are stripped. Protocol-relative URLs
 * (`//host`) are rejected.
 */
export function safeOAuthReturnTo(
  raw: string | null | undefined,
  options: { allowed: readonly string[]; fallback: string }
): string {
  const trimmed = raw?.trim() ?? "";
  if (!trimmed.startsWith("/") || trimmed.startsWith("//")) {
    return options.fallback;
  }
  const path = trimmed.split("?")[0]?.split("#")[0] ?? "";
  if (options.allowed.includes(path)) return path;
  return options.fallback;
}

/**
 * Safe post-OAuth landing paths for Google Calendar Connect.
 * Open-redirect guard: only same-app admin pages we actually Connect from.
 */
export const DEFAULT_CALENDAR_OAUTH_RETURN_TO = "/admin/settings/integrations";

export const ALLOWED_CALENDAR_OAUTH_RETURN_TO = [
  DEFAULT_CALENDAR_OAUTH_RETURN_TO,
  "/admin/schedule",
] as const;

export function safeCalendarOAuthReturnTo(raw: string | null | undefined): string {
  return safeOAuthReturnTo(raw, {
    allowed: ALLOWED_CALENDAR_OAUTH_RETURN_TO,
    fallback: DEFAULT_CALENDAR_OAUTH_RETURN_TO,
  });
}

export function calendarConnectHref(returnTo: string): string {
  const safe = safeCalendarOAuthReturnTo(returnTo);
  return `/api/auth/calendar/connect?returnTo=${encodeURIComponent(safe)}`;
}
