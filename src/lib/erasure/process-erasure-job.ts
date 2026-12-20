/**
 * E4 — resumable erasure orchestrator.
 *
 * Phase machine: requested → blobs_purging → db_scrubbing → completed
 * Grace gate: worker stays in `requested` until now() >= purgeEligibleAt.
 * Tombstone (E2) runs at request time (E5), not here.
 * Identity PII hard-redaction runs in db_scrubbing (Option A — not at tombstone).
 *
 * Log prefix: ers (opaque ids only — never email, name, transcript, or blob URLs).
 */

import { randomUUID } from "node:crypto";
import type { ErasureJobStatus, Prisma } from "@prisma/client";
import { db } from "@/lib/db";
import {
  enumerateLearnerFamilyBlobs,
  resolveErasureScopeStudents,
  type ErasureScope,
} from "@/lib/erasure/blob-inventory";
import {
  allowedBlobPrefixesForScope,
  DELETE_ROWS_TX_OPTIONS,
  deleteBlobUrls,
  EVENTS_TRANSIENT_ATTEMPT_CAP,
  rejectedRecordsFrom,
  type RejectedBlobRecord,
} from "@/lib/erasure/blob-purge";
import { deleteEmailMessagesForShareTokens } from "@/lib/erasure/email-message-scrub";
import { acquireErasureScopeAdvisoryLock } from "@/lib/erasure/erasure-scope-lock";

const DELETED_LEARNER_NAME = "[Deleted learner]";
const TOMBSTONE_AH_DISPLAY_NAME = "[deleted]";
const TOMBSTONE_LP_DISPLAY_NAME = "Deleted learner";
/** eventsBlobUrl is NOT NULL in schema — empty string removes the blob reference after purge. */
const SCRUBBED_EVENTS_BLOB_URL = "";

export type ProcessErasureJobResult = { status: ErasureJobStatus };
export type CancelErasureJobResult = { status: ErasureJobStatus };

function sanitizeError(err: unknown): string {
  const msg = err instanceof Error ? err.message : String(err);
  return msg.slice(0, 500);
}

function parseBlobsDeletedJson(json: Prisma.JsonValue | null): Set<string> {
  if (!json) return new Set();
  if (!Array.isArray(json)) return new Set();
  const urls = new Set<string>();
  for (const item of json) {
    if (typeof item === "string" && item.length > 0) {
      urls.add(item);
    }
  }
  return urls;
}

function serializeBlobsDeletedJson(urls: Set<string>): Prisma.InputJsonValue {
  return [...urls];
}

function scopeFromJob(job: {
  scopeKind: ErasureScope["kind"];
  scopeId: string;
}): ErasureScope {
  return { kind: job.scopeKind, id: job.scopeId };
}

async function advancePhase(
  jobId: string,
  from: ErasureJobStatus,
  to: ErasureJobStatus,
  extra?: Prisma.ErasureJobUpdateInput
): Promise<void> {
  console.log(`[ers] action=phase_advance from=${from} to=${to} ers=${jobId}`);
  const result = await db.erasureJob.updateMany({
    where: { id: jobId, status: from },
    data: { status: to, lastError: null, ...extra },
  });
  if (result.count === 0) {
    console.log(
      `[ers] action=phase_advance_aborted from=${from} to=${to} ers=${jobId} reason=status_mismatch`
    );
    throw new Error(
      `ErasureJob phase advance aborted: job ${jobId} is no longer in status "${from}"`
    );
  }
}

function parseRejectedBlobsJson(json: Prisma.JsonValue | null | undefined): RejectedBlobRecord[] {
  if (!json || !Array.isArray(json)) return [];
  const records: RejectedBlobRecord[] = [];
  for (const item of json) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    if (typeof rec.urlHash !== "string" || typeof rec.reason !== "string") continue;
    records.push({
      urlHash: rec.urlHash,
      reason: rec.reason,
      surface: rec.surface === "delete" || rec.surface === "board-purge" || rec.surface === "events"
        ? rec.surface
        : "erasure",
      note: typeof rec.note === "string" ? rec.note : undefined,
      attempts: typeof rec.attempts === "number" ? rec.attempts : undefined,
    });
  }
  return records;
}

function rejectedRecordKey(record: RejectedBlobRecord): string {
  return `${record.urlHash}|${record.reason}|${record.surface}|${record.note ?? ""}`;
}

