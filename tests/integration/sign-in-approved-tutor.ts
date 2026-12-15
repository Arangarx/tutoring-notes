import type { Browser, BrowserContext, Page } from "@playwright/test";
import { encode } from "next-auth/jwt";

import { readLocalEnv } from "../utils/read-dotenv";

function unquote(secret: string): string {
  const trimmed = secret.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

/**
 * Session secret for harness JWTs. Environment wins when it is set;
 * otherwise the value is read from `.env` the same way the dev server loads it.
 */
export function nextAuthSecret(): string {
  const fromEnv = process.env.NEXTAUTH_SECRET;
  if (fromEnv && fromEnv.trim()) return unquote(fromEnv);
  const fromFile = readLocalEnv().NEXTAUTH_SECRET;
  if (!fromFile) throw new Error("NEXTAUTH_SECRET is required");
  return fromFile;
}

/** Mint an approved-tutor session cookie and open a page in a new context. */
export async function signInApprovedTutor(
  browser: Browser,
  admin: { id: string; email: string; displayName: string | null },
  timezoneId?: string,
): Promise<{ context: BrowserContext; page: Page; close: () => Promise<void> }> {
  const token = await encode({
    token: {
      sub: admin.id,
      email: admin.email,
      name: admin.displayName ?? admin.email,
      role: "TUTOR",
      approvalStatus: "APPROVED",
      emailVerified: true,
      twoFactorVerified: true,
      isTestAccount: false,
      isImpersonating: false,
    },
    secret: nextAuthSecret(),
    maxAge: 60 * 60,
  });
  const context = await browser.newContext({
    ...(timezoneId ? { timezoneId } : {}),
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
