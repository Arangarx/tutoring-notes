/**
 * Shared blob delete for session delete, student delete, and erasure.
 *
 * One loop. Callers pass the URLs they enumerated and, for erasure, a
 * per-URL callback that records progress so a crash can resume.
 * `board-purge.ts` keeps its own loop (see docs/BACKLOG.md).
 *
 * Log prefix: slc. Callers that already have an ers line pass `deletedLog`.
 */

import { createHash } from "node:crypto";
import type { Prisma } from "@prisma/client";
import { deleteBlob } from "@/lib/blob";
import { listBlobsByPrefix } from "@/lib/blob-list";

export const DELETE_BLOBS_DEADLINE_MS = 240_000;

export const DELETE_BLOBS_INCOMPLETE_ERROR = "Some data remains. Delete again to finish.";

export const DELETE_BLOBS_FAILED_ERROR =
  "Could not delete every stored file. The records were kept. Delete again to finish.";

function hashBlobUrlForLog(url: string): string {
  return createHash("sha256").update(url).digest("hex").slice(0, 12);
}

/**
 * Playwright seeds these hosts as events URLs. Nothing was uploaded there.
 * Every other URL, including a non-Vercel host, is passed to deleteBlob.
 */
function isUnstoredFixtureUrl(url: string): boolean {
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

/**
 * Delete each URL. Stops on the first failure and on the deadline.
 * `deleteBlob` already treats a missing object as success, so a retry is safe.
 * Any throw — including a host rejection once `deleteBlob` starts throwing
 * one — is a failure. That URL is not recorded as deleted, and the caller
 * keeps the rows.
 */
export async function deleteBlobUrls(
  urls: Iterable<string>,
  opts?: {
    deadlineAt?: number;
    onDeleted?: (url: string) => Promise<void> | void;
    deletedLog?: (urlHash: string) => string;
  }
): Promise<{ deleted: string[]; failed: { url: string; error: string }[] }> {
  const deleted: string[] = [];
  const failed: { url: string; error: string }[] = [];

  for (const url of urls) {
    if (opts?.deadlineAt != null && Date.now() > opts.deadlineAt) {
      failed.push({ url, error: DELETE_BLOBS_INCOMPLETE_ERROR });
      break;
    }
    if (isUnstoredFixtureUrl(url)) {
      console.log(
        `[slc] action=blob_delete_skipped urlHash=${hashBlobUrlForLog(url)} reason=not_a_blob`
      );
      continue;
    }
    try {
      await deleteBlob(url);
      const urlHash = hashBlobUrlForLog(url);
      console.log(opts?.deletedLog?.(urlHash) ?? `[slc] action=blob_deleted urlHash=${urlHash}`);
      if (opts?.onDeleted) await opts.onDeleted(url);
      deleted.push(url);
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      console.warn(`[slc] action=blob_delete_failed urlHash=${hashBlobUrlForLog(url)}`);
      failed.push({ url, error: error.slice(0, 500) });
      break;
    }
  }

  return { deleted, failed };
}

/**
 * Rows a session delete and a student delete both remove before the parent
 * session row. Snapshots are Restrict, so they have to go first.
 */
export async function deleteWhiteboardSessionRows(
  tx: Prisma.TransactionClient,
  session: { id: string; noteId: string | null }
): Promise<void> {
  if (session.noteId) {
    await tx.sessionNote.delete({ where: { id: session.noteId } });
  }
  await tx.sessionRecording.deleteMany({ where: { whiteboardSessionId: session.id } });
  await tx.sessionConsentSnapshot.deleteMany({ where: { whiteboardSessionId: session.id } });
  await tx.whiteboardSession.delete({ where: { id: session.id } });
}

/**
 * Re-list prefixes after the rows commit and delete whatever is still there.
 * A failure here cannot roll the rows back; the caller logs it and the
 * backlog records that a retry can no longer see those objects.
 */
export async function deleteStragglerPrefixes(prefixes: string[]): Promise<number> {
  const urls: string[] = [];
  for (const prefix of prefixes) {
    const listed = await listBlobsByPrefix(prefix);
    for (const blob of listed) urls.push(blob.url);
  }
  const result = await deleteBlobUrls(urls);
  return result.failed.length;
}
