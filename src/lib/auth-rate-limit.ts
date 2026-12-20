/**
 * Durable auth rate limiters — IAC-11 (MEDIUM-severity, Neon-backed).
 *
 * Ports two in-memory `rateLimit()` buckets from middleware into Neon Postgres
 * so accumulated failure counts survive Vercel cold starts and are shared across
 * concurrent serverless instances.
 *
 * Rate limits (preserve existing middleware thresholds exactly):
 *   AH login:   10 req / 60s window  — keyed on `ah-login:<normalizedEmail>`
 *   2FA verify: 20 req / 60s window  — keyed on `2fa-verify:<adminUserId>`
 *
 * Stable-key rationale (same lesson as LearnerLoginThrottle, commit c3df351):
 *   The first hop of x-forwarded-for is client-controlled and can change per
 *   request, so a per-IP key built from it never accumulates. Email (AH login)
 *   and adminUserId (2FA verify) are stable identity keys. Outbound-mail IP
 *   keys use the platform-set x-vercel-forwarded-for / x-real-ip headers.
 *
 * Architecture decision — shared AuthThrottle table (not per-purpose tables):
 *   Both limiters share a single `AuthThrottle` table distinguished by `kind`
 *   ("ah-login" | "2fa-verify") and a kind-prefixed `scopeKey`. This mirrors
 *   the LearnerLoginThrottle pattern (soft/hard rows in one table) and keeps the
 *   atomic upsert SQL identical for both limiters. Adding a third limiter in the
 *   future costs one enum value and zero schema migrations.
 *
 * Behavior change vs. current in-memory limiter:
 *   - Primary key is now stable identity (email / adminUserId) instead of IP.
 *     An attacker with many IPs can no longer reset the counter by rotating IPs.
 *   - IP-coarse check in middleware is preserved as defense-in-depth (LOW, no change).
 *   - User-observable: the window counter now accumulates across Vercel cold starts
 *     (previously a cold start silently reset the counter to 0). Legitimate users
 *     hitting the limit from different devices/locations now share one counter per
 *     identity, but the generous thresholds (10/min AH, 20/min 2FA) mean real
 *     users are not affected in practice.
 *
 * Concurrency: requestCount increments are atomic (single SQL INSERT … ON CONFLICT
 *   DO UPDATE … RETURNING) to prevent lost-update races across concurrent instances.
 *
 * Log prefixes (registered in docs/RECORDER-LIFECYCLE.md):
 *   alr — AH-login durable rate limiter
 *   tfr — 2FA-verify durable rate limiter
 *
 * Usage:
 *   const result = await checkAndIncrementAuthThrottle("ah-login", `ah-login:${email}`, 10, 60_000);
 *   if (!result.allowed) return 429;
 */

import { db } from "@/lib/db";
import { hashToken } from "@/lib/crypto/session-tokens";
import { rateLimitClientIpKey } from "@/lib/client-ip";
import { isPlaywrightTestEnvEnabled } from "@/lib/playwright-test-env";
import { normalizeEmail } from "@/lib/normalize-email";
import {
  DAY_MS,
  HOUR_MS,
  outboundMailGlobalHourlyCap,
  outboundMailHourlyCap,
  outboundMailIpHourlyCap,
  outboundMailOperatorHourlyCap,
  TUTOR_LOGIN_MAX,
  TUTOR_LOGIN_WINDOW_MS,
  tutorDailyParentEmailSaveCap,
  tutorDailyTurnMintCap,
  tutorDailyUpdateEmailCap,
  TURN_MINT_CALLS_PER_SESSION_ROLE,
  PILOT_AI_LIMIT_MESSAGE,
} from "@/lib/pilot-caps";
import { Prisma } from "@prisma/client";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface AuthThrottleResult {
  allowed: boolean;
  /** Requests counted in the current window (including this one). */
  requestCount: number;
  /** ms until the window resets. 0 if the request was allowed. */
  retryAfterMs: number;
}

// ---------------------------------------------------------------------------
// Core: atomic window increment + check
// ---------------------------------------------------------------------------

