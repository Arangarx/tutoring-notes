import { headers } from "next/headers";
import {
  checkOutboundMailRateLimit,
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

export async function gateUserOutboundMail(
  kind: string,
  email: string,
  clientIp: string | null
): Promise<OutboundMailRateLimitResult> {
  return checkOutboundMailRateLimit(kind, email, clientIp);
}

export function isHonestMailUnavailable(gate: OutboundMailRateLimitResult): boolean {
  return !gate.allowed && (gate.scope === "global" || gate.scope === "ip");
}
