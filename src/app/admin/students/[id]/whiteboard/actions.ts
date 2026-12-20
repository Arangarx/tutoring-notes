"use server";

import { randomBytes } from "node:crypto";
import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { blobUrlHash } from "@/lib/blob-url-hash";
import { isOurBlobHost, isOwnedBlobUrl, studentAudioOwner, wbSessionOwner } from "@/lib/blob-url-guard";
import { fetchPrivateBlobBytes } from "@/lib/blob";
import {
  createWhiteboardSessionCore,
  type CreateWhiteboardSessionCoreResult,
} from "@/lib/whiteboard/create-session-core";
import { getOrCreateWhiteboardForSchedule } from "@/lib/whiteboard/schedule-bridge";
import { ensureAdHocScheduledSession } from "@/lib/scheduling/ad-hoc-scheduled-session";
import { db, withDbRetry } from "@/lib/db";
import { assertOwnsStudent, requireStudentScope } from "@/lib/student-scope";
import { registeredAdminId } from "@/lib/whiteboard/require-registered-admin";
import { assertOwnsWhiteboardSession, type AuthorisedWhiteboardSession } from "@/lib/whiteboard-scope";
import { orgEndUploadOpen } from "@/lib/org-session-access";
import { currentActiveOrgMemberWhere } from "@/lib/org-appointment-scope";
import { stampStaleWhiteboardSessionEnd } from "@/lib/whiteboard/stale-session-stamp";
import { lockWhiteboardSessionRowTx } from "@/lib/whiteboard/session-row-lock";
import type { Prisma } from "@prisma/client";
import { createActionCorrelationId } from "@/lib/action-correlation";
import { mapWithConcurrency, transcribeAudio } from "@/lib/transcribe";
import { generateSessionNote, estimateTokens, MAX_INPUT_TOKENS } from "@/lib/ai";
import {
  buildTranscribeAndGenerateResult,
  FRIENDLY_TRANSCRIPTION_TIMEOUT_MESSAGE,
  shouldTreatAsTranscriptionTimeout,
  type TranscribeAndGenerateResult,
} from "@/app/admin/students/[id]/transcribe-result";
import { looksLikeSilenceHallucination } from "@/lib/whisper-guardrails";
import { parseDateOnlyInput } from "@/lib/date-only";
import { revalidateStudentSharePages } from "@/lib/revalidateStudentSharePages";
import { enqueueChunkTranscribe } from "@/lib/recording/chunk-transcribe-enqueue";
import { assertTutorApproved } from "@/lib/tutor-approval-scope";
import { AiBudgetExceededError, assertWithinAiBudget, isOverAiBackstop } from "@/lib/observability/cost-events";
import {
  TurnMintCapExceededError,
  assertWithinTurnMintBudget,
  hasClaimedTurnMintSessionSlot,
} from "@/lib/auth-rate-limit";
import {
  freezeConsentSnapshotAtEndTx,
  resolveFrozenSessionCapabilities,
} from "@/lib/consent-scope";
import { scheduleBoardPurgeAfterResponse, stampBoardPurgeIntent } from "@/lib/whiteboard/board-purge";
import { TUTOR_MIC_STREAM_ID, type SessionCapabilities } from "@/lib/recording/session-capabilities";
import {
  filterStorableAudioSegments,
  filterTranscribableRecordings,
  gateAudioSegment,
  gateNotesDraft,
  gateTranscription,
} from "@/lib/recording/consent-gates";
import { NOTES_SKIPPED_COPY } from "@/lib/recording/transcript-types";
import type { EntryRefusal } from "@/lib/scheduling/session-entry";
import { loadSessionEntryState } from "@/lib/scheduling/session-entry-loader";
import {
  startSessionTx,
  StartRefusedSignal,
  type StartSessionMode,
  type StartSessionTxInput,
  type StartTxOutcome,
} from "@/lib/whiteboard/start-session-tx";
import { orgInstructorAdmitted, withOrgRowLock } from "@/lib/org-scope";
import { shouldShortCircuitEndSessionForErasure } from "@/lib/erasure/assert-student-not-erased";
import {
  ErasureAccessSuspendedError,
  isWhiteboardSessionBlockedByErasure,
} from "@/lib/erasure/active-erasure-scope";
import { assembleSessionEvents } from "@/lib/whiteboard/assemble-session-events";
import {
  kickSessionChunksAction,
  triggerNotesGenerationAction,
} from "@/app/admin/students/[id]/whiteboard/notes-actions";
import { enqueueReplayConcatAfterFinalize } from "@/lib/recording/concat-audio-enqueue";
import {
  DEFAULT_ROUNDING_INCREMENT_MIN,
  DEFAULT_ROUNDING_MODE,
} from "@/lib/billing/defaults";
import {
  billingFreezeInputFromSessionRow,
  billingFreezeUpdateData,
  computeBillingFreezeFields,
} from "@/lib/billing/freeze-at-close";
import { logProductEvent } from "@/lib/observability/product-events";
import { holdPoint, SEAM_BEARING_TX_TIMEOUT_MS } from "@/lib/test-seams";

/**
 * Whiteboard session lifecycle server actions.
 *
 * `createWhiteboardSession` (tutor) and the schedule bridge both mint rows
 * only through `createWhiteboardSessionCore`. Together they enforce rules a
 * client cannot bypass by hand-rolling a fetch:
 *
 *   1. **Tutor owns this student.** `assertOwnsStudent` is the same
 *      multi-tenant gate used by every other student-scoped action.
 *
 *   2. **Consent acknowledgement is server-truth.** The plan calls
 *      this out as a hard-gate (whiteboard guardrail #4 + adversarial
 *      review item #14): the consent checkbox MUST be checked AND the
 *      check must be re-validated server-side. A tutor who hand-crafts
 *      a POST without `consentAcknowledged: true` is rejected here,
 *      not just at the modal. The workspace page also re-validates
 *      `consentAcknowledged === true` on render (belt + suspenders for
 *      the back/forward bypass case where someone tampers with the
 *      row directly via Prisma Studio etc.).
 *
 *   3. **Empty events.json placeholder is materialised IMMEDIATELY.**
 *      `WhiteboardSession.eventsBlobUrl` is non-nullable. We cannot
 *      mint the row first and write the events later — a crash
 *      between the row insert and the Blob put would orphan a row
 *      with a placeholder string URL that 404s on every replay
 *      attempt. We write the empty log to Blob FIRST, then insert the
 *      row referencing the real URL. The recorder hook overwrites
 *      this URL on Stop with the final events.json (via the
 *      `/api/upload/blob` route).
 */

/**
 * Create a PENDING session and navigate to its workspace.
 *
 * On success `redirect()` throws NEXT_REDIRECT on the server. The client may still
 * RESOLVE `undefined`: a redirect carries no flight data, so Next's server-action
 * reducer can fulfill the call with `undefined` instead of rejecting. Callers must
 * treat that as navigation in progress, not as a refusal. It RETURNS `{ ok: false,
 * reason }` only when the create is refused for a consent reason: an expected refusal
 * is data, not a thrown error, because Next redacts a thrown server-action error in a
 * production build and the tutor could not read why. Unexpected failures (ownership,
 * erasure, approval, org admission, storage) still throw.
 */
export async function createWhiteboardSession(
  studentId: string
): Promise<EntryRefusal | { ok: false; error: string } | undefined> {
  const rid = createActionCorrelationId();

  const scope = await requireStudentScope();
  const adminUserId = registeredAdminId(
    scope,
    `[createWhiteboardSession] rid=${rid} studentId=${studentId}`
  );
  await assertOwnsStudent(studentId);

  const scheduledSessionId = await ensureAdHocScheduledSession({
    adminUserId,
    studentId,
  });

  // A refused or failed create leaves no appointment behind.
  const rollbackAdHocAppointment = async () => {
    if (!scheduledSessionId) return;
    await withDbRetry(
      () => db.scheduledSession.delete({ where: { id: scheduledSessionId } }),
      { label: "ensureAdHocScheduledSession.rollback" }
    ).catch((delErr: unknown) => {
      console.warn(
        `[slc] action=adhoc_scheduled_session_rollback_failed scheduledSessionId=${scheduledSessionId} err=${delErr instanceof Error ? delErr.name : "unknown"}`
      );
    });
  };

  let session: CreateWhiteboardSessionCoreResult;
  try {
    session = await createWhiteboardSessionCore({
      adminUserId,
      studentId,
      rid,
      ...(scheduledSessionId ? { scheduledSessionId } : {}),
    });
  } catch (err) {
    await rollbackAdHocAppointment();
    if (err instanceof AiBudgetExceededError) return { ok: false, error: err.message };
    if (err instanceof TurnMintCapExceededError) return { ok: false, error: err.message };
    throw err;
  }
  if (!session.ok) {
    await rollbackAdHocAppointment();
    return session;
  }

  // redirect() throws a NEXT_REDIRECT internally; the calling form
  // path treats that as "navigate" rather than as an error. Place it
  // last so the row is durable before navigation.
  redirect(
    `/admin/students/${studentId}/whiteboard/${session.id}/workspace`
  );
}

/**
 * Form action for Open room. Hidden `scheduledSessionId` so the post works
 * before hydration; success redirects, the cap comes back as form state.
 */
export async function openScheduledWhiteboardSessionAction(
  _prev: { error: string } | null,
  formData: FormData
): Promise<{ error: string } | null> {
  const scheduledSessionId = String(formData.get("scheduledSessionId") ?? "").trim();
  const result = await openScheduledWhiteboardSession(scheduledSessionId);
  if (result && result.ok === false) return { error: result.error };
  return null;
}

/**
 * Tutor opens the live room for a scheduled appointment (get-or-create, one
 * whiteboard session per appointment). Same create core as
 * `createWhiteboardSession`; lands in the waiting room (PENDING).
 */
export async function openScheduledWhiteboardSession(
  scheduledSessionId: string
): Promise<{ ok: false; error: string } | void> {
  const rid = createActionCorrelationId();
  const scope = await requireStudentScope();
  const adminUserId = registeredAdminId(
    scope,
    `[openScheduledWhiteboardSession] rid=${rid} scheduledSessionId=${scheduledSessionId}`
  );
  const owned = await withDbRetry(
    () =>
      db.scheduledSession.findFirst({
        where: { id: scheduledSessionId, adminUserId },
        select: {
          studentId: true,
          adminUserId: true,
          student: { select: { adminUserId: true, organizationId: true } },
        },
      }),
    { label: "openScheduledWhiteboardSession.owned" }
  );
  if (!owned) throw new Error("Scheduled session not found.");
  const orgOwned =
    owned.student.organizationId != null && owned.student.adminUserId == null;
  if (orgOwned) {
    if (adminUserId !== owned.adminUserId) {
      throw new Error("Scheduled session not found.");
    }
    const admitted = await orgInstructorAdmitted(
      db,
      owned.student.organizationId as string,
      adminUserId
    );
    if (!admitted) throw new Error("Scheduled session not found.");
  } else {
    await assertOwnsStudent(owned.studentId);
  }

  try {
    const result = await getOrCreateWhiteboardForSchedule(
      scheduledSessionId,
      { kind: "tutor", adminUserId },
      rid
    );
    if (!result.ok) throw new Error("Scheduled session not found.");
    redirect(
      `/admin/students/${result.studentId}/whiteboard/${result.whiteboardSessionId}/workspace`
    );
  } catch (err) {
    if (err instanceof AiBudgetExceededError) return { ok: false, error: err.message };
    if (err instanceof TurnMintCapExceededError) return { ok: false, error: err.message };
    throw err;
  }
}

