/**
 * Server-side ownership checks for `WhiteboardSession` rows.
 * Mirrors `student-scope.ts` for the recorder + note flow.
 *
 * Every whiteboard server action / API route MUST call
 * `assertOwnsWhiteboardSession(sessionId)` before reading or mutating
 * the session. This is the multi-tenant guard called out in
 * `docs/learning-multi-tenant.md`: never trust the client-supplied
 * sessionId without re-checking it belongs to the logged-in tutor.
 *
 * Returns a partially-loaded session shape so callers don't need a
 * second round-trip to learn the studentId, consent state, and
 * eventsBlobUrl; full row reads still go through `db.whiteboardSession`.
 */

import { notFound } from "next/navigation";
import { clientWhiteboardSessionPrefix } from "@/lib/blob-url-guard";
import { db, withDbRetry } from "@/lib/db";
import { resolveSessionCapabilities } from "@/lib/consent-scope";
import { orgForceEndIsDue, resolveOrgSessionAccess } from "@/lib/org-session-access";
import { touchOrgForceEndIfDue } from "@/lib/org-force-end-touch";
import {
  canAccessStudentRow,
  loadStudentOwnershipRow,
  requireStudentScope,
  type StudentScope,
} from "@/lib/student-scope";
import { verifyIsSessionParticipant } from "@/lib/session-participant-scope";

export type AuthorisedWhiteboardSession = {
  id: string;
  adminUserId: string;
  studentId: string;
  sessionPhase: "PENDING" | "ACTIVE";
  consentAcknowledged: boolean;
  eventsBlobUrl: string;
  endedAt: Date | null;
  /** Org "End it now, and no notes". Personal sessions stay false. */
  notesForbidden: boolean;
  /** Set for an org-owned student. Personal students leave this null. */
  organizationId: string | null;
  orgAccess:
    | { kind: "personal" }
    | { kind: "org"; mode: "read-write" }
    | { kind: "org"; mode: "continue" };
};

export type AssertOwnsWhiteboardSessionOptions = {
  intent?: "continue";
  surface?: string;
  scope?: Exclude<StudentScope, { kind: "none" }>;
};

/**
 * Loads the whiteboard session and asserts the logged-in tutor owns
 * the underlying student. Calls `notFound()` on miss so callers don't
 * leak existence (same trust pattern as `assertOwnsStudent`).
 *
 * `intent: "continue"` is only for the live-session surfaces that must
 * keep working after a mid-session removal. Pages and new loads omit it.
 */
