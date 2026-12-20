"use server";

/**
 * Recording re-arch Phase 1, Slice 3 — notes pipeline server actions.
 *
 * These actions are the tutor-facing entry points for:
 *   - Triggering notes generation after session end (called from workspace client)
 *   - Kicking straggler transcript chunks at session end (end-session sweep)
 *   - Polling for TutorNote status (called from review page)
 *   - Regenerating notes (escape hatch for failures) — confirm dialog required client-side
 *   - Saving a DRAFT SessionNote as finalized (DRAFT → READY)
 *   - Deleting a session and all related data (with ownership assertion)
 *
 * Trust posture:
 *   - ALL actions start with assertOwnsWhiteboardSession (multi-tenant gate).
 *   - Downstream workers that run in fire-and-forget contexts are invoked only
 *     AFTER ownership has been validated here.
 *   - logCostEvent uses whiteboardSessionId FK — validated against existing session row.
 *
 * Log prefixes: [tnt] (TutorNote pipeline), [nsi] (notes-session-integration).
 */

import { revalidatePath } from "next/cache";
import { db, withDbRetry } from "@/lib/db";
import { buildReplayAudioPayload } from "@/lib/whiteboard/replay-audio-payload";
import {
  assertOwnsWhiteboardSession,
  orgNotesSaveAllowed,
} from "@/lib/whiteboard-scope";
import { enqueueNotesReduce } from "@/lib/recording/notes-enqueue";
import { assertTutorApproved } from "@/lib/tutor-approval-scope";
import { AiBudgetExceededError, assertWithinAiBudget } from "@/lib/observability/cost-events";
import { NOTES_LATE_RETRY_WINDOW_MS } from "@/lib/pilot-caps";
import { enqueueChunkTranscribe } from "@/lib/recording/chunk-transcribe-enqueue";
import {
  getTutorNoteBySessionId,
  getTranscriptChunksBySessionId,
  updateTranscriptChunkStatus,
  updateTutorNote,
} from "@/lib/recording/transcript-store";
import { gateNotesDraft, gateTranscription } from "@/lib/recording/consent-gates";
import { NOTES_SKIPPED_COPY } from "@/lib/recording/transcript-types";
import type { TutorNote } from "@prisma/client";
import { TRANSCRIBE_SWEEP_MAX_ATTEMPTS } from "@/lib/recording/transcribe-sweep-config";
import { transcriptsHadSpeech } from "@/lib/note-content";
import { REDUCE_PROMPT_VERSION } from "@/lib/recording/notes-reduce-config";
import { assertStudentNotErased } from "@/lib/erasure/assert-student-not-erased";
import {
  DELETE_ROWS_TX_OPTIONS,
  DELETE_SESSION_FAILED_ERROR,
  deleteWhiteboardSessionRows,
  slcErrorFields,
} from "@/lib/erasure/blob-purge";
import {
  finishTutorDeleteAfterPurge,
  purgeTutorDeleteBlobs,
} from "@/lib/erasure/run-tutor-delete-purge";
import { StudentDeleteRefused } from "@/lib/erasure/session-delete-guard";
import { faultPoint } from "@/lib/test-seams";
import { replayResourceIsDenied, resolveReplayAccess } from "@/lib/share/replay-access";

// ---------------------------------------------------------------------------
// (a) End-session sweep — kick non-done chunks for this session
// ---------------------------------------------------------------------------

/**
 * Called from WhiteboardWorkspaceClient after finalizeOutboxAfterEnd.
 * Kicks any non-done, non-permanently-failed TranscriptChunk rows so
 * transcription completes quickly before the reduce step fires.
 *
 * Fire-and-forget from the client — this action itself returns fast.
 * The actual chunk work runs in fire-and-forget sub-workers.
 *
 * Consent (wave C2): each chunk's STORED lane is read off the row and passed explicitly, and gated; a chunk the
 * session's capabilities refuse is marked `refused` (terminal) instead of being kicked, so it never returns.
 *
 * Trust: assertOwnsWhiteboardSession before touching transcription infra.
 */