/**
 * `{ ok: true }` the session is ACTIVE (or already past PENDING: Start is idempotent).
 * `{ ok: false, reason }` Start was refused by the entry rule (no consent record, online
 * sessions off) and the session stays PENDING. The refusal is DATA, not a thrown error:
 * Next redacts a thrown server-action error in a production build, so the tutor could not
 * read why. Unexpected failures (ownership, erasure, org admission, DB) still throw.
 */
export type StartWhiteboardSessionResult =
  | {
      ok: true;
      phase: "active";
      /** The mode stored on the session row after this Start. */
      sessionMode: StartSessionMode;
      /**
       * Derived from the snapshot row as it now stands (consent plan § 2.6 step 5): the refrozen row for the Start
       * that activated the session, the existing frozen row on a no-op. Returned for the client to adopt (C3b arms
       * the recorder from it; C3a only returns it).
       */
      capabilities: SessionCapabilities;
    }
  | EntryRefusal
  | { ok: false; error: string };

/**
 * Transition a whiteboard session from PENDING → ACTIVE when the tutor
 * clicks Start. Idempotent: already-active or ended sessions are no-ops.
 * A refused Start RESOLVES to `{ ok: false, reason }` (see the result type).
 *
 * @param sessionMode Optional mode to persist at activation time (LIVE or
 *   IN_PERSON). When provided, it is written to the DB alongside the phase
 *   flip so the server-truth mode reflects the tutor's choice at Start time.
 *   Omitting leaves the DB default (LIVE) unchanged — safe for callers that
 *   predate this parameter.
 */
export async function startWhiteboardSession(
  whiteboardSessionId: string,
  sessionMode?: "LIVE" | "IN_PERSON"
): Promise<StartWhiteboardSessionResult> {
  const scope = await requireStudentScope();
  if (scope.kind === "admin") {
    const peek = await withDbRetry(
      () =>
        db.whiteboardSession.findUnique({
          where: { id: whiteboardSessionId },
          select: {
            adminUserId: true,
            sessionPhase: true,
            student: {
              select: {
                adminUserId: true,
                organizationId: true,
                organization: { select: { status: true } },
              },
            },
          },
        }),
      { label: "startWhiteboardSession.orgStatus" }
    );
    const orgOwned =
      peek?.student.organizationId != null && peek.student.adminUserId == null;
    if (
      peek &&
      orgOwned &&
      peek.adminUserId === scope.adminId &&
      peek.sessionPhase === "PENDING" &&
      peek.student.organization?.status !== "active"
    ) {
      const member = await withDbRetry(
        () =>
          db.organizationMember.findFirst({
            where: {
              organizationId: peek.student.organizationId as string,
              ...currentActiveOrgMemberWhere(scope.adminId),
            },
            select: { id: true },
          }),
        { label: "startWhiteboardSession.orgMember" }
      );
      if (member) {
        console.warn(
          `[slc] wbsid=${whiteboardSessionId} action=session_start_refused mode=${sessionMode ?? "LIVE"} reason=org_inactive`
        );
        return { ok: false, reason: "org_inactive" };
      }
    }
  }

  const session = await assertOwnsWhiteboardSession(whiteboardSessionId);

  if (session.sessionPhase === "PENDING") {
    try {
      await assertWithinAiBudget(session.adminUserId, { surface: "start_whiteboard_session" });
      // A PENDING render that already minted TURN counted this session. Start
      // must not refuse that same session just because the mint filled the cap.
      if (!(await hasClaimedTurnMintSessionSlot(whiteboardSessionId, "tutor"))) {
        await assertWithinTurnMintBudget(session.adminUserId);
      }
    } catch (err) {
      if (err instanceof AiBudgetExceededError) return { ok: false, error: err.message };
      if (err instanceof TurnMintCapExceededError) return { ok: false, error: err.message };
      throw err;
    }
  }

  const erasureBlock = await isWhiteboardSessionBlockedByErasure(session.studentId);
  if (erasureBlock.blocked) {
    const jobSuffix = erasureBlock.activeJobId
      ? ` ers=${erasureBlock.activeJobId}`
      : "";
    console.warn(
      `[ers] action=session_start_denied wbsid=${whiteboardSessionId} studentId=${session.studentId}${jobSuffix}`
    );
    throw new ErasureAccessSuspendedError();
  }

  const studentForConsent = await withDbRetry(
    () =>
      db.student.findUnique({
        where: { id: session.studentId },
        select: {
          name: true,
          learnerProfileId: true,
          adminUserId: true,
          organizationId: true,
          learnerProfile: { select: { isSelfLearner: true } },
        },
      }),
    { label: "startWhiteboardSession.studentForConsent" }
  );
  // The session was just proven owned, so its student exists; a missing row is an unexpected failure (thrown).
  if (!studentForConsent) throw new Error("Student not found.");

  const adminBillingDefaults = await withDbRetry(
    () =>
      db.adminUser.findUnique({
        where: { id: session.adminUserId },
        select: {
          defaultRoundingIncrementMin: true,
          defaultRoundingMode: true,
          tutorTimezone: true,
        },
      }),
    { label: "startWhiteboardSession.adminBillingDefaults" }
  );

  const requestedMode = sessionMode ?? "LIVE";
  const orgOwned =
    studentForConsent.organizationId != null && studentForConsent.adminUserId == null;
  const txInput: StartSessionTxInput = {
    whiteboardSessionId,
    adminUserId: session.adminUserId,
    source: {
      studentId: session.studentId,
      adminUserId: session.adminUserId,
      student: studentForConsent,
    },
    requestedMode,
    pendingUpdate: {
      where: {
        id: whiteboardSessionId,
        adminUserId: session.adminUserId,
        sessionPhase: "PENDING" as const,
        endedAt: null,
      },
      data: {
        sessionPhase: "ACTIVE" as const,
        activatedAt: new Date(),
        ...(sessionMode ? { sessionMode } : {}),
        roundingIncrementMin:
          adminBillingDefaults?.defaultRoundingIncrementMin ??
          DEFAULT_ROUNDING_INCREMENT_MIN,
        roundingMode:
          adminBillingDefaults?.defaultRoundingMode ?? DEFAULT_ROUNDING_MODE,
        tutorTimezone: adminBillingDefaults?.tutorTimezone ?? null,
      },
    },
  };

  // One transaction on both paths (consent plan § 2.6, SF-B): the plain path is a new db.$transaction, the org
  // path runs inside the org row lock. Both carry the explicit 10 s timeout the hold seam sits well inside.
  // The entry rule (consent record, online switch, org admission) runs INSIDE it, twice (before the update and
  // over the frozen values after it), so the check and the write cannot interleave.
  let outcome: StartTxOutcome;
  try {
    outcome = orgOwned
      ? await withOrgRowLock(
          studentForConsent.organizationId as string,
          (tx) => startSessionTx(tx, txInput),
          { timeout: SEAM_BEARING_TX_TIMEOUT_MS }
        )
      : await withDbRetry(
          () =>
            db.$transaction((tx) => startSessionTx(tx, txInput), {
              timeout: SEAM_BEARING_TX_TIMEOUT_MS,
            }),
          { label: "startWhiteboardSession" }
        );
  } catch (err) {
    if (err instanceof StartRefusedSignal) {
      // The transaction has unwound: the session is still PENDING and no snapshot row was written or changed.
      // The refusal is RETURNED, never thrown (a thrown server-action error is redacted in production).
      console.warn(
        `[slc] wbsid=${whiteboardSessionId} action=session_start_refused mode=${requestedMode} reason=${err.reason}`
      );
      return { ok: false, reason: err.reason };
    }
    throw err;
  }

  if (outcome.count > 0) {
    console.info(
      `[slc] wbsid=${whiteboardSessionId} action=session_started phase=active`
    );
  } else {
    console.info(
      `[slc] wbsid=${whiteboardSessionId} action=session_start_noop reason=${outcome.noopReason}`
    );
  }

  await logProductEvent({
    kind: "SESSION_STARTED",
    adminUserId: session.adminUserId,
    studentId: session.studentId,
    whiteboardSessionId,
    metadata: {
      mode: sessionMode ?? "LIVE",
      noop: outcome.count === 0,
    },
  });

  return {
    ok: true,
    phase: "active",
    sessionMode: outcome.sessionMode,
    capabilities: outcome.capabilities,
  };
}

// -------------------------------------------------------------------
// Join-token lifecycle (issueJoinToken / revokeJoinTokensForSession)
// -------------------------------------------------------------------

/**
 * Maximum number of NON-revoked, NON-expired join tokens we permit
 * for a single whiteboard session at any given time.
 *
 * The real-world use case is: tutor clicks "Copy student link", sends
 * it to the student. If the student needs a fresh link (closed the
 * tab, etc.) the tutor clicks again — we issue a new one and let the
 * old one stay live until expiry. Capping at 10 keeps an
 * accidentally-stuck "regenerate" loop from minting unbounded rows.
 *
 * If we ever hit this limit in practice, switch to "revoke the oldest
 * non-revoked token automatically on issue" — but for now, hard fail
 * so we notice the bug instead of silently dropping the old link.
 */
const MAX_ACTIVE_JOIN_TOKENS_PER_SESSION = 10;

/** Default lifetime of an issued join token. */
const JOIN_TOKEN_LIFETIME_MS = 24 * 60 * 60 * 1000; // 24 h

/**
 * Token bytes — 32 bytes (256-bit) base64url-encoded becomes 43 chars.
 * Same entropy budget as the AES key the URL fragment carries; brute-
 * forcing this alone still doesn't unlock anything (the encryption
 * key is in the fragment) but it gates server-side state lookup so
 * keep it long.
 */
const JOIN_TOKEN_BYTE_LEN = 32;

function generateJoinToken(): string {
  return randomBytes(JOIN_TOKEN_BYTE_LEN)
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");
}

/**
 * `{ ok: true, ... }` a token (new or reused). `{ ok: false, reason }` the entry rule refused an online
 * entry (no consent record, online sessions off, ...): returned as data, not thrown, because Next redacts
 * a thrown server-action error in a production build. Unexpected failures still throw.
 */
export type IssueJoinTokenResult =
  | {
      ok: true;
      /** Opaque token to embed in the student URL path. */
      token: string;
      /** Path the tutor's client should append `#k=<key>` to before sharing. */
      joinPath: string;
      /** ISO timestamp when this token stops working. */
      expiresAt: string;
    }
  | EntryRefusal;

