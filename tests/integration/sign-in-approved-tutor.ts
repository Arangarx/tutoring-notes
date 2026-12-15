import type { Browser, BrowserContext, Page } from "@playwright/test";
import { encode } from "next-auth/jwt";

import { readLocalEnv } from "../utils/read-dotenv";

/**
 * Where a harness JWT reads `NEXTAUTH_SECRET`.
 *
 * `dotenv-file` is what org booking, org removal, theme contrast, and stage 6
 * did before they shared this helper: the `.env` value only, so a shell
 * variable cannot disagree with the file.
 *
 * `env-then-file` is the JWT role-refresh seam. `process.env.NEXTAUTH_SECRET`
 * wins, including when it is quoted or whitespace, and the file is only the
 * fallback. Stripping quotes here would disagree with a dev server that
 * inherited that raw variable.
 */
export type NextAuthSecretSource = "dotenv-file" | "env-then-file";

export function nextAuthSecret(source: NextAuthSecretSource = "dotenv-file"): string {
  if (source === "env-then-file") {
    const fromEnv = process.env.NEXTAUTH_SECRET ?? readLocalEnv().NEXTAUTH_SECRET;
    if (!fromEnv) {
      throw new Error("NEXTAUTH_SECRET is required for JWT role-refresh harness helpers.");
    }
    return fromEnv;
  }
  const fromFile = readLocalEnv().NEXTAUTH_SECRET;
  if (!fromFile) throw new Error("NEXTAUTH_SECRET is required");
  return fromFile;
}

export type ApprovedTutorSignInOptions = {
  timezoneId?: string;
  /**
   * When set, the minted JWT includes `isTestAccount`. Unset omits the claim
   * (org booking and org removal). Theme contrast and stage 6 pass false.
   */
  isTestAccount?: boolean;
  /**
   * Omit `sub` and `twoFactorVerified`. A signed cookie with no subject is the
   * deleted-account fail-closed token. Without `twoFactorVerified`, removing
   * the middleware `!token.sub` check sends `/admin` to 2FA setup.
   */
  omitSub?: boolean;
};

/** Mint an approved-tutor session cookie and open a page in a new context. */
export async function signInApprovedTutor(
  browser: Browser,
  admin: { id: string; email: string; displayName: string | null },
  options?: ApprovedTutorSignInOptions,
): Promise<{ context: BrowserContext; page: Page; close: () => Promise<void> }> {
  const claims = {
    sub: admin.id,
    email: admin.email,
    name: admin.displayName ?? admin.email,
    role: "TUTOR" as const,
    approvalStatus: "APPROVED" as const,
    emailVerified: true as const,
    twoFactorVerified: true as const,
    isImpersonating: false as const,
  };
  const withTestAccount =
    options?.isTestAccount === undefined
      ? claims
      : { ...claims, isTestAccount: options.isTestAccount };
  const sessionClaims = options?.omitSub
    ? (() => {
        const { sub: _sub, twoFactorVerified: _twoFactorVerified, ...rest } = withTestAccount;
        return rest;
      })()
    : withTestAccount;
  const token = await encode({
    token: sessionClaims,
    secret: nextAuthSecret("dotenv-file"),
    maxAge: 60 * 60,
  });
  const context = await browser.newContext({
    ...(options?.timezoneId ? { timezoneId: options.timezoneId } : {}),
    storageState: {
      cookies: [
        {
          name: "next-auth.session-token",
          value: token,
          domain: "localhost",
          path: "/",
          httpOnly: true,
          sameSite: "Lax",
          secure: false,
          expires: Math.floor(Date.now() / 1000) + 60 * 60,
        },
      ],
      origins: [],
    },
  });
  const page = await context.newPage();
  return { context, page, close: () => context.close() };
}