export async function kickSessionChunksAction(
  whiteboardSessionId: string
): Promise<{ kicked: number; refused: number }> {
  const kickSession = await assertOwnsWhiteboardSession(whiteboardSessionId, {
    intent: "continue",
    surface: "kick-chunks",
  });
  // B1 cost gate: WAITLISTED tutors cannot trigger transcription kicks.
  await assertTutorApproved(kickSession.adminUserId);

  if (
    kickSession.endedAt &&
    Date.now() - kickSession.endedAt.getTime() > NOTES_LATE_RETRY_WINDOW_MS
  ) {
    try {
      await assertWithinAiBudget(kickSession.adminUserId, { surface: "kick_session_chunks" });
    } catch (err) {
      if (err instanceof AiBudgetExceededError) {
        return { kicked: 0, refused: 0 };
      }
      throw err;
    }
  }

  const chunks = await getTranscriptChunksBySessionId(whiteboardSessionId);

  // Kick non-settled, non-permanently-failed chunks (under max attempts). `done` and `refused` are settled.
  const toKick = chunks.filter(
    (c) =>
      c.status !== "done" &&
      c.status !== "refused" &&
      !(c.status === "failed" && c.attempts >= TRANSCRIBE_SWEEP_MAX_ATTEMPTS)
  );

  console.log(
    `[txc] wbsid=${whiteboardSessionId} action=session_sweep_kick eligible=${toKick.length} total=${chunks.length}`
  );

  let kicked = 0;
  let refused = 0;
  for (const chunk of toKick) {
    const decision = await gateTranscription(whiteboardSessionId, chunk.streamId, "kick");
    if (!decision.allow) {
      await updateTranscriptChunkStatus(whiteboardSessionId, chunk.id, "refused", {
        error: decision.reason,
      });
      refused += 1;
      continue;
    }
    // Fire-and-forget per chunk — reuses existing enqueue mechanism with durability.
    await enqueueChunkTranscribe({
      sessionId: whiteboardSessionId,
      chunkBlobUrl: chunk.chunkBlobUrl,
      recordingTimeOffsetMs: chunk.recordingTimeOffsetMs,
      streamId: chunk.streamId,
      speakerId: chunk.speakerId,
      surface: "kick",
    });
    kicked += 1;
  }

  return { kicked, refused };
}

// ---------------------------------------------------------------------------
// (c) Notes reduce trigger — called after session end
// ---------------------------------------------------------------------------

/**
 * Trigger auto-notes generation for a session.
 *
 * Called from WhiteboardWorkspaceClient after finalizeOutboxAfterEnd (fire-and-forget).
 * Upserts a pending TutorNote row, then fires the immediate reduce attempt.
 *
 * Idempotent: if TutorNote is already done/partial, no-ops.
 *
 * Trust: assertOwnsWhiteboardSession before enqueue.
 */
export type TriggerNotesGenerationResult =
  | { ok: true }
  | { ok: false; error: string };

