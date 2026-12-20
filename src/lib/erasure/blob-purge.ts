/**
 * Shared blob delete for session delete, student delete, erasure, and board purge.
 *
 * One loop. Callers pass the URLs they enumerated and an allowed-prefix set
 * built from the in-scope DB rows. A URL outside that set is rejected and
 * never deleted. Rejected URLs do not block the DB scrub / row delete.
 *
 * Log prefixes: slc, bua. Callers that already have an ers line pass `deletedLog`.
 */

import { Prisma } from "@prisma/client";
import { deleteBlob } from "@/lib/blob";
import { listBlobsByPrefix } from "@/lib/blob-list";
import { blobUrlHash } from "@/lib/blob-url-hash";
import {
  assertOurBlobHost,
  BlobUrlRejectedError,
  isVercelBlobHostUrl,
  listedBlobAllowed,
} from "@/lib/blob-url-guard";
import { isRunningSession } from "@/lib/session-running";
import {
  checkpointBlobPrefix,
  clientWhiteboardSessionPrefix,
  clientWhiteboardStudentPrefix,
  serverWhiteboardSessionPrefix,
  sessionAudioPrefix,
  sessionServerObjectPrefix,
  studentAudioPrefix,
} from "@/lib/blob-url-prefixes";
import {
  runningSessionBlockMessage,
  StudentDeleteRefused,
} from "@/lib/erasure/session-delete-guard";
import { lockWhiteboardSessionRowTx } from "@/lib/whiteboard/session-row-lock";
import { holdPoint } from "@/lib/test-seams";
import {
  BLOB_DELETE_CALL_TIMEOUT_MS,
  BLOB_LIST_PAGE_TIMEOUT_MS,
  EVENTS_FETCH_TIMEOUT_MS,
  withTimeout,
} from "@/lib/blob-io-timeouts";

export { BLOB_DELETE_CALL_TIMEOUT_MS, BLOB_LIST_PAGE_TIMEOUT_MS, EVENTS_FETCH_TIMEOUT_MS };

/** Page maxDuration for the student detail caller. See PLATFORM-ASSUMPTIONS §1.1. */
export const STUDENT_DELETE_MAX_DURATION_MS = 300_000;

/** Interactive transaction budget. Prisma's default is 5s, which is too small. */
export const DELETE_ROWS_TX_TIMEOUT_MS = 60_000;

/** Prisma waits this long for a free connection before the transaction starts. */
export const DELETE_ROWS_TX_MAX_WAIT_MS = 10_000;

/** Post-commit prefix pass. Runs after the transaction, inside the 300s cap. */
export const DELETE_STRAGGLER_BUDGET_MS = 30_000;

/** Left unused so the function returns before the platform kills it. */
export const DELETE_BLOBS_MARGIN_MS = 15_000;

/**
 * Blob enumeration + delete must finish with one leftover delete, list, and
 * fetch timeout, the transaction wait, the transaction itself, and the
 * straggler pass still inside 285s of the 300s ceiling.
 * 140 + 15 + 15 + 15 + 10 + 60 + 30 = 285, plus 15s margin = 300.
 */
export const DELETE_BLOBS_DEADLINE_MS =
  STUDENT_DELETE_MAX_DURATION_MS -
  BLOB_DELETE_CALL_TIMEOUT_MS -
  BLOB_LIST_PAGE_TIMEOUT_MS -
  EVENTS_FETCH_TIMEOUT_MS -
  DELETE_ROWS_TX_MAX_WAIT_MS -
  DELETE_ROWS_TX_TIMEOUT_MS -
  DELETE_STRAGGLER_BUDGET_MS -
  DELETE_BLOBS_MARGIN_MS;

export const DELETE_BLOBS_INCOMPLETE_ERROR = "Some data remains. Delete again to finish.";

export const DELETE_BLOBS_FAILED_ERROR =
  "Could not delete every stored file. The records were kept. Delete again to finish.";

export const DELETE_STUDENT_FAILED_ERROR = "Could not delete this student. Try again.";

export const DELETE_SESSION_FAILED_ERROR = "Could not delete this session. Try again.";

