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
import { enumerateBlobsForIdsRetryingEvents } from "@/lib/erasure/blob-inventory";
import {
  allowedBlobPrefixesForScope,
  DELETE_BLOBS_DEADLINE_MS,
  DELETE_BLOBS_INCOMPLETE_ERROR,
  DELETE_ROWS_TX_OPTIONS,
  DELETE_STRAGGLER_BUDGET_MS,
  DELETE_STUDENT_FAILED_ERROR,
  STUDENT_DELETE_MAX_DURATION_MS,
  DELETE_BLOBS_MARGIN_MS,
  deleteWhiteboardSessionRows,
  purgeBlobsBeforeRowDelete,
  runStragglerPass,
  slcErrorFields,
} from "@/lib/erasure/blob-purge";
import { deleteEmailMessagesForShareTokens } from "@/lib/erasure/email-message-scrub";
import { isRunningSession } from "@/lib/session-running";
import {
  runningSessionBlockMessage,
  StudentDeleteRefused,
} from "@/lib/erasure/session-delete-guard";
import { faultPoint, holdPoint } from "@/lib/test-seams";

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
    const blobDeadlineAt = started + DELETE_BLOBS_DEADLINE_MS;
    const inventory = await enumerateBlobsForIdsRetryingEvents({
      students: [{ id: student.id, adminUserId: student.adminUserId }],
      sessionIds: sessions.map((session) => session.id),
      includeStudentRecordings: true,
      deadlineAt: blobDeadlineAt,
    });
    const allowedPrefixes = allowedBlobPrefixesForScope({
      students: [{ id: student.id, adminUserId: student.adminUserId }],
      sessions,
      includeStudentRecordings: true,
    });
    const purged = await purgeBlobsBeforeRowDelete({
      inventory,
      deadlineAt: blobDeadlineAt,
      allowedPrefixes,
      surface: "delete",
      failedLog: `[slc] studentId=${studentId} action=student_delete_blobs_failed`,
      doneLog: (deleted) =>
        `[slc] studentId=${studentId} action=student_delete_blobs_done sessions=${sessions.length} blobs=${deleted}`,
    });
    if (!purged.ok) return purged;
    if (purged.rejected.length > 0) {
      console.warn(
        `[slc] studentId=${studentId} action=blob_delete_rejected count=${purged.rejected.length}`
      );
    }
    if (inventory.eventsPermanentNotes.length > 0) {
      console.warn(
        `[slc] studentId=${studentId} action=events_permanent count=${inventory.eventsPermanentNotes.length}`
      );
    }

    const purgedIds = new Set(sessions.map((session) => session.id));
    await holdPoint("row-delete:before-tx", studentId);
    await db.$transaction(async (tx) => {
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
    }, DELETE_ROWS_TX_OPTIONS);

    const stragglerDeadlineAt = started + STUDENT_DELETE_MAX_DURATION_MS - DELETE_BLOBS_MARGIN_MS;
    await runStragglerPass(
      inventory.prefixes,
      `[slc] studentId=${studentId} action=delete_straggler_failed`,
      stragglerDeadlineAt
    );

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
