/**
 * E5b — admin list query for erasure jobs (operator UI).
 */

import type { ErasureJobStatus, ErasureScopeKind } from "@prisma/client";
import { db } from "@/lib/db";

const ACTIVE_STATUSES: ErasureJobStatus[] = [
  "requested",
  "blobs_purging",
  "db_scrubbing",
];

export type ErasureJobListRow = {
  id: string;
  scopeKind: ErasureScopeKind;
  scopeId: string;
  /** Resolved display name when job is active; null for terminal jobs. */
  scopeLabel: string | null;
  status: ErasureJobStatus;
  requestedAt: Date;
  purgeEligibleAt: Date;
  completedAt: Date | null;
  canceledAt: Date | null;
  /** Set when the guard refused a blob. Shown on the admin page. Never a raw URL. */
  lastError: string | null;
  /** True when rejectedBlobsJson is a non-empty array. Completed jobs then need review. */
  needsReview: boolean;
  /** Which review copy to show. blob = a stored file was left; events = a session file could not be read. */
  reviewKind: "blob" | "events" | "both" | null;
};

function reviewKindFrom(json: unknown): "blob" | "events" | "both" | null {
  if (!Array.isArray(json) || json.length === 0) return null;
  let blob = false;
  let events = false;
  for (const item of json) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const rec = item as { surface?: unknown; reason?: unknown };
    if (rec.reason === "events_transient_attempts") continue;
    if (rec.surface === "events" || rec.reason === "events_permanent" || rec.reason === "events_transient_capped") {
      events = true;
    } else {
      blob = true;
    }
  }
  if (blob && events) return "both";
  if (events) return "events";
  if (blob) return "blob";
  return null;
}

export async function listErasureJobsForAdmin(): Promise<ErasureJobListRow[]> {
  const jobs = await db.erasureJob.findMany({
    orderBy: { requestedAt: "desc" },
    take: 100,
    select: {
      id: true,
      scopeKind: true,
      scopeId: true,
      status: true,
      requestedAt: true,
      purgeEligibleAt: true,
      completedAt: true,
      canceledAt: true,
      lastError: true,
      rejectedBlobsJson: true,
    },
  });

  const activeLearnerIds = new Set<string>();
  const activeAccountHolderIds = new Set<string>();

  for (const job of jobs) {
    if (!ACTIVE_STATUSES.includes(job.status)) continue;
    if (job.scopeKind === "learner_profile") {
      activeLearnerIds.add(job.scopeId);
    } else {
      activeAccountHolderIds.add(job.scopeId);
    }
  }

  const [learnerProfiles, accountHolders] = await Promise.all([
    activeLearnerIds.size > 0
      ? db.learnerProfile.findMany({
          where: { id: { in: [...activeLearnerIds] } },
          select: { id: true, displayName: true },
        })
      : Promise.resolve([]),
    activeAccountHolderIds.size > 0
      ? db.accountHolder.findMany({
          where: { id: { in: [...activeAccountHolderIds] } },
          select: { id: true, displayName: true },
        })
      : Promise.resolve([]),
  ]);

  const learnerLabelById = new Map(
    learnerProfiles.map((p) => [p.id, p.displayName] as const)
  );
  const accountHolderLabelById = new Map(
    accountHolders.map((a) => [a.id, a.displayName] as const)
  );

  return jobs.map((job) => {
    let scopeLabel: string | null = null;
    if (ACTIVE_STATUSES.includes(job.status)) {
      if (job.scopeKind === "learner_profile") {
        scopeLabel = learnerLabelById.get(job.scopeId) ?? null;
      } else {
        scopeLabel = accountHolderLabelById.get(job.scopeId) ?? null;
      }
    }

    return {
      id: job.id,
      scopeKind: job.scopeKind,
      scopeId: job.scopeId,
      scopeLabel,
      status: job.status,
      requestedAt: job.requestedAt,
      purgeEligibleAt: job.purgeEligibleAt,
      completedAt: job.completedAt,
      canceledAt: job.canceledAt,
      lastError: job.lastError,
      needsReview: reviewKindFrom(job.rejectedBlobsJson) !== null,
      reviewKind: reviewKindFrom(job.rejectedBlobsJson),
    };
  });
}
