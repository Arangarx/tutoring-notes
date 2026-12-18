/**
 * A running session blocks student delete and single-session delete.
 * A never-started PENDING room (no activatedAt, not ended) does not.
 */

export function isRunningSession(session: {
  endedAt: Date | null;
  sessionPhase?: string | null;
  activatedAt?: Date | null;
}): boolean {
  if (session.endedAt != null) return false;
  return session.sessionPhase === "ACTIVE" || session.activatedAt != null;
}

const RUNNING_SESSION_FORMAT = new Intl.DateTimeFormat("en-US", {
  month: "short",
  day: "numeric",
  year: "numeric",
  hour: "numeric",
  minute: "2-digit",
  timeZone: "UTC",
});

/** Names the session by its start date and time in UTC. */
export function runningSessionBlockMessage(startedAt: Date): string {
  return `End the session from ${RUNNING_SESSION_FORMAT.format(startedAt)} UTC first.`;
}

/**
 * Thrown inside the delete transaction so the row writes roll back.
 * `userError` is fixed copy or the session date line. The message is the
 * reason code, never a raw driver string.
 */
export class StudentDeleteRefused extends Error {
  readonly userError: string;
  readonly reason: "active_session" | "roster_changed";

  constructor(reason: "active_session" | "roster_changed", userError: string) {
    super(reason);
    this.name = "StudentDeleteRefused";
    this.reason = reason;
    this.userError = userError;
  }
}