export const DELETE_HOST_MISMATCH_ERROR =
  "Some files couldn't be removed. Nothing was deleted; contact support.";

export const DELETE_SESSION_GONE_ERROR = "That session is no longer there. Refresh and try again.";

/** Job attempts after which a transient events.json failure is treated as permanent. */
export const EVENTS_TRANSIENT_ATTEMPT_CAP = 5;

export const DELETE_ROWS_TX_OPTIONS = {
  timeout: DELETE_ROWS_TX_TIMEOUT_MS,
  maxWait: DELETE_ROWS_TX_MAX_WAIT_MS,
} as const;

export type BlobDeleteSurface = "delete" | "erasure" | "board-purge";

export type RejectedBlobRecord = {
  urlHash: string;
  reason: string;
  surface: BlobDeleteSurface | "events";
  note?: string;
  attempts?: number;
};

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
 * The rejected bucket does not cover them: a fixture host would mark every
 * Playwright erasure as needs-review. Keep the skip before the guard.
 */
export function isUnstoredFixtureUrl(url: string): boolean {
  if (process.env.VERCEL_ENV === "production") return false;
  try {
    const host = new URL(url).hostname.toLowerCase();
    return host === "pw.local" || host === "placeholder.example";
  } catch {
    return false;
  }
}

export { isVercelBlobHostUrl };

/**
 * Filename the events and audio writers produce: `Date.now()` plus a suffix,
 * with no session id. Concat keys start with the session id, so they stay
 * on the session-scoped prefixes.
 */
export function writerKeyHasNoSessionId(path: string): boolean {
  const slash = path.lastIndexOf("/");
  const file = slash === -1 ? path : path.slice(slash + 1);
  return /^\d+-/.test(file);
}

export function isBlobIoTimeout(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : "";
  return (
    msg === "blob list timed out" ||
    msg === "blob fetch timed out" ||
    msg === "blob delete timed out"
  );
}

/**
 * Classify every URL before any delete. Refuse only when a DB-owned URL is
 * on a Vercel Blob host that is not ours. Embedded events.json asset URLs
 * on a foreign Vercel host are not ours and must not block the delete.
 */
export function ownedUrlHostMismatch(
  urls: Iterable<string>,
  ownedUrls: Iterable<string> | undefined,
  surface: BlobDeleteSurface,
  wbsid?: string
): boolean {
  const owned = new Set(ownedUrls ?? []);
  let mismatch = false;
  for (const url of urls) {
    if (isUnstoredFixtureUrl(url)) continue;
    try {
      assertOurBlobHost(url, surface, wbsid);
    } catch (err) {
      if (
        owned.has(url) &&
        err instanceof BlobUrlRejectedError &&
        err.reason === "host" &&
        isVercelBlobHostUrl(url)
      ) {
        mismatch = true;
      }
    }
  }
  return mismatch;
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
  rejected: { url: string; error: string; reason: string }[];
};

export type AllowedPrefixScope = {
  students: { id: string; adminUserId: string | null }[];
  sessions: { id: string; studentId: string; adminUserId: string }[];
  includeStudentRecordings: boolean;
};

/**
 * Prefixes a delete may touch. Built from in-scope DB rows, never from the
 * URLs themselves. A hostile embedded assetUrl pointing at another family
 * is outside this set.
 */
export function allowedBlobPrefixesForScope(scope: AllowedPrefixScope): string[] {
  const prefixes = new Set<string>();
  for (const session of scope.sessions) {
    prefixes.add(clientWhiteboardSessionPrefix(session.studentId, session.id));
    prefixes.add(checkpointBlobPrefix(session.id));
    if (scope.includeStudentRecordings) {
      prefixes.add(serverWhiteboardSessionPrefix(session.adminUserId, session.studentId));
    } else {
      prefixes.add(
        sessionServerObjectPrefix(session.adminUserId, session.studentId, session.id)
      );
      prefixes.add(sessionAudioPrefix(session.studentId, session.id));
    }
  }
  if (scope.includeStudentRecordings) {
    for (const student of scope.students) {
      prefixes.add(studentAudioPrefix(student.id));
      prefixes.add(clientWhiteboardStudentPrefix(student.id));
      if (student.adminUserId) {
        prefixes.add(serverWhiteboardSessionPrefix(student.adminUserId, student.id));
      }
    }
    for (const session of scope.sessions) {
      prefixes.add(studentAudioPrefix(session.studentId));
      prefixes.add(clientWhiteboardStudentPrefix(session.studentId));
    }
  }
  return [...prefixes];
}