export async function triggerNotesGenerationAction(
  whiteboardSessionId: string
): Promise<TriggerNotesGenerationResult> {
  try {
    const triggerSession = await assertOwnsWhiteboardSession(whiteboardSessionId, {
      intent: "continue",
      surface: "trigger-notes",
    });
    // B1 cost gate: WAITLISTED tutors cannot trigger notes generation (OpenAI spend).
    await assertTutorApproved(triggerSession.adminUserId);

    console.log(
      `[tnt] wbsid=${whiteboardSessionId} action=trigger_notes_generation`
    );

    // Validate session is sealed — the worker also checks, but fail fast here.
    const session = await withDbRetry(
      () =>
        db.whiteboardSession.findUnique({
          where: { id: whiteboardSessionId },
          select: { endedAt: true },
        }),
      { label: "triggerNotesGenerationAction.session" }
    );

    if (!session?.endedAt) {
      console.warn(
        `[tnt] wbsid=${whiteboardSessionId} action=trigger_notes_skip reason=session_not_sealed`
      );
      return { ok: false, error: "Session is not sealed yet" };
    }

    // Automatic End runs immediately and stays ungated. A retry more than
    // 15 minutes later is a new generation and honors the daily AI cap.
    if (Date.now() - session.endedAt.getTime() > NOTES_LATE_RETRY_WINDOW_MS) {
      try {
        await assertWithinAiBudget(triggerSession.adminUserId, { surface: "trigger_notes_generation" });
      } catch (err) {
        if (err instanceof AiBudgetExceededError) {
          return { ok: false, error: err.message };
        }
        throw err;
      }
    }

    // Consent (wave C2): notes off, org no-notes, or nothing to draft from (in-person audio off).
    if (!(await gateNotesDraft(whiteboardSessionId, "trigger")).allow) {
      return { ok: false, error: NOTES_SKIPPED_COPY };
    }

    await enqueueNotesReduce(whiteboardSessionId);
    return { ok: true };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.warn(
      `[tnt] wbsid=${whiteboardSessionId} action=trigger_notes_failed err=${msg}`
    );
    return { ok: false, error: msg };
  }
}

// ---------------------------------------------------------------------------
// (d) Poll for TutorNote status — called from review page
// ---------------------------------------------------------------------------

export type TutorNoteStatusResult =
  /** No row. `notesOff`: notes are refused for this session, so no row will ever come (terminal, not in-flight). */
  | { found: false; notesOff?: boolean }
  | {
      found: true;
      status: string;
      content: string | null;
      isPartial: boolean;
      error: string | null;
      generatedAt: string | null;
      /** A stored transcript chunk has non-empty speech. Empty note + this is abstain, not silence. */
      hadSpeech?: boolean;
    };

/** True when any stored chunk has a non-empty transcript. One indexed lookup, not the full rows. */
async function sessionHadSpeech(whiteboardSessionId: string): Promise<boolean> {
  const row = await db.transcriptChunk.findFirst({
    where: { sessionId: whiteboardSessionId, transcript: { not: "" } },
    select: { id: true },
  });
  return row != null;
}

/**
 * The one TutorNote → status mapping. Caller has asserted ownership. Never creates a row.
 * `knownHadSpeech` is set when the caller already loaded transcript text (review payload),
 * so the poll path is the only one that runs the existence check.
 */
async function readTutorNoteStatus(
  whiteboardSessionId: string,
  knownHadSpeech?: boolean
): Promise<TutorNoteStatusResult> {
  const note = await getTutorNoteBySessionId(whiteboardSessionId);
  if (!note) {
    const draft = await gateNotesDraft(whiteboardSessionId, "status");
    return draft.allow ? { found: false } : { found: false, notesOff: true };
  }
  const hadSpeech =
    knownHadSpeech ?? (await sessionHadSpeech(whiteboardSessionId));
  return {
    found: true,
    status: note.status,
    content: note.content ?? null,
    isPartial: note.isPartial,
    error: note.error ?? null,
    generatedAt: note.generatedAt?.toISOString() ?? null,
    hadSpeech,
  };
}

/**
 * Fetch the current TutorNote status for a session.
 * Used by the review page to poll until done.
 *
 * Trust: assertOwnsWhiteboardSession.
 */
export async function getTutorNoteStatusAction(
  whiteboardSessionId: string
): Promise<TutorNoteStatusResult> {
  await assertOwnsWhiteboardSession(whiteboardSessionId);
  return readTutorNoteStatus(whiteboardSessionId);
}

// ---------------------------------------------------------------------------
// (e) Regenerate notes — escape hatch for failures
// ---------------------------------------------------------------------------

