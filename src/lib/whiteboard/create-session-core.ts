/**
 * The one path that mints a `WhiteboardSession` row.
 *
 * Callers authorize the principal first (tutor: `assertOwnsStudent`; learner
 * dashboard: the scheduled appointment belongs to them). This core then runs
 * the rules every session needs, in order:
 *
 *   1. erasure block
 *   2. tutor approval (B1 cost gate — no cost before approval)
 *   3. CC-1 consent record (before the Blob write, so no orphan Blob). A missing record
 *      is RETURNED as `{ ok: false, reason }`, not thrown (see the result type).
 *   4. empty events.json to Blob (the row's `eventsBlobUrl` is non-null)
 *   5. one transaction: row + consent snapshot + SessionParticipant
 *
 * If step 4 succeeds and a later step fails, the empty events.json is
 * deleted best-effort through `deleteBlob`. A failed delete is logged.
 *
 * `scheduledSessionId` makes the call get-or-create: one whiteboard session
 * per appointment (unique column). A double click, or a tutor and a learner
 * arriving together, return the same session; the losing call refunds its
 * TURN unit and drops its empty Blob. Creation never starts billing or
 * recording — the row starts PENDING.
 *
 * SERVER-ONLY.
 */

import { put } from "@vercel/blob";
import { orgInstructorAdmitted } from "@/lib/org-scope";
import { Prisma } from "@prisma/client";
import {
  harnessRequestOrigin,
  harnessServerPut,
  isBlobHarnessActive,
  isHarnessBlobUrl,
} from "@/lib/blob-harness";
import { deleteBlob } from "@/lib/blob";
import { db, withDbRetry } from "@/lib/db";
import { assertTutorApproved } from "@/lib/tutor-approval-scope";
import { assertWithinAiBudget } from "@/lib/observability/cost-events";
import {
  consumeSessionTurnSlot,
  refundSessionTurnSlot,
} from "@/lib/auth-rate-limit";
import { createSessionConsentSnapshot } from "@/lib/consent-scope";
import {
  ErasureAccessSuspendedError,
  isWhiteboardSessionBlockedByErasure,
} from "@/lib/erasure/active-erasure-scope";
import { isMissingRecordReason, type EntryRefusal } from "@/lib/scheduling/session-entry";
import { loadSessionEntryState } from "@/lib/scheduling/session-entry-loader";
import { logProductEvent } from "@/lib/observability/product-events";
import { mintServerLiveKey } from "@/lib/whiteboard/live-key";

export const PHASE1_SCHEMA_VERSION = 1;

function emptyEventsJson(startedAtIso: string): string {
  return JSON.stringify({
    schemaVersion: PHASE1_SCHEMA_VERSION,
    startedAt: startedAtIso,
    durationMs: 0,
    events: [],
  });
}

export type CreateWhiteboardSessionCoreInput = {
  adminUserId: string;
  studentId: string;
  rid: string;
  scheduledSessionId?: string;
};

/** A session row exists: freshly minted (`created`) or the appointment's existing one. */
export type CreatedWhiteboardSession = {
  ok: true;
  id: string;
  studentId: string;
  created: boolean;
};

/**
 * Either the session row, or the consent refusal as data (`{ ok: false, reason }`). Other
 * failures (erasure, approval, org admission, storage) still throw. The refusal is
 * returned, not thrown, so the action can hand it to the tutor: Next redacts a thrown
 * server-action error in a production build.
 */
export type CreateWhiteboardSessionCoreResult = CreatedWhiteboardSession | EntryRefusal;

async function findForSchedule(
  scheduledSessionId: string
): Promise<{ id: string; studentId: string } | null> {
  return withDbRetry(
    () =>
      db.whiteboardSession.findUnique({
        where: { scheduledSessionId },
        select: { id: true, studentId: true },
      }),
    { label: "createWhiteboardSessionCore.findForSchedule" }
  );
}

async function refundConsumedTurnSlot(adminUserId: string, rid: string): Promise<void> {
  try {
    await refundSessionTurnSlot(adminUserId);
  } catch (err) {
    console.error(
      `[avx] action=turn_slot_refund_failed adminUserId=${adminUserId} rid=${rid} err=${
        err instanceof Error ? err.message : "unknown"
      }`
    );
  }
}