/**
 * Prefixes a DB-owned URL may use. Events and audio keys often have no
 * session id in the path, so a single-session delete still needs the
 * student-wide prefixes for those columns. Embedded asset URLs stay on
 * the session-scoped set above.
 */
export function ownedBlobPrefixesForScope(scope: AllowedPrefixScope): string[] {
  const prefixes = new Set(allowedBlobPrefixesForScope(scope));
  if (!scope.includeStudentRecordings) {
    for (const session of scope.sessions) {
      prefixes.add(serverWhiteboardSessionPrefix(session.adminUserId, session.studentId));
      prefixes.add(studentAudioPrefix(session.studentId));
    }
  }
  return [...prefixes];
}

function pathUnderAllowedPrefix(path: string, allowedPrefixes: readonly string[]): boolean {
  return allowedPrefixes.some((prefix) => path.startsWith(prefix));
}

async function deleteBlobWithTimeout(url: string): Promise<void> {
  await withTimeout(deleteBlob(url), BLOB_DELETE_CALL_TIMEOUT_MS, "blob delete timed out");
}

function rejectPrefix(url: string, surface: BlobDeleteSurface, wbsid: string | undefined): never {
  console.warn(
    `[bua] action=rejected surface=${surface} reason=prefix wbsid=${wbsid ?? "n/a"} urlHash=${blobUrlHash(url)}`
  );
  throw new BlobUrlRejectedError("prefix");
}

/**
 * Delete each URL. A failure is recorded and the loop continues unless
 * `stopOnFailure` is set. A rejected URL is never recorded as deleted and
 * does not count as a retryable failure. The deadline is the only early stop
 * besides `stopOnFailure`.
 */
export async function deleteBlobUrls(
  urls: Iterable<string>,
  opts: {
    allowedPrefixes: readonly string[];
    surface: BlobDeleteSurface;
    deadlineAt?: number;
    onDeleted?: (url: string) => Promise<void> | void;
    deletedLog?: (urlHash: string) => string;
    stopOnFailure?: boolean;
    /** List-derived URLs skip the full path classifier. */
    listDerived?: boolean;
    listed?: Iterable<{ url: string; pathname: string }>;
    wbsid?: string;
    /** DB-owned URLs may sit under these wider prefixes. */
    ownedUrls?: Iterable<string>;
    ownedAllowedPrefixes?: readonly string[];
  }
): Promise<BlobUrlDeleteResult> {
  const deleted: string[] = [];
  const failed: { url: string; error: string }[] = [];
  const rejected: { url: string; error: string; reason: string }[] = [];
  const listedByUrl = new Map<string, string>();
  if (opts.listed) {
    for (const blob of opts.listed) listedByUrl.set(blob.url, blob.pathname);
  }
  const owned = new Set(opts.ownedUrls ?? []);
  const prefixesFor = (url: string, path: string): readonly string[] => {
    if (
      owned.has(url) &&
      opts.ownedAllowedPrefixes &&
      writerKeyHasNoSessionId(path)
    ) {
      return opts.ownedAllowedPrefixes;
    }
    return opts.allowedPrefixes;
  };

  for (const url of urls) {
    if (opts.deadlineAt != null && Date.now() > opts.deadlineAt) {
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
      if (opts.listDerived) {
        const pathname = listedByUrl.get(url) ?? "";
        if (!listedBlobAllowed(url, pathname, prefixesFor(url, pathname))) {
          rejectPrefix(url, opts.surface, opts.wbsid);
        }
      } else {
        const path = assertOurBlobHost(url, opts.surface, opts.wbsid);
        if (!pathUnderAllowedPrefix(path, prefixesFor(url, path))) {
          rejectPrefix(url, opts.surface, opts.wbsid);
        }
      }

      await deleteBlobWithTimeout(url);
      const urlHash = blobUrlHash(url);
      console.log(opts.deletedLog?.(urlHash) ?? `[slc] action=blob_deleted urlHash=${urlHash}`);
      if (opts.onDeleted) await opts.onDeleted(url);
      deleted.push(url);
    } catch (err) {
      if (err instanceof BlobUrlRejectedError) {
        rejected.push({ url, error: err.reason, reason: err.reason });
        continue;
      }
      console.warn(`[slc] action=blob_delete_failed urlHash=${blobUrlHash(url)} ${slcErrorFields(err)}`);
      failed.push({
        url,
        error: isBlobIoTimeout(err) ? DELETE_BLOBS_INCOMPLETE_ERROR : DELETE_BLOBS_FAILED_ERROR,
      });
      if (opts.stopOnFailure) break;
    }
  }

  return { deleted, failed, rejected };
}