async function appendRejectedRecords(jobId: string, extra: RejectedBlobRecord[]): Promise<void> {
  if (extra.length === 0) return;
  const job = await db.erasureJob.findUnique({
    where: { id: jobId },
    select: { rejectedBlobsJson: true },
  });
  const merged = [...parseRejectedBlobsJson(job?.rejectedBlobsJson ?? null)];
  const seen = new Set(merged.map(rejectedRecordKey));
  for (const record of extra) {
    const key = rejectedRecordKey(record);
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push(record);
  }
  await db.erasureJob.update({
    where: { id: jobId },
    data: { rejectedBlobsJson: merged },
  });
}

function transientEventsAttempts(rejectedBlobsJson: Prisma.JsonValue | null): number {
  const record = parseRejectedBlobsJson(rejectedBlobsJson).find(
    (item) => item.reason === "events_transient_attempts"
  );
  return record?.attempts ?? 0;
}

async function storeTransientEventsAttempts(jobId: string, attempts: number): Promise<void> {
  const job = await db.erasureJob.findUnique({
    where: { id: jobId },
    select: { rejectedBlobsJson: true },
  });
  const kept = parseRejectedBlobsJson(job?.rejectedBlobsJson ?? null).filter(
    (item) => item.reason !== "events_transient_attempts"
  );
  kept.push({
    urlHash: "n/a",
    reason: "events_transient_attempts",
    surface: "events",
    attempts,
  });
  await db.erasureJob.update({
    where: { id: jobId },
    data: { rejectedBlobsJson: kept },
  });
}

function eventsTransientAlreadyCapped(rejectedBlobsJson: Prisma.JsonValue | null): boolean {
  return parseRejectedBlobsJson(rejectedBlobsJson).some(
    (record) => record.reason === "events_transient_capped"
  );
}

async function allowedPrefixesForScope(scope: ErasureScope): Promise<string[]> {
  const { studentIds, sessionIds } = await resolveErasureScopeStudents(scope);
  const students =
    studentIds.length === 0
      ? []
      : await db.student.findMany({
          where: { id: { in: studentIds } },
          select: { id: true, adminUserId: true },
        });
  const sessions =
    sessionIds.length === 0
      ? []
      : await db.whiteboardSession.findMany({
          where: { id: { in: sessionIds } },
          select: { id: true, studentId: true, adminUserId: true },
        });
  return allowedBlobPrefixesForScope({
    students,
    sessions,
    includeStudentRecordings: true,
  });
}

async function purgeBlobs(
  jobId: string,
  urls: Set<string>,
  alreadyDeleted: Set<string>,
  allowedPrefixes: readonly string[]
): Promise<{ allDone: boolean; deleted: Set<string>; rejected: RejectedBlobRecord[] }> {
  const deleted = new Set(alreadyDeleted);
  const pending = [...urls].filter((url) => !deleted.has(url));
  const result = await deleteBlobUrls(pending, {
    allowedPrefixes,
    surface: "erasure",
    deletedLog: (urlHash) => `[ers] action=blob_deleted ers=${jobId} urlHash=${urlHash}`,
    onDeleted: async (url) => {
      deleted.add(url);
      await db.erasureJob.update({
        where: { id: jobId },
        data: { blobsDeletedJson: serializeBlobsDeletedJson(deleted) },
      });
    },
  });

  const rejected = rejectedRecordsFrom(result.rejected, "erasure");
  if (result.failed.length > 0) {
    await db.erasureJob.update({
      where: { id: jobId },
      data: { lastError: sanitizeError(result.failed[0]?.error ?? "blob delete failed") },
    });
    return { allDone: false, deleted, rejected };
  }

  return { allDone: true, deleted, rejected };
}

async function scrubIdentityPii(
  tx: Parameters<Parameters<typeof db.$transaction>[0]>[0],
  scope: ErasureScope,
  jobId: string
): Promise<void> {
  if (scope.kind === "account_holder") {
    const tombstoneEmail = `deleted+${randomUUID()}@erased.invalid`;
    await tx.accountHolder.update({
      where: { id: scope.id },
      data: {
        email: tombstoneEmail,
        passwordHash: null,
        displayName: TOMBSTONE_AH_DISPLAY_NAME,
        familyId: null,
      },
    });

    await tx.learnerProfile.updateMany({
      where: { accountHolderId: scope.id, isTestFixture: false },
      data: { displayName: TOMBSTONE_LP_DISPLAY_NAME },
    });

    await tx.learnerCredential.deleteMany({
      where: { accountHolderId: scope.id },
    });
  } else {
    await tx.learnerProfile.update({
      where: { id: scope.id },
      data: { displayName: TOMBSTONE_LP_DISPLAY_NAME },
    });

    await tx.learnerCredential.deleteMany({
      where: { learnerProfileId: scope.id },
    });
  }

  console.log(
    `[ers] action=scrub_identity_pii scope=${scope.kind} ers=${jobId}`
  );
}