/**
 * Regenerate notes for a session.
 *
 * Resets the TutorNote to 'pending' and re-fires the reduce worker.
 * Used from the review page "Regenerate" escape hatch.
 *
 * Trust: assertOwnsWhiteboardSession.
 */
export async function regenerateNotesAction(
  whiteboardSessionId: string
): Promise<{ ok: boolean; error?: string }> {
  try {
    const regenSession = await assertOwnsWhiteboardSession(whiteboardSessionId);
    // B1 cost gate: WAITLISTED tutors cannot regenerate notes (OpenAI spend).
    await assertTutorApproved(regenSession.adminUserId);

    // Consent (wave C2): refuse BEFORE the note is reset to pending, so a refused regenerate leaves the row as it was.
    if (!(await gateNotesDraft(whiteboardSessionId, "regenerate")).allow) {
      return { ok: false, error: NOTES_SKIPPED_COPY };
    }

    // Over the daily AI cap, a tutor cannot start a new notes generation.
    // In-progress and automatic end-of-session notes still finish.
    try {
      await assertWithinAiBudget(regenSession.adminUserId, { surface: "regenerate_notes" });
    } catch (err) {
      if (err instanceof AiBudgetExceededError) return { ok: false, error: err.message };
      throw err;
    }

    const existing = await getTutorNoteBySessionId(whiteboardSessionId);
    if (existing && (existing.status === "generating")) {
      // Already generating — don't interrupt.
      console.log(
        `[tnt] wbsid=${whiteboardSessionId} action=regenerate_skip reason=already_generating`
      );
      return { ok: true };
    }

    if (existing) {
      // Reset to pending so the worker can re-run.
      await updateTutorNote(whiteboardSessionId, {
        status: "pending",
        error: null,
      });
      console.log(
        `[tnt] wbsid=${whiteboardSessionId} action=regenerate_reset`
      );
    }

    console.log(
      `[tnt] wbsid=${whiteboardSessionId} action=regenerate_trigger`
    );
    await enqueueNotesReduce(whiteboardSessionId);
    return { ok: true };
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(
      `[tnt] wbsid=${whiteboardSessionId} action=regenerate_failed err=${msg}`
    );
    return { ok: false, error: msg };
  }
}

// ---------------------------------------------------------------------------
// Internal: load TutorNote for authorized session (used by review page SSR)
// ---------------------------------------------------------------------------

/**
 * Load TutorNote for a session during SSR of the review page.
 * assertOwnsWhiteboardSession must already have been called by the page.
 * This is a lightweight helper — not a server action.
 */
export async function loadTutorNoteForReview(
  whiteboardSessionId: string
): Promise<TutorNote | null> {
  return getTutorNoteBySessionId(whiteboardSessionId);
}

// ---------------------------------------------------------------------------
// (f) Save session notes — create or update the live SessionNote (READY)
// ---------------------------------------------------------------------------

export type SaveSessionNoteFields = {
  topics: string;
  assessment: string;
  nextSteps: string;
  links: string;
};

export type SaveSessionNoteResult =
  | { ok: true; noteId: string }
  | { ok: false; error: string };

/** True when the session has a TutorNote draft an AI wrote (done or partial, with content). */
async function sessionHasGeneratedTutorNote(whiteboardSessionId: string): Promise<boolean> {
  const note = await getTutorNoteBySessionId(whiteboardSessionId);
  return (
    note != null &&
    (note.status === "done" || note.status === "partial") &&
    (note.content ?? "").trim().length > 0
  );
}

/**
 * Create or update the live SessionNote for a whiteboard session.
 *
 * Locked design (B4): Save = create/update ONE SessionNote (status READY),
 * idempotent via WhiteboardSession.noteId. Immediately parent-visible.
 * Re-save updates the same note — no duplicates.
 *
 * The tutor edits structured fields (topics/assessment/Plan/links) seeded
 * from the TutorNote on the review page before clicking Save.
 *
 * Trust: assertOwnsWhiteboardSession.
 * Log prefix: [nsi]
 */
