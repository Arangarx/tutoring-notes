/**
 * A running session blocks student delete. Cancel and delete of one open
 * session is allowed: the tutor is removing that room on purpose.
 * A never-started PENDING room (no activatedAt, not ended) does not block.
 *
 * Call sites that mean "the live phase is ACTIVE" keep that check. Those
 * sites are recorder, sync, and A/V, and they are not this predicate.
 */

export function isRunningSession(session: {
  endedAt: Date | null;
  sessionPhase?: string | null;
  activatedAt?: Date | null;
}): boolean {
  if (session.endedAt != null) return false;
  return session.sessionPhase === "ACTIVE" || session.activatedAt != null;
}
