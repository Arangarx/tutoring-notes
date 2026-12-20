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
import { EVENTS_FETCH_TIMEOUT_MS, withTimeout } from "@/lib/blob-io-timeouts";
import { BlobUrlRejectedError } from "@/lib/blob-url-guard";
import { blobUrlHash } from "@/lib/blob-url-hash";
import { listBlobsByPrefix } from "@/lib/blob-list";
import {
  checkpointBlobPrefix,
  clientWhiteboardSessionPrefix,
  serverWhiteboardSessionPrefix,
  studentAudioPrefix,
} from "@/lib/blob-url-prefixes";
import { EVENTS_TRANSIENT_ATTEMPT_CAP, isUnstoredFixtureUrl } from "@/lib/erasure/blob-purge";
import { collectReplayAssetUrls } from "@/lib/whiteboard/replay-helpers";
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
  /** Transient events.json fetches (5xx / network). Retry; do not treat as done. */
  eventsFetchFailures: number;
  /** Permanent events.json failures. Prefix listing still ran. Distinct notes for the durable column. */
  eventsPermanentNotes: string[];
  /** Prefixes listed this pass. The post-commit straggler pass reuses them. */
  prefixes: string[];
  /** events.json URLs withheld after a transient fetch. Added to the delete list when the cap is hit. */
  eventsWithheldUrls: string[];
  /**
   * URLs taken from DB columns for the in-scope sessions. Real events and
   * audio keys sit under the student prefix with no session id, so these
   * may use the student-wide prefixes. Embedded asset URLs are not owned.
   */
  ownedUrls: Set<string>;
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
  /** Absolute time after which listing and events fetches stop. */
  deadlineAt?: number;
};

function addUrl(urls: Set<string>, url: string | null | undefined): void {
  if (url && url.trim().length > 0) {
    urls.add(url);
  }
}

