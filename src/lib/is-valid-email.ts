/**
 * Canonical email-format check. Call sites that used to copy the same
 * regex import this helper instead.
 */
export function isValidEmail(email: string): boolean {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
}