/**
 * Return a stable, reusable join token for the given whiteboard
 * session. Same token for repeat calls during the same session —
 * see the idempotency contract below. The caller's encryption key
 * is NOT passed to this action — the key lives only in the tutor's
 * URL fragment, and the tutor's client appends it to the returned
 * `joinPath` before copying to clipboard.
 *
 * Idempotency contract (added May 15 after pilot smoke):
 *   Calling `issueJoinToken(s)` repeatedly during the same live
 *   session returns the SAME token. The original design minted a
 *   fresh row every call, which meant a tutor who clicked "Copy
 *   link" twice handed out two different URLs — neither was wrong
 *   server-side (both pointed at the same session), but the
 *   accumulation muddied debugging and tempted us to revoke an
 *   earlier link prematurely. Stability is the right default; if
 *   the tutor ever wants to rotate (e.g. compromised link), that
 *   gets its own explicit affordance — not implemented yet, see
 *   BACKLOG.md "Tutor-initiated join-link rotation".
 *
 *   Concretely: we look up the most-recent non-revoked, non-expired
 *   token for the session and return it. Only when none exists do
 *   we mint a new one. The token's lifetime is NOT extended on
 *   reuse — the original 24h budget from first mint stays, which
 *   keeps the "links auto-expire" invariant honest (otherwise a
 *   tutor copying every hour would keep a link alive forever).
 *
 * Trust posture (re-read before changing):
 *   - `assertOwnsWhiteboardSession` re-checks the session belongs to
 *     the logged-in tutor + their student. Multi-tenant gate.
 *   - We refuse to issue tokens for sessions that have already ended
 *     (`endedAt != null`). Live collaboration only makes sense before
 *     Stop; after Stop the artifact is the recording, shared via the
 *     separate share-link surface.
 *   - We cap concurrent active tokens per session — see the constant
 *     comment above. After idempotency lands the cap is effectively
 *     unreachable on the happy path (one active token per session at
 *     a time), but the check stays as defense-in-depth against
 *     future code paths that might insert tokens directly.
 *   - The token itself is opaque; the relay never sees it. The relay
 *     just sees the room id (= whiteboard session id) when the
 *     client connects.
 */
export async function issueJoinToken(
  whiteboardSessionId: string
): Promise<IssueJoinTokenResult> {
  const rid = createActionCorrelationId();
  const session = await assertOwnsWhiteboardSession(whiteboardSessionId);

  if (session.endedAt) {
    console.warn(
      `[issueJoinToken] rid=${rid} wbsid=${whiteboardSessionId} REJECTED: session ended ${session.endedAt.toISOString()}`
    );
    throw new Error(
      "This whiteboard session has already ended; a new session is required to invite a student."
    );
  }

  const studentForEntry = await withDbRetry(
    () =>
      db.student.findUnique({
        where: { id: session.studentId },
        select: {
          adminUserId: true,
          organizationId: true,
          learnerProfileId: true,
          learnerProfile: { select: { isSelfLearner: true } },
        },
      }),
    { label: "issueJoinToken.studentForEntry" }
  );
  // The student row exists (the session was just proven owned); a missing row is an unexpected failure.
  if (!studentForEntry) throw new Error("Student not found.");

  // The one entry rule (D3), called in place. A join link opens an ONLINE entry (the learner joins from their
  // own device), so the mode is `online`: no consent record, or the family's online switch off, refuses here
  // exactly as it does at `/join`. The refusal is RETURNED, never thrown (a thrown server-action error is
  // redacted by Next in a production build, so the tutor could not read why).
  const entry = await loadSessionEntryState({
    studentId: session.studentId,
    adminUserId: session.adminUserId,
    student: studentForEntry,
  });
  if (!entry.online.allowed) {
    console.warn(
      `[cns] wbsid=${whiteboardSessionId} action=entry_denied surface=join_token principal=tutor reason=${entry.online.reason} mode=online`
    );
    return { ok: false, reason: entry.online.reason };
  }

  const now = new Date();

  // Idempotency lookup — if there's already an active token for this
  // session, reuse it. `orderBy createdAt desc` so the freshest one
  // wins in the unlikely-but-possible "multiple active tokens" case
  // (e.g. row written by an older client before idempotency landed,
  // a forthcoming rotateJoinToken admin tool, etc.). The cap check
  // below is still reached only when this lookup returns null.
  const existing = await withDbRetry(
    () =>
      db.whiteboardJoinToken.findFirst({
        where: {
          whiteboardSessionId,
          revokedAt: null,
          expiresAt: { gt: now },
        },
        orderBy: { createdAt: "desc" },
        select: { token: true, expiresAt: true },
      }),
    { label: "issueJoinToken.findExisting" }
  );
  if (existing) {
    console.log(
      `[issueJoinToken] rid=${rid} wbsid=${whiteboardSessionId} reused token=${existing.token.slice(0, 8)}... expiresAt=${existing.expiresAt.toISOString()}`
    );
    return {
      ok: true,
      token: existing.token,
      joinPath: `/w/${existing.token}`,
      expiresAt: existing.expiresAt.toISOString(),
    };
  }

  const activeCount = await withDbRetry(
    () =>
      db.whiteboardJoinToken.count({
        where: {
          whiteboardSessionId,
          revokedAt: null,
          expiresAt: { gt: now },
        },
      }),
    { label: "issueJoinToken.activeCount" }
  );
  if (activeCount >= MAX_ACTIVE_JOIN_TOKENS_PER_SESSION) {
    console.warn(
      `[issueJoinToken] rid=${rid} wbsid=${whiteboardSessionId} REJECTED: ${activeCount} active tokens (cap=${MAX_ACTIVE_JOIN_TOKENS_PER_SESSION})`
    );
    throw new Error(
      "Too many active join links for this session. End the session and start a new one to mint fresh links."
    );
  }

  // Loop on unique-constraint collision. base64url(32 bytes) is
  // ~256 bits of entropy so a real collision is astronomically
  // unlikely, but the loop is essentially free and saves us from a
  // production page in the one-in-2^128 case.
  let token = generateJoinToken();
  const expiresAt = new Date(Date.now() + JOIN_TOKEN_LIFETIME_MS);
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      await withDbRetry(
        () =>
          db.whiteboardJoinToken.create({
            data: {
              whiteboardSessionId,
              token,
              expiresAt,
            },
          }),
        { label: "issueJoinToken.create" }
      );
      break;
    } catch (err) {
      const code = (err as { code?: string }).code;
      if (code === "P2002" && attempt < 4) {
        token = generateJoinToken();
        continue;
      }
      console.error(
        `[issueJoinToken] rid=${rid} wbsid=${whiteboardSessionId} db.create failed:`,
        err
      );
      throw new Error("Could not issue a join link. Please try again.");
    }
  }

  console.log(
    `[issueJoinToken] rid=${rid} wbsid=${whiteboardSessionId} issued token=${token.slice(0, 8)}... expiresAt=${expiresAt.toISOString()}`
  );

  return {
    ok: true,
    token,
    joinPath: `/w/${token}`,
    expiresAt: expiresAt.toISOString(),
  };
}

/**
 * One audio segment about to be registered as a `SessionRecording`
 * row by the atomic end-session action.
 *
 * Mirrors the outbox row schema (`src/lib/recording/upload-outbox.ts`)
 * with two intentional reductions:
 *   - We don't pass `blobLocalRef` — by the time end-session fires,
 *     the bytes are already in Vercel Blob and `blobUrl` is the
 *     canonical pointer.
 *   - We don't pass `attempts`/`lastError` — those are outbox
 *     diagnostics, not persisted state.
 *
 * `segmentId` is forwarded purely for log correlation (we log it
 * with `wbsid=` + `obx=` so a prod debug session can tie a server
 * insert to one outbox row). Server-side dedupe keys on `blobUrl`
 * because the Vercel Blob namespace already guarantees a unique URL
 * per successful upload; adding a `segmentId` column would be a
 * separate (non-additive) Prisma migration.
 */
export type EndSessionSegment = {
  blobUrl: string;
  mimeType: string;
  sizeBytes: number;
  audioStartedAtMs: number;
  streamId: string;
  segmentId: string;
  /** Pause-aware segment duration in whole seconds at cut/stop time. */
  durationSeconds?: number;
};

function validateEndSessionSegments(
  segments: ReadonlyArray<EndSessionSegment>,
  studentId: string
): { ok: true } | { ok: false; error: string } {
  for (let i = 0; i < segments.length; i++) {
    const s = segments[i];
    if (typeof s.blobUrl !== "string" || !s.blobUrl) {
      return { ok: false, error: `Segment ${i} is missing blobUrl.` };
    }
    if (!isOwnedBlobUrl(s.blobUrl, studentAudioOwner(studentId))) {
      return {
        ok: false,
        error: `Segment ${i} blobUrl is not in the whiteboard Blob namespace.`,
      };
    }
    if (typeof s.streamId !== "string" || s.streamId.length === 0) {
      return { ok: false, error: `Segment ${i} has empty streamId.` };
    }
    if (typeof s.mimeType !== "string" || s.mimeType.length === 0) {
      return { ok: false, error: `Segment ${i} has empty mimeType.` };
    }
    if (
      typeof s.sizeBytes !== "number" ||
      !Number.isFinite(s.sizeBytes) ||
      s.sizeBytes < 0
    ) {
      return { ok: false, error: `Segment ${i} has invalid sizeBytes.` };
    }
    if (
      typeof s.audioStartedAtMs !== "number" ||
      !Number.isFinite(s.audioStartedAtMs)
    ) {
      return { ok: false, error: `Segment ${i} has invalid audioStartedAtMs.` };
    }
  }
  return { ok: true };
}

async function insertEndSessionSegments(
  tx: Prisma.TransactionClient,
  input: {
    whiteboardSessionId: string;
    adminUserId: string;
    studentId: string;
    segments: ReadonlyArray<EndSessionSegment>;
  }
): Promise<number> {
  const existingRows = await tx.sessionRecording.findMany({
    where: {
      whiteboardSessionId: input.whiteboardSessionId,
      blobUrl: { in: input.segments.map((s) => s.blobUrl) },
    },
    select: { blobUrl: true },
  });
  const seen = new Set(existingRows.map((r) => r.blobUrl));
  const maxOrder = await tx.sessionRecording.aggregate({
    where: { whiteboardSessionId: input.whiteboardSessionId },
    _max: { orderIndex: true },
  });
  let nextOrder = (maxOrder._max.orderIndex ?? -1) + 1;
  const toInsert = input.segments
    .filter((s) => !seen.has(s.blobUrl))
    .slice()
    .sort((a, b) => {
      if (a.audioStartedAtMs !== b.audioStartedAtMs) {
        return a.audioStartedAtMs - b.audioStartedAtMs;
      }
      return a.streamId < b.streamId ? -1 : a.streamId > b.streamId ? 1 : 0;
    });
  if (toInsert.length === 0) return 0;
  await tx.sessionRecording.createMany({
    data: toInsert.map((s) => ({
      adminUserId: input.adminUserId,
      studentId: input.studentId,
      whiteboardSessionId: input.whiteboardSessionId,
      blobUrl: s.blobUrl,
      mimeType: s.mimeType.split(";")[0].trim(),
      sizeBytes: s.sizeBytes,
      streamId: s.streamId,
      orderIndex: nextOrder++,
      ...(typeof s.durationSeconds === "number" &&
        s.durationSeconds > 0 && {
          durationSeconds: s.durationSeconds,
        }),
    })),
    skipDuplicates: true,
  });
  return toInsert.length;
}

/**
 * Org-forced end already stamped endedAt. Accept segments and the events URL
 * inside the upload window without moving endedAt or re-running the close math.
 * Returns null when this call is a normal second End.
 */
