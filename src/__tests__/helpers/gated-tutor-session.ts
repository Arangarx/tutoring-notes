/**
 * Session claims that pass the full tutor access gate.
 * A bare `{ user: { email } }` fails: 2FA is required unless the claim is exactly true,
 * and a database row with `emailVerifiedAt: null` is an explicit unverified email.
 */
export function gatedTutorSessionUser(
  email: string,
  extra?: Record<string, unknown>
): {
  email: string;
  twoFactorVerified: true;
  isTestAccount: false;
  isImpersonating: false;
} & Record<string, unknown> {
  return {
    email,
    twoFactorVerified: true,
    isTestAccount: false,
    isImpersonating: false,
    ...extra,
  };
}

export function gatedTutorServerSession(email: string, extra?: Record<string, unknown>) {
  return { user: gatedTutorSessionUser(email, extra) };
}