export async function assertOwnsWhiteboardSession(
  whiteboardSessionId: string,
  options?: AssertOwnsWhiteboardSessionOptions
): Promise<AuthorisedWhiteboardSession> {
  const scope = options?.scope ?? (await requireStudentScope());
  const session = await withDbRetry(
    () =>
      db.whiteboardSession.findUnique({
        where: { id: whiteboardSessionId },
        select: {
          id: true,
          adminUserId: true,
          studentId: true,
          sessionPhase: true,
          consentAcknowledged: true,
          eventsBlobUrl: true,
          endedAt: true,
          notesForbidden: true,
          sessionPhase: true,
          student: { select: { adminUserId: true, organizationId: true } },
        },
      }),
    { label: "assertOwnsWhiteboardSession" }
  );
  if (!session) notFound();
  const orgOwned =
    session.student.organizationId != null && session.student.adminUserId == null;
  let orgAccess: AuthorisedWhiteboardSession["orgAccess"] = { kind: "personal" };
  let endedAt = session.endedAt;
  if (orgOwned) {
    if (scope.kind !== "admin") notFound();
    let access = await resolveOrgSessionAccess({
      callerAdminUserId: scope.adminId,
      sessionAdminUserId: session.adminUserId,
      organizationId: session.student.organizationId as string,
      endedAt,
      sessionPhase: session.sessionPhase,
      intent: options?.intent,
      surface: options?.surface,
    });
    if (
      !access.ok &&
      options?.intent === "continue" &&
      session.adminUserId === scope.adminId &&
      endedAt == null
    ) {
      const due = await orgForceEndIsDue({
        organizationId: session.student.organizationId as string,
        sessionAdminUserId: session.adminUserId,
        endedAt,
      });
      if (due) {
        await touchOrgForceEndIfDue(session.id, scope.adminId);
        const stamped = await withDbRetry(
          () =>
            db.whiteboardSession.findUnique({
              where: { id: session.id },
              select: { endedAt: true },
            }),
          { label: "assertOwnsWhiteboardSession.forceEndStamp" }
        );
        endedAt = stamped?.endedAt ?? endedAt;
        access = await resolveOrgSessionAccess({
          callerAdminUserId: scope.adminId,
          sessionAdminUserId: session.adminUserId,
          organizationId: session.student.organizationId as string,
          endedAt,
          sessionPhase: session.sessionPhase,
          intent: options?.intent,
          surface: options?.surface,
        });
      }
    }
    if (!access.ok) notFound();
    if (access.mode === "continue") {
      console.log(
        `[org] org=${session.student.organizationId} action=continue_after_removal wbsid=${session.id} surface=${options?.surface ?? "unknown"}`
      );
      orgAccess = { kind: "org", mode: "continue" };
    } else {
      orgAccess = { kind: "org", mode: "read-write" };
    }
  } else {
    if (!canAccessStudentRow(scope, session.student)) notFound();
    if (scope.kind === "admin" && session.adminUserId !== scope.adminId) notFound();
  }
  return {
    id: session.id,
    adminUserId: session.adminUserId,
    studentId: session.studentId,
    sessionPhase: session.sessionPhase,
    consentAcknowledged: session.consentAcknowledged,
    eventsBlobUrl: session.eventsBlobUrl,
    endedAt,
    notesForbidden: session.notesForbidden,
    organizationId: orgOwned ? (session.student.organizationId as string) : null,
    orgAccess,
  };
}

/**
 * Audio blob mint. Personal students stay on `assertOwnsStudent`. An org
 * learner is allowed only when the caller owns a session for that learner
 * under the same access rule as other live-session surfaces.
 */
export async function assertTutorMayMintStudentAudio(studentId: string): Promise<void> {
  const scope = await requireStudentScope();
  const student = await loadStudentOwnershipRow(studentId);
  if (!student) notFound();
  if (canAccessStudentRow(scope, student)) return;
  if (scope.kind !== "admin" || student.organizationId == null || student.adminUserId != null) {
    notFound();
  }
  const session = await withDbRetry(
    () =>
      db.whiteboardSession.findFirst({
        where: { studentId, adminUserId: scope.adminId },
        orderBy: { startedAt: "desc" },
        select: { id: true },
      }),
    { label: "assertTutorMayMintStudentAudio.session" }
  );
  if (!session) notFound();
  await assertOwnsWhiteboardSession(session.id, {
    intent: "continue",
    surface: "blob-audio",
    scope,
  });
}

/**
 * notesForbidden blocks the status change even inside the seven-day window,
 * including after the organization is set back to active.
 */
export function orgNotesSaveAllowed(session: {
  notesForbidden?: boolean;
}): boolean {
  return !session.notesForbidden;
}

/**
 * The one prefix every client-direct whiteboard upload (events, snapshot, assets) for a session
 * must live under: `whiteboard-sessions/<studentId>/<sessionId>/` (trailing slash).
 *
 * The trailing slash and the `<studentId>/<sessionId>` order matter. This prefix must NOT match
 * the server-written concatenated-audio path
 * `whiteboard-sessions/<adminUserId>/<studentId>/<sessionId>-concat.webm` (concat-audio.ts), nor any
 * other `whiteboard-sessions/<adminUserId>/<studentId>/...` blob: the board purge deletes by this prefix.
 */
export function isPathUnderWhiteboardSessionPrefix(
  pathname: string,
  studentId: string,
  whiteboardSessionId: string
): boolean {
  return pathname.startsWith(clientWhiteboardSessionPrefix(studentId, whiteboardSessionId));
}