export async function saveSessionNotesAction(
  whiteboardSessionId: string,
  fields: SaveSessionNoteFields
): Promise<SaveSessionNoteResult> {
  try {
    const session = await assertOwnsWhiteboardSession(whiteboardSessionId);
    // notesForbidden leaves SessionNote.status unchanged, even inside 7 days.
    if (!orgNotesSaveAllowed(session)) {
      return { ok: false, error: "Notes can no longer be saved for this session." };
    }

    const linksJson = fields.links
      ? JSON.stringify(
          fields.links
            .split("\n")
            .map((l) => l.trim())
            .filter(Boolean)
        )
      : "[]";

    // AI provenance only when this save carries a generated draft, read from the session's own TutorNote row, never
    // from the client. A share-only save (notes off, nothing generated) must not claim an AI wrote the note (SF7).
    const generated = await sessionHasGeneratedTutorNote(whiteboardSessionId);
    const provenance = generated
      ? { aiGenerated: true, aiPromptVersion: REDUCE_PROMPT_VERSION }
      : { aiGenerated: false, aiPromptVersion: null };

    let noteId: string;

    const existingNoteId = await withDbRetry(
      () =>
        db.whiteboardSession.findUnique({
          where: { id: whiteboardSessionId },
          select: { noteId: true },
        }),
      { label: "saveDraftSessionNote.fetchNoteId" }
    ).then((s) => s?.noteId ?? null);

    if (existingNoteId) {
      // Update the existing DRAFT note and mark as READY
      await withDbRetry(
        () =>
          db.sessionNote.update({
            where: { id: existingNoteId },
            data: {
              topics: fields.topics,
              assessment: fields.assessment,
              nextSteps: fields.nextSteps,
              linksJson,
              status: "READY",
              ...provenance,
            },
          }),
        { label: "saveDraftSessionNote.update" }
      );
      noteId = existingNoteId;
      console.log(
        `[nsi] wbsid=${whiteboardSessionId} action=save_note_updated noteId=${noteId}`
      );
    } else {
      // Edge case: no note exists yet — create a READY note directly
      const note = await withDbRetry(
        () =>
          db.sessionNote.create({
            data: {
              studentId: session.studentId,
              date: new Date(),
              topics: fields.topics,
              homework: "",
              assessment: fields.assessment,
              nextSteps: fields.nextSteps,
              linksJson,
              status: "READY",
              ...provenance,
            },
            select: { id: true },
          }),
        { label: "saveDraftSessionNote.create" }
      );
      noteId = note.id;
      // Link the session → note
      await withDbRetry(
        () =>
          db.whiteboardSession.update({
            where: { id: whiteboardSessionId },
            data: { noteId },
          }),
        { label: "saveDraftSessionNote.linkNote" }
      );
      console.log(
        `[nsi] wbsid=${whiteboardSessionId} action=save_note_created noteId=${noteId}`
      );
    }

    revalidatePath(`/admin/students/${session.studentId}/notes`);
    revalidatePath(`/admin/students/${session.studentId}`);

    return { ok: true, noteId };
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(
      `[nsi] wbsid=${whiteboardSessionId} action=save_note_failed err=${msg}`
    );
    return { ok: false, error: msg };
  }
}

// ---------------------------------------------------------------------------
// (g) Delete session and all related data — with confirm dialog client-side
// ---------------------------------------------------------------------------

export type DeleteSessionResult =
  | { ok: true }
  | { ok: false; error: string };

