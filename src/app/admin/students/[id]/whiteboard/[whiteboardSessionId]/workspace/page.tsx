import type { Metadata } from "next";
import { notFound, redirect } from "next/navigation";
import { db, withDbRetry } from "@/lib/db";
import { env } from "@/lib/env";
import { assertOwnsWhiteboardSession } from "@/lib/whiteboard-scope";
import { requireStudentScope } from "@/lib/student-scope";
import { assembleInitialPersistedState } from "@/lib/whiteboard/assemble-persisted-state";
import { WhiteboardSessionShell } from "./WhiteboardSessionShell";
import { tutorControlState } from "@/lib/scheduling/session-entry";
import { loadSessionEntryState } from "@/lib/scheduling/session-entry-loader";
import { readServerLiveKey } from "@/lib/whiteboard/live-key";
import { ServerLiveKeySeeder } from "@/components/whiteboard/ServerLiveKeySeeder";
import { LiveIceServersProvider } from "@/components/av/LiveIceServersProvider";
import { getTurnIceServers } from "@/lib/av/turn-ice-servers";
import {
  NO_SNAPSHOT_CONSENT_INPUT,
  type SessionConsentInput,
} from "@/lib/recording/session-capabilities";

/**
 * Tutor-side live whiteboard workspace.
 *
 * Trust posture (re-read before changing):
 *   - `assertOwnsWhiteboardSession` re-checks the logged-in tutor
 *     owns this session. Multi-tenant gate.
 *   - Ended sessions render the in-frame notes-hero review surface
 *     (SessionReviewMode) so End Session + any RSC refresh converge.
 *   - We bounce env-only logins to the admin home with an explanation
 *     because the schema requires an FK to AdminUser.
 *
 * The encryption key for the live-sync E2E layer NEVER touches the
 * server. The client component generates it on first mount and parks
 * it in `window.location.hash` (`#k=...`) so refresh keeps the same
 * key. The "Copy student link" button reuses that key for the
 * student URL.
 */

export const dynamic = "force-dynamic";

/**
 * 300s maxDuration — required so that `after()` callbacks registered by server
 * actions called from this workspace (enqueueChunkTranscriptionAction,
 * triggerNotesGenerationAction, kickSessionChunksAction) have enough headroom to
 * complete transcription + notes generation on Vercel Preview without a cron sweep.
 * See PLATFORM-ASSUMPTIONS.md §1.8 (after() dependency).
 */
export const maxDuration = 300;

export async function generateMetadata(): Promise<Metadata> {
  return {
    title: "Whiteboard session",
    robots: { index: false, follow: false },
  };
}

type RouteParams = { id: string; whiteboardSessionId: string };
type SearchParams = Record<string, string | string[] | undefined>;

