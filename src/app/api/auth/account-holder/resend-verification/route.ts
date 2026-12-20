import { NextRequest, NextResponse } from "next/server";
import { resendAccountHolderSignupVerifyEmail } from "@/lib/account-holder-email";
import { isValidEmail } from "@/lib/is-valid-email";
import { normalizeEmail } from "@/lib/normalize-email";
import {
  outboundMailAttemptOrUnavailable,
  outboundMailSendGate,
  outboundMailUnavailableResponse,
  trustedIpFromRequest,
} from "@/lib/outbound-mail-gate";
import { getRequestBaseUrlSafe } from "@/lib/public-url";

const OK = {
  ok: true as const,
  message: "If that email needs confirmation, we sent a new link. Check your inbox.",
};

export async function POST(req: NextRequest) {
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ ok: false, error: "Invalid JSON." }, { status: 400 });
  }

  const email =
    typeof body === "object" &&
    body !== null &&
    "email" in body &&
    typeof (body as { email: unknown }).email === "string"
      ? (body as { email: string }).email
      : "";

  const normalized = normalizeEmail(email);
  if (!normalized || !isValidEmail(normalized)) {
    return NextResponse.json(OK);
  }

  const clientIp = trustedIpFromRequest(req);
  const blocked = await outboundMailAttemptOrUnavailable(clientIp);
  if (blocked) return blocked;

  const result = await resendAccountHolderSignupVerifyEmail({
    email: normalized,
    baseUrl: getRequestBaseUrlSafe(req),
    gate: outboundMailSendGate("ah-resend", normalized),
  });
  if (result.mailUnavailable) {
    return outboundMailUnavailableResponse();
  }

  return NextResponse.json(OK);
}