/**
 * Delete a whiteboard session and ALL related data:
 *   - SessionNote (if linked — deleted regardless of status; tutor explicitly chose to delete)
 *   - SessionRecording rows for this session
 *   - WhiteboardSession (cascades: TutorNote, TranscriptChunks, extractions, JoinTokens)
 *   - The session's blobs (recording, transcript chunks, events, snapshot,
 *     concat, embedded assets, checkpoints, and prefix stragglers)
 *
 * Blobs go first. If any blob delete fails, or events.json could not be read,
 * the rows stay so the tutor can retry. A straggler that appears after the
 * rows commit is deleted by the prefix pass. A failure there is logged
 * without a raw message and is not retried from this action (see docs/BACKLOG.md).
 *
 * A superseded events or concat blob under
 * `whiteboard-sessions/<adminUserId>/<studentId>/` with no session id in the
 * path cannot be attributed to this session, so this action leaves it.
 * Student delete lists that prefix and removes it.
 *
 * An open (ACTIVE / started and not ended) session is refused. The message
 * names that session's start time.
 *
 * On failure the action returns {ok:false}. Callers stay on the page and
 * show that error — they navigate only after {ok:true}, once the rows are gone.
 *
 * Requires a confirm dialog client-side.
 *
 * Trust: assertOwnsWhiteboardSession. All deletes verified against the session's
 * studentId to prevent cross-student data leakage.
 * Log prefix: [nsi]
 */
export async function deleteWhiteboardSessionAndDataAction(
  whiteboardSessionId: string
): Promise<DeleteSessionResult> {
  try {
    const phasePeek = await withDbRetry(
      () =>
        db.whiteboardSession.findUnique({
          where: { id: whiteboardSessionId },
          select: { sessionPhase: true },
        }),
      { label: "deleteSession.phasePeek" }
    );
    const session = await assertOwnsWhiteboardSession(
      whiteboardSessionId,
      phasePeek?.sessionPhase === "PENDING"
        ? { intent: "continue", surface: "cancel" }
        : undefined
    );

    const sessionDetail = await withDbRetry(
      () =>
        db.whiteboardSession.findUnique({
          where: { id: whiteboardSessionId },
          select: {
            noteId: true,
            studentId: true,
            adminUserId: true,
            startedAt: true,
            endedAt: true,
            sessionPhase: true,
            activatedAt: true,
          },
        }),
      { label: "deleteSession.fetchDetail" }
    );

    if (!sessionDetail) {
      return { ok: false, error: "Session not found." };
    }

    // Verify ownership cross-check (belt + suspenders)
    if (sessionDetail.studentId !== session.studentId) {
      console.error(
        `[nsi] wbsid=${whiteboardSessionId} action=delete_session_rejected reason=studentId_mismatch`
      );
      return { ok: false, error: "Not authorized to delete this session." };
    }

    // Same content-access guard notes writes use. notFound() throws into the
    // catch below, which is this action's existing refusal, before any delete.
    await assertStudentNotErased(session.studentId);

    const started = Date.now();
    const noteId = sessionDetail.noteId;

    console.log(
      `[nsi] wbsid=${whiteboardSessionId} action=delete_session_start noteId=${noteId ?? "none"} studentId=${session.studentId}`
    );

    const sessionScope = {
      id: whiteboardSessionId,
      studentId: session.studentId,
      adminUserId: sessionDetail.adminUserId,
    };
    const purged = await purgeTutorDeleteBlobs({
      started,
      inventory: {
        students: [{ id: session.studentId, adminUserId: sessionDetail.adminUserId }],
        sessionIds: [whiteboardSessionId],
        includeStudentRecordings: false,
      },
      prefixScope: {
        students: [{ id: session.studentId, adminUserId: sessionDetail.adminUserId }],
        sessions: [sessionScope],
        includeStudentRecordings: false,
      },
      failedLog: `[slc] wbsid=${whiteboardSessionId} action=session_delete_blobs_failed`,
      doneLog: (deleted) =>
        `[slc] wbsid=${whiteboardSessionId} action=session_delete_blobs_done blobs=${deleted}`,
      rejectedLog: `[slc] wbsid=${whiteboardSessionId} action=blob_delete_rejected`,
      eventsPermanentLog: (count) =>
        `[slc] wbsid=${whiteboardSessionId} action=events_permanent count=${count}`,
    });
    if (!purged.ok) return purged;

    await finishTutorDeleteAfterPurge({
      holdId: whiteboardSessionId,
      prefixes: purged.prefixes,
      started,
      stragglerLog: `[slc] wbsid=${whiteboardSessionId} action=delete_straggler_failed`,
      runTransaction: () =>
        withDbRetry(
          () =>
            db.$transaction(async (tx) => {
              faultPoint("row-delete:in-tx", whiteboardSessionId);
              const fresh = await tx.whiteboardSession.findUnique({
                where: { id: whiteboardSessionId },
                select: {
                  id: true,
                  noteId: true,
                  startedAt: true,
                  endedAt: true,
                  sessionPhase: true,
                  activatedAt: true,
                },
              });
              if (!fresh) return;
              await deleteWhiteboardSessionRows(tx, [{ id: fresh.id, noteId: fresh.noteId }]);
            }, DELETE_ROWS_TX_OPTIONS),
          { label: "deleteSession.transaction" }
        ),
    });

    console.log(
      `[nsi] wbsid=${whiteboardSessionId} action=delete_session_done studentId=${session.studentId}`
    );

    revalidatePath(`/admin/students/${session.studentId}`);
    revalidatePath(`/admin/students/${session.studentId}/notes`);

    return { ok: true };
  } catch (err: unknown) {
    if (
      typeof err === "object" &&
      err !== null &&
      "digest" in err &&
      typeof (err as { digest?: unknown }).digest === "string" &&
      (err as { digest: string }).digest.startsWith("NEXT_REDIRECT")
    ) {
      throw err;
    }
    if (err instanceof StudentDeleteRefused) {
      console.warn(
        `[slc] wbsid=${whiteboardSessionId} action=session_delete_refused reason=${err.reason}`
      );
      return { ok: false, error: err.userError };
    }
    console.error(
      `[slc] wbsid=${whiteboardSessionId} action=delete_session_failed ${slcErrorFields(err)}`
    );
    return { ok: false, error: DELETE_SESSION_FAILED_ERROR };
  }
}