export type PurgeInventory = {
  urls: Iterable<string>;
  /** Successful events.json URLs. Deleted only after every other URL succeeded. */
  eventsUrls?: Iterable<string>;
  eventsFetchFailures: number;
  eventsPermanentNotes?: string[];
  prefixes: string[];
  ownedUrls?: Iterable<string>;
};

/**
 * Enumerate, then delete. A retryable blob failure refuses the row delete.
 * A rejected URL is recorded and does not block. Permanent events.json
 * failures continue with the prefix listing.
 */
export async function purgeBlobsBeforeRowDelete(args: {
  inventory: PurgeInventory;
  deadlineAt: number;
  allowedPrefixes: readonly string[];
  ownedAllowedPrefixes?: readonly string[];
  surface: BlobDeleteSurface;
  failedLog: string;
  doneLog: (deleted: number) => string;
}): Promise<
  | { ok: true; deleted: number; rejected: BlobUrlDeleteResult["rejected"] }
  | { ok: false; error: string; rejected: BlobUrlDeleteResult["rejected"] }
> {
  const allUrls = [...args.inventory.urls];
  if (
    ownedUrlHostMismatch(
      allUrls,
      args.inventory.ownedUrls,
      args.surface
    )
  ) {
    console.warn(`${args.failedLog} reason=host_mismatch`);
    return { ok: false, error: DELETE_HOST_MISMATCH_ERROR, rejected: [] };
  }
  const events = new Set(args.inventory.eventsUrls ?? []);
  const rest: string[] = [];
  for (const url of allUrls) {
    if (!events.has(url)) rest.push(url);
  }
  const deleteOpts = {
    allowedPrefixes: args.allowedPrefixes,
    ownedAllowedPrefixes: args.ownedAllowedPrefixes,
    ownedUrls: args.inventory.ownedUrls,
    surface: args.surface,
    deadlineAt: args.deadlineAt,
  };
  const purged = await deleteBlobUrls(rest, deleteOpts);
  const eventsResult =
    purged.failed.length === 0 && Date.now() <= args.deadlineAt
      ? await deleteBlobUrls(events, deleteOpts)
      : { deleted: [] as string[], failed: [] as { url: string; error: string }[], rejected: [] as BlobUrlDeleteResult["rejected"] };
  const failed = [...purged.failed, ...eventsResult.failed];
  const rejected = [...purged.rejected, ...eventsResult.rejected];
  if (failed.length > 0 || Date.now() > args.deadlineAt) {
    console.warn(`${args.failedLog} failed=${failed.length}`);
    return {
      ok: false,
      error: failed.length > 0 ? purgeFailureMessage(failed) : DELETE_BLOBS_INCOMPLETE_ERROR,
      rejected,
    };
  }
  console.log(args.doneLog(purged.deleted.length + eventsResult.deleted.length));
  return { ok: true, deleted: purged.deleted.length + eventsResult.deleted.length, rejected };
}

export const DELETABLE_SESSION_WHERE = {
  OR: [{ endedAt: { not: null } }, { sessionPhase: "PENDING" as const, activatedAt: null }],
};