/**
 * Atomically increment the request counter for `scopeKey` and check whether
 * `maxRequests` has been exceeded within `windowMs`.
 *
 * On the first request (or after window expiry): creates/resets the row with
 * count=1, windowResetAt=NOW()+windowMs.
 *
 * On subsequent requests within the window: increments requestCount.
 *
 * Returns `allowed=false` when requestCount > maxRequests.
 *
 * @param kind       - Row kind label ("ah-login" | "2fa-verify") for queries/cleanup.
 * @param scopeKey   - Stable identity key ("ah-login:<email>" | "2fa-verify:<userId>").
 * @param maxRequests - Max requests allowed in the window.
 * @param windowMs   - Window duration in milliseconds.
 */
export async function checkAndIncrementAuthThrottle(
  kind: string,
  scopeKey: string,
  maxRequests: number,
  windowMs: number
): Promise<AuthThrottleResult> {
  // Build the interval string for Postgres (e.g. "60000 milliseconds").
  // Using milliseconds directly avoids floating-point precision issues.
  const intervalSql = Prisma.sql`(${windowMs} || ' milliseconds')::interval`;

  type ThrottleRow = { requestCount: number | bigint; windowResetAt: Date };
  const rows = await db.$queryRaw<ThrottleRow[]>(Prisma.sql`
    INSERT INTO "AuthThrottle"
      ("id", "scopeKey", "kind", "requestCount", "windowResetAt", "createdAt", "updatedAt")
    VALUES (
      gen_random_uuid(),
      ${scopeKey},
      ${kind},
      1,
      NOW() + ${intervalSql},
      NOW(),
      NOW()
    )
    ON CONFLICT ("scopeKey") DO UPDATE
      SET
        "requestCount"  = CASE
          WHEN "AuthThrottle"."windowResetAt" <= NOW() THEN 1
          ELSE "AuthThrottle"."requestCount" + 1
        END,
        "windowResetAt" = CASE
          WHEN "AuthThrottle"."windowResetAt" <= NOW() THEN NOW() + ${intervalSql}
          ELSE "AuthThrottle"."windowResetAt"
        END,
        "updatedAt"     = NOW()
    RETURNING "requestCount"::int, "windowResetAt"
  `);

  if (!rows || rows.length === 0) {
    throw new Error(`[auth-rate-limit] checkAndIncrementAuthThrottle: upsert returned no rows for ${scopeKey}`);
  }

  const row = rows[0]!;
  const count = Number(row.requestCount);
  const now = Date.now();
  const resetAt = row.windowResetAt.getTime();
  const retryAfterMs = count > maxRequests ? Math.max(0, resetAt - now) : 0;

  return {
    allowed: count <= maxRequests,
    requestCount: count,
    retryAfterMs,
  };
}

/**
 * One throttle-row reader. A missing or expired window is null.
 * peekAuthThrottle, getAuthThrottleCount, and the TURN budget check all
 * go through this.
 */
export async function readAuthThrottleRow(scopeKey: string): Promise<{
  requestCount: number;
  windowResetAt: Date;
} | null> {
  const row = await db.authThrottle.findUnique({
    where: { scopeKey },
    select: { requestCount: true, windowResetAt: true },
  });
  if (!row || row.windowResetAt.getTime() <= Date.now()) return null;
  return row;
}

/**
 * Read a throttle row without incrementing. A missing or expired window
 * counts as 0. `allowed` is false when the next increment would exceed
 * `maxRequests`.
 */
export async function peekAuthThrottle(
  scopeKey: string,
  maxRequests: number
): Promise<AuthThrottleResult> {
  const row = await readAuthThrottleRow(scopeKey);
  if (!row) {
    return { allowed: true, requestCount: 0, retryAfterMs: 0 };
  }
  const count = row.requestCount;
  const allowed = count < maxRequests;
  return {
    allowed,
    requestCount: count,
    retryAfterMs: allowed ? 0 : Math.max(0, row.windowResetAt.getTime() - Date.now()),
  };
}

// ---------------------------------------------------------------------------
// Named helpers for each limiter — thin wrappers with stable keys + logging
// ---------------------------------------------------------------------------

/**
 * AH-login durable rate limiter (IAC-11).
 * 10 req / 60s per normalized email address.
 *
 * @param normalizedEmail - Lowercase-trimmed email from the login request body.
 * Log prefix: alr
 */
