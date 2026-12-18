/**
 * Erasure blob inventory enumerator (E3).
 *
 * Read-only: discovers every Vercel Blob URL in scope for learner/family erasure.
 * Purge (`deleteBlob`) is E4; this module never deletes blobs.
 *
 * H-2 (re-enumeration): safe to call multiple times — no caching. E4 must run a
 * post-quiescence re-enumeration pass before marking blob purge complete so
 * in-flight uploads after the first inventory are not orphaned.
 *
 * H-3 / M-5 (scale): per-session events.json fetch is acceptable at pilot scale.
 * If a family exceeds ~100 sessions, the per-session loop risks the Vercel 30s
 * budget; E4 should checkpoint enumeration progress per session in
 * `blobInventoryJson` (resumability is E4's job — no WhiteboardAsset /
 * ErasureJobBlob tables in E3).
 *
 * Log prefix: ers (opaque ids only — never email, name, transcript, or PII paths).
 */

import type { ErasureScopeKind } from "@prisma/client";
import { db } from "@/lib/db";
import { fetchPrivateBlobBytes } from "@/lib/blob";
import { blobUrlHash } from "@/lib/blob-url-hash";
import { listBlobsByPrefix } from "@/lib/blob-list";
import { isUnstoredFixtureUrl } from "@/lib/erasure/blob-purge";
import { collectReplayAssetUrls } from "@/lib/whiteboard/replay-helpers";
import {
  boardPurgeCheckpointPrefix,
  boardPurgeSessionPrefix,
} from "@/lib/whiteboard/board-purge-prefixes";
import type { WBEventLog } from "@/lib/whiteboard/event-log";

export type ErasureScope = {
  kind: ErasureScopeKind;
  id: string;
};

export type ResolvedErasureScope = {
  studentIds: string[];
  sessionIds: string[];
};

export type BlobInventoryResult = {
  urls: Set<string>;
  /**
   * events.json URLs that were read successfully. They are also in `urls`,
   * last. A delete must remove every other URL before these, so a failed
   * delete can retry and still open the log.
   */
  eventsUrls: string[];
  /** events.json fetches that failed (404, parse error, etc.) — imperfect inventory */
  eventsFetchFailures: number;
  /** Prefixes listed this pass. The post-commit straggler pass reuses them. */
  prefixes: string[];
};

export type BlobIdScope = {
  students: { id: string; adminUserId: string | null }[];
  sessionIds: string[];
  /**
   * True for student delete and erasure: recordings are every file owned by
   * those students, `sessions/<studentId>/` is listed (audio and chunks), and
   * the tutor/student prefix is listed. False for one session: recordings are
   * that session's rows only. A superseded events or concat object under
   * `whiteboard-sessions/<adminUserId>/<studentId>/` with no session id in the
   * path cannot be attributed to one session, so a single-session delete
   * leaves it. See docs/BACKLOG.md.
   */
  includeStudentRecordings: boolean;
};

function addUrl(urls: Set<string>, url: string | null | undefined): void {
  if (url && url.trim().length > 0) {
    urls.add(url);
  }
}

/**
 * Resolves in-scope Student and WhiteboardSession ids for an erasure scope.
 *
 * - `learner_profile`: all Student rows linked to the profile (multi-tutor) + their sessions.
 * - `account_holder`: all LearnerProfile children → their Students → their sessions.
 */
export async function resolveErasureScopeStudents(
  scope: ErasureScope
): Promise<ResolvedErasureScope> {
  let studentIds: string[];

  if (scope.kind === "learner_profile") {
    const students = await db.student.findMany({
      where: { learnerProfileId: scope.id },
      select: { id: true },
    });
    studentIds = students.map((s) => s.id);
  } else {
    const profiles = await db.learnerProfile.findMany({
      where: { accountHolderId: scope.id },
      select: { id: true },
    });
    const profileIds = profiles.map((p) => p.id);
    if (profileIds.length === 0) {
      studentIds = [];
    } else {
      const students = await db.student.findMany({
        where: { learnerProfileId: { in: profileIds } },
        select: { id: true },
      });
      studentIds = students.map((s) => s.id);
    }
  }

  if (studentIds.length === 0) {
    return { studentIds: [], sessionIds: [] };
  }

  const sessions = await db.whiteboardSession.findMany({
    where: { studentId: { in: studentIds } },
    select: { id: true },
  });

  return {
    studentIds,
    sessionIds: sessions.map((s) => s.id),
  };
}

async function collectEmbeddedAssetUrls(
  eventsBlobUrl: string,
  sessionId: string
): Promise<{ assetUrls: string[]; failed: boolean }> {
  try {
    const { buffer } = await fetchPrivateBlobBytes(eventsBlobUrl);
    const parsed = JSON.parse(buffer.toString("utf8")) as WBEventLog;
    return { assetUrls: collectReplayAssetUrls(parsed), failed: false };
  } catch (err) {
    // A missing object has no embedded assets left to find. Anything else
    // (a 500, a network error, a parse error) is fail-closed so a retry can
    // still open the file. A 404 must not block delete: the events blob the
    // session row points at is often already gone.
    if (isMissingEventsBlob(err)) {
      return { assetUrls: [], failed: false };
    }
    console.warn(
      `[ers] action=blob_inventory_events_fetch_failed sessionId=${sessionId} urlHash=${blobUrlHash(eventsBlobUrl)} errName=${err instanceof Error ? err.name : "unknown"}`
    );
    return { assetUrls: [], failed: true };
  }
}

function isMissingEventsBlob(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : "";
  return msg === "Harness blob not found" || msg.startsWith("HTTP 404");
}