/**
 * Tutor (cookie-session) token mint for whiteboard-events / whiteboard-snapshot / whiteboard-asset.
 * Caller has already asserted ownership, org read-only and tutor approval. Refuses when:
 *  - `pathname` is not under the session's own prefix (so "everything the client uploaded for this
 *    board is under one prefix" holds, and the prefix-only board purge is complete); or
 *  - the session has ended AND its whiteboard capability does not persist (a board that must not be
 *    kept cannot be recreated by a fresh token). An ended session that still persists its board may
 *    mint; a token minted before End may also still PUT after it (that window is the purge's pass 2).
 */
export async function assertTutorSessionAllowsWhiteboardUpload(
  session: Pick<AuthorisedWhiteboardSession, "id" | "studentId" | "endedAt">,
  pathname: string
): Promise<void> {
  if (!isPathUnderWhiteboardSessionPrefix(pathname, session.studentId, session.id)) {
    throw new Error("Invalid upload path for this session.");
  }
  if (session.endedAt) {
    const capabilities = await resolveSessionCapabilities(session.id);
    if (!capabilities.whiteboard.persist) {
      throw new Error("This whiteboard session has ended.");
    }
  }
}

/**
 * Validates a `WhiteboardJoinToken` for *client-direct* Vercel Blob
 * `whiteboard-asset` uploads from the anonymous `/w/[joinToken]` page.
 * Pathname must be under our namespaced `whiteboard-sessions/{studentId}/{sessionId}/…`
 * pattern (same as tutor uploads) so a stolen token can’t target another tenant.
 */
export async function assertJoinTokenAllowsWhiteboardAssetUpload(
  joinToken: string,
  whiteboardSessionId: string,
  pathname: string
): Promise<{ studentId: string }> {
  const now = new Date();
  const row = await withDbRetry(
    () =>
      db.whiteboardJoinToken.findUnique({
        where: { token: joinToken },
        select: {
          whiteboardSessionId: true,
          expiresAt: true,
          revokedAt: true,
          whiteboardSession: {
            select: { id: true, studentId: true, endedAt: true },
          },
        },
      }),
    { label: "assertJoinTokenAllowsWhiteboardAssetUpload" }
  );
  if (!row?.whiteboardSession) {
    throw new Error("Invalid or expired join link.");
  }
  if (row.whiteboardSessionId !== whiteboardSessionId) {
    throw new Error("Session mismatch for this upload.");
  }
  if (row.revokedAt || row.expiresAt.getTime() <= now.getTime()) {
    throw new Error("This join link is no longer valid.");
  }
  if (row.whiteboardSession.endedAt) {
    throw new Error("This whiteboard session has ended.");
  }
  const { studentId } = row.whiteboardSession;
  if (!isPathUnderWhiteboardSessionPrefix(pathname, studentId, whiteboardSessionId)) {
    throw new Error("Invalid upload path for this session.");
  }
  return { studentId: row.whiteboardSession.studentId };
}

/**
 * Validates learner-session auth for `whiteboard-asset` uploads from /join pages.
 *
 * Parallel to `assertJoinTokenAllowsWhiteboardAssetUpload` but authorized by
 * an active SessionParticipant row rather than a join token. Used by the
 * `/api/upload/blob` route when the student is on the authenticated /join path
 * and sends no joinToken in the client payload.
 *
 * Applies the same path-namespace safety check to prevent a participant from
 * uploading into another session's namespace.
 */
export async function assertLearnerSessionAllowsWhiteboardAssetUpload(
  learnerProfileId: string,
  whiteboardSessionId: string,
  pathname: string
): Promise<{ studentId: string }> {
  if (!(await verifyIsSessionParticipant(learnerProfileId, whiteboardSessionId))) {
    throw new Error("Learner is not an active participant in this session.");
  }

  const session = await withDbRetry(
    () =>
      db.whiteboardSession.findUnique({
        where: { id: whiteboardSessionId },
        select: { id: true, studentId: true, endedAt: true },
      }),
    { label: "assertLearnerSessionAllowsWhiteboardAssetUpload" }
  );

  if (!session) throw new Error("Session not found.");
  if (session.endedAt) throw new Error("This whiteboard session has ended.");

  if (!isPathUnderWhiteboardSessionPrefix(pathname, session.studentId, whiteboardSessionId)) {
    throw new Error("Invalid upload path for this session.");
  }
  return { studentId: session.studentId };
}
