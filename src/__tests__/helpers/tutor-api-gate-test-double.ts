/**
 * Unit tests that already stub ownership should not also open a NextAuth
 * request store. The live gate is covered by the tutor-access Playwright spec.
 * One double, used by every route test that mocks the scope module.
 */
import { NextResponse } from "next/server";

export class StudentScopeDeniedError extends Error {
  readonly status: 401 | 403;

  constructor(status: 401 | 403 = 403) {
    super(status === 401 ? "signed_out" : "forbidden");
    this.name = "StudentScopeDeniedError";
    this.status = status;
  }
}

export function studentScopeDeniedResponse(denial: { status: 401 | 403 }): NextResponse {
  return NextResponse.json(
    { error: denial.status === 401 ? "unauthorized" : "forbidden" },
    { status: denial.status }
  );
}

export function passingTutorApiGate() {
  return {
    tutorApiScopeDenial: async () => null,
    assertTutorScopeAllowsApi: async () => ({
      kind: "admin" as const,
      adminId: "admin_1",
      email: "tutor@example.com",
    }),
    StudentScopeDeniedError,
    studentScopeDeniedResponse,
  };
}