export async function checkAhLoginRateLimit(
  normalizedEmail: string
): Promise<AuthThrottleResult> {
  const scopeKey = `ah-login:${normalizedEmail}`;
  const result = await checkAndIncrementAuthThrottle("ah-login", scopeKey, 10, 60_000);

  if (!result.allowed) {
    console.log(
      `[alr] alr=${scopeKey} action=rate-limited count=${result.requestCount} retryAfterSec=${Math.ceil(result.retryAfterMs / 1000)}`
    );
  } else {
    // Log only at the threshold boundary so logs aren't noisy on every request.
    if (result.requestCount >= 8) {
      console.log(
        `[alr] alr=${scopeKey} action=approaching-limit count=${result.requestCount}/10`
      );
    }
  }

  return result;
}

/**
 * 2FA-verify durable rate limiter (IAC-11).
 * 20 req / 60s per adminUserId.
 *
 * @param adminUserId - The DB id of the admin/tutor attempting 2FA verification.
 * Log prefix: tfr
 */
export async function check2faVerifyRateLimit(
  adminUserId: string
): Promise<AuthThrottleResult> {
  const scopeKey = `2fa-verify:${adminUserId}`;
  const result = await checkAndIncrementAuthThrottle("2fa-verify", scopeKey, 20, 60_000);

  if (!result.allowed) {
    console.log(
      `[tfr] tfr=${scopeKey} action=rate-limited count=${result.requestCount} retryAfterSec=${Math.ceil(result.retryAfterMs / 1000)}`
    );
  } else {
    if (result.requestCount >= 16) {
      console.log(
        `[tfr] tfr=${scopeKey} action=approaching-limit count=${result.requestCount}/20`
      );
    }
  }

  return result;
}

// ---------------------------------------------------------------------------
// Testing helpers (direct DB reads — independent oracle for durability tests)
// ---------------------------------------------------------------------------

/** Get the current requestCount for a scopeKey. Expired windows count as 0. */
export async function getAuthThrottleCount(scopeKey: string): Promise<number> {
  return (await readAuthThrottleRow(scopeKey))?.requestCount ?? 0;
}


/** Delete a throttle row (test cleanup only). */
export async function deleteAuthThrottleRow(scopeKey: string): Promise<void> {
  await db.authThrottle.deleteMany({ where: { scopeKey } });
}

/**
 * Tutor credentials login. 10 attempts / 60s per email. The scope key is the
 * hash of the normalized email so AuthThrottle does not store a new plaintext
 * address. Log prefix: alr
 */
export async function checkTutorLoginRateLimit(email: string): Promise<AuthThrottleResult> {
  const scopeKey = `tutor-login:${hashToken(normalizeEmail(email))}`;
  const result = await checkAndIncrementAuthThrottle(
    "tutor-login",
    scopeKey,
    TUTOR_LOGIN_MAX,
    TUTOR_LOGIN_WINDOW_MS
  );
  if (!result.allowed) {
    console.log(
      `[alr] alr=${scopeKey} action=rate-limited count=${result.requestCount} retryAfterSec=${Math.ceil(result.retryAfterMs / 1000)}`
    );
  }
  return result;
}

export type OutboundMailRateLimitResult = AuthThrottleResult & {
  scope?: "email" | "ip" | "global" | "operator";
};

/** Durable IP bucket key for outbound user mail. IPv6 uses the /64 prefix. */
export function outboundMailIpScopeKey(clientIp: string): string {
  return `outbound-mail-ip:${hashToken(rateLimitClientIpKey(clientIp))}`;
}

/**
 * Increment the outbound-mail IP counter once for this attempt.
 * Email and global counters are separate (`checkOutboundMailRateLimit`).
 * Log prefix: alr
 */
export async function incrementOutboundMailIp(
  clientIp: string
): Promise<OutboundMailRateLimitResult> {
  const ipKey = outboundMailIpScopeKey(clientIp);
  const ipResult = await checkAndIncrementAuthThrottle(
    "outbound-mail-ip",
    ipKey,
    outboundMailIpHourlyCap(),
    HOUR_MS
  );
  if (!ipResult.allowed) {
    console.log(
      `[alr] alr=${ipKey} action=rate-limited scope=ip count=${ipResult.requestCount}`
    );
    return { ...ipResult, scope: "ip" };
  }
  return ipResult;
}