async function scrubDbContent(
  scope: ErasureScope,
  jobId: string,
  studentIds: string[],
  sessionIds: string[]
): Promise<void> {
  if (studentIds.length === 0 && sessionIds.length === 0) {
    await db.$transaction(async (tx) => {
      await scrubIdentityPii(tx, scope, jobId);
    }, DELETE_ROWS_TX_OPTIONS);
    return;
  }

  // Erasure keeps SessionConsentSnapshot rows. The session row stays (billing
  // timestamps), so the snapshot stays attached. Privacy says the consent
  // choices (on/off and when) are kept without a name or email. This scrub
  // does not tombstone or delete that row.
  await db.$transaction(async (tx) => {
    if (sessionIds.length > 0) {
      await tx.whiteboardEventBatch.deleteMany({
        where: { whiteboardSessionId: { in: sessionIds } },
      });
      await tx.transcriptChunkExtraction.deleteMany({
        where: { sessionId: { in: sessionIds } },
      });
      await tx.transcriptChunk.deleteMany({
        where: { sessionId: { in: sessionIds } },
      });
      await tx.tutorNote.deleteMany({
        where: { sessionId: { in: sessionIds } },
      });
      await tx.whiteboardJoinToken.deleteMany({
        where: { whiteboardSessionId: { in: sessionIds } },
      });
      await tx.sessionParticipant.deleteMany({
        where: { whiteboardSessionId: { in: sessionIds } },
      });
      await tx.whiteboardSession.updateMany({
        where: { id: { in: sessionIds } },
        data: {
          eventsBlobUrl: SCRUBBED_EVENTS_BLOB_URL,
          snapshotBlobUrl: null,
        },
      });
    }

    if (studentIds.length > 0) {
      await tx.sessionRecording.deleteMany({
        where: { studentId: { in: studentIds } },
      });

      await tx.sessionNote.updateMany({
        where: { studentId: { in: studentIds } },
        data: {
          topics: "",
          homework: "",
          assessment: "",
          nextSteps: "",
          linksJson: "[]",
        },
      });

      const noteIds = (
        await tx.sessionNote.findMany({
          where: { studentId: { in: studentIds } },
          select: { id: true },
        })
      ).map((n) => n.id);

      if (noteIds.length > 0) {
        await tx.noteView.deleteMany({
          where: { noteId: { in: noteIds } },
        });
      }

      const shareTokens = (
        await tx.shareLink.findMany({
          where: { studentId: { in: studentIds } },
          select: { token: true },
        })
      ).map((link) => link.token);
      await deleteEmailMessagesForShareTokens(tx, shareTokens);

      await tx.studentClaimInvite.updateMany({
        where: { studentId: { in: studentIds } },
        data: { intendedEmail: null },
      });

      // CostEvent.metadata and ProductEvent.metadata store route, phase, and ids, not names
      // (checked 2026-12-16). Unlink the student and leave the metadata.
      await tx.productEvent.updateMany({
        where: { studentId: { in: studentIds } },
        data: { studentId: null },
      });
      await tx.costEvent.updateMany({
        where: { studentId: { in: studentIds } },
        data: { studentId: null },
      });

      await tx.shareLink.updateMany({
        where: { studentId: { in: studentIds }, revokedAt: null },
        data: { revokedAt: new Date() },
      });

      const now = new Date();
      await tx.student.updateMany({
        where: { id: { in: studentIds } },
        data: {
          name: DELETED_LEARNER_NAME,
          parentEmail: null,
          erasedAt: now,
        },
      });

      await tx.organizationLearner.deleteMany({
        where: { studentId: { in: studentIds } },
      });

      await tx.scheduledSession.updateMany({
        where: { studentId: { in: studentIds } },
        data: {
          subject: "",
          notes: "",
          location: "",
        },
      });
    }

    await scrubIdentityPii(tx, scope, jobId);
  }, DELETE_ROWS_TX_OPTIONS);
}

