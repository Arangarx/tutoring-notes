/**
 * Delete one student's stored files and rows. Callers authorize first
 * (`deleteStudent` asserts ownership; the claim route has already decided
 * this spare student must close).
 *
 * Blobs go first. The transaction re-reads the session list so a session
 * created in the window is not deleted unseen: a new running session refuses
 * the delete, and any other new session rolls the rows back so a retry can
 * include it. Consent snapshots are tombstoned, not deleted.
 */

import { db } from "@/lib/db";
import {
  DELETE_BLOBS_INCOMPLETE_ERROR,
  DELETE_ROWS_TX_OPTIONS,
  DELETE_STRAGGLER_BUDGET_MS,
  DELETE_STUDENT_FAILED_ERROR,
  deleteWhiteboardSessionRows,
  slcErrorFields,
} from "@/lib/erasure/blob-purge";
import {
  finishTutorDeleteAfterPurge,
  purgeTutorDeleteBlobs,
} from "@/lib/erasure/run-tutor-delete-purge";
import { deleteEmailMessagesForShareTokens } from "@/lib/erasure/email-message-scrub";
import { isRunningSession } from "@/lib/session-running";
import {
  runningSessionBlockMessage,
  StudentDeleteRefused,
} from "@/lib/erasure/session-delete-guard";
import { faultPoint } from "@/lib/test-seams";

const SESSION_SELECT = {
  id: true,
  noteId: true,
  studentId: true,
  startedAt: true,
  endedAt: true,
  sessionPhase: true,
  activatedAt: true,
} as const;

export async function deleteStudentStoredData(
  studentId: string
): Promise<{ ok: true } | { ok: false; error: string }> {
  const started = Date.now();
  try {
    const student = await db.student.findUnique({
      where: { id: studentId },
      select: { id: true, adminUserId: true },
    });
    if (!student) return { ok: false, error: "Student not found." };

    const notEnded = await db.whiteboardSession.findMany({
      where: { studentId, endedAt: null },
      select: SESSION_SELECT,
    });
    const runningNow = notEnded.find((session) => isRunningSession(session));
    if (runningNow) {
      console.warn(
        `[slc] studentId=${studentId} action=student_delete_refused reason=active_session`
      );
      return { ok: false, error: runningSessionBlockMessage(runningNow.startedAt) };
    }

    const sessions = await db.whiteboardSession.findMany({
      where: { studentId },
      select: { id: true, noteId: true, studentId: true, adminUserId: true },
    });
    const purged = await purgeTutorDeleteBlobs({
      started,
      inventory: {
        students: [{ id: student.id, adminUserId: student.adminUserId }],
        sessionIds: sessions.map((session) => session.id),
        includeStudentRecordings: true,
      },
      prefixScope: {
        students: [{ id: student.id, adminUserId: student.adminUserId }],
        sessions,
        includeStudentRecordings: true,
      },
      failedLog: `[slc] studentId=${studentId} action=student_delete_blobs_failed`,
      doneLog: (deleted) =>
        `[slc] studentId=${studentId} action=student_delete_blobs_done sessions=${sessions.length} blobs=${deleted}`,
      rejectedLog: `[slc] studentId=${studentId} action=blob_delete_rejected`,
      eventsPermanentLog: (count) =>
        `[slc] studentId=${studentId} action=events_permanent count=${count}`,
    });
    if (!purged.ok) return purged;

    const purgedIds = new Set(sessions.map((session) => session.id));
    await finishTutorDeleteAfterPurge({
      holdId: studentId,
      prefixes: purged.prefixes,
      started,
      stragglerLog: `[slc] studentId=${studentId} action=delete_straggler_failed`,
      runTransaction: () =>
        db.$transaction(async (tx) => {
          faultPoint("row-delete:in-tx", studentId);
          const fresh = await tx.whiteboardSession.findMany({
            where: { studentId },
            select: SESSION_SELECT,
          });
          const running = fresh.find((session) => isRunningSession(session));
          if (running) {
            throw new StudentDeleteRefused(
              "active_session",
              runningSessionBlockMessage(running.startedAt)
            );
          }
          if (fresh.some((session) => !purgedIds.has(session.id))) {
            throw new StudentDeleteRefused("roster_changed", DELETE_BLOBS_INCOMPLETE_ERROR);
          }
          await deleteWhiteboardSessionRows(tx, fresh, { requireIdle: true });
          const links = await tx.shareLink.findMany({
            where: { studentId },
            select: { token: true },
          });
          await deleteEmailMessagesForShareTokens(
            tx,
            links.map((link) => link.token)
          );
          await tx.student.delete({ where: { id: studentId } });
        }, DELETE_ROWS_TX_OPTIONS),
    });

    return { ok: true };
  } catch (err) {
    if (err instanceof StudentDeleteRefused) {
      console.warn(
        `[slc] studentId=${studentId} action=student_delete_refused reason=${err.reason}`
      );
      return { ok: false, error: err.userError };
    }
    console.error(
      `[slc] studentId=${studentId} action=student_delete_failed ${slcErrorFields(err)}`
    );
    return { ok: false, error: DELETE_STUDENT_FAILED_ERROR };
  }
}

/** Straggler budget is part of the 300s page cap. Exported for the platform doc's readers and tests. */
export const STUDENT_DELETE_STRAGGLER_BUDGET_MS = DELETE_STRAGGLER_BUDGET_MS;