export function isDeletableSession(session: {
  endedAt: Date | null;
  sessionPhase?: string | null;
  activatedAt?: Date | null;
}): boolean {
  return !isRunningSession(session);
}

/**
 * Tombstone each session's consent snapshot, then delete the note, recording,
 * and session rows.
 *
 * Student delete passes `requireIdle` so a never-started room that became
 * ACTIVE between the re-read and this delete is left in place. Cancel and
 * delete of one session leaves `requireIdle` off: the tutor is deleting that
 * open room on purpose.
 *
 * A shared note is deleteMany, so a second session pointing at the same note
 * does not roll the transaction back with P2025.
 */
export async function deleteWhiteboardSessionRows(
  tx: Prisma.TransactionClient,
  sessions: { id: string; noteId: string | null }[],
  opts?: { requireIdle?: boolean }
): Promise<void> {
  if (sessions.length === 0) return;
  const ids = [...new Set(sessions.map((session) => session.id))].sort();
  for (let i = 0; i < ids.length; i++) {
    await lockWhiteboardSessionRowTx(tx, ids[i]!);
    if (i < ids.length - 1) {
      await holdPoint("row-delete:tx:between_session_locks", ids[i]!);
    }
  }
  await holdPoint("row-delete:tx:after_session_lock", ids[0]!);
  const locked = await tx.whiteboardSession.findMany({
    where: { id: { in: ids } },
    select: { id: true, startedAt: true, endedAt: true, sessionPhase: true, activatedAt: true },
  });
  if (opts?.requireIdle) {
    if (locked.length !== ids.length) {
      throw new StudentDeleteRefused("session_gone", DELETE_SESSION_GONE_ERROR);
    }
    const running = locked.find((session) => !isDeletableSession(session));
    if (running) {
      throw new StudentDeleteRefused("active_session", runningSessionBlockMessage(running.startedAt));
    }
  }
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
      "sessionStartedAt" = w."startedAt",
      "tombstonedAt" = CURRENT_TIMESTAMP
    FROM "WhiteboardSession" AS w
    WHERE s."whiteboardSessionId" = w."id"
      AND w."id" IN (${Prisma.join(ids)})
  `;
  const deleted = await tx.whiteboardSession.deleteMany({
    where: opts?.requireIdle ? { id: { in: ids }, ...DELETABLE_SESSION_WHERE } : { id: { in: ids } },
  });
  if (opts?.requireIdle && deleted.count !== ids.length) {
    const remaining = await tx.whiteboardSession.findMany({
      where: { id: { in: ids } },
      select: { startedAt: true, endedAt: true, sessionPhase: true, activatedAt: true },
    });
    if (remaining.length === 0) {
      throw new StudentDeleteRefused("session_gone", DELETE_SESSION_GONE_ERROR);
    }
    throw new StudentDeleteRefused(
      "active_session",
      runningSessionBlockMessage(remaining[0]!.startedAt)
    );
  }
}

/**
 * Re-list prefixes after the rows commit and delete whatever is still there.
 * A failure here cannot roll the rows back. The log line carries no raw message.
 */
export async function deleteStragglerPrefixes(
  prefixes: string[],
  deadlineAt?: number
): Promise<number> {
  const listed: { url: string; pathname: string }[] = [];
  for (const prefix of prefixes) {
    if (deadlineAt != null && Date.now() > deadlineAt) break;
    const page = await listBlobsByPrefix(prefix, deadlineAt);
    for (const blob of page) listed.push({ url: blob.url, pathname: blob.pathname });
  }
  const result = await deleteBlobUrls(
    listed.map((blob) => blob.url),
    {
      allowedPrefixes: prefixes,
      surface: "delete",
      deadlineAt,
      listDerived: true,
      listed,
    }
  );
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

export function rejectedRecordsFrom(
  rejected: BlobUrlDeleteResult["rejected"],
  surface: BlobDeleteSurface
): RejectedBlobRecord[] {
  return rejected.map((item) => ({
    urlHash: blobUrlHash(item.url),
    reason: item.reason,
    surface,
  }));
}