// ---------------------------------------------------------------------------
// (h) Load in-shell review payload — called from SessionReviewMode on mount
// ---------------------------------------------------------------------------

export type SessionReviewPayload = {
  studentName: string;
  startedAtIso: string;
  endedAtIso: string | null;
  durationSeconds: number | null;
  billedDurationMin: number | null;
  billedStartLocal: string | null;
  billedEndLocal: string | null;
  hasAudio: boolean;
  /** Whiteboard event count from events.json (NOTE-1 replay gate). */
  eventCount: number;
  /**
   * False when this session's board was not saved because whiteboard recording was off (the frozen capability,
   * never the stroke count). The review then shows the "board was not saved" state instead of a board preview.
   */
  boardSaved: boolean;
  eventsProxyUrl: string;
  snapshotProxyUrl: string | null;
  audioSegments: Array<{
    url: string;
    mimeType: string;
    durationSeconds: number | null;
  }>;
  canonicalAudioBlobUrl: string | null;
  canonicalAudioMimeType: string | null;
  canonicalDurationSeconds: number | null;
  initialNote: TutorNoteStatusResult;
  /** Joined transcript text for this session. Empty when none was stored. */
  transcriptText?: string;
};

/**
 * Load review-mode data for the in-shell post-end-session surface.
 *
 * Called client-side from SessionReviewMode when the shell flips
 * mode="review" after a successful handleEndSession. Returns the same
 * data the standalone review page.tsx assembles SSR, so the in-shell
 * surface can display notes + board preview + lazy replay without a
 * full page navigation.
 *
 * Trust: assertOwnsWhiteboardSession.
 * Log prefix: [nsi]
 */