/**
 * Blob URLs for a known set of students and sessions. Erasure, session
 * delete, and student delete all call this. Re-callable; no cache.
 */
export async function enumerateBlobsForIds(args: BlobIdScope): Promise<BlobInventoryResult> {
  const urls = new Set<string>();
  const prefixes: string[] = [];
  const listedPrefixes = new Set<string>();
  let eventsFetchFailures = 0;
  const studentIds = args.students.map((student) => student.id);

  async function listPrefix(prefix: string): Promise<void> {
    if (listedPrefixes.has(prefix)) return;
    listedPrefixes.add(prefix);
    prefixes.push(prefix);
    for (const blob of await listBlobsByPrefix(prefix)) addUrl(urls, blob.url);
  }

  if (args.includeStudentRecordings && studentIds.length > 0) {
    const recordings = await db.sessionRecording.findMany({
      where: { studentId: { in: studentIds } },
      select: { blobUrl: true },
    });
    for (const rec of recordings) addUrl(urls, rec.blobUrl);
  } else if (!args.includeStudentRecordings && args.sessionIds.length > 0) {
    const recordings = await db.sessionRecording.findMany({
      where: { whiteboardSessionId: { in: args.sessionIds } },
      select: { blobUrl: true },
    });
    for (const rec of recordings) addUrl(urls, rec.blobUrl);
  }

  const sessions =
    args.sessionIds.length === 0
      ? []
      : await db.whiteboardSession.findMany({
          where: { id: { in: args.sessionIds } },
          select: {
            id: true,
            studentId: true,
            adminUserId: true,
            eventsBlobUrl: true,
            snapshotBlobUrl: true,
            concatBlobUrl: true,
          },
        });

  const eventsUrlsLast: string[] = [];
  if (sessions.length > 0) {

    const chunks = await db.transcriptChunk.findMany({
      where: { sessionId: { in: args.sessionIds } },
      select: { chunkBlobUrl: true },
    });
    for (const chunk of chunks) addUrl(urls, chunk.chunkBlobUrl);

    for (const session of sessions) {
      addUrl(urls, session.snapshotBlobUrl);
      addUrl(urls, session.concatBlobUrl);

      if (session.eventsBlobUrl && !isUnstoredFixtureUrl(session.eventsBlobUrl)) {
        const { assetUrls, failed } = await collectEmbeddedAssetUrls(
          session.eventsBlobUrl,
          session.id
        );
        if (failed) {
          // Withhold events.json so a retry can still read it and find assets.
          eventsFetchFailures += 1;
        } else {
          for (const assetUrl of assetUrls) urls.add(assetUrl);
          eventsUrlsLast.push(session.eventsBlobUrl);
        }
      }

      await listPrefix(boardPurgeSessionPrefix(session.studentId, session.id));
      await listPrefix(boardPurgeCheckpointPrefix(session.id));
    }
    for (const eventsUrl of eventsUrlsLast) addUrl(urls, eventsUrl);
  }

  if (args.includeStudentRecordings) {
    // Server events and concat live at whiteboard-sessions/<adminUserId>/<studentId>/.
    // The string stays here, once. blob-url-prefixes.ts is the layout module on
    // the unmerged guard branch; this call does not add a second exported helper.
    const tutorStudentIds: { adminUserId: string; studentId: string }[] = [];
    for (const student of args.students) {
      if (student.adminUserId) {
        tutorStudentIds.push({ adminUserId: student.adminUserId, studentId: student.id });
      }
    }
    for (const session of sessions) {
      tutorStudentIds.push({ adminUserId: session.adminUserId, studentId: session.studentId });
    }
    for (const pair of tutorStudentIds) {
      await listPrefix(`whiteboard-sessions/${pair.adminUserId}/${pair.studentId}/`);
    }
    // Production audio and transcript chunks: sessions/<studentId>/<file>
    // (src/lib/recording/upload.ts). Listed only for a whole-student delete.
    for (const studentId of studentIds) {
      await listPrefix(`sessions/${studentId}/`);
    }
  }

  return { urls, eventsUrls: eventsUrlsLast, eventsFetchFailures, prefixes };
}

/**
 * Enumerates every blob URL that must be purged for the given erasure scope.
 * Re-callable (H-2); returns current DB + blob-store state on each invocation.
 */
export async function enumerateLearnerFamilyBlobs(
  scope: ErasureScope
): Promise<BlobInventoryResult> {
  const { studentIds, sessionIds } = await resolveErasureScopeStudents(scope);
  const students =
    studentIds.length === 0
      ? []
      : await db.student.findMany({
          where: { id: { in: studentIds } },
          select: { id: true, adminUserId: true },
        });

  const result = await enumerateBlobsForIds({
    students,
    sessionIds,
    includeStudentRecordings: true,
  });

  console.log(
    `[ers] action=blob_inventory scopeKind=${scope.kind} scopeId=${scope.id} students=${studentIds.length} sessions=${sessionIds.length} urls=${result.urls.size} fetch_failures=${result.eventsFetchFailures}`
  );

  return result;
}

/**
 * WS-B: `WhiteboardEventBatch` rows are DB-only (no blob URLs in inventory).
 * Called from `process-erasure-job` `scrubDbContent` during db_scrubbing.
 */
export async function deleteWhiteboardEventBatchesForSessions(
  sessionIds: string[]
): Promise<number> {
  if (sessionIds.length === 0) return 0;
  const result = await db.whiteboardEventBatch.deleteMany({
    where: { whiteboardSessionId: { in: sessionIds } },
  });
  console.log(
    `[ers] action=delete_event_batches sessions=${sessionIds.length} rows=${result.count}`
  );
  return result.count;
}
