/**
 * Unit tests that already stub ownership should not also open a NextAuth
 * request store. The live gate is covered by the real-gate jest suite.
 * One double, used by every route test that mocks the scope module.
 * `StudentScopeDeniedError` and `studentScopeDeniedResponse` come from
 * production `@/lib/student-scope`.
 */
export function passingTutorApiGate() {
  const scope = {
    kind: "admin" as const,
    adminId: "admin_1",
    email: "tutor@example.com",
  };
  return {
    tutorApiScopeDenial: async () => null,
    tutorApiScopeGate: async () => ({ denied: null, scope }),
    assertTutorScopeAllowsApi: async () => scope,
  };
}