export async function checkOutboundMailRateLimit(
  kind: string,
  targetEmail: string
): Promise<OutboundMailRateLimitResult> {
  const emailKey = `outbound-mail:${kind}:${hashToken(normalizeEmail(targetEmail))}`;
  const emailResult = await checkAndIncrementAuthThrottle(
    kind,
    emailKey,
    outboundMailHourlyCap(),
    HOUR_MS
  );
  if (!emailResult.allowed) {
    console.log(
      `[alr] alr=${emailKey} action=rate-limited scope=email count=${emailResult.requestCount}`
    );
    return { ...emailResult, scope: "email" };
  }
  const globalKey = "outbound-mail-global";
  const globalResult = await checkAndIncrementAuthThrottle(
    "outbound-mail-global",
    globalKey,
    outboundMailGlobalHourlyCap(),
    HOUR_MS
  );
  if (!globalResult.allowed) {
    console.log(
      `[alr] alr=${globalKey} action=rate-limited scope=global count=${globalResult.requestCount}`
    );
    return { ...globalResult, scope: "global" };
  }
  return globalResult;
}

/**
 * Peek the IP and global user-mail counters without incrementing. Used
 * before an existence check so a tripped cap returns the same honest
 * response for every address.
 */
export async function peekOutboundMailRateLimit(
  clientIp?: string | null
): Promise<OutboundMailRateLimitResult> {
  if (clientIp) {
    const ipKey = outboundMailIpScopeKey(clientIp);
    const ipResult = await peekAuthThrottle(ipKey, outboundMailIpHourlyCap());
    if (!ipResult.allowed) {
      return { ...ipResult, scope: "ip" };
    }
  }
  const globalResult = await peekAuthThrottle(
    "outbound-mail-global",
    outboundMailGlobalHourlyCap()
  );
  if (!globalResult.allowed) {
    return { ...globalResult, scope: "global" };
  }
  return globalResult;
}

/** Operator signup alerts. Own hourly counter; never consumes user-mail slots. */
export async function checkOperatorMailRateLimit(): Promise<OutboundMailRateLimitResult> {
  const operatorKey = "outbound-mail-operator";
  const result = await checkAndIncrementAuthThrottle(
    "outbound-mail-operator",
    operatorKey,
    outboundMailOperatorHourlyCap(),
    HOUR_MS
  );
  if (!result.allowed) {
    console.log(
      `[alr] alr=${operatorKey} action=rate-limited scope=operator count=${result.requestCount}`
    );
    return { ...result, scope: "operator" };
  }
  return result;
}

/** Update emails to a family's stored contacts. 20 / day / tutor by default. */
export async function checkUpdateEmailRateLimit(adminUserId: string): Promise<AuthThrottleResult> {
  const scopeKey = `update-email:${adminUserId}`;
  const result = await checkAndIncrementAuthThrottle(
    "update-email",
    scopeKey,
    tutorDailyUpdateEmailCap(),
    DAY_MS
  );
  if (!result.allowed) {
    console.log(`[alr] alr=${scopeKey} action=rate-limited count=${result.requestCount}`);
  }
  return result;
}

/** Saving a parent email is a separate step from sending. Own daily cap. */
export async function checkParentEmailSaveRateLimit(
  adminUserId: string
): Promise<AuthThrottleResult> {
  const scopeKey = `parent-email-save:${adminUserId}`;
  const result = await checkAndIncrementAuthThrottle(
    "parent-email-save",
    scopeKey,
    tutorDailyParentEmailSaveCap(),
    DAY_MS
  );
  if (!result.allowed) {
    console.log(`[alr] alr=${scopeKey} action=rate-limited count=${result.requestCount}`);
  }
  return result;
}

/**
 * TURN credential mints. Quiet on purpose: the caller logs `[avx] result=capped`
 * and returns STUN-only. A database error is the caller's fail-open path.
 */