function dropOrphanEventsBlob(eventsBlobUrl: string | undefined, logCtx: string): void {
  if (!eventsBlobUrl || isHarnessBlobUrl(eventsBlobUrl)) return;
  deleteBlob(eventsBlobUrl).catch((delErr) => {
    console.warn(
      `[slc] action=orphan_blob_delete_failed err=${delErr instanceof Error ? delErr.name : "unknown"}${logCtx}`
    );
  });
}

function isScheduledUniqueCollision(err: unknown): boolean {
  if (!(err instanceof Prisma.PrismaClientKnownRequestError)) return false;
  if (err.code !== "P2002") return false;
  const target = err.meta?.target;
  const fields = Array.isArray(target) ? target : [String(target ?? "")];
  return fields.some((f) => String(f).includes("scheduledSessionId"));
}

async function recheckOrgAdmission(studentId: string, adminUserId: string): Promise<void> {
  const student = await db.student.findUnique({
    where: { id: studentId },
    select: { adminUserId: true, organizationId: true },
  });
  if (!student?.organizationId || student.adminUserId != null) return;
  const admitted = await orgInstructorAdmitted(db, student.organizationId, adminUserId);
  if (!admitted) {
    throw new Error("ORG_ADMISSION_DENIED");
  }
}

export async function createWhiteboardSessionCore({
  adminUserId,
  studentId,
  rid,
  scheduledSessionId,
}: CreateWhiteboardSessionCoreInput): Promise<CreateWhiteboardSessionCoreResult> {
  const schedSuffix = scheduledSessionId ? ` scheduledSessionId=${scheduledSessionId}` : "";

  if (scheduledSessionId) {
    await recheckOrgAdmission(studentId, adminUserId);
    const existing = await findForSchedule(scheduledSessionId);
    if (existing) {
      console.info(
        `[slc] wbsid=${existing.id} action=session_reused${schedSuffix}`
      );
      return { ok: true, ...existing, created: false };
    }
  }

  const erasureBlock = await isWhiteboardSessionBlockedByErasure(studentId);
  if (erasureBlock.blocked) {
    const jobSuffix = erasureBlock.activeJobId
      ? ` ers=${erasureBlock.activeJobId}`
      : "";
    console.warn(
      `[ers] action=session_create_denied studentId=${studentId} rid=${rid}${jobSuffix}`
    );
    throw new ErasureAccessSuspendedError();
  }

  await assertTutorApproved(adminUserId);
  await assertWithinAiBudget(adminUserId, { surface: "create_whiteboard_session" });

  const studentForConsent = await withDbRetry(
    () =>
      db.student.findUnique({
        where: { id: studentId },
        select: {
          name: true,
          learnerProfileId: true,
          adminUserId: true,
          organizationId: true,
          learnerProfile: { select: { isSelfLearner: true } },
        },
      }),
    { label: "createWhiteboardSession.studentForConsent" }
  );
  const learnerProfileId = studentForConsent?.learnerProfileId ?? null;
  // The student row was proven owned by the caller; a missing row is an unexpected failure (thrown).
  if (!studentForConsent) throw new Error("Student not found.");

  // The one entry rule (D3), called in place. Creating a room needs the room to be enterable at
  // all, so the weaker mode (`inPerson`) decides: no usable consent record (unclaimed learner,
  // self-learner or parent-held with no record) refuses here, before the Blob write, with the
  // per-learner reason RETURNED as data so the tutor reads the same line the control shows.
  // Online-off does not refuse a create (in person stays open). Erasure was refused above, and org
  // admission throws from `recheckOrgAdmission` below, so those reasons are not handled here.
  const entry = await loadSessionEntryState({ studentId, adminUserId, student: studentForConsent });
  const decision = entry.inPerson;
  if (!decision.allowed && isMissingRecordReason(decision.reason)) {
    console.warn(
      `[createWhiteboardSession] rid=${rid} studentId=${studentId} REJECTED: ${decision.reason}${schedSuffix}`
    );
    return { ok: false, reason: decision.reason };
  }

  await recheckOrgAdmission(studentId, adminUserId);
  await consumeSessionTurnSlot(adminUserId);

  const startedAtIso = new Date().toISOString();
  let eventsBlobUrl: string | undefined;
  let refunded = false;
  let stored = false;
  const refundOnce = async () => {
    if (refunded) return;
    refunded = true;
    await refundConsumedTurnSlot(adminUserId, rid);
  };

  try {
    try {
      // Unguessable pathname scoped under tutor + student so a cleanup sweep
      // can list-and-delete by prefix.
      const eventsPath = `whiteboard-sessions/${adminUserId}/${studentId}/${Date.now()}-events.json`;
      const result = isBlobHarnessActive()
        ? await harnessServerPut(
            eventsPath,
            emptyEventsJson(startedAtIso),
            { contentType: "application/json", addRandomSuffix: true },
            harnessRequestOrigin()
          )
        : await put(eventsPath, emptyEventsJson(startedAtIso), {
            // Private store; replay reads through /api/whiteboard/[id]/events.
            // Pinned by __tests__/regressions/upload-access-private.test.ts.
            access: "private",
            contentType: "application/json",
            addRandomSuffix: true,
          });
      eventsBlobUrl = result.url;
    } catch (err) {
      console.error(
        `[createWhiteboardSession] rid=${rid} studentId=${studentId} Blob put failed:`,
        err
      );
      throw new Error(
        "Could not create the whiteboard session storage. Please try again in a moment."
      );
    }

    let liveKeyEnc: string | null;
    try {
      liveKeyEnc = mintServerLiveKey(`rid=${rid}`)?.liveKeyEnc ?? null;
    } catch (err) {
      dropOrphanEventsBlob(eventsBlobUrl, ` rid=${rid}`);
      throw err;
    }

    let session: { id: string; studentId: string };
    try {
      session = await withDbRetry(
        () =>
          db.$transaction(async (tx) => {
            const row = await tx.whiteboardSession.create({
              data: {
                adminUserId,
                studentId,
                consentAcknowledged: true,
                eventsBlobUrl: eventsBlobUrl!,
                eventsSchemaVersion: PHASE1_SCHEMA_VERSION,
                liveKeyEnc,
                scheduledSessionId: scheduledSessionId ?? null,
              },
              select: { id: true, studentId: true },
            });
            // No-op for unclaimed / no-record sessions; never throws.
            await createSessionConsentSnapshot(tx, row.id);
            if (learnerProfileId) {
              await tx.sessionParticipant.createMany({
                data: [{ whiteboardSessionId: row.id, learnerProfileId }],
                skipDuplicates: true,
              });
            }
            return row;
          }),
        { label: "createWhiteboardSession" }
      );
      stored = true;
    } catch (err) {
      if (scheduledSessionId && isScheduledUniqueCollision(err)) {
        const winner = await findForSchedule(scheduledSessionId);
        if (winner) {
          console.info(
            `[slc] wbsid=${winner.id} action=session_reused reason=unique_collision${schedSuffix}`
          );
          dropOrphanEventsBlob(eventsBlobUrl, ` wbsid=${winner.id}${schedSuffix}`);
          await refundOnce();
          return { ok: true, ...winner, created: false };
        }
      }
      dropOrphanEventsBlob(eventsBlobUrl, ` rid=${rid}`);
      console.error(
        `[createWhiteboardSession] rid=${rid} studentId=${studentId} db.transaction failed:`,
        err
      );
      throw new Error("Could not create the whiteboard session. Please try again.");
    }

    console.info(
      `[slc] wbsid=${session.id} action=session_created phase=pending claimed=${learnerProfileId ? "yes" : "no"}${schedSuffix}`
    );
    console.log(
      `[createWhiteboardSession] rid=${rid} wbsid=${session.id} studentId=${studentId} adminUserId=${adminUserId} created`
    );

    await logProductEvent({
      kind: "SESSION_CREATED",
      adminUserId,
      studentId,
      whiteboardSessionId: session.id,
      metadata: {
        claimed: Boolean(learnerProfileId),
        ...(scheduledSessionId ? { scheduled: true } : {}),
      },
    });

    return { ok: true, ...session, created: true };
  } catch (err) {
    if (!stored) await refundOnce();
    throw err;
  }
}
