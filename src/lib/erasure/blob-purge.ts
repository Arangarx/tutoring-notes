/**
 * Shared blob delete for session delete, student delete, and erasure.
 *
 * One loop. Callers pass the URLs they enumerated and, for erasure, a
 * per-URL callback that records progress so a crash can resume.
 * `board-purge.ts` keeps its own loop (see docs/BACKLOG.md). Folding that
 * loop onto `deleteBlobUrls`, and a `rejected` bucket for BlobUrlRejectedError,
 * land with the blob-url-guard branch. `stopOnFailure` and the `rejected`
 * array are the hooks that drop in without reshaping this function.
 *
 * Log prefix: slc. Callers that already have an ers line pass `deletedLog`.
 */

import { Prisma } from "@prisma/client";
import { deleteBlob } from "@/lib/blob";
import { listBlobsByPrefix } from "@/lib/blob-list";
import { blobUrlHash } from "@/lib/blob-url-hash";

/** Page maxDuration for the student detail caller. See PLATFORM-ASSUMPTIONS §1.1. */
export const STUDENT_DELETE_MAX_DURATION_MS = 300_000;

/** Interactive transaction budget. Prisma's default is 5s, which is too small. */
export const DELETE_ROWS_TX_TIMEOUT_MS = 60_000;

/** Post-commit prefix pass. Runs after the transaction, inside the 300s cap. */
export const DELETE_STRAGGLER_BUDGET_MS = 30_000;

/** Left unused so the function returns before the platform kills it. */
export const DELETE_BLOBS_MARGIN_MS = 15_000;

/**
 * Blob enumeration + delete must finish with the transaction and the
 * straggler pass still inside STUDENT_DELETE_MAX_DURATION_MS.
 */
export const DELETE_BLOBS_DEADLINE_MS =
  STUDENT_DELETE_MAX_DURATION_MS -
  DELETE_ROWS_TX_TIMEOUT_MS -
  DELETE_STRAGGLER_BUDGET_MS -
  DELETE_BLOBS_MARGIN_MS;

export const DELETE_BLOBS_INCOMPLETE_ERROR = "Some data remains. Delete again to finish.";

export const DELETE_BLOBS_FAILED_ERROR =
  "Could not delete every stored file. The records were kept. Delete again to finish.";

export const DELETE_STUDENT_FAILED_ERROR = "Could not delete this student. Try again.";

export const DELETE_SESSION_FAILED_ERROR = "Could not delete this session. Try again.";

export const DELETE_ROWS_TX_OPTIONS = {
  timeout: DELETE_ROWS_TX_TIMEOUT_MS,
  maxWait: 10_000,
} as const;

/** Log class and Prisma code only. Never the raw message (it can carry PII). */
export function slcErrorFields(err: unknown): string {
  if (err && typeof err === "object") {
    const name =
      "name" in err && typeof (err as { name?: unknown }).name === "string"
        ? (err as { name: string }).name
        : "Error";
    const codeRaw = "code" in err ? (err as { code?: unknown }).code : undefined;
    const code =
      typeof codeRaw === "string" || typeof codeRaw === "number" ? String(codeRaw) : "none";
    return `errName=${name} code=${code}`;
  }
  return "errName=unknown code=none";
}

/**
 * Playwright seeds these hosts as events URLs. Nothing was uploaded there.
 * Every other URL, including a non-Vercel host, is passed to deleteBlob.
 */
export function isUnstoredFixtureUrl(url: string): boolean {
  try {
    const host = new URL(url).hostname.toLowerCase();
    return host === "pw.local" || host === "placeholder.example";
  } catch {
    return false;
  }
}

export function purgeFailureMessage(failed: { error: string }[]): string {
  if (failed.some((item) => item.error === DELETE_BLOBS_INCOMPLETE_ERROR)) {
    return DELETE_BLOBS_INCOMPLETE_ERROR;
  }
  return DELETE_BLOBS_FAILED_ERROR;
}

export type BlobUrlDeleteResult = {
  deleted: string[];
  failed: { url: string; error: string }[];
  /**
   * Reserved for BlobUrlRejectedError (blob-url-guard). Empty until that
   * branch classifies a host rejection separately from a retryable failure.
   * A rejected URL is not recorded in `deleted`.
   */
  rejected: { url: string; error: string }[];
};

/**
 * Delete each URL. A failure is recorded and the loop continues. The deadline
 * is the only early stop. `stopOnFailure` is off unless a caller opts in
 * (the guard branch can). `deleteBlob` already treats a missing object as
 * success, so a retry is safe.
 */
export async function deleteBlobUrls(
  urls: Iterable<string>,
  opts?: {
    deadlineAt?: number;
    onDeleted?: (url: string) => Promise<void> | void;
    deletedLog?: (urlHash: string) => string;
    stopOnFailure?: boolean;
  }
): Promise<BlobUrlDeleteResult> {
  const deleted: string[] = [];
  const failed: { url: string; error: string }[] = [];
  const rejected: { url: string; error: string }[] = [];

  for (const url of urls) {
    if (opts?.deadlineAt != null && Date.now() > opts.deadlineAt) {
      failed.push({ url, error: DELETE_BLOBS_INCOMPLETE_ERROR });
      break;
    }
    if (isUnstoredFixtureUrl(url)) {
      console.log(
        `[slc] action=blob_delete_skipped urlHash=${blobUrlHash(url)} reason=not_a_blob`
      );
      continue;
    }
    try {
      await deleteBlob(url);
      const urlHash = blobUrlHash(url);
      console.log(opts?.deletedLog?.(urlHash) ?? `[slc] action=blob_deleted urlHash=${urlHash}`);
      if (opts?.onDeleted) await opts.onDeleted(url);
      deleted.push(url);
    } catch (err) {
      console.warn(`[slc] action=blob_delete_failed urlHash=${blobUrlHash(url)} ${slcErrorFields(err)}`);
      failed.push({ url, error: DELETE_BLOBS_FAILED_ERROR });
      if (opts?.stopOnFailure) break;
    }
  }

  return { deleted, failed, rejected };
}

