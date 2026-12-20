import { headers } from "next/headers";
import { NextResponse } from "next/server";
import {
  checkOutboundMailRateLimit,
  incrementOutboundMailIp,
  peekOutboundMailRateLimit,
  type OutboundMailRateLimitResult,
} from "@/lib/auth-rate-limit";
import { getTrustedPlatformClientIp } from "@/lib/client-ip";
import { OUTBOUND_MAIL_UNAVAILABLE_MESSAGE } from "@/lib/pilot-caps";

export { OUTBOUND_MAIL_UNAVAILABLE_MESSAGE };

export type OutboundMailSendGate = () => Promise<{
  allowed: boolean;
  honestUnavailable: boolean;
}>;

export async function trustedIpFromIncomingHeaders(): Promise<string | null> {
  try {
    return getTrustedPlatformClientIp(await headers());
  } catch {
    return null;
  }
}

export function trustedIpFromRequest(req: { headers: Headers }): string | null {
  return getTrustedPlatformClientIp(req.headers);
}

export function isHonestMailUnavailable(gate: OutboundMailRateLimitResult): boolean {
  return !gate.allowed && (gate.scope === "global" || gate.scope === "ip");
}

/** Peek IP + global counters. Does not increment. */
export async function peekUserOutboundMail(
  clientIp: string | null
): Promise<OutboundMailRateLimitResult> {
  return peekOutboundMailRateLimit(clientIp);
}

/**
 * Increment email and global counters when mail will actually send.
 * The IP counter is incremented once per attempt in beginOutboundMailAttempt,
 * whether or not mail is sent.
 *
 * Global 30/h counts real sends only. Counting every attempt globally would
 * let a few IPs block all mail. The leftover global-counter signal is noisy
 * and costs an attacker about 29 real sends per probe. Andrew to confirm.
 */
export async function gateUserOutboundMail(
  kind: string,
  email: string
): Promise<OutboundMailRateLimitResult> {
  return checkOutboundMailRateLimit(kind, email);
}

/** One JSON body for every mail-unavailable 503. */
export function outboundMailUnavailableResponse(): NextResponse {
  return NextResponse.json(
    { ok: false, error: OUTBOUND_MAIL_UNAVAILABLE_MESSAGE },
    { status: 503 }
  );
}

export async function peekHonestMailUnavailable(
  clientIp: string | null
): Promise<boolean> {
  return isHonestMailUnavailable(await peekUserOutboundMail(clientIp));
}

/**
 * Peek IP + global. If either is already tripped, return unavailable
 * without incrementing. Otherwise increment the IP counter once for this
 * attempt — existing or unknown, mail sent or not.
 */
export async function beginOutboundMailAttempt(
  clientIp: string | null
): Promise<{ unavailable: boolean }> {
  if (await peekHonestMailUnavailable(clientIp)) {
    return { unavailable: true };
  }
  if (clientIp) {
    const ipResult = await incrementOutboundMailIp(clientIp);
    if (!ipResult.allowed) {
      return { unavailable: true };
    }
  }
  return { unavailable: false };
}

/** Send gate for a real mail: email cap, then global. IP already counted. */
export function outboundMailSendGate(kind: string, email: string): OutboundMailSendGate {
  return async () => {
    const mailGate = await gateUserOutboundMail(kind, email);
    return {
      allowed: mailGate.allowed,
      honestUnavailable: isHonestMailUnavailable(mailGate),
    };
  };
}

/**
 * Peek, then increment the IP counter once. JSON routes return the one
 * honest 503 shape when this is non-null.
 */
export async function outboundMailAttemptOrUnavailable(
  clientIp: string | null
): Promise<NextResponse | null> {
  if ((await beginOutboundMailAttempt(clientIp)).unavailable) {
    return outboundMailUnavailableResponse();
  }
  return null;
}