async function acceptOrgForcedEndUpload(
  session: AuthorisedWhiteboardSession,
  rid: string,
  whiteboardSessionId: string,
  finalEventsBlobUrl: string,
  segments: ReadonlyArray<EndSessionSegment>,
  snapshotBlobUrl?: string | null
): Promise<{
  endedAt: string;
  durationSeconds: number;
  registeredSegments: number;
} | null> {
  if (!session.endedAt) return null;
  const open = await orgEndUploadOpen({
    organizationId: session.organizationId,
    sessionAdminUserId: session.adminUserId,
    endedAt: session.endedAt,
    forcedOnly: true,
  });
  if (!open) return null;

  if (!isOwnedBlobUrl(finalEventsBlobUrl, wbSessionOwner(session))) {
    throw new Error("Final events URL must be an absolute http(s) URL.");
  }
  if (segments.length > 0) {
    const valid = validateEndSessionSegments(segments, session.studentId);
    if (!valid.ok) {
      throw new Error(`Could not finalize the whiteboard session: ${valid.error}`);
    }
  }

  const storableSegments = await filterStorableAudioSegments(whiteboardSessionId, segments);
  const erasureShortCircuit = await shouldShortCircuitEndSessionForErasure(session.studentId);

  const boardKept = (await resolveFrozenSessionCapabilities(whiteboardSessionId))?.whiteboard.persist !== false;
  const adminTutorTimezone = await db.adminUser.findUnique({
    where: { id: session.adminUserId },
    select: { tutorTimezone: true },
  });
  let registeredSegments = 0;
  let endedAt: Date | null = session.endedAt;
  let durationSeconds = 0;
  await db.$transaction(async (tx) => {
    await lockWhiteboardSessionRowTx(tx, whiteboardSessionId);
    const existing = await tx.whiteboardSession.findUnique({
      where: { id: whiteboardSessionId },
      select: {
        endedAt: true,
        durationSeconds: true,
        eventsBlobUrl: true,
        sessionMode: true,
        activeMs: true,
        lastActiveAt: true,
        bothConnectedAt: true,
        activatedAt: true,
        startedAt: true,
        roundingIncrementMin: true,
        roundingMode: true,
        tutorTimezone: true,
        billedDurationMin: true,
      },
    });
    await holdPoint("end:late:after_read", whiteboardSessionId);
    endedAt = existing?.endedAt ?? session.endedAt;
    durationSeconds = existing?.durationSeconds ?? 0;
    let billingFreeze: ReturnType<typeof computeBillingFreezeFields> = null;
    if (existing && endedAt) {
      try {
        billingFreeze = computeBillingFreezeFields(
          billingFreezeInputFromSessionRow(
            existing,
            endedAt.getTime(),
            adminTutorTimezone?.tutorTimezone ?? null
          )
        );
      } catch (err) {
        console.error(
          `[endWhiteboardSession] rid=${rid} wbsid=${whiteboardSessionId} billing_freeze_failed:`,
          err
        );
      }
    }
    const freezeData = billingFreezeUpdateData(billingFreeze);
    if (!erasureShortCircuit && boardKept) {
      await tx.whiteboardSession.update({
        where: { id: whiteboardSessionId },
        data: {
          eventsBlobUrl: finalEventsBlobUrl,
          ...(snapshotBlobUrl ? { snapshotBlobUrl } : {}),
        },
      });
    }
    if (billingFreeze) {
      await tx.whiteboardSession.updateMany({
        where: { id: whiteboardSessionId, billedDurationMin: null },
        data: freezeData,
      });
    }
    if (storableSegments.length > 0 && !erasureShortCircuit) {
      registeredSegments = await insertEndSessionSegments(tx, {
        whiteboardSessionId,
        adminUserId: session.adminUserId,
        studentId: session.studentId,
        segments: storableSegments,
      });
    }
  }, { timeout: SEAM_BEARING_TX_TIMEOUT_MS });
  console.log(
    `[endWhiteboardSession] rid=${rid} wbsid=${whiteboardSessionId} org_forced_upload endedAt=${(endedAt ?? session.endedAt).toISOString()} newSegments=${registeredSegments}`
  );
  return {
    endedAt: (endedAt ?? session.endedAt).toISOString(),
    durationSeconds,
    registeredSegments,
  };
}

export type FinalizeWhiteboardSessionFromBackendResult =
  | { ok: true; idempotent: true }
  | {
      ok: true;
      idempotent: false;
      endedAt: string;
      durationSeconds: number;
      registeredSegments: number;
    }
  | { ok: false; error: string };

/**
 * WS-C — Server-side finalize assembly layer (BLOCKER-5).
 *
 * Assembles events + audio from backend-persisted state, then delegates
 * the atomic commit to `endWhiteboardSession`. Does NOT duplicate
 * transaction / consent / erasure / token-revoke logic.
 */
