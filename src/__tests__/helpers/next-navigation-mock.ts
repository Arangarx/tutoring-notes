/**
 * Canonical Jest mock for `next/navigation`. Spreads the real module so
 * `unstable_rethrow`, `redirect`, and `notFound` keep Next's control-flow
 * digests. Per-file overrides (e.g. `useRouter`) go in `overrides`.
 */
export function nextNavigationMock(
  overrides: Record<string, unknown> = {}
): Record<string, unknown> {
  const actual = jest.requireActual<typeof import("next/navigation")>("next/navigation");
  return {
    ...actual,
    ...overrides,
  };
}