export type PurgeInventory = {
  urls: Iterable<string>;
  /** Successful events.json URLs. Deleted only after every other URL succeeded. */
  eventsUrls?: Iterable<string>;
  eventsFetchFailures: number;
  prefixes: string[];
};

/**
 * Enumerate, then delete, then refuse the row delete when anything failed
 * or the events log could not be read. Events fetch failures are fail-closed:
 * nothing is deleted, so a retry can still open events.json and find assets.
 */
export async function purgeBlobsBeforeRowDelete(args: {
  inventory: PurgeInventory;
  deadlineAt: number;
  failedLog: string;
  doneLog: (deleted: number) => string;
}): Promise<{ ok: true; deleted: number } | { ok: false; error: string }> {
  if (args.inventory.eventsFetchFailures > 0) {
    console.warn(`${args.failedLog} reason=events_unreadable`);
    return { ok: false, error: DELETE_BLOBS_FAILED_ERROR };
  }
  const events = new Set(args.inventory.eventsUrls ?? []);
  const rest: string[] = [];
  for (const url of args.inventory.urls) {
    if (!events.has(url)) rest.push(url);
  }
  const purged = await deleteBlobUrls(rest, { deadlineAt: args.deadlineAt });
  const eventsResult =
    purged.failed.length === 0 && Date.now() <= args.deadlineAt
      ? await deleteBlobUrls(events, { deadlineAt: args.deadlineAt })
      : { deleted: [] as string[], failed: [] as { url: string; error: string }[] };
  const failed = [...purged.failed, ...eventsResult.failed];
  if (failed.length > 0 || Date.now() > args.deadlineAt) {
    console.warn(`${args.failedLog} failed=${failed.length}`);
    return {
      ok: false,
      error: failed.length > 0 ? purgeFailureMessage(failed) : DELETE_BLOBS_INCOMPLETE_ERROR,
    };
  }
  console.log(args.doneLog(purged.deleted.length + eventsResult.deleted.length));
  return { ok: true, deleted: purged.deleted.length + eventsResult.deleted.length };
}

/**
 * Tombstone each session's consent snapshot, then delete the note, recording,
 * and session rows in batches. The snapshot row stays: capability toggles,
 * frozenAt, consentRecordId/version, and the plain session id / student id /
 * startedAt copies. whiteboardSessionId becomes null via ON DELETE SET NULL.
 * adminUserId is not copied onto the stub.
 *
 * A shared note is deleteMany, so a second session pointing at the same note
 * does not roll the transaction back with P2025.
 *
 * Superseded events/concat objects under
 * `whiteboard-sessions/<adminUserId>/<studentId>/` that do not carry a session
 * id are not attributable to one session. Single-session delete leaves them.
 * See docs/BACKLOG.md.
 */
export async function deleteWhiteboardSessionRows(
  tx: Prisma.TransactionClient,
  sessions: { id: string; noteId: string | null }[]
): Promise<void> {
  if (sessions.length === 0) return;
  const ids = [...new Set(sessions.map((session) => session.id))];
  const noteIds = [
    ...new Set(sessions.map((session) => session.noteId).filter((id): id is string => Boolean(id))),
  ];
  if (noteIds.length > 0) {
    await tx.sessionNote.deleteMany({ where: { id: { in: noteIds } } });
  }
  await tx.sessionRecording.deleteMany({ where: { whiteboardSessionId: { in: ids } } });
  await tx.$executeRaw`
    UPDATE "SessionConsentSnapshot" AS s
    SET
      "tombstonedSessionId" = w."id",
      "tombstonedStudentId" = w."studentId",
      "sessionStartedAt" = w."startedAt",
      "tombstonedAt" = CURRENT_TIMESTAMP
    FROM "WhiteboardSession" AS w
    WHERE s."whiteboardSessionId" = w."id"
      AND w."id" IN (${Prisma.join(ids)})
  `;
  await tx.whiteboardSession.deleteMany({ where: { id: { in: ids } } });
}

/**
 * Re-list prefixes after the rows commit and delete whatever is still there.
 * A failure here cannot roll the rows back. The log line carries no raw message.
 */
export async function deleteStragglerPrefixes(
  prefixes: string[],
  deadlineAt?: number
): Promise<number> {
  const urls: string[] = [];
  for (const prefix of prefixes) {
    if (deadlineAt != null && Date.now() > deadlineAt) break;
    const listed = await listBlobsByPrefix(prefix);
    for (const blob of listed) urls.push(blob.url);
  }
  const result = await deleteBlobUrls(urls, { deadlineAt });
  return result.failed.length;
}

export async function runStragglerPass(
  prefixes: string[],
  logPrefix: string,
  deadlineAt?: number
): Promise<void> {
  try {
    const failed = await deleteStragglerPrefixes(prefixes, deadlineAt);
    if (failed > 0) console.warn(logPrefix);
  } catch (err) {
    console.warn(`${logPrefix} ${slcErrorFields(err)}`);
  }
}
