import { headers } from "next/headers";
import { NextResponse } from "next/server";
import {
  checkOutboundMailRateLimit,
  peekOutboundMailRateLimit,
  type OutboundMailRateLimitResult,
} from "@/lib/auth-rate-limit";
import { getTrustedPlatformClientIp } from "@/lib/client-ip";
import { OUTBOUND_MAIL_UNAVAILABLE_MESSAGE } from "@/lib/pilot-caps";

export { OUTBOUND_MAIL_UNAVAILABLE_MESSAGE };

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

/** Increment email, IP, and global counters when mail will actually send. */
export async function gateUserOutboundMail(
  kind: string,
  email: string,
  clientIp: string | null
): Promise<OutboundMailRateLimitResult> {
  return checkOutboundMailRateLimit(kind, email, clientIp);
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
