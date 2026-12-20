/**
 * User-visible text from a JSON error body. Machine codes stay with the
 * caller; this returns a non-empty `error` string when the body has one.
 */

const MACHINE_ERROR_CODES = new Set([
  "invalid_request",
  "invalid_email",
  "password_too_short",
  "password_too_weak",
]);

export function userFacingResponseError(
  body: unknown,
  fallback: string
): string {
  if (!body || typeof body !== "object" || !("error" in body)) return fallback;
  const error = (body as { error: unknown }).error;
  if (typeof error !== "string") return fallback;
  const trimmed = error.trim();
  if (!trimmed || MACHINE_ERROR_CODES.has(trimmed)) return fallback;
  return trimmed;
}