export async function finalizeWhiteboardSessionFromBackend(
  whiteboardSessionId: string,
  opts?: {
    /** Client-uploaded events.json when server batches may lag the live log. */
    finalEventsBlobUrl?: string;
    snapshotBlobUrl?: string | null;
    /** Outbox segments not yet visible in SessionRecording (in-live End). */
    extraSegments?: ReadonlyArray<EndSessionSegment>;
  }
): Promise<FinalizeWhiteboardSessionFromBackendResult> {
  const session = await assertOwnsWhiteboardSession(whiteboardSessionId, {
    intent: "continue",
    surface: "finalize",
  });
  const owner = wbSessionOwner(session);

  let lateUpload = false;
  if (session.endedAt) {
    const uploadOpen = await orgEndUploadOpen({
      organizationId: session.organizationId,
      sessionAdminUserId: session.adminUserId,
      endedAt: session.endedAt,
      forcedOnly: true,
    });
    if (!uploadOpen) {
      console.log(
        `[fzb] fzb=${whiteboardSessionId} action=idempotent_skip batches=0 segments=0`
      );
      return { ok: true, idempotent: true };
    }
    lateUpload = true;
  }

  // One snapshot check for both the late org upload and the normal End.
  if (opts?.snapshotBlobUrl && !isOwnedBlobUrl(opts.snapshotBlobUrl, owner)) {
    return { ok: false, error: "Snapshot URL is not in this session's blob namespace." };
  }

  if (lateUpload) {
    const lateEventsUrl = opts?.finalEventsBlobUrl ?? session.eventsBlobUrl;
    if (!lateEventsUrl || !isOwnedBlobUrl(lateEventsUrl, owner)) {
      return { ok: false, error: "No final events URL available for this session." };
    }
    try {
      const lateResult = await endWhiteboardSession(
        whiteboardSessionId,
        lateEventsUrl,
        {
          snapshotBlobUrl: opts?.snapshotBlobUrl ?? undefined,
          segments: opts?.extraSegments ?? [],
        }
      );
      return {
        ok: true,
        idempotent: false,
        endedAt: lateResult.endedAt,
        durationSeconds: lateResult.durationSeconds,
        registeredSegments: lateResult.registeredSegments,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { ok: false, error: msg };
    }
  }

  // Assembly fetches a client-supplied events URL. Reject it before that fetch.
  if (opts?.finalEventsBlobUrl && !isOwnedBlobUrl(opts.finalEventsBlobUrl, owner)) {
    return { ok: false, error: "No final events URL available for this session." };
  }

  // Assembly + best-of selection + blob put live in one shared lib function (also used by the stale-session
  // reaper); a failed put maps to the same { ok:false } End has always returned.
  const assembledEvents = await assembleSessionEvents({
    whiteboardSessionId,
    adminUserId: session.adminUserId,
    studentId: session.studentId,
    currentEventsBlobUrl: session.eventsBlobUrl,
    finalEventsBlobUrl: opts?.finalEventsBlobUrl,
    extraSegments: opts?.extraSegments,
  });
  if (!assembledEvents.ok) {
    return { ok: false, error: assembledEvents.error };
  }
  const { batchCount, segments } = assembledEvents;
  const finalEventsBlobUrl = assembledEvents.eventsBlobUrl;

  if (!finalEventsBlobUrl || !isOwnedBlobUrl(finalEventsBlobUrl, owner)) {
    return {
      ok: false,
      error: "No final events URL available for this session.",
    };
  }

  // SessionRecording rows were checked when they were registered. Re-checking them
  // here lets one old row block End forever. Only the new outbox segments are untrusted.
  const extraSegments = opts?.extraSegments ?? [];
  if (extraSegments.length > 0) {
    const valid = validateEndSessionSegments(extraSegments, session.studentId);
    if (!valid.ok) {
      return { ok: false, error: valid.error };
    }
  }

  let endResult: {
    endedAt: string;
    durationSeconds: number;
    registeredSegments: number;
  };
  try {
    endResult = await endWhiteboardSession(whiteboardSessionId, finalEventsBlobUrl, {
      snapshotBlobUrl: opts?.snapshotBlobUrl ?? undefined,
      segments: extraSegments,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { ok: false, error: msg };
  }

  console.log(
    `[fzb] fzb=${whiteboardSessionId} action=end batches=${batchCount} segments=${segments.length} newSegments=${endResult.registeredSegments}`
  );

  void kickSessionChunksAction(whiteboardSessionId).catch((sweepErr: unknown) => {
    console.warn(
      `[fzb] fzb=${whiteboardSessionId} action=session_sweep_fire_error err=${(sweepErr as Error)?.message ?? sweepErr}`
    );
  });
  const notesResult = await triggerNotesGenerationAction(whiteboardSessionId);
  if (!notesResult.ok) {
    console.warn(
      `[fzb] fzb=${whiteboardSessionId} action=notes_trigger_failed err=${notesResult.error}`
    );
  }

  // WS-G: best-effort seamless replay concat — runs in after(), concurrent
  // with notes-reduce; failure leaves multi-segment replay unchanged.
  enqueueReplayConcatAfterFinalize(whiteboardSessionId);

  return {
    ok: true,
    idempotent: false,
    endedAt: endResult.endedAt,
    durationSeconds: endResult.durationSeconds,
    registeredSegments: endResult.registeredSegments,
  };
}

/**
 * End the whiteboard session: persist the final events blob URL,
 * stamp `endedAt`, register every passed audio segment, and revoke
 * every join token — all in one transaction.
 *
 * Phase 1b — Pillar 3: the action now accepts an optional `segments`
 * payload from the client outbox. Inside the same transaction we
 * upsert `SessionRecording` rows for any segments not already present
 * (deduped by `(whiteboardSessionId, blobUrl)`). Segments missing
 * from the payload are NOT touched — the per-segment legacy
 * `registerWhiteboardSessionAudioSegmentAction` path keeps working
 * for sessions that already wrote rows before End.
 *
 * The events.json upload happens client-side via `/api/upload/blob`
 * (kind="whiteboard-events"). The client then calls THIS action
 * with the resulting blob URL + outbox-derived segments to atomically
 * finalize the row.
 *
 * Trust posture:
 *   - `assertOwnsWhiteboardSession` re-checks ownership.
 *   - We refuse to end an already-ended session (idempotency check
 *     would let a stale tab clobber a fresh `endedAt`).
 *   - Token revocation is part of the same transaction so a
 *     successful end always invalidates outstanding links — the
 *     student can't keep drawing on a "finished" board.
 *   - Every segment's `blobUrl` is validated against our Vercel
 *     Blob namespace before any DB write so a hand-rolled payload
 *     can't sneak an attacker-controlled URL into a SessionRecording
 *     row.
 */
export async function endWhiteboardSession(
  whiteboardSessionId: string,
  finalEventsBlobUrl: string,
  opts?: {
    snapshotBlobUrl?: string | null;
    segments?: ReadonlyArray<EndSessionSegment>;
  }
): Promise<{
  endedAt: string;
  durationSeconds: number;
  /** Count of segments newly-inserted by this call (excludes existing). */
  registeredSegments: number;
}> {
  const rid = createActionCorrelationId();
  const session = await assertOwnsWhiteboardSession(whiteboardSessionId, {
    intent: "continue",
    surface: "end",
  });

  // A second End on an ended session: the org forced-end late upload, else rejected. Reached
  // either here or after the transaction when a concurrent End won the conditional update.
  const settleOnEndedSession = async (ended: typeof session) => {
    const late = await acceptOrgForcedEndUpload(
      ended,
      rid,
      whiteboardSessionId,
      finalEventsBlobUrl,
      opts?.segments ?? [],
      opts?.snapshotBlobUrl
    );
    if (late) return late;
    console.warn(
      `[endWhiteboardSession] rid=${rid} wbsid=${whiteboardSessionId} REJECTED: already ended at ${ended.endedAt?.toISOString() ?? "unknown"}`
    );
    throw new Error("This whiteboard session has already ended.");
  };

  if (session.endedAt) return settleOnEndedSession(session);

  const phaseRow = await withDbRetry(
    () =>
      db.whiteboardSession.findUnique({
        where: { id: whiteboardSessionId },
        select: { sessionPhase: true },
      }),
    { label: "endWhiteboardSession.phase" }
  );
  const priorPhase = phaseRow?.sessionPhase ?? "PENDING";

  // Pending cleanup: recorder may never have mounted — keep the placeholder
  // events.json URL when the client passes no final blob URL.
  const resolvedEventsBlobUrl =
    priorPhase === "PENDING" &&
    (typeof finalEventsBlobUrl !== "string" || !finalEventsBlobUrl.trim())
      ? session.eventsBlobUrl
      : finalEventsBlobUrl;

  // Crude URL sanity — the recorder constructs blob URLs via the
  // `/api/upload/blob` route which only serves whitelisted hosts;
  // a malformed value here would break replay later, so reject it now.
  if (!isOwnedBlobUrl(resolvedEventsBlobUrl, wbSessionOwner(session))) {
    throw new Error("Final events URL must be an absolute http(s) URL.");
  }
  if (opts?.snapshotBlobUrl && !isOwnedBlobUrl(opts.snapshotBlobUrl, wbSessionOwner(session))) {
    throw new Error("Snapshot URL is not in this session's blob namespace.");
  }

  const segments: ReadonlyArray<EndSessionSegment> = opts?.segments ?? [];
  if (segments.length > 0) {
    const valid = validateEndSessionSegments(segments, session.studentId);
    if (!valid.ok) {
      console.warn(
        `[endWhiteboardSession] rid=${rid} wbsid=${whiteboardSessionId} REJECTED segments: ${valid.error}`
      );
      throw new Error(`Could not finalize the whiteboard session: ${valid.error}`);
    }
  }

  // B2 + C2: per-lane audio consent BEFORE the transaction. In person with audio
  // off drops every segment; online with audio off (tutor_only) keeps only the
  // tutor lane. Session ALWAYS closes successfully — no lost sessions (reliability invariant).
  const storableSegments = await filterStorableAudioSegments(whiteboardSessionId, segments);
  if (storableSegments.length < segments.length) {
    console.warn(
      `[endWhiteboardSession] rid=${rid} wbsid=${whiteboardSessionId} audio_consent_dropped dropped=${segments.length - storableSegments.length} kept=${storableSegments.length} — refused segments will NOT be registered; session close proceeds`
    );
  }

  // E6 / H-2: skip segment registration + content blob persist when erasure
  // is in-flight or the student is already erased — session still closes.
  const erasureShortCircuit = await shouldShortCircuitEndSessionForErasure(
    session.studentId
  );
  if (erasureShortCircuit) {
    console.warn(
      `[endWhiteboardSession] rid=${rid} wbsid=${whiteboardSessionId} erasure_short_circuit studentId=${session.studentId} — segments and content persist skipped; session close proceeds`
    );
  }

  const now = new Date();
  const adminTutorTimezone = await withDbRetry(
    () =>
      db.adminUser.findUnique({
        where: { id: session.adminUserId },
        select: { tutorTimezone: true },
      }),
    { label: "endWhiteboardSession.adminTimezone" }
  );
  let updated: { id: string; endedAt: Date | null; durationSeconds: number | null } | null = null;
  let registeredSegments = 0;
  let billingFreeze: ReturnType<typeof computeBillingFreezeFields> = null;
  let endedFromPhase = priorPhase;
  let lostEndRace = false;
  try {
    const txResult = await withDbRetry(
      () =>
        db.$transaction(async (tx) => {
          await lockWhiteboardSessionRowTx(tx, whiteboardSessionId);
          const existing = await tx.whiteboardSession.findUnique({
            where: { id: whiteboardSessionId },
            select: {
              endedAt: true,
              sessionPhase: true,
              startedAt: true,
              activatedAt: true,
              sessionMode: true,
              activeMs: true,
              lastActiveAt: true,
              bothConnectedAt: true,
              roundingIncrementMin: true,
              roundingMode: true,
              tutorTimezone: true,
              billedDurationMin: true,
              eventsBlobUrl: true,
            },
          });
          if (!existing) throw new Error("Whiteboard session row not found under lock.");
          if (existing.endedAt) return { alreadyEnded: true as const };
          await holdPoint("end:tx:before_update", whiteboardSessionId);
          const durationSeconds = existing
            ? Math.max(
                0,
                Math.floor((now.getTime() - existing.startedAt.getTime()) / 1000)
              )
            : 0;

          let billingFreeze: ReturnType<typeof computeBillingFreezeFields> = null;
          if (existing) {
            try {
              billingFreeze = computeBillingFreezeFields(
                billingFreezeInputFromSessionRow(
                  existing,
                  now.getTime(),
                  adminTutorTimezone?.tutorTimezone ?? null
                )
              );
            } catch (err) {
              console.error(
                `[endWhiteboardSession] rid=${rid} wbsid=${whiteboardSessionId} billing_freeze_failed:`,
                err
              );
            }
          }

          const ended = await tx.whiteboardSession.updateMany({
            where: { id: whiteboardSessionId, endedAt: null },
            data: {
              endedAt: now,
              eventsBlobUrl: erasureShortCircuit
                ? session.eventsBlobUrl
                : resolvedEventsBlobUrl,
              ...(erasureShortCircuit
                ? {}
                : { snapshotBlobUrl: opts?.snapshotBlobUrl ?? undefined }),
              durationSeconds,
              ...billingFreezeUpdateData(billingFreeze),
            },
          });
          if (ended.count !== 1) return { alreadyEnded: true as const };
          if (existing.sessionPhase === "PENDING") {
            await freezeConsentSnapshotAtEndTx(tx, whiteboardSessionId, new Date(), "end");
          }
          // Whiteboard off: the board URLs this End wrote go back to the row's pre-end value, and the
          // purge intent is stamped. The purge deletes by prefix, never by these URLs.
          let purgeBoard = false;
          const frozen = await resolveFrozenSessionCapabilities(whiteboardSessionId, tx);
          if (frozen && !frozen.whiteboard.persist) {
            await tx.whiteboardSession.update({
              where: { id: whiteboardSessionId },
              data: { eventsBlobUrl: existing.eventsBlobUrl, snapshotBlobUrl: null },
            });
            ({ purge: purgeBoard } = await stampBoardPurgeIntent(tx, whiteboardSessionId, {
              deleteRows: true,
              source: "end",
            }));
          }
          const row = { id: whiteboardSessionId, endedAt: now, durationSeconds };

          await tx.sessionParticipant.updateMany({
            where: { whiteboardSessionId, leftAt: null },
            data: { leftAt: now },
          });

          // Atomic multi-track segment registration. Order matters:
          //   1. read existing segment URLs for this session (so we
          //      dedupe against any rows the legacy per-segment action
          //      or a previous failed end attempt already wrote).
          //   2. compute orderIndex deterministically by
          //      audioStartedAtMs ASC, then streamId ASC. Two passes
          //      that share an audioStartedAtMs tie-break the same
          //      way, so a retried end-session call assigns the same
          //      indices.
          //   3. createMany the new rows (skipDuplicates guards
          //      the in-flight race where two tabs both reach end
          //      with overlapping payloads — extremely unlikely in
          //      practice but cheap to defend).
          // B2 + C2: only the consent-filtered segments are registered;
          // E6: erasureShortCircuit skips registration + content persist;
          // session close + token revocation still proceed.
          let newSegments = 0;
          if (storableSegments.length > 0 && !erasureShortCircuit) {
            newSegments = await insertEndSessionSegments(tx, {
              whiteboardSessionId,
              adminUserId: session.adminUserId,
              studentId: session.studentId,
              segments: storableSegments,
            });
          }

          await tx.whiteboardJoinToken.updateMany({
            where: {
              whiteboardSessionId,
              revokedAt: null,
            },
            data: { revokedAt: now },
          });
          return {
            alreadyEnded: false as const,
            row,
            newSegments,
            billingFreeze,
            phase: existing.sessionPhase,
            purgeBoard,
          };
        }, { timeout: SEAM_BEARING_TX_TIMEOUT_MS }),
      { label: "endWhiteboardSession" }
    );
    if (txResult.alreadyEnded) {
      lostEndRace = true;
    } else {
      updated = txResult.row;
      registeredSegments = txResult.newSegments;
      billingFreeze = txResult.billingFreeze;
      endedFromPhase = txResult.phase;
      if (txResult.purgeBoard) scheduleBoardPurgeAfterResponse([whiteboardSessionId]);
    }
  } catch (err) {
    console.error(
      `[endWhiteboardSession] rid=${rid} wbsid=${whiteboardSessionId} db.transaction failed:`,
      err
    );
    throw new Error("Could not finalize the whiteboard session. Please try again.");
  }
  if (lostEndRace || !updated) {
    return settleOnEndedSession(
      await assertOwnsWhiteboardSession(whiteboardSessionId, {
        intent: "continue",
        surface: "end",
      })
    );
  }

  console.info(
    `[slc] wbsid=${whiteboardSessionId} action=session_ended phase=${endedFromPhase.toLowerCase()}`
  );
  console.log(
    `[endWhiteboardSession] rid=${rid} wbsid=${whiteboardSessionId} endedAt=${updated.endedAt?.toISOString()} duration=${updated.durationSeconds}s segmentsInPayload=${segments.length} newSegments=${registeredSegments}`
  );

  await logProductEvent({
    kind: "SESSION_ENDED",
    adminUserId: session.adminUserId,
    studentId: session.studentId,
    whiteboardSessionId,
    metadata: {
      priorPhase: endedFromPhase,
      path: "normal",
    },
  });

  if (billingFreeze) {
    console.log(
      `[endWhiteboardSession] rid=${rid} wbsid=${whiteboardSessionId} billing_frozen billedDurationMin=${billingFreeze.billedDurationMin} mode=${billingFreeze.roundingMode} increment=${billingFreeze.roundingIncrementMin} tz=${billingFreeze.tutorTimezone} sessionDateLocal=${billingFreeze.sessionDateLocal}`
    );
  }
  // Per-segment log line so a future ops grep can correlate an outbox
  // segmentId to its persisted SessionRecording by blobUrl.
  for (const s of segments) {
    console.log(
      `[endWhiteboardSession] rid=${rid} wbsid=${whiteboardSessionId} segmentId=${s.segmentId} streamId=${s.streamId} sizeBytes=${s.sizeBytes} blobUrlSuffix=${s.blobUrl.slice(-24)}`
    );
  }

  revalidatePath(`/admin/students/${session.studentId}`);
  revalidatePath(
    `/admin/students/${session.studentId}/whiteboard/${whiteboardSessionId}`
  );
  // NOTE: do NOT revalidatePath for the /workspace route here.
  // The A3 in-shell mode flip (WhiteboardSessionShell) handles the
  // live→review transition client-side via onSessionEnded(). If we
  // revalidate /workspace, Next.js App Router re-renders page.tsx
  // server-side (which now sees endedAt=set and returns
  // WorkspacePreviousSessionPreview), replacing the client's
  // WhiteboardSessionShell tree before SessionReviewMode can mount.
  // The workspace page is force-dynamic so there is no server-side
  // cache to warm; revalidating it is a no-op for caching and only
  // triggers the unwanted RSC replacement. On the next manual
  // navigation to /workspace (new tab, refresh, link click) the
  // page correctly serves WorkspacePreviousSessionPreview because
  // endedAt is durably stamped in the DB.

  return {
    endedAt: updated.endedAt!.toISOString(),
    durationSeconds: updated.durationSeconds ?? 0,
    registeredSegments,
  };
}

/**
 * End a stale (re-opened) whiteboard session WITHOUT requiring a
 * finalized events.json blob URL.
 *
 * Why a separate action from `endWhiteboardSession`:
 *
 *   `endWhiteboardSession` is the "tutor pressed Stop in an active
 *   session" path — the recorder hook has just uploaded the final
 *   events.json and we atomically swap the placeholder URL for the
 *   real one. That path REQUIRES the new URL.
 *
 *   `endStaleWhiteboardSession` is the "tutor opened the workspace
 *   from a tab they forgot about, sees the Resume-or-End prompt, and
 *   picks End" path. There IS no fresh events.json — the recorder
 *   hook never mounted in this load. We just need to:
 *
 *     1. Stamp endedAt so the session row stops being treated as live.
 *     2. Revoke any still-live join tokens so a stale student tab
 *        gets a 404 the next time it tries to reconnect.
 *     3. Compute durationSeconds from startedAt (consistent with
 *        the active path).
 *
 *   We deliberately DO NOT clobber `eventsBlobUrl` — whatever was
 *   uploaded last (often the empty placeholder, sometimes a real
 *   final from the previous tab's Stop) stays so the read-only
 *   review surface keeps working.
 *
 * Trust posture mirrors `endWhiteboardSession`:
 *   - `assertOwnsWhiteboardSession` is the multi-tenant gate.
 *   - Refuses to act on an already-ended session (idempotency:
 *     two tabs both clicking End must not race).
 */
export async function endStaleWhiteboardSession(
  whiteboardSessionId: string
): Promise<{ endedAt: string; durationSeconds: number }> {
  const rid = createActionCorrelationId();
  const session = await assertOwnsWhiteboardSession(whiteboardSessionId);

  if (session.endedAt) {
    console.warn(
      `[endStaleWhiteboardSession] rid=${rid} wbsid=${whiteboardSessionId} REJECTED: already ended at ${session.endedAt.toISOString()}`
    );
    throw new Error("This whiteboard session has already ended.");
  }

  const phaseRow = await withDbRetry(
    () =>
      db.whiteboardSession.findUnique({
        where: { id: whiteboardSessionId },
        select: { sessionPhase: true },
      }),
    { label: "endStaleWhiteboardSession.phase" }
  );
  const priorPhase = phaseRow?.sessionPhase ?? "PENDING";

  const now = new Date();
  let updated;
  try {
    updated = await withDbRetry(
      () =>
        db.$transaction(
          (tx) => stampStaleWhiteboardSessionEnd(tx, whiteboardSessionId, now),
          { timeout: SEAM_BEARING_TX_TIMEOUT_MS }
        ),
      { label: "endStaleWhiteboardSession" }
    );
  } catch (err) {
    console.error(
      `[endStaleWhiteboardSession] rid=${rid} wbsid=${whiteboardSessionId} db.transaction failed:`,
      err
    );
    throw new Error("Could not end the whiteboard session. Please try again.");
  }
  if (!updated) {
    throw new Error("Could not end the whiteboard session. Please try again.");
  }
  if (updated.purgeBoard) scheduleBoardPurgeAfterResponse([whiteboardSessionId]);

  console.info(
    `[slc] wbsid=${whiteboardSessionId} action=session_ended phase=${priorPhase.toLowerCase()}`
  );
  console.log(
    `[endStaleWhiteboardSession] rid=${rid} wbsid=${whiteboardSessionId} endedAt=${updated.endedAt?.toISOString()} duration=${updated.durationSeconds}s`
  );

  await logProductEvent({
    kind: "SESSION_ENDED",
    adminUserId: session.adminUserId,
    studentId: session.studentId,
    whiteboardSessionId,
    metadata: {
      priorPhase,
      path: "stale",
    },
  });

  // Student detail lists open sessions + the resume-gate "End" path
  // should both see the list update without a full router refresh;
  // closing the room also means the workspace RSC re-reads endedAt.
  revalidatePath(`/admin/students/${session.studentId}`);
  revalidatePath(
    `/admin/students/${session.studentId}/whiteboard/${whiteboardSessionId}/workspace`
  );

  return {
    endedAt: updated.endedAt!.toISOString(),
    durationSeconds: updated.durationSeconds ?? 0,
  };
}

const WBSID_FIELD = "whiteboardSessionId";

/**
 * Form POST handler: end a still-open whiteboard from the student
 * detail "Open whiteboard sessions" list. `endStaleWhiteboardSession`
 * is the right primitive — no final events.json (tutor is cleaning up
 * from the roster, not pressing Stop in the live workspace).
 */
export async function endOpenWhiteboardFromStudentPage(
  formData: FormData
): Promise<void> {
  const raw = formData.get(WBSID_FIELD);
  if (typeof raw !== "string" || !raw) {
    throw new Error("Missing whiteboard session.");
  }
  await endStaleWhiteboardSession(raw);
}

/**
 * Revoke every still-live join token for a session. Called from the
 * Stop button (separate todo) so a tutor's "End session" click
 * immediately invalidates any links the student might still have
 * pinned in a tab.
 *
 * Idempotent — re-runs after Stop are no-ops.
 */
export async function revokeJoinTokensForSession(
  whiteboardSessionId: string
): Promise<{ revoked: number }> {
  const rid = createActionCorrelationId();
  await assertOwnsWhiteboardSession(whiteboardSessionId, {
    intent: "continue",
    surface: "revoke-join-tokens",
  });

  const now = new Date();
  const result = await withDbRetry(
    () =>
      db.whiteboardJoinToken.updateMany({
        where: {
          whiteboardSessionId,
          revokedAt: null,
        },
        data: { revokedAt: now },
      }),
    { label: "revokeJoinTokensForSession" }
  );
  console.log(
    `[revokeJoinTokensForSession] rid=${rid} wbsid=${whiteboardSessionId} revoked=${result.count}`
  );
  return { revoked: result.count };
}

// -------------------------------------------------------------------
// AI wedge: generate notes from a whiteboard session's audio
// -------------------------------------------------------------------

const MIME_TO_EXT: Record<string, string> = {
  "audio/x-m4a": "m4a",
  "audio/m4a": "m4a",
  "audio/mp4": "mp4",
  "audio/mpeg": "mp3",
  "audio/mpga": "mp3",
  "audio/webm": "webm",
  "audio/ogg": "ogg",
  "audio/oga": "oga",
  "audio/wav": "wav",
  "audio/flac": "flac",
};

const WB_TRANSCRIPT_OUTER_CONCURRENCY = 3;

/**
 * Transcribe the audio recording(s) captured during a whiteboard
 * session and run `generateSessionNote` on the combined transcript.
 *
 * Returns the same `TranscribeAndGenerateResult` shape as the regular
 * `transcribeAndGenerateAction` so callers can use the same client
 * logic — the only difference is the source of truth (whiteboard
 * audio vs upload-tab audio).
 *
 * Trust posture:
 *   - `assertOwnsWhiteboardSession` gates ownership.
 *   - We only read audio recordings linked to THIS session via the
 *     `audioRecordings` relation — cannot access cross-student blobs.
 *   - Blob fetches use the server-side BLOB_READ_WRITE_TOKEN.
 *
 * wbsid= logging: mirrors the regular transcription pipeline.
 */
export async function generateNotesFromWhiteboardSessionAction(
  whiteboardSessionId: string
): Promise<TranscribeAndGenerateResult> {
  const rid = createActionCorrelationId();
  console.log(`[generateNotesFromWB] rid=${rid} wbsid=${whiteboardSessionId} begin`);

  const actionStartedMs = performance.now();

  try {
    const scope = await requireStudentScope();
    if (scope.kind !== "admin") {
      return {
        ok: false,
        error: "Audio transcription requires a DB-backed tutor account.",
        debugId: rid,
      };
    }
    const tutorAdminId = scope.adminId;

  // B1 cost gate: WAITLISTED tutors cannot trigger notes generation (OpenAI spend).
  await assertTutorApproved(tutorAdminId);

  const session = await assertOwnsWhiteboardSession(whiteboardSessionId);
  const studentId = session.studentId;

  // Consent (wave C2): notes off, org no-notes, or in-person audio off. Refused before any blob is fetched or Whisper billed.
  if (!(await gateNotesDraft(whiteboardSessionId, "generate")).allow) {
    return { ok: false, error: NOTES_SKIPPED_COPY, debugId: rid };
  }

  // Over the daily AI cap, a tutor cannot start a new notes generation.
  try {
    await assertWithinAiBudget(tutorAdminId, { surface: "generate_notes_from_whiteboard" });
  } catch (err) {
    if (err instanceof AiBudgetExceededError) {
      return { ok: false, error: err.message, debugId: rid };
    }
    throw err;
  }

  // Load the recordings whose lane may be transcribed: with audio off online, a learner lane never reaches Whisper.
  const storedRows = await withDbRetry(
    () =>
      db.sessionRecording.findMany({
        where: { whiteboardSessionId },
        select: { id: true, blobUrl: true, mimeType: true, createdAt: true, streamId: true },
        orderBy: { createdAt: "asc" },
      }),
    { label: "generateNotesFromWB.audioRows" }
  );
  const audioRows = await filterTranscribableRecordings(whiteboardSessionId, storedRows);

  if (audioRows.length === 0) {
    return {
      ok: false,
      error:
        "No audio was recorded for this whiteboard session. " +
        "Start a new session with audio recording enabled, or use the " +
        "'Paste notes' tab to generate from text.",
      debugId: rid,
    };
  }

  const student = await withDbRetry(
    () =>
      db.student.findUniqueOrThrow({
        where: { id: studentId },
        select: { name: true },
      }),
    { label: "generateNotesFromWB.student" }
  );

  const template = await withDbRetry(
    () =>
      db.sessionNote
        .findFirst({
          where: { studentId },
          orderBy: { date: "desc" },
          select: { template: true },
        })
        .then((n) => n?.template ?? null),
    { label: "generateNotesFromWB.template" }
  );

  console.log(
    `[transcribe-parallel] rid=${rid} outer-cap=${WB_TRANSCRIPT_OUTER_CONCURRENCY} segments=${audioRows.length} mode=parallel`
  );

  type SegmentOutcome =
    | { kind: "fatal"; index: number; result: TranscribeAndGenerateResult }
    | { kind: "skipped"; index: number }
    | {
        kind: "kept";
        index: number;
        transcript: string;
        durationSeconds: number | null;
        createdAt: Date;
      };

  async function processSegment(i: number): Promise<SegmentOutcome> {
    const row = audioRows[i];
    let audioBuffer: Buffer;
    try {
      if (!isOwnedBlobUrl(row.blobUrl, studentAudioOwner(studentId))) {
        throw new Error("Blob URL rejected");
      }
      const downloaded = await fetchPrivateBlobBytes(row.blobUrl);
      audioBuffer = downloaded.buffer;
    } catch (err) {
      console.error(
        `[generateNotesFromWB] rid=${rid} wbsid=${whiteboardSessionId} download failed for segment ${i + 1}:`,
        err
      );
      return {
        kind: "fatal",
        index: i,
        result: {
          ok: false,
          error: `Could not download audio segment ${i + 1}. Please try again.`,
          debugId: rid,
        },
      };
    }

    const baseMime = row.mimeType.split(";")[0].trim().toLowerCase();
    const ext =
      MIME_TO_EXT[baseMime] ?? baseMime.split("/")[1]?.split(";")[0] ?? "webm";
    const filename = `wb-${whiteboardSessionId}-part${i + 1}.${ext}`;
    const result = await transcribeAudio(audioBuffer, filename, row.mimeType, {
      adminUserId: tutorAdminId,
      studentId,
      sessionRecordingId: row.id,
      whiteboardSessionId,
    }, { rid });

    if ("error" in result) {
      if (result.error === "not configured") {
        return {
          kind: "fatal",
          index: i,
          result: {
            ok: false,
            error: "AI transcription is not configured on this server.",
            debugId: rid,
          },
        };
      }
      return {
        kind: "fatal",
        index: i,
        result: { ok: false, error: result.error, debugId: rid },
      };
    }

    if (looksLikeSilenceHallucination(result.transcript)) {
      console.warn(
        `[generateNotesFromWB] rid=${rid} wbsid=${whiteboardSessionId} segment ${i + 1} likely silence — skipping`
      );
      return { kind: "skipped", index: i };
    }

    await withDbRetry(
      () =>
        db.sessionRecording.update({
          where: { id: row.id },
          data: {
            transcript: result.transcript,
            durationSeconds: result.durationSeconds,
          },
        }),
      { label: "generateNotesFromWB.updateTranscript" }
    );

    return {
      kind: "kept",
      index: i,
      transcript: result.transcript,
      durationSeconds: result.durationSeconds,
      createdAt: row.createdAt,
    };
  }

  const outcomes = await mapWithConcurrency(
    audioRows.map((_, i) => i),
    WB_TRANSCRIPT_OUTER_CONCURRENCY,
    async (i) => processSegment(i)
  );

  const transcriptParts: string[] = [];
  const keptTimings: Array<{ createdAt: Date; durationSeconds: number }> = [];
  let skippedHallucinationSegments = 0;

  for (const o of outcomes) {
    if (o.kind === "fatal") return o.result;
    if (o.kind === "skipped") {
      skippedHallucinationSegments += 1;
      continue;
    }
    transcriptParts.push(o.transcript);
    keptTimings.push({
      createdAt: o.createdAt,
      durationSeconds: o.durationSeconds ?? 0,
    });
  }

  let sessionStartedAt: string | undefined;
  let sessionEndedAt: string | undefined;
  if (keptTimings.length > 0) {
    const first = keptTimings[0];
    const last = keptTimings[keptTimings.length - 1];
    sessionStartedAt = new Date(
      first.createdAt.getTime() - first.durationSeconds * 1000
    ).toISOString();
    sessionEndedAt = last.createdAt.toISOString();
  }

  if (transcriptParts.length === 0) {
    return {
      ok: false,
      error:
        "We couldn't detect clear speech in any of the whiteboard session recordings. " +
        "Check that the microphone was enabled, or use the Paste tab to enter notes manually.",
      debugId: rid,
    };
  }

  const rawTranscript =
    transcriptParts.length === 1
      ? transcriptParts[0]
      : transcriptParts
          .map((t, i) => `[Part ${i + 1} of ${transcriptParts.length}]\n${t}`)
          .join("\n\n");
  const trimmed = rawTranscript.trim();

  const TRANSCRIPT_AI_MAX_CHARS = MAX_INPUT_TOKENS * 4;
  if (trimmed.length > TRANSCRIPT_AI_MAX_CHARS) {
    return {
      ok: false,
      error: `This session's transcript is exceptionally long (~${Math.round(trimmed.length / 1000)}k chars). Split into shorter sessions or paste a portion into the text input to generate notes.`,
      debugId: rid,
    };
  }

  const genResult = await generateSessionNote({
    studentName: student.name,
    sessionText: trimmed,
    template,
    costProvenance: {
      adminUserId: tutorAdminId,
      studentId,
      whiteboardSessionId,
    },
  });

  if ("error" in genResult) {
    console.warn(
      `[generateNotesFromWB] rid=${rid} wbsid=${whiteboardSessionId} AI gen error:`,
      genResult.error
    );
  }

  return buildTranscribeAndGenerateResult({
    recordingIds: audioRows.map((r) => r.id),
    trimmedTranscript: trimmed,
    rawTranscript,
    genResult: "error" in genResult ? { error: genResult.error } : genResult,
    skippedHallucinationSegments,
    sessionStartedAt,
    sessionEndedAt,
    debugId: rid,
  });
  } catch (err: unknown) {
    const elapsedMs = performance.now() - actionStartedMs;
    if (shouldTreatAsTranscriptionTimeout(err, elapsedMs)) {
      console.error(
        `[generateNotesFromWB] rid=${rid} wbsid=${whiteboardSessionId} invocation budget exceeded (elapsedMs=${Math.round(elapsedMs)})`
      );
      return {
        ok: false,
        error: FRIENDLY_TRANSCRIPTION_TIMEOUT_MESSAGE,
        debugId: rid,
      };
    }
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`[generateNotesFromWB] rid=${rid} wbsid=${whiteboardSessionId} thrown:`, msg);
    return {
      ok: false,
      error: `Server error during transcription: ${msg}. Please try again.`,
      debugId: rid,
    };
  }
}

export type RegisterWhiteboardSessionAudioSegmentResult =
  | { ok: true; recordingId: string; orderIndex: number; deduped?: boolean }
  | {
      ok: false;
      error: string;
      debugId?: string;
      sessionEnded?: true;
      /** Consent capabilities forbid this lane (or all audio). Final: the outbox marks the row terminal and logs `refused`, not an error. */
      refused?: true;
    };

/**
 * After `uploadAudioDirect` stores a segment in Blob, the workspace calls this
 * to attach the row to the whiteboard session for transcription / replay.
 *
 * Trust: `assertOwnsWhiteboardSession`; blob URL must look like our Vercel
 * Blob host (same defence as the regular session transcription path).
 */
export async function registerWhiteboardSessionAudioSegmentAction(
  whiteboardSessionId: string,
  segment: {
    blobUrl: string;
    mimeType: string;
    sizeBytes: number;
    streamId?: string;
    speakerId?: string;
    audioStartedAtMs?: number;
    durationSeconds?: number;
  }
): Promise<RegisterWhiteboardSessionAudioSegmentResult> {
  const rid = createActionCorrelationId();
  try {
    const scope = await requireStudentScope();
    if (scope.kind === "env") {
      return {
        ok: false,
        error: "Audio features require a DB-backed tutor account.",
        debugId: rid,
      };
    }

    if (!isOurBlobHost(segment.blobUrl)) {
      return { ok: false, error: "Invalid audio URL.", debugId: rid };
    }

    const session = await assertOwnsWhiteboardSession(whiteboardSessionId, {
      intent: "continue",
      surface: "register-segment",
    });
    if (!isOwnedBlobUrl(segment.blobUrl, studentAudioOwner(session.studentId))) {
      return { ok: false, error: "Invalid audio URL.", debugId: rid };
    }
    if (session.endedAt) {
      const uploadOpen = await orgEndUploadOpen({
        organizationId: session.organizationId,
        sessionAdminUserId: session.adminUserId,
        endedAt: session.endedAt,
      });
      if (!uploadOpen) {
        return {
          ok: false,
          error: "This whiteboard session has already ended.",
          debugId: rid,
          sessionEnded: true,
        };
      }
    }

    // Phase check — audio segments must only be registered during ACTIVE sessions.
    // Reject quietly during PENDING so a stale client doesn't create orphaned rows.
    const phaseRow = await withDbRetry(
      () =>
        db.whiteboardSession.findUnique({
          where: { id: whiteboardSessionId },
          select: { sessionPhase: true },
        }),
      { label: "registerWbAudio.phase" }
    );
    // ACTIVE-only: a PENDING row with activatedAt is not live audio. isRunningSession is wider.
    if (phaseRow?.sessionPhase !== "ACTIVE") {
      console.log(
        `[registerWhiteboardSessionAudioSegment] rid=${rid} wbsid=${whiteboardSessionId} skipped: sessionPhase=${phaseRow?.sessionPhase ?? "unknown"}`
      );
      return {
        ok: false,
        error: "Session is not yet active — audio cannot be registered.",
        debugId: rid,
      };
    }

    // B2 + Block B + wave C2: mode- and lane-aware consent gate. In-person audio off refuses every lane; online audio
    // off keeps the tutor mixdown and refuses a learner lane (an unknown lane fails closed as a learner lane).
    const streamId = segment.streamId ?? TUTOR_MIC_STREAM_ID;
    const audioGate = await gateAudioSegment(whiteboardSessionId, streamId, "segment");
    if (!audioGate.allow) {
      console.log(
        `[registerWhiteboardSessionAudioSegment] rid=${rid} wbsid=${whiteboardSessionId} rejected: consent reason=${audioGate.reason} streamId=${streamId}`
      );
      return {
        ok: false,
        error: "Audio recording consent is not granted for this session.",
        debugId: rid,
        refused: true,
      };
    }

    const existing = await withDbRetry(
      () =>
        db.sessionRecording.findFirst({
          where: { whiteboardSessionId, blobUrl: segment.blobUrl },
          select: { id: true, orderIndex: true },
        }),
      { label: "registerWbAudio.dedupe" }
    );
    if (existing) {
      console.log(
        `[obx] obx action=register_mid_session rid=${rid} wbsid=${whiteboardSessionId} deduped blobUrl recordingId=${existing.id} orderIndex=${existing.orderIndex}`
      );
      return {
        ok: true,
        recordingId: existing.id,
        orderIndex: existing.orderIndex,
        deduped: true,
      };
    }

    let row: { id: string; orderIndex: number } | null = null;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        row = await withDbRetry(
          () =>
            db.$transaction(async (tx) => {
              const last = await tx.sessionRecording.findFirst({
                where: { whiteboardSessionId },
                orderBy: { orderIndex: "desc" },
                select: { orderIndex: true },
              });
              const orderIndex = (last?.orderIndex ?? -1) + 1;
              return tx.sessionRecording.create({
                data: {
                  adminUserId: session.adminUserId,
                  studentId: session.studentId,
                  whiteboardSessionId,
                  blobUrl: segment.blobUrl,
                  mimeType: segment.mimeType.split(";")[0].trim(),
                  sizeBytes: segment.sizeBytes,
                  orderIndex,
                  streamId,
                  ...(typeof segment.durationSeconds === "number" &&
                    segment.durationSeconds > 0 && {
                      durationSeconds: segment.durationSeconds,
                    }),
                },
                select: { id: true, orderIndex: true },
              });
            }),
          { label: "registerWbAudio.create" }
        );
        break;
      } catch (err) {
        const code = (err as { code?: string }).code;
        if (code === "P2002") {
          const raced = await withDbRetry(
            () =>
              db.sessionRecording.findFirst({
                where: { whiteboardSessionId, blobUrl: segment.blobUrl },
                select: { id: true, orderIndex: true },
              }),
            { label: "registerWbAudio.p2002Dedupe" }
          );
          if (raced) {
            console.log(
              `[obx] obx action=register_mid_session rid=${rid} wbsid=${whiteboardSessionId} deduped=p2002 blobUrl recordingId=${raced.id} orderIndex=${raced.orderIndex}`
            );
            return {
              ok: true,
              recordingId: raced.id,
              orderIndex: raced.orderIndex,
              deduped: true,
            };
          }
          if (attempt < 1) continue;
        }
        throw err;
      }
    }

    if (!row) {
      return {
        ok: false,
        error: "Could not save recording metadata after retry.",
        debugId: rid,
      };
    }

    console.log(
      `[obx] obx action=register_mid_session rid=${rid} wbsid=${whiteboardSessionId} recordingId=${row.id} orderIndex=${row.orderIndex} streamId=${streamId}`
    );

    return { ok: true, recordingId: row.id, orderIndex: row.orderIndex };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(
      `[registerWhiteboardSessionAudioSegment] rid=${rid} wbsid=${whiteboardSessionId} thrown:`,
      msg
    );
    return {
      ok: false,
      error: `Could not save recording metadata: ${msg}`,
      debugId: rid,
    };
  }
}