export async function loadSessionReviewPayload(
  whiteboardSessionId: string
): Promise<SessionReviewPayload> {
  await assertOwnsWhiteboardSession(whiteboardSessionId);

  const detail = await withDbRetry(
    () =>
      db.whiteboardSession.findUnique({
        where: { id: whiteboardSessionId },
        select: {
          id: true,
          startedAt: true,
          endedAt: true,
          durationSeconds: true,
          billedDurationMin: true,
          billedStartLocal: true,
          billedEndLocal: true,
          snapshotBlobUrl: true,
          eventsBlobUrl: true,
          concatBlobUrl: true,
          concatDurationSeconds: true,
          student: { select: { id: true, name: true } },
          audioRecordings: {
            select: {
              id: true,
              mimeType: true,
              durationSeconds: true,
              orderIndex: true,
            },
            orderBy: [{ orderIndex: "asc" }, { createdAt: "asc" }],
          },
        },
      }),
    { label: "loadSessionReviewPayload.detail" }
  );

  if (!detail) {
    throw new Error(`Session ${whiteboardSessionId} not found`);
  }

  const [replayAccess, transcriptChunks] = await Promise.all([
    resolveReplayAccess([whiteboardSessionId], { principal: "tutor" }),
    db.transcriptChunk.findMany({
      where: { sessionId: whiteboardSessionId, transcript: { not: "" } },
      orderBy: { recordingTimeOffsetMs: "asc" },
      select: { transcript: true },
    }),
  ]);
  const initialNote = await readTutorNoteStatus(
    whiteboardSessionId,
    transcriptsHadSpeech(transcriptChunks.map((chunk) => chunk.transcript))
  );

  console.log(
    `[nsi] wbsid=${whiteboardSessionId} action=load_review_payload hasAudio=${detail.audioRecordings.length > 0} noteFound=${initialNote.found}`
  );

  let eventCount = 0;
  if (detail.eventsBlobUrl) {
    try {
      const blobRes = await fetch(detail.eventsBlobUrl, { cache: "no-store" });
      if (blobRes.ok) {
        const raw = JSON.parse(await blobRes.text()) as {
          events?: unknown;
        };
        if (Array.isArray(raw.events)) {
          eventCount = raw.events.length;
        }
      }
    } catch {
      // best-effort — gate defaults to audio-only
    }
  }

  const replayAudio = buildReplayAudioPayload({
    whiteboardSessionId,
    concatBlobUrl: detail.concatBlobUrl,
    concatDurationSeconds: detail.concatDurationSeconds,
    audioRecordings: detail.audioRecordings,
    audience: "admin",
  });

  return {
    studentName: detail.student.name,
    startedAtIso: detail.startedAt.toISOString(),
    endedAtIso: detail.endedAt?.toISOString() ?? null,
    durationSeconds: detail.durationSeconds,
    billedDurationMin: detail.billedDurationMin,
    billedStartLocal: detail.billedStartLocal,
    billedEndLocal: detail.billedEndLocal,
    hasAudio: replayAudio.hasAudio,
    eventCount,
    boardSaved: !replayResourceIsDenied(replayAccess.get(whiteboardSessionId), "board"),
    eventsProxyUrl: `/api/whiteboard/${whiteboardSessionId}/events`,
    snapshotProxyUrl: detail.snapshotBlobUrl
      ? `/api/whiteboard/${whiteboardSessionId}/snapshot`
      : null,
    audioSegments: replayAudio.audioSegments.map((s) => ({
      url: s.url,
      mimeType: s.mimeType ?? "audio/webm",
      durationSeconds: s.durationSeconds ?? null,
    })),
    canonicalAudioBlobUrl: replayAudio.canonicalAudioBlobUrl,
    canonicalAudioMimeType: replayAudio.canonicalAudioMimeType,
    canonicalDurationSeconds: replayAudio.canonicalDurationSeconds,
    initialNote,
    transcriptText: transcriptChunks
      .map((chunk) => chunk.transcript.trim())
      .filter((text) => text.length > 0)
      .join("\n"),
  };
}