/**
 * Resumable, idempotent erasure worker. Advances the job through purge phases.
 */
export async function processErasureJob(
  jobId: string
): Promise<ProcessErasureJobResult> {
  const job = await db.erasureJob.findUnique({ where: { id: jobId } });
  if (!job) {
    throw new Error(`ErasureJob not found: ${jobId}`);
  }

  const terminal: ErasureJobStatus[] = ["completed", "canceled"];
  if (terminal.includes(job.status)) {
    return { status: job.status };
  }

  if (job.status === "failed") {
    return { status: job.status };
  }

  const scope = scopeFromJob(job);

  if (job.status === "requested") {
    const now = Date.now();
    const eligibleAt = job.purgeEligibleAt.getTime();
    if (now < eligibleAt) {
      const eligibleInMs = eligibleAt - now;
      console.log(
        `[ers] action=grace_gated ers=${jobId} eligibleInMs=${eligibleInMs}`
      );
      return { status: "requested" };
    }

    await advancePhase(jobId, "requested", "blobs_purging");
    return processErasureJob(jobId);
  }

  if (job.status === "blobs_purging") {
    const deleted = parseBlobsDeletedJson(job.blobsDeletedJson);
    const inventory = await enumerateLearnerFamilyBlobs(scope);
    if (inventory.eventsFetchFailures > 0 && !eventsTransientAlreadyCapped(job.rejectedBlobsJson)) {
      const attempts = transientEventsAttempts(job.rejectedBlobsJson) + 1;
      if (attempts < EVENTS_TRANSIENT_ATTEMPT_CAP) {
        await storeTransientEventsAttempts(jobId, attempts);
        console.warn(`[ers] action=blob_purge_events_unreadable ers=${jobId} attempts=${attempts}`);
        return { status: "blobs_purging" };
      }
      await appendRejectedRecords(jobId, [
        {
          urlHash: "n/a",
          reason: "events_transient_capped",
          surface: "events",
          note: `events_transient_capped attempts=${attempts}`,
        },
      ]);
    }
    if (inventory.eventsPermanentNotes.length > 0) {
      await appendRejectedRecords(
        jobId,
        inventory.eventsPermanentNotes.map((note) => ({
          urlHash: "n/a",
          reason: "events_permanent",
          surface: "events" as const,
          note,
        }))
      );
    }
    const { urls } = inventory;

    await db.erasureJob.update({
      where: { id: jobId },
      data: { blobInventoryJson: [...urls] },
    });

    const allowedPrefixes = await allowedPrefixesForScope(scope);
    const { allDone, rejected } = await purgeBlobs(jobId, urls, deleted, allowedPrefixes);
    await appendRejectedRecords(jobId, rejected);
    if (!allDone) {
      return { status: "blobs_purging" };
    }

    await advancePhase(jobId, "blobs_purging", "db_scrubbing");
    return processErasureJob(jobId);
  }

  if (job.status === "db_scrubbing") {
    const { studentIds, sessionIds } = await resolveErasureScopeStudents(scope);

    // H-2 second pass: re-enumerate and purge straggler blobs BEFORE scrubDbContent
    // deletes the DB rows/columns that enumerateLearnerFamilyBlobs reads. A blob from
    // an in-flight upload during blobs_purging is only discoverable while its row
    // still exists. (A residual micro-window remains if an upload lands during the
    // scrub transaction — closed separately by endWhiteboardSession erasure short-circuit.)
    const stragglers = await enumerateLearnerFamilyBlobs(scope);
    if (stragglers.eventsFetchFailures > 0 && !eventsTransientAlreadyCapped(job.rejectedBlobsJson)) {
      const attempts = transientEventsAttempts(job.rejectedBlobsJson) + 1;
      if (attempts < EVENTS_TRANSIENT_ATTEMPT_CAP) {
        await storeTransientEventsAttempts(jobId, attempts);
        console.warn(
          `[ers] action=blob_purge_events_unreadable ers=${jobId} phase=h2_second_pass attempts=${attempts}`
        );
        return { status: "db_scrubbing" };
      }
      await appendRejectedRecords(jobId, [
        {
          urlHash: "n/a",
          reason: "events_transient_capped",
          surface: "events",
          note: `events_transient_capped attempts=${attempts}`,
        },
      ]);
    }
    if (stragglers.eventsPermanentNotes.length > 0) {
      await appendRejectedRecords(
        jobId,
        stragglers.eventsPermanentNotes.map((note) => ({
          urlHash: "n/a",
          reason: "events_permanent",
          surface: "events" as const,
          note,
        }))
      );
    }
    const { urls: stragglerUrls } = stragglers;
    const allowedPrefixes = await allowedPrefixesForScope(scope);
    const secondPass = await deleteBlobUrls(stragglerUrls, {
      allowedPrefixes,
      surface: "erasure",
      deletedLog: (urlHash) =>
        `[ers] action=blob_deleted ers=${jobId} urlHash=${urlHash} phase=h2_second_pass`,
    });
    await appendRejectedRecords(jobId, rejectedRecordsFrom(secondPass.rejected, "erasure"));
    if (secondPass.failed.length > 0) {
      await db.erasureJob.update({
        where: { id: jobId },
        data: { lastError: sanitizeError(secondPass.failed[0]?.error ?? "blob delete failed") },
      });
      return { status: "db_scrubbing" };
    }

    await scrubDbContent(scope, jobId, studentIds, sessionIds);

    const completedAt = new Date();
    await advancePhase(jobId, "db_scrubbing", "completed", { completedAt });
    console.log(`[ers] action=completed ers=${jobId}`);
    return { status: "completed" };
  }

  return { status: job.status };
}