// -------------------------------------------------------------------
// Recording re-arch Phase 1, Slice 2b — producer wedge
// -------------------------------------------------------------------

/**
 * Server-side entry point for the slice 2b producer wedge.
 *
 * Called by the workspace client AFTER a segment blob is confirmed
 * uploaded (outbox.enqueue succeeded). Validates session ownership
 * and blob host, then hands off to the slice 2a `enqueueChunkTranscribe`
 * helper — which either publishes to Vercel Queues (when provisioned)
 * or invokes the worker directly via the queue-stub seam.
 *
 * Trust posture:
 *   - `assertOwnsWhiteboardSession` re-checks that the logged-in
 *     tutor owns this session before touching any transcription infra.
 *   - `chunkBlobUrl` is validated against this session's audio prefix
 *     so a hand-rolled payload cannot inject an attacker-controlled URL
 *     into the transcription pipeline.
 *
 * This action THROWS on auth/validation failures (the client wraps
 * the call in a fire-and-forget so the exception is swallowed on
 * the upload-confirm path — it never disrupts recording or upload).
 * The `enqueueChunkTranscribe` call itself never throws (it logs +
 * swallows failures to preserve the non-blocking guarantee).
 *
 * Log prefix: [txc]  Mirrors the worker.
 */
export async function enqueueChunkTranscriptionAction(
  whiteboardSessionId: string,
  payload: {
    chunkBlobUrl: string;
    recordingTimeOffsetMs: number;
    streamId?: string;
    speakerId?: string | null;
  }
): Promise<void> {
  const { chunkBlobUrl, recordingTimeOffsetMs, speakerId = null } = payload;
  const streamId = payload.streamId ?? TUTOR_MIC_STREAM_ID;

  // 1. Ownership check — multi-tenant gate, must be first.
  const enqueueSession = await assertOwnsWhiteboardSession(whiteboardSessionId, {
    intent: "continue",
    surface: "enqueue-chunk",
  });

  // B1 cost gate: WAITLISTED tutors cannot enqueue transcription jobs.
  await assertTutorApproved(enqueueSession.adminUserId);

  // 2. Phase check — transcription chunks are only valid during ACTIVE sessions.
  // A PENDING-phase ping from a stale client must not enqueue a transcription job.
  const phaseRow = await withDbRetry(
    () =>
      db.whiteboardSession.findUnique({
        where: { id: whiteboardSessionId },
        select: { sessionPhase: true },
      }),
    { label: "enqueueChunkTranscription.phase" }
  );
  // ACTIVE-only: transcription enqueue must not run for a PENDING room. isRunningSession is wider.
  if (phaseRow?.sessionPhase !== "ACTIVE") {
    console.log(
      `[txc] wbsid=${whiteboardSessionId} action=enqueue_action_skipped reason=not_active_phase phase=${phaseRow?.sessionPhase ?? "unknown"}`
    );
    return;
  }

  // Block B + wave C2: mode- and lane-aware consent. In-person audio off, notes off and the org no-notes flag refuse
  // every lane; online audio off keeps tutor-mixdown transcription and refuses a learner lane. A refusal creates no
  // row and returns quietly (the gate logs `[txc] refused` and, for a learner lane, `[cns] learner_lane_refused`).
  if (!(await gateTranscription(whiteboardSessionId, streamId, "chunk")).allow) {
    return;
  }

  // Never-ended ACTIVE sessions still transcribe over the daily AI cap, but a
  // 5× backstop stops new chunk enqueues so a stuck session cannot spend without bound.
  try {
    if (await isOverAiBackstop(enqueueSession.adminUserId)) {
      console.log(
        `[txc] wbsid=${whiteboardSessionId} action=refused reason=backstop surface=enqueue`
      );
      return;
    }
  } catch (err) {
    console.warn(
      `[txc] wbsid=${whiteboardSessionId} action=backstop_unavailable err=${err instanceof Error ? err.name : "unknown"}`
    );
  }

  // 3. Blob ownership — this session's student prefix, before any queue write.
  if (
    typeof chunkBlobUrl !== "string" ||
    !isOwnedBlobUrl(chunkBlobUrl, studentAudioOwner(enqueueSession.studentId))
  ) {
    console.warn(
      `[txc] wbsid=${whiteboardSessionId} action=enqueue_action_rejected reason=invalid_blob_host urlHash=${blobUrlHash(typeof chunkBlobUrl === "string" ? chunkBlobUrl : "")}`
    );
    throw new Error("Invalid chunk blob URL: host not in the allowed Blob namespace.");
  }

  console.log(
    `[txc] wbsid=${whiteboardSessionId} action=enqueue_action_start offsetMs=${recordingTimeOffsetMs} streamId=${streamId} chunkBlobUrlSuffix=${chunkBlobUrl.slice(-24)}`
  );

  // 4. Enqueue — never throws (errors are logged and swallowed by enqueueChunkTranscribe).
  await enqueueChunkTranscribe({
    sessionId: whiteboardSessionId,
    chunkBlobUrl,
    recordingTimeOffsetMs,
    streamId,
    speakerId,
  });
}