function addOwnedUrl(urls: Set<string>, ownedUrls: Set<string>, url: string | null | undefined): void {
  addUrl(urls, url);
  addUrl(ownedUrls, url);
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

type EventsFetchClass = "ok" | "missing" | "permanent" | "transient";

async function collectEmbeddedAssetUrls(
  eventsBlobUrl: string,
  sessionId: string
): Promise<{ assetUrls: string[]; kind: EventsFetchClass; note?: string }> {
  try {
    const { buffer } = await withTimeout(
      fetchPrivateBlobBytes(eventsBlobUrl),
      EVENTS_FETCH_TIMEOUT_MS,
      "blob fetch timed out"
    );
    const parsed = JSON.parse(buffer.toString("utf8")) as WBEventLog;
    return { assetUrls: collectReplayAssetUrls(parsed), kind: "ok" };
  } catch (err) {
    // A hung fetch that hit withTimeout must stop the tutor delete so the
    // rows stay. Retrying a hang five times would burn the page budget.
    if (err instanceof Error && err.message === "blob fetch timed out") {
      throw err;
    }
    // A missing object has no embedded assets left to find. A 404 must not
    // block delete: the events blob the session row points at is often already gone.
    if (isMissingEventsBlob(err)) {
      return { assetUrls: [], kind: "missing" };
    }
    const kind = classifyEventsFetchFailure(err);
    console.warn(
      `[ers] action=blob_inventory_events_fetch_failed sessionId=${sessionId} urlHash=${blobUrlHash(eventsBlobUrl)} class=${kind} errName=${err instanceof Error ? err.name : "unknown"}`
    );
    return {
      assetUrls: [],
      kind,
      note: `events_${kind} session=${sessionId} urlHash=${blobUrlHash(eventsBlobUrl)}`,
    };
  }
}

function isMissingEventsBlob(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : "";
  return msg === "Harness blob not found" || msg.startsWith("HTTP 404");
}

/** Permanent: JSON parse, 4xx other than 401/403/404, guard reject. Transient: 401/403 (bad token), 5xx / network. */
export function classifyEventsFetchFailure(err: unknown): "permanent" | "transient" {
  if (err instanceof BlobUrlRejectedError) return "permanent";
  if (err instanceof SyntaxError) return "permanent";
  const msg = err instanceof Error ? err.message : "";
  const http = /^HTTP (\d{3})\b/.exec(msg);
  if (http) {
    const status = Number(http[1]);
    if (status === 401 || status === 403) return "transient";
    if (status >= 400 && status < 500) return "permanent";
    return "transient";
  }
  return "transient";
}

/**
 * Blob URLs for a known set of students and sessions. Erasure, session
 * delete, and student delete all call this. Re-callable; no cache.
 */
export async function enumerateBlobsForIds(args: BlobIdScope): Promise<BlobInventoryResult> {
  const urls = new Set<string>();
  const ownedUrls = new Set<string>();
  const prefixes: string[] = [];
  const listedPrefixes = new Set<string>();
  let eventsFetchFailures = 0;
  const eventsPermanentNotes: string[] = [];
  const eventsWithheldUrls: string[] = [];
  const studentIds = args.students.map((student) => student.id);

  function pastDeadline(): boolean {
    return args.deadlineAt != null && Date.now() > args.deadlineAt;
  }

  async function listPrefix(prefix: string): Promise<void> {
    if (listedPrefixes.has(prefix) || pastDeadline()) return;
    listedPrefixes.add(prefix);
    prefixes.push(prefix);
    for (const blob of await listBlobsByPrefix(prefix, args.deadlineAt)) {
      if (pastDeadline()) return;
      addUrl(urls, blob.url);
    }
  }

  if (args.includeStudentRecordings && studentIds.length > 0) {
    const recordings = await db.sessionRecording.findMany({
      where: { studentId: { in: studentIds } },
      select: { blobUrl: true },
    });
    for (const rec of recordings) addOwnedUrl(urls, ownedUrls, rec.blobUrl);
  } else if (!args.includeStudentRecordings && args.sessionIds.length > 0) {
    const recordings = await db.sessionRecording.findMany({
      where: { whiteboardSessionId: { in: args.sessionIds } },
      select: { blobUrl: true },
    });
    for (const rec of recordings) addOwnedUrl(urls, ownedUrls, rec.blobUrl);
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
    for (const chunk of chunks) addOwnedUrl(urls, ownedUrls, chunk.chunkBlobUrl);

    for (const session of sessions) {
      addOwnedUrl(urls, ownedUrls, session.snapshotBlobUrl);
      addOwnedUrl(urls, ownedUrls, session.concatBlobUrl);

      if (session.eventsBlobUrl && !isUnstoredFixtureUrl(session.eventsBlobUrl)) {
        if (pastDeadline()) {
          eventsFetchFailures += 1;
          eventsWithheldUrls.push(session.eventsBlobUrl);
        } else {
          const collected = await collectEmbeddedAssetUrls(session.eventsBlobUrl, session.id);
          if (collected.kind === "transient") {
            // Withhold events.json so a retry can still read it and find assets.
            eventsFetchFailures += 1;
            eventsWithheldUrls.push(session.eventsBlobUrl);
          } else if (collected.kind === "permanent") {
            if (collected.note) eventsPermanentNotes.push(collected.note);
            eventsUrlsLast.push(session.eventsBlobUrl);
            addOwnedUrl(urls, ownedUrls, session.eventsBlobUrl);
          } else {
            for (const assetUrl of collected.assetUrls) urls.add(assetUrl);
            if (collected.kind === "ok") {
              eventsUrlsLast.push(session.eventsBlobUrl);
              addOwnedUrl(urls, ownedUrls, session.eventsBlobUrl);
            } else if (collected.kind === "missing") {
              addOwnedUrl(urls, ownedUrls, session.eventsBlobUrl);
            }
          }
        }
      }

      await listPrefix(clientWhiteboardSessionPrefix(session.studentId, session.id));
      await listPrefix(checkpointBlobPrefix(session.id));
    }
    for (const eventsUrl of eventsUrlsLast) addUrl(urls, eventsUrl);
  }

  if (args.includeStudentRecordings) {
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
      await listPrefix(serverWhiteboardSessionPrefix(pair.adminUserId, pair.studentId));
    }
    // Production audio and transcript chunks. Listed only for a whole-student delete.
    for (const studentId of studentIds) {
      await listPrefix(studentAudioPrefix(studentId));
    }
  }

  return {
    urls,
    eventsUrls: eventsUrlsLast,
    eventsFetchFailures,
    eventsPermanentNotes,
    prefixes,
    eventsWithheldUrls,
    ownedUrls,
  };
}

/**
 * Tutor delete is one request, so a transient events.json failure is retried
 * here. After EVENTS_TRANSIENT_ATTEMPT_CAP tries it is treated as permanent
 * and the prefix listing still runs. Erasure uses job attempts instead.
 */
export async function enumerateBlobsForIdsRetryingEvents(
  args: BlobIdScope
): Promise<BlobInventoryResult> {
  let last = await enumerateBlobsForIds(args);
  for (
    let attempt = 1;
    last.eventsFetchFailures > 0 && attempt < EVENTS_TRANSIENT_ATTEMPT_CAP;
    attempt += 1
  ) {
    last = await enumerateBlobsForIds(args);
  }
  if (last.eventsFetchFailures > 0) {
    const urls = new Set(last.urls);
    const ownedUrls = new Set(last.ownedUrls);
    const eventsUrls = [...last.eventsUrls];
    for (const eventsUrl of last.eventsWithheldUrls) {
      urls.add(eventsUrl);
      ownedUrls.add(eventsUrl);
      eventsUrls.push(eventsUrl);
    }
    return {
      ...last,
      urls,
      ownedUrls,
      eventsUrls,
      eventsFetchFailures: 0,
      eventsWithheldUrls: [],
      eventsPermanentNotes: [
        ...last.eventsPermanentNotes,
        `events_transient_capped attempts=${EVENTS_TRANSIENT_ATTEMPT_CAP}`,
      ],
    };
  }
  return last;
}

/**
 * Enumerates every blob URL that must be purged for the given erasure scope.
 * Re-callable (H-2); returns current DB + blob-store state on each invocation.
 */
export async function enumerateLearnerFamilyBlobs(
  scope: ErasureScope,
  deadlineAt?: number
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
    deadlineAt,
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
