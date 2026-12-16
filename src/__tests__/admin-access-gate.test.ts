/**
 * Admin access gate — parity with the rules documented in admin-routing.ts.
 *
 * Order is approval, then email-verify, then 2FA.
 * Exemptions, per the comments on those gates (not the middleware if-blocks):
 *   approval: test account, impersonating, env admin. Absent approvalStatus
 *     is treated as APPROVED. WAITLISTED and REJECTED redirect.
 *   email-verify: impersonating and env admin. A test account is NOT exempt.
 *     Only an explicit emailVerified === false redirects. A missing claim is
 *     grandfathered.
 *   2FA: test account, impersonating, env admin. A missing or false
 *     twoFactorVerified redirects.
 */

import { evaluateAdminAccessGate, type AdminAccessClaims } from "@/lib/admin-routing";
import { ENV_ADMIN_ID } from "@/lib/env-admin-id";

const APPROVED = "APPROVED";

function claims(partial: AdminAccessClaims): AdminAccessClaims {
  return {
    sub: "tutor-1",
    approvalStatus: APPROVED,
    emailVerified: true,
    isTestAccount: false,
    isImpersonating: false,
    twoFactorVerified: true,
    ...partial,
  };
}

describe("evaluateAdminAccessGate — documented middleware parity", () => {
  it("passes an approved, verified tutor who completed 2FA", () => {
    expect(evaluateAdminAccessGate(claims({}))).toEqual({ ok: true });
  });

  it("treats a missing approvalStatus as approved", () => {
    expect(
      evaluateAdminAccessGate(claims({ approvalStatus: undefined }))
    ).toEqual({ ok: true });
  });

  it("sends WAITLISTED to pending-approval", () => {
    expect(
      evaluateAdminAccessGate(claims({ approvalStatus: "WAITLISTED" }))
    ).toEqual({
      ok: false,
      redirect: "/admin/pending-approval",
      reason: "waitlisted",
    });
  });

  it("sends REJECTED to pending-approval", () => {
    expect(
      evaluateAdminAccessGate(claims({ approvalStatus: "REJECTED" }))
    ).toEqual({
      ok: false,
      redirect: "/admin/pending-approval",
      reason: "rejected",
    });
  });

  it("exempts a test account from the approval gate", () => {
    expect(
      evaluateAdminAccessGate(
        claims({ approvalStatus: "WAITLISTED", isTestAccount: true })
      )
    ).toEqual({ ok: true });
  });

  it("exempts an impersonating session from the approval gate", () => {
    expect(
      evaluateAdminAccessGate(
        claims({ approvalStatus: "REJECTED", isImpersonating: true })
      )
    ).toEqual({ ok: true });
  });

  it("exempts the env admin from the approval gate", () => {
    expect(
      evaluateAdminAccessGate(
        claims({ sub: ENV_ADMIN_ID, approvalStatus: "WAITLISTED" })
      )
    ).toEqual({ ok: true });
  });

  it("sends an explicit unverified email to the confirm page", () => {
    expect(
      evaluateAdminAccessGate(claims({ emailVerified: false }))
    ).toEqual({
      ok: false,
      redirect: "/verify-tutor-email",
      reason: "email_unverified",
    });
  });

  it("grandfathers a missing emailVerified claim", () => {
    expect(
      evaluateAdminAccessGate(claims({ emailVerified: undefined }))
    ).toEqual({ ok: true });
  });

  it("does not exempt a test account from the email-verify gate", () => {
    expect(
      evaluateAdminAccessGate(
        claims({ emailVerified: false, isTestAccount: true })
      )
    ).toEqual({
      ok: false,
      redirect: "/verify-tutor-email",
      reason: "email_unverified",
    });
  });

  it("exempts impersonation and the env admin from the email-verify gate", () => {
    expect(
      evaluateAdminAccessGate(
        claims({ emailVerified: false, isImpersonating: true })
      )
    ).toEqual({ ok: true });
    expect(
      evaluateAdminAccessGate(
        claims({ sub: ENV_ADMIN_ID, emailVerified: false })
      )
    ).toEqual({ ok: true });
  });

  it("sends a tutor who has not completed 2FA to setup", () => {
    expect(
      evaluateAdminAccessGate(claims({ twoFactorVerified: false }))
    ).toEqual({
      ok: false,
      redirect: "/admin/settings/2fa/setup",
      reason: "2fa_pending",
    });
    expect(
      evaluateAdminAccessGate(claims({ twoFactorVerified: undefined }))
    ).toEqual({
      ok: false,
      redirect: "/admin/settings/2fa/setup",
      reason: "2fa_pending",
    });
  });

  it("exempts a test account, impersonation, and the env admin from 2FA", () => {
    expect(
      evaluateAdminAccessGate(
        claims({ twoFactorVerified: false, isTestAccount: true })
      )
    ).toEqual({ ok: true });
    expect(
      evaluateAdminAccessGate(
        claims({ twoFactorVerified: false, isImpersonating: true })
      )
    ).toEqual({ ok: true });
    expect(
      evaluateAdminAccessGate(
        claims({ sub: ENV_ADMIN_ID, twoFactorVerified: false })
      )
    ).toEqual({ ok: true });
  });

  it("checks approval before email-verify before 2FA", () => {
    const waitlisted = evaluateAdminAccessGate(
      claims({
        approvalStatus: "WAITLISTED",
        emailVerified: false,
        twoFactorVerified: false,
      })
    );
    const unverified = evaluateAdminAccessGate(
      claims({ emailVerified: false, twoFactorVerified: false })
    );
    expect(waitlisted.ok).toBe(false);
    expect(unverified.ok).toBe(false);
    if (!waitlisted.ok) expect(waitlisted.reason).toBe("waitlisted");
    if (!unverified.ok) expect(unverified.reason).toBe("email_unverified");
  });
});