/**
 * Attach a whiteboard session to a session note (or detach by passing
 * null). Creates the note if `newNoteFromDate` is provided.
 *
 * Two sub-flows:
 *
 *   A. Tutor supplies an existing noteId: link it.
 *   B. Tutor supplies `newNoteFromDate` (ISO date string "YYYY-MM-DD"):
 *      create a minimal draft note and link that.
 *
 * Trust posture:
 *   - `assertOwnsWhiteboardSession` gates the session.
 *   - When linking an existing note, we verify the note belongs to
 *     the same student as the session.
 *   - `revalidatePath` for the student page ensures the UI picks up
 *     the new note link.
 */
export type AttachWhiteboardToNoteResult =
  | { ok: true; noteId: string }
  | { ok: false; error: string };

export async function attachWhiteboardToNoteAction(
  whiteboardSessionId: string,
  opts:
    | { mode: "existing"; noteId: string }
    | { mode: "new"; newNoteFromDate: string }
    | { mode: "detach" }
): Promise<AttachWhiteboardToNoteResult> {
  const rid = createActionCorrelationId();
  const session = await assertOwnsWhiteboardSession(whiteboardSessionId);

  let targetNoteId: string | null = null;

  if (opts.mode === "detach") {
    await withDbRetry(
      () =>
        db.whiteboardSession.update({
          where: { id: whiteboardSessionId },
          data: { noteId: null },
        }),
      { label: "attachWhiteboardToNote.detach" }
    );
    console.log(
      `[attachWhiteboardToNote] rid=${rid} wbsid=${whiteboardSessionId} detached`
    );
    revalidatePath(`/admin/students/${session.studentId}`);
    await revalidateStudentSharePages(session.studentId);
    return { ok: true, noteId: "" };
  }

  if (opts.mode === "existing") {
    // Validate the note belongs to this session's student.
    const note = await withDbRetry(
      () =>
        db.sessionNote.findUnique({
          where: { id: opts.noteId },
          select: { id: true, studentId: true },
        }),
      { label: "attachWhiteboardToNote.findNote" }
    );
    if (!note || note.studentId !== session.studentId) {
      return {
        ok: false,
        error: "Note not found or does not belong to this student.",
      };
    }
    targetNoteId = note.id;
  }

  if (opts.mode === "new") {
    const date = parseDateOnlyInput(opts.newNoteFromDate);
    if (!date) {
      return { ok: false, error: "Invalid date for new note." };
    }
    const note = await withDbRetry(
      () =>
        db.sessionNote.create({
          data: {
            studentId: session.studentId,
            date,
            topics: "",
            homework: "",
            assessment: "",
            nextSteps: "",
            linksJson: "[]",
            status: "DRAFT",
            aiGenerated: false,
          },
          select: { id: true },
        }),
      { label: "attachWhiteboardToNote.createNote" }
    );
    targetNoteId = note.id;
    console.log(
      `[attachWhiteboardToNote] rid=${rid} wbsid=${whiteboardSessionId} created new note=${targetNoteId}`
    );
  }

  await withDbRetry(
    () =>
      db.whiteboardSession.update({
        where: { id: whiteboardSessionId },
        data: { noteId: targetNoteId },
      }),
    { label: "attachWhiteboardToNote.update" }
  );

  const noteIdForAudio = targetNoteId!;
  const maxOrder = await withDbRetry(
    () =>
      db.sessionRecording.aggregate({
        where: { noteId: noteIdForAudio },
        _max: { orderIndex: true },
      }),
    { label: "attachWhiteboardToNote.maxOrder" }
  );
  let nextOrder = (maxOrder._max.orderIndex ?? -1) + 1;
  const orphanSegments = await withDbRetry(
    () =>
      db.sessionRecording.findMany({
        where: { whiteboardSessionId, noteId: null },
        orderBy: [{ orderIndex: "asc" }, { createdAt: "asc" }],
        select: { id: true },
      }),
    { label: "attachWhiteboardToNote.listOrphanSegments" }
  );
  for (const row of orphanSegments) {
    await withDbRetry(
      () =>
        db.sessionRecording.update({
          where: { id: row.id },
          data: { noteId: noteIdForAudio, orderIndex: nextOrder++ },
        }),
      { label: "attachWhiteboardToNote.linkOrphanSegment" }
    );
  }

  console.log(
    `[attachWhiteboardToNote] rid=${rid} wbsid=${whiteboardSessionId} linked to note=${targetNoteId}`
  );

  revalidatePath(`/admin/students/${session.studentId}`);
  revalidatePath(
    `/admin/students/${session.studentId}/whiteboard/${whiteboardSessionId}`
  );
  await revalidateStudentSharePages(session.studentId);

  return { ok: true, noteId: targetNoteId! };
}