export async function checkTurnMintRateLimit(adminUserId: string): Promise<AuthThrottleResult> {
  const scopeKey = `turn-mint:${adminUserId}`;
  // The Playwright suite opens hundreds of sessions as one tutor. Counting
  // those harness mints would trip the 50/day cap mid-run. Create/start still
  // refuse when a test seeds the counter to the cap.
  if (isPlaywrightTestEnvEnabled()) {
    const requestCount = await getAuthThrottleCount(`turn-mint:${adminUserId}`);
    return { allowed: true, requestCount, retryAfterMs: 0 };
  }
  return checkAndIncrementAuthThrottle(
    "turn-mint",
    scopeKey,
    tutorDailyTurnMintCap(),
    DAY_MS
  );
}

/** Peek the per-(session, role) Cloudflare call counter without incrementing. */
export async function peekTurnMintCallSlot(
  sessionId: string,
  role: string
): Promise<boolean> {
  const scopeKey = `turn-mint-calls:${sessionId}:${role}`;
  const result = await peekAuthThrottle(scopeKey, TURN_MINT_CALLS_PER_SESSION_ROLE);
  return result.allowed;
}

/** Count one Cloudflare mint call for this (session, role). */
export async function claimTurnMintCallSlot(
  sessionId: string,
  role: string
): Promise<boolean> {
  const scopeKey = `turn-mint-calls:${sessionId}:${role}`;
  const result = await checkAndIncrementAuthThrottle(
    "turn-mint-calls",
    scopeKey,
    TURN_MINT_CALLS_PER_SESSION_ROLE,
    DAY_MS
  );
  return result.allowed;
}

export class TurnMintCapExceededError extends Error {
  constructor() {
    super(PILOT_AI_LIMIT_MESSAGE);
    this.name = "TurnMintCapExceededError";
  }
}

/** Refuse a new session when the tutor is already at the daily TURN cap. */
export async function assertWithinTurnMintBudget(adminUserId: string): Promise<void> {
  const count = await getAuthThrottleCount(`turn-mint:${adminUserId}`);
  if (count >= tutorDailyTurnMintCap()) {
    console.log(
      `[avx] action=turn_mint_cap_exceeded adminUserId=${adminUserId} count=${count}`
    );
    throw new TurnMintCapExceededError();
  }
}

/**
 * Count one created session toward the daily TURN cap. Mode is chosen at
 * Start, so in-person sessions count too. Playwright harness peeks and
 * refuses at the cap but does not increment.
 */
export async function consumeSessionTurnSlot(adminUserId: string): Promise<void> {
  if (isPlaywrightTestEnvEnabled()) {
    await assertWithinTurnMintBudget(adminUserId);
    return;
  }
  const result = await checkTurnMintRateLimit(adminUserId);
  if (!result.allowed) {
    console.log(
      `[avx] action=turn_mint_cap_exceeded adminUserId=${adminUserId} count=${result.requestCount}`
    );
    throw new TurnMintCapExceededError();
  }
}

/**
 * Undo a create-time TURN count when the session row was not stored.
 *
 * Accepted edge cases:
 * - A refund after the 24h window rolls over decrements the new window
 *   (`windowResetAt > NOW()` still matches the replacement row).
 * - Callers refund only after a successful consume. A failed consume
 *   throws before incrementing, so this path is not used to undo it.
 */
export async function refundSessionTurnSlot(adminUserId: string): Promise<void> {
  if (isPlaywrightTestEnvEnabled()) return;
  const scopeKey = `turn-mint:${adminUserId}`;
  await db.$executeRaw`
    UPDATE "AuthThrottle"
    SET "requestCount" = GREATEST("requestCount" - 1, 0),
        "updatedAt" = NOW()
    WHERE "scopeKey" = ${scopeKey}
      AND "windowResetAt" > NOW()
      AND "requestCount" > 0
  `;
}

/** Drop AuthThrottle rows whose window ended more than a day ago. */
export async function gcExpiredAuthThrottles(): Promise<number> {
  const cutoff = new Date(Date.now() - DAY_MS);
  const result = await db.authThrottle.deleteMany({
    where: { windowResetAt: { lt: cutoff } },
  });
  console.log(`[slc] cron=session-cleanup job=throttle_gc deleted=${result.count}`);
  return result.count;
}
