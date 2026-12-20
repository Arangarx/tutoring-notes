/**
 * Shared tutor-delete purge: enumerate, allowed prefixes, delete blobs.
 * Student delete and session delete both call this, then run their own
 * row transaction and straggler pass.
 */

import { enumerateBlobsForIdsRetryingEvents, type BlobIdScope } from "@/lib/erasure/blob-inventory";
import {
  allowedBlobPrefixesForScope,
  ownedBlobPrefixesForScope,
  DELETE_BLOBS_DEADLINE_MS,
  DELETE_BLOBS_INCOMPLETE_ERROR,
  DELETE_BLOBS_MARGIN_MS,
  isBlobIoTimeout,
  purgeBlobsBeforeRowDelete,
  runStragglerPass,
  STUDENT_DELETE_MAX_DURATION_MS,
  type AllowedPrefixScope,
  type BlobDeleteSurface,
} from "@/lib/erasure/blob-purge";
import { holdPoint } from "@/lib/test-seams";

export async function purgeTutorDeleteBlobs(args: {
  started: number;
  inventory: BlobIdScope;
  prefixScope: AllowedPrefixScope;
  failedLog: string;
  doneLog: (deleted: number) => string;
  rejectedLog: string;
  eventsPermanentLog: (count: number) => string;
}): Promise<
  | {
      ok: true;
      prefixes: string[];
      deadlineAt: number;
    }
  | { ok: false; error: string }
> {
  const deadlineAt = args.started + DELETE_BLOBS_DEADLINE_MS;
  let inventory;
  try {
    inventory = await enumerateBlobsForIdsRetryingEvents({
      ...args.inventory,
      deadlineAt,
    });
  } catch (err) {
    if (isBlobIoTimeout(err) || Date.now() > deadlineAt) {
      console.warn(`${args.failedLog} failed=1`);
      return { ok: false, error: DELETE_BLOBS_INCOMPLETE_ERROR };
    }
    throw err;
  }
  const allowedPrefixes = allowedBlobPrefixesForScope(args.prefixScope);
  const ownedAllowedPrefixes = ownedBlobPrefixesForScope(args.prefixScope);
  const purged = await purgeBlobsBeforeRowDelete({
    inventory,
    deadlineAt,
    allowedPrefixes,
    ownedAllowedPrefixes,
    surface: "delete" satisfies BlobDeleteSurface,
    failedLog: args.failedLog,
    doneLog: args.doneLog,
  });
  if (!purged.ok) return purged;
  if (purged.rejected.length > 0) {
    console.warn(`${args.rejectedLog} count=${purged.rejected.length}`);
  }
  if (inventory.eventsPermanentNotes.length > 0) {
    console.warn(args.eventsPermanentLog(inventory.eventsPermanentNotes.length));
  }
  return { ok: true, prefixes: inventory.prefixes, deadlineAt };
}

/** After blobs are gone: hold, row transaction, then the post-commit straggler pass. */
export async function finishTutorDeleteAfterPurge(args: {
  holdId: string;
  prefixes: string[];
  started: number;
  stragglerLog: string;
  runTransaction: () => Promise<void>;
}): Promise<void> {
  await holdPoint("row-delete:before-tx", args.holdId);
  await args.runTransaction();
  await runStragglerPass(
    args.prefixes,
    args.stragglerLog,
    args.started + STUDENT_DELETE_MAX_DURATION_MS - DELETE_BLOBS_MARGIN_MS
  );
}