export default async function WhiteboardWorkspacePage({
  params,
  searchParams,
}: {
  params: Promise<RouteParams>;
  searchParams?: Promise<SearchParams>;
}) {
  const { id: studentId, whiteboardSessionId } = await params;
  const sp = searchParams ? await searchParams : {};
  const rawIntent = typeof sp.intent === "string" ? sp.intent : undefined;
  const initialIntent = rawIntent === "endreview" ? ("endreview" as const) : undefined;
  const rawSurface = typeof sp.surface === "string" ? sp.surface : undefined;
  const initialReviewSurface =
    rawSurface === "replay" ? ("replay" as const) : undefined;

  const scope = await requireStudentScope();
  if (scope.kind !== "admin") {
    redirect(
      `/admin?notice=${encodeURIComponent(
        "Whiteboard sessions require a registered admin account."
      )}`
    );
  }

  const session = await assertOwnsWhiteboardSession(whiteboardSessionId);

  if (session.studentId !== studentId) {
    notFound();
  }

  const detail = await withDbRetry(
    () =>
      db.whiteboardSession.findUnique({
        where: { id: whiteboardSessionId },
        select: {
          id: true,
          startedAt: true,
          endedAt: true,
          durationSeconds: true,
          snapshotBlobUrl: true,
          bothConnectedAt: true,
          activeMs: true,
          lastActiveAt: true,
          eventsBlobUrl: true,
          sessionPhase: true,
          sessionMode: true,
          activatedAt: true,
          liveKeyEnc: true,
          student: {
            select: {
              id: true,
              name: true,
              learnerProfileId: true,
              adminUserId: true,
              organizationId: true,
              learnerProfile: { select: { isSelfLearner: true } },
            },
          },
          adminUser: {
            select: { displayName: true, email: true },
          },
          notesForbidden: true,
          consentSnapshot: {
            select: {
              allowAudioRecording: true,
              allowWhiteboardRecording: true,
              allowNoteSending: true,
              allowLiveSession: true,
              consentRecordId: true,
            },
          },
        },
      }),
    { label: "WhiteboardWorkspacePage.detail" }
  );
  if (!detail) notFound();

  const syncEnabled = Boolean(env.WHITEBOARD_SYNC_URL);

  // Page-load consent for the workspace's capabilities (the waiting room supplies the mode; Start's refrozen
  // answer replaces this once Start returns). No snapshot keeps the legacy no-audio rule.
  const snapshot = detail.consentSnapshot;
  const initialConsentInput: SessionConsentInput = snapshot
    ? {
        hasConsentSnapshot: true,
        toggles: {
          audio: snapshot.allowAudioRecording,
          whiteboard: snapshot.allowWhiteboardRecording,
          notes: snapshot.allowNoteSending,
        },
        notesForbidden: detail.notesForbidden,
      }
    : NO_SNAPSHOT_CONSENT_INPUT;

  // Waiting room: the one entry rule over the LIVE record while PENDING (the frozen snapshot is not the
  // authority until Start). When it blocks BOTH modes (no consent record, unclaimed learner), the Start control
  // is disabled with the reason, before any click (consent wave C3a, decision 6). When it blocks only ONLINE,
  // the waiting room hides Online, shows the reason and offers "Start in person" (C5, E2).
  const pendingControl =
    detail.sessionPhase === "PENDING" && !detail.endedAt
      ? tutorControlState(
          await loadSessionEntryState({
            studentId: detail.student.id,
            adminUserId: session.adminUserId,
            student: detail.student,
          })
        )
      : null;
  const startBlockedReason = pendingControl?.disabledReason ?? null;
  const onlineBlockedReason = pendingControl?.onlineOnlyReason ?? null;

  const initialPersistedState =
    // Live board restore is ACTIVE-only. isRunningSession also treats a
    // PENDING row with activatedAt as running, which this page must not.
    detail.sessionPhase === "ACTIVE" && !detail.endedAt
      ? await assembleInitialPersistedState(
          detail.id,
          detail.startedAt.toISOString()
        )
      : null;

  const liveKey = detail.endedAt
    ? null
    : readServerLiveKey(detail.id, detail.liveKeyEnc);
  const turnIceServers =
    detail.endedAt || !syncEnabled
      ? null
      : await getTurnIceServers(`wbsid=${detail.id} role=tutor`, session.adminUserId, undefined, {
          sessionId: detail.id,
          role: "tutor",
          phase: detail.sessionPhase === "ACTIVE" ? "ACTIVE" : "PENDING",
        });

  return (
    <LiveIceServersProvider iceServers={turnIceServers}>
    <ServerLiveKeySeeder sessionId={detail.id} liveKey={liveKey} role="tutor">
    <WhiteboardSessionShell
      role="tutor"
      whiteboardSessionId={detail.id}
      studentId={detail.student.id}
      studentName={detail.student.name}
      tutorName={
        detail.adminUser.displayName?.trim() ||
        detail.adminUser.email.split("@")[0] ||
        undefined
      }
      adminUserId={session.adminUserId}
      startedAtIso={detail.startedAt.toISOString()}
      bothConnectedAtIso={detail.bothConnectedAt?.toISOString() ?? null}
      initialActiveMs={detail.activeMs}
      initialLastActiveAtIso={detail.lastActiveAt?.toISOString() ?? null}
      syncUrl={syncEnabled ? env.WHITEBOARD_SYNC_URL! : null}
      initialUserWantsRecording={true} // PRESARAH-1: always-on recording intent
      initialSessionPhase={detail.sessionPhase}
      sessionMode={detail.sessionMode}
      activatedAt={detail.activatedAt?.toISOString() ?? null}
      syncEnabled={syncEnabled}
      initialMode={detail.endedAt ? "review" : "live"}
      initialConsentInput={initialConsentInput}
      onlineBlockedReason={onlineBlockedReason}
      startBlockedReason={startBlockedReason}
      studentLearnerProfileId={detail.student.learnerProfileId}
      initialIntent={initialIntent}
      initialReviewSurface={initialReviewSurface}
      initialPersistedState={initialPersistedState}
    />
    </ServerLiveKeySeeder>
    </LiveIceServersProvider>
  );
}