/**
 * Cancel an erasure job during the grace window (status === requested only).
 * True restore: clears tombstones and re-enables credentials in one transaction.
 */
export async function cancelErasureJob(
  jobId: string
): Promise<CancelErasureJobResult> {
  const job = await db.erasureJob.findUnique({ where: { id: jobId } });
  if (!job) {
    throw new Error(`ErasureJob not found: ${jobId}`);
  }

  if (job.status !== "requested") {
    console.log(
      `[ers] action=cancel_rejected ers=${jobId} status=${job.status}`
    );
    throw new Error(
      `Cannot cancel erasure job in status "${job.status}" — only "requested" jobs can be canceled`
    );
  }

  try {
    await db.$transaction(async (tx) => {
      await acquireErasureScopeAdvisoryLock(tx, job.scopeKind, job.scopeId);

      const canceledAt = new Date();
      const statusUpdate = await tx.erasureJob.updateMany({
        where: { id: jobId, status: "requested" },
        data: { status: "canceled", canceledAt },
      });

      if (statusUpdate.count === 0) {
        throw new Error(
          `Cannot cancel erasure job in status other than "requested" — concurrent status change`
        );
      }

      if (job.scopeKind === "account_holder") {
        await tx.accountHolder.update({
          where: { id: job.scopeId },
          data: { tombstonedAt: null },
        });
        console.log(
          `[ers] action=untombstone_account_holder scopeId=${job.scopeId} ers=${jobId}`
        );

        const childProfiles = await tx.learnerProfile.findMany({
          where: { accountHolderId: job.scopeId, isTestFixture: false },
          select: { id: true },
        });

        for (const child of childProfiles) {
          await tx.learnerProfile.update({
            where: { id: child.id },
            data: { tombstonedAt: null },
          });
          console.log(
            `[ers] action=untombstone_learner_profile scopeId=${child.id} ers=${jobId}`
          );
        }

        const credResult = await tx.learnerCredential.updateMany({
          where: { accountHolderId: job.scopeId },
          data: { disabled: false },
        });
        console.log(
          `[ers] action=credential_reenabled count=${credResult.count} ers=${jobId}`
        );
      } else {
        await tx.learnerProfile.update({
          where: { id: job.scopeId },
          data: { tombstonedAt: null },
        });
        console.log(
          `[ers] action=untombstone_learner_profile scopeId=${job.scopeId} ers=${jobId}`
        );

        const credResult = await tx.learnerCredential.updateMany({
          where: { learnerProfileId: job.scopeId },
          data: { disabled: false },
        });
        console.log(
          `[ers] action=credential_reenabled count=${credResult.count} ers=${jobId}`
        );
      }

      console.log(`[ers] action=cancel_restore_completed ers=${jobId}`);
    });
  } catch (err) {
    const msg = sanitizeError(err);
    console.error(`[ers] action=cancel_restore_failed ers=${jobId} error=${msg}`);
    throw err;
  }

  return { status: "canceled" };
}
