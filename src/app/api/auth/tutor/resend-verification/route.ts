import { NextRequest, NextResponse } from "next/server";
import { resendTutorSignupVerifyEmail } from "@/lib/admin-email-verify";
import { db } from "@/lib/db";
import { isValidEmail } from "@/lib/is-valid-email";
import { normalizeEmail } from "@/lib/normalize-email";
import {
  gateUserOutboundMail,
  isHonestMailUnavailable,
  OUTBOUND_MAIL_UNAVAILABLE_MESSAGE,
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
  const returnTo =
    typeof body === "object" &&
    body !== null &&
    "returnTo" in body &&
    typeof (body as { returnTo: unknown }).returnTo === "string"
      ? (body as { returnTo: string }).returnTo
      : null;

  const normalized = normalizeEmail(email);
  if (!normalized || !isValidEmail(normalized)) {
    return NextResponse.json(OK);
  }

  const admin = await db.adminUser.findUnique({
    where: { email: normalized },
    select: { id: true, emailVerifiedAt: true },
  });
  if (!admin || admin.emailVerifiedAt) {
    return NextResponse.json(OK);
  }

  const mailGate = await gateUserOutboundMail(
    "tutor-resend",
    normalized,
    trustedIpFromRequest(req)
  );
  if (!mailGate.allowed) {
    if (isHonestMailUnavailable(mailGate)) {
      return NextResponse.json({ ok: false, error: OUTBOUND_MAIL_UNAVAILABLE_MESSAGE }, { status: 503 });
    }
    return NextResponse.json(OK);
  }

  await resendTutorSignupVerifyEmail({
    email: normalized,
    baseUrl: getRequestBaseUrlSafe(req),
    returnTo,
  });

  return NextResponse.json(OK);
}
