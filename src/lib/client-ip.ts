/**
 * Client IP from request headers — same precedence as middleware / learner login.
 */
export function getClientIpFromHeaders(headers: Headers): string {
  return (
    headers.get("x-forwarded-for")?.split(",")[0]?.trim() ??
    headers.get("x-real-ip") ??
    "unknown"
  );
}

/**
 * Platform-set client IP for mail rate limits. Prefer Vercel's
 * `x-vercel-forwarded-for`, then `x-real-ip`. Do not use the first hop of
 * `x-forwarded-for` — a client can set that. Returns null when neither
 * trusted header is present (local dev), so the IP key is skipped.
 */
export function getTrustedPlatformClientIp(headers: Headers): string | null {
  const vercel = headers.get("x-vercel-forwarded-for")?.split(",")[0]?.trim();
  if (vercel) return vercel;
  const real = headers.get("x-real-ip")?.trim();
  if (real) return real;
  return null;
}
