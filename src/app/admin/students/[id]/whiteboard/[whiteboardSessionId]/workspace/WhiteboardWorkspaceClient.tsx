"use client";

/**
 * Tutor-side live whiteboard orchestrator.
 *
 * Composes (in dependency order):
 *
 *   1. URL-fragment encryption key — the browser carries it in
 *      `window.location.hash`. Sessions created after the server-held
 *      key release also store that key encrypted at rest and seed it
 *      into the hash for an authorized participant. Older sessions
 *      keep the key only in the hash. Same model the student page uses.
 *
 *   2. Live-sync client — `createWhiteboardSyncClient` against
 *      `WHITEBOARD_SYNC_URL`. Disabled gracefully if the env var is
 *      unset (recording still works in tutor-solo mode).
 *
 *   3. `useWhiteboardRecorder` — produces the canonical event log,
 *      checkpoints to IndexedDB, surfaces resume prompts.
 *
 *   4. Lazy-loaded Excalidraw — `next/dynamic` with `ssr: false`
 *      so the >1MB Excalidraw bundle never lands on initial HTML.
 *
 *   5. End-session flow — flush final events.json, upload to Blob,
 *      call `endWhiteboardSession` (sets endedAt + revokes tokens),
 *      then redirect to the read-only review surface.
 *
 * What's intentionally NOT here yet:
 *
 *   - PDF/image upload toolbar (separate todo `phase1-pdf-upload`).
 *   - Math equation popover (`phase1-math-equations`).
 *   - JSXGraph embed (`phase1-graphing`).
 *   - Audio capture — one shared `useAudioRecorder` feeds
 *     `WhiteboardWorkspaceAudioBridge`, which renders `RecordingControlPanel`
 *     (same mic UI as the recorder tab) and registers Blob segments with this
 *     session alongside the toolbar Start/Pause presence gate.
 *
 * Failure-mode contract: this component NEVER lets a hook callback
 * throw into the React tree. Every async boundary maps errors to
 * banner state.
 */

import { copyTextToClipboard } from "@/lib/copy-text-to-clipboard";
import { formatDurationMs as formatDuration } from "@/lib/time/format-duration-ms";
import { setCaptureDeferActive } from "@/lib/deploy/capture-defer-registry";
import { entryRefusalMessage, type EntryBlockReason } from "@/lib/scheduling/session-entry";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useHydrated } from "@/hooks/useHydrated";
import { createPortal } from "react-dom";
import { useWindowScrollToTopOnMount } from "@/hooks/useWindowScrollToTopOnMount";
import { useTheme } from "@/components/ThemeProvider";
import { useSyncTombstonedElementIds } from "@/hooks/useSyncTombstonedElementIds";
import { useRouter, useParams } from "next/navigation";
import {
  createWhiteboardSyncClient,
  type WhiteboardSyncClient,
  type WhiteboardWireFollow,
} from "@/lib/whiteboard/sync-client";
import {
  clearEncryptionKeyForSession,
  useEncryptionKeyInHash,
} from "@/lib/whiteboard/encryption-key";
import { JOIN_HASH_STORAGE_PREFIX } from "@/app/join/[sessionId]/JoinAuthGate";
import {
  ACTIVE_PING_STALE_MS,
  computeDisplayActiveMs,
} from "@/lib/whiteboard/active-time";
import {
  derivePresentation,
  evaluateLifecycle,
  type StreamHealth,
} from "@/lib/recording/lifecycle-machine";
import {
  NO_SNAPSHOT_CONSENT_INPUT,
  TUTOR_MIC_STREAM_ID,
  deriveSessionCapabilities,
  deriveWbCaptureActive,
  resolveRemoteRecordingGainLinear,
  shouldAttachRemoteStreamToRecordingMixdown,
  studentMicStreamId,
  type CapabilitySessionMode,
  type MicAcquire,
  type SessionCapabilities,
  type SessionConsentInput,
} from "@/lib/recording/session-capabilities";
import { micRequestBlockedReason } from "@/lib/recording/mic-acquire-gate";
import { recordingOffBannerLines } from "@/lib/consent-toggle-copy";
import {
  createSessionMsClock,
  type SessionMsClock,
} from "@/lib/recording/session-clock";
import { useAudioFlowConfirmation } from "@/hooks/useAudioFlowConfirmation";
import { useCollaboratorLiveCursors } from "@/hooks/useCollaboratorLiveCursors";
import { useActiveEmbeddableRebind } from "@/lib/whiteboard/active-embeddable-rebind";
import { emitFitPeerView, usePeerPageViewState } from "@/hooks/usePeerPageViewState";
import {
  useViewportWireBroadcast,
  type ViewportWireCamera,
} from "@/hooks/useViewportWireBroadcast";
import { useInvertWheelZoom } from "@/hooks/useInvertWheelZoom";
import { useSessionChat } from "@/hooks/useSessionChat";
import { WbGhostViewportOverlay } from "@/components/whiteboard/chrome/WbGhostViewportOverlay";
import { WbOrgForceEndPill } from "@/components/whiteboard/chrome/WbOrgForceEndPill";
import { WbViewLockedIndicator } from "@/components/whiteboard/chrome/WbViewLockedIndicator";
import { WbRecenterViewButton } from "@/components/whiteboard/chrome/WbRecenterViewButton";
import { measureVisibleViewport } from "@/lib/whiteboard/measure-visible-viewport";
import { visibleViewportWireFields } from "@/lib/whiteboard/visible-viewport";
import { tutorRecenterScroll } from "@/lib/whiteboard/content-view-center";
import {
  emitBoardSwitchCamera as commitBoardSwitchCamera,
  type BoardSwitchEmitCamera,
} from "@/lib/whiteboard/emit-board-switch-camera";
import { WbSessionChat } from "@/components/whiteboard/chrome/WbSessionChat";
import { useLiveAV, type AvParticipant } from "@/hooks/useLiveAV";
import { useLiveAvCoordinator } from "@/hooks/useLiveAvCoordinator";
import AudioControls from "@/components/av/AudioControls";
import VideoControls from "@/components/av/VideoControls";
import { AVTilesPanel } from "@/components/av/AVTilesPanel";
import { useStudentWhiteboardCanvas } from "@/hooks/useStudentWhiteboardCanvas";
import { useExcalidrawLoadingGuard, excalidrawBoardBgHex } from "@/hooks/useExcalidrawLoadingGuard";
import { WbTopBarMicControl } from "@/components/whiteboard/chrome/WbTopBarMicControl";
import { WbTopBarMicControlLive } from "@/components/whiteboard/chrome/WbTopBarMicControlLive";
import { WbToolBtn } from "@/components/whiteboard/chrome/WbToolBtn";
import { WbTopBarCamControl } from "@/components/whiteboard/chrome/WbTopBarCamControl";
import { WbTopBarCamControlLive } from "@/components/whiteboard/chrome/WbTopBarCamControlLive";
import { WbThemeToggle } from "@/components/whiteboard/chrome/WbThemeToggle";
import { WbExitButton } from "@/components/whiteboard/chrome/WbExitButton";
import { LearnerSignOutButton } from "@/components/student/LearnerSignOutButton";
import { WbStudentConnectionStatus } from "@/components/whiteboard/chrome/WbStudentConnectionStatus";
import { WbUndoRedoButtons } from "@/components/whiteboard/chrome/WbUndoRedoButtons";
import { WbToolbarToggle } from "@/components/whiteboard/chrome/WbToolbarToggle";
import {
  useWhiteboardRecorder,
  type ResumeResult,
} from "@/hooks/useWhiteboardRecorder";
import { useTutorLiveDocumentWire } from "@/hooks/useTutorLiveDocumentWire";
import {
  uploadWhiteboardEvents,
  uploadWhiteboardSnapshot,
} from "@/lib/whiteboard/upload";
import { generateSessionSnapshotPng } from "@/lib/whiteboard/snapshot-png";
import { resolveParticipantLabel } from "@/lib/whiteboard/participant-label";
import { deriveSyncPillState } from "@/lib/whiteboard/sync-pill-presentation";
import {
  getOrCreateLocalPeerId,
  parseStudentPeerId,
} from "@/lib/whiteboard/local-peer-id";
import {
  finalizeWhiteboardSessionFromBackend,
  issueJoinToken,
  revokeJoinTokensForSession,
  startWhiteboardSession,
} from "@/app/admin/students/[id]/whiteboard/actions";
import { awaitSessionDataDelete } from "@/lib/whiteboard/await-session-data-delete";
import { LEGACY_INTENT_ENDREVIEW_AUTO_END } from "@/lib/whiteboard/finalize-flags";
import { useAudioRecorder } from "@/hooks/useAudioRecorder";
import { useRemoteMicRecorders } from "@/hooks/useRemoteMicRecorders";
import {
  assembleEndSessionSegments,
  drainOutboxOrTimeout,
  finalizeOutboxAfterEnd,
  getOrCreateUploadOutbox,
  registerSessionStudentId,
} from "@/lib/recording/upload-outbox-instance";
import {
  getOrCreateRecordingDraftStore,
  type DraftSegmentRow,
} from "@/lib/recording/recording-draft-store";
import {
  AUDIO_RECOVERY_QUEUED_COPY,
  audioRecoveryBannerHeadline,
  audioRecoveryFailedMessage,
  draftHasRecoverableAudio,
  estimatedDurationSecFromDraft,
} from "@/lib/recording/recording-draft-recovery";
import {
  draftRescanDelayMs,
  recoverDraftIfNotLive,
} from "@/lib/recording/recording-draft-lock";
import type { ExcalidrawLikeElement } from "@/lib/whiteboard/excalidraw-adapter";
import { PdfImageUploadButton } from "@/components/whiteboard/PdfImageUploadButton";
import { type PageStripRow } from "@/components/whiteboard/PageStrip";
import { MathInsertButton } from "@/components/whiteboard/MathInsertButton";
import {
  GraphEmbeddable,
  warmJsxGraphModule,
} from "@/components/whiteboard/GraphEmbeddable";
import { GraphInsertButton } from "@/components/whiteboard/GraphInsertButton";
import { BoardTabStrip } from "@/components/whiteboard/chrome/BoardTabStrip";
import { WbModifierHints } from "@/components/whiteboard/chrome/WbModifierHints";
import { WbCollaboratorCursorScale } from "@/components/whiteboard/chrome/WbCollaboratorCursorScale";
import { WbMenuScrollCue } from "@/components/whiteboard/chrome/WbMenuScrollCue";
import { WbAVCluster } from "@/components/whiteboard/chrome/WbAVCluster";
import {
  WbActionSheet,
  WbActionSheetBackdrop,
} from "@/components/whiteboard/chrome/WbActionSheet";
import { WbChromeErrorBoundary } from "@/components/whiteboard/chrome/WbChromeErrorBoundary";
import {
  WbStrokePropsPanel,
  RoughnessIcon,
  SharpnessIcon,
} from "@/components/whiteboard/chrome/WbStrokePropsPanel";
import {
  isTouchLayout,
  useWbLayoutMode,
} from "@/components/whiteboard/chrome/useWbLayoutMode";
import { LiveBoardChrome } from "@/components/whiteboard/chrome/LiveBoardChrome";
import {
  GraphPhoneTrayProvider,
  WbGraphExprTray,
} from "@/components/whiteboard/chrome/WbGraphExprTray";
import { WbRoleProvider, deriveWbCapabilities, type WbParticipantRole } from "@/components/whiteboard/chrome/wb-role";
import {
  WaitingRoomOverlay,
  type WtrSessionMode,
} from "@/components/whiteboard/chrome/WaitingRoomOverlay";
import {
  shapeIconFor,
  WbIconCamera,
  WbIconCollapse,
  WbIconEndSession,
  WbIconEraser,
  WbIconFollowSync,
  WbIconGrid,
  WbIconMatchView,
  WbIconMic,
  WbIconMore,
  WbIconSessionOptions,
  WbIconPencil,
  WbIconRedo,
  WbIconSelect,
  WbIconShare,
  WbIconStyles,
  WbIconText,
  WbIconUndo,
  WbIconWand,
  WB_SHAPE_TOOLS,
  type WbShapeToolType,
} from "@/components/whiteboard/chrome/wb-icons";
import { triggerRedo, triggerUndo, triggerFinalize } from "@/lib/whiteboard/undo-redo";
import {
  triggerSendToBack,
  triggerSendBackward,
  triggerBringForward,
  triggerBringToFront,
  triggerDeleteSelected,
} from "@/lib/whiteboard/undo-redo";
import {
  EXCALIDRAW_STROKE_HEX,
  EXCALIDRAW_STROKE_DARK_HEX,
  inkDisplayHex,
  WB_STROKE_WIDTHS,
} from "@/styles/token-values";
import { laserColorForRole } from "@/lib/whiteboard/laser-colors";
import { StrokeWidthIcon } from "@/components/whiteboard/chrome/wb-icons";
import "./whiteboard-chrome.css";
import { ExcalidrawDynamic } from "@/components/whiteboard/ExcalidrawDynamic";
import { WhiteboardDebugHud } from "@/components/whiteboard/WhiteboardDebugHud";
import {
  GRAPH_EMBED_LINK,
  type ExcalidrawApiLike,
  type InsertPdfBoardPagesIntegrate,
} from "@/lib/whiteboard/insert-asset";
import { capBoardTitle } from "@/lib/whiteboard/board-title";
import {
  ensureNativeImageAssetUrlsForSync,
  type BinaryFileFromExcalidraw,
} from "@/lib/whiteboard/ensure-native-image-asset-urls-for-sync";
import { hydrateRemoteImageFilesForScene } from "@/lib/whiteboard/hydrate-remote-files";
import type { HydrateRemoteImageFilesResult } from "@/lib/whiteboard/hydrate-remote-files";
import {
  joinUnavailableCopy,
  joinUnavailableReasonFromServer,
  type JoinUnavailableReason,
} from "@/lib/whiteboard/join-unavailable-copy";

/** The `join-timer` poll body (both auth branches). */
type JoinTimerAnswer = {
  live?: boolean;
  reason?: string;
  activeMs?: number;
  lastActiveAt?: string | null;
  sessionPhase?: string;
  sessionMode?: string;
  sessionCapabilities?: SessionCapabilities;
  forceEndAt?: string | null;
  pillSentence?: string | null;
};
import { resolveWhiteboardAssetReadUrl } from "@/lib/whiteboard/resolve-asset-read-url";
import type {
  WhiteboardWireBroadcastExtras,
  WhiteboardWireRemoteDetails,
} from "@/lib/whiteboard/sync-client";
import { validateExcalidrawEmbeddable } from "@/lib/whiteboard/validate-embeddable";
import {
  registerWbE2eSceneBridge,
  registerWbE2eSceneMutationHook,
} from "@/lib/whiteboard/wb-e2e-scene-bridge";
import {
  mergeScenesReconciled,
  readLiveSceneIncludingDeleted,
} from "@/lib/whiteboard/apply-reconciled-remote-scene";
import { followWireFromTutorAppState } from "@/lib/whiteboard/viewport-align";
import {
  createWbFollowDebugTelemetry,
  inferBroadcastTrigger,
} from "@/lib/whiteboard/wb-follow-debug-telemetry";
import { useWbChromeDebugOverlayVisible } from "@/lib/whiteboard/use-wb-chrome-debug-overlay";
import type { RemoteSceneIngestLogHint } from "@/hooks/useWhiteboardRecorder";
import {
  adaptWBElementsToExcalidraw,
  computeResizeScroll,
  restoreAndSanitizeForPaint,
} from "@/lib/whiteboard/scene-paint";
import type { PageViewState, WhiteboardBoardDocumentV1 } from "@/lib/whiteboard/board-document-snapshot";
import type { InitialPersistedWhiteboardState } from "@/lib/whiteboard/assemble-persisted-state";
import { enrichPageStripRow } from "@/lib/whiteboard/page-strip-pdf";
import {
  clearSessionSceneDraft,
  loadTutorSessionRecoveryDraft,
  saveSessionBoardDocument,
} from "@/lib/whiteboard/session-scene-draft";
import { clearEndedUnkeptBoardCopies } from "@/lib/whiteboard/ended-session-device-copies";
import {
  WhiteboardWorkspaceAudioBridge,
  type WhiteboardWorkspaceAudioBridgeHandle,
} from "@/app/admin/students/[id]/whiteboard/[whiteboardSessionId]/workspace/WhiteboardWorkspaceAudioBridge";

type Props = {
  whiteboardSessionId: string;
  studentId: string;
  /** Student display name — required for tutor role, not used for student role. */
  studentName?: string;
  /** Admin user ID — required for tutor role, not used for student role. */
  adminUserId?: string;
  /** Session start ISO — required for tutor role, not used for student role. */
  startedAtIso?: string;
  bothConnectedAtIso?: string | null;
  /** Server-truth accumulated billable ms at SSR time. */
  initialActiveMs: number;
  /** Server-stamped wall-clock of the most recent positive heartbeat (ISO), or null if paused. */
  initialLastActiveAtIso: string | null;
  syncUrl: string | null;
  /**
   * Recording intent at mount (PRESARAH-1: always true for tutor path;
   * SSR passes true; prop kept for testability). Consent still gates
   * actual audio capture — this is intent only. Not used on student role.
   */
  initialUserWantsRecording?: boolean;
  /**
   * Session phase from DB at SSR time.
   * PENDING = tutor has not clicked Start (waiting room — A/V mesh
   * is live but capture + billing timer are inert).
   * ACTIVE  = tutor has clicked Start (capture + billing timer run).
   * Defaults to ACTIVE so callers that predate this field (tests,
   * student shell) behave exactly as before.
   */
  initialSessionPhase?: "PENDING" | "ACTIVE";
  /** Session mode (LIVE | IN_PERSON) — passed through for future use. */
  sessionMode?: string;
  /** Learner device: the mode at page load (UNKNOWN until Start). Kept apart from the tutor's waiting-room mode. */
  learnerSessionMode?: CapabilitySessionMode;
  /** Learner device: what the session allows at page load. Drives only the learner's mic gate, never capture. */
  learnerSessionCapabilities?: SessionCapabilities | null;
  /** ISO timestamp of PENDING→ACTIVE flip, or null. */
  activatedAt?: string | null;
  /**
   * Consent behind the page-load capabilities (everything but the mode, which the waiting room picks).
   * Default: no snapshot (legacy, no audio). Replaced by Start's refrozen capabilities once Start answers.
   */
  initialConsentInput?: SessionConsentInput;
  /**
   * Tutor waiting room: why an ONLINE session cannot start while in person still can (the entry rule's online
   * decision, from the LIVE record while PENDING). Hides Online, shows the reason, Start reads "Start in person".
   */
  onlineBlockedReason?: EntryBlockReason | null;
  /** Tutor waiting room: why neither mode can start (no consent record, unclaimed). Disables Start and shows the reason. */
  startBlockedReason?: EntryBlockReason | null;
  /**
   * Claimed student's LearnerProfile id (tutor path). Required for per-speaker
   * transcription lane attribution — omitted when student is unclaimed.
   */
  studentLearnerProfileId?: string | null;
  /**
   * A3 in-shell review: called in place of router.replace/refresh once
   * the atomic end-session pipeline completes. The shell's handler sets
   * mode="review", unmounting this client subtree (which fires all the
   * existing cleanup effects: sync disconnect, useLiveAV mesh/signaling
   * dispose, active-ping clear). When undefined, falls back to the
   * legacy router.replace navigation (safe for any future callers that
   * don't use the shell wrapper).
   */
  onSessionEnded?: () => void;
  /**
   * Participant role for chrome capabilities (Wave 1b+ student routing).
   * Defaults to tutor — current callers unchanged.
   */
  role?: WbParticipantRole;
  /** Student join token — reserved for Wave 1b+ student routing. */
  joinToken?: string;
  /** Tutor display name for student chrome — reserved for Wave 1b+. */
  tutorName?: string;
  /**
   * identity-peerid workstream: session-scoped opaque identity token
   * (student path only). sha256(learnerProfileId:sessionId)[:12hex].
   * When provided, the student peerId is derived as
   * `student-<identityKey>-<deviceId>` (stable per browser, detectable
   * across devices for dual-device takeover). Tutor callers omit.
   */
  identityKey?: string;
  /**
   * Authenticated student path: joining learner's profile id for mic persistence.
   */
  learnerProfileId?: string;
  /**
   * When "endreview": auto-invoke handleEndSession exactly once on mount.
   * Used by the roster "End and review" button (SSG-2 anti-orphan fix).
   * The ref guard ensures it never fires twice, and only fires for
   * the tutor role (student path never sets this).
   */
  initialIntent?: "endreview";
  /** WS-D: server-assembled log + board document for ACTIVE resume. */
  initialPersistedState?: InitialPersistedWhiteboardState | null;
};

// Phase 4d Commit 6: stable empty Set so the FSM's
// `participantsWithFlowingAudio` input stays referentially equal
// when there are no participants — avoids unnecessary re-evaluations.
const EMPTY_FLOW_SET: ReadonlySet<string> = new Set<string>();

function upsertPageStripViewState(
  list: PageStripRow[],
  pageId: string,
  vs: PageViewState
): PageStripRow[] {
  return list.map((p) => (p.id === pageId ? { ...p, viewState: vs } : p));
}

// Smoke-4 (May 17, 2026): hard timeout on the audio-flow gate. If both
// parties are present but neither has produced detectable audio-flow
// within this window, release the gate anyway so the session does
// record. Bound = max billing/audit-loss window. Sized to cover the
// long tail of WebRTC negotiation while staying short enough that
// the tutor will likely still be in their greeting / setup chatter
// when the recording finally flips on. Decreasing this is a UX
// trade-off (more dead air at the top of replays) — see
// `docs/PHASE-PDF-SMOKE-1.md` smoke-4 section.
const AUDIO_FLOW_GATE_TIMEOUT_MS = 10_000;

function CanvasPlaceholder({ label }: { label: string }) {
  return (
    <div
      className="card"
      style={{
        minHeight: 540,
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
      }}
    >
      <div className="muted">{label}</div>
    </div>
  );
}

// The `useEncryptionKeyInHash` hook used to live here as an
// inline helper. It moved to `@/lib/whiteboard/encryption-key` on
// May 15 after pilot smoke exposed that a tutor opening the
// workspace via "Continue" (no hash fragment) silently minted a
// fresh key and broke decryption for every still-connected
// participant. The new module persists the key to localStorage so
// any subsequent mount of the same session recovers it. See the
// module docblock for full lifecycle + threat-model notes.

/**
 * The single monotonic session clock (p3-clock). `active` is wired to the
 * FSM recording gate (`wbSignal`): the clock accrues elapsed ms while
 * recording and FREEZES while paused (stable student disconnect), resuming
 * from the frozen value on reconnect. Its `getAudioMs()` is the ONE t=0
 * epoch threaded into WB event `t`, the FSM `audioClockMs`, and the
 * transcription `recordingTimeOffsetMs`.
 *
 * The accrual math lives in `createSessionMsClock` (pure + unit-tested in
 * `session-clock.test.ts`); this hook is the thin React binding. iOS
 * background-tab `performance.now()` throttling is a documented follow-up
 * (`docs/BACKLOG.md` "Reliability gaps"); a refresh mid-session re-anchors
 * t=0 (segment ordering stays refresh-durable via wall-clock
 * `audioStartedAtMs`).
 */
function useAudioMsClock(active: boolean, initialMs = 0): () => number {
  const clockRef = useRef<SessionMsClock | null>(null);
  if (clockRef.current === null) {
    clockRef.current = createSessionMsClock(undefined, initialMs);
  }
  useEffect(() => {
    const clock = clockRef.current;
    if (!clock) return;
    if (active) {
      clock.start();
    } else {
      clock.pause();
    }
  }, [active]);
  return useCallback(() => clockRef.current?.readMs() ?? 0, []);
}

/**
 * Student-only: reads the encryption key from the URL fragment.
 * The key is never sent to the server (HTTP spec: fragments stay client-side).
 */
function readStudentKeyFromHash(): string | null {
  if (typeof window === "undefined") return null;
  const hash = window.location.hash;
  if (!hash || hash.length < 2) return null;
  const params = new URLSearchParams(hash.startsWith("#") ? hash.slice(1) : hash);
  const k = params.get("k");
  return k && k.length >= 16 ? k : null;
}

/** Session timer — minutes only per design spec (Sarah rounds to 5/15 min). */
function formatTimerMinutesOnly(ms: number): string {
  const totalMin = Math.floor(Math.max(0, ms) / 60000);
  if (totalMin >= 60) {
    const h = Math.floor(totalMin / 60);
    const m = totalMin % 60;
    return `${h}h ${m}m`;
  }
  return `${totalMin}m`;
}

export function WhiteboardWorkspaceClient({
  whiteboardSessionId,
  studentId,
  studentName = "",
  adminUserId = "",
  startedAtIso = "",
  bothConnectedAtIso = null,
  initialActiveMs,
  initialLastActiveAtIso,
  syncUrl,
  initialUserWantsRecording = true,
  onSessionEnded,
  role = "tutor",
  joinToken,
  tutorName = "your tutor",
  initialSessionPhase = "ACTIVE",
  sessionMode: initialSessionMode,
  learnerSessionMode = "UNKNOWN",
  learnerSessionCapabilities = null,
  activatedAt: _activatedAt,
  initialConsentInput = NO_SNAPSHOT_CONSENT_INPUT,
  onlineBlockedReason = null,
  startBlockedReason = null,
  studentLearnerProfileId = null,
  identityKey,
  learnerProfileId,
  initialIntent,
  initialPersistedState = null,
}: Props) {
  const router = useRouter();
  // TU-12: Excalidraw theme follows app-selected theme (not OS-only)
  const { resolvedTheme: excalidrawTheme, mode: themeMode, setMode: setThemeMode } =
    useTheme();
  const { onLocalElementSnapshot, shouldDropRemoteElement } =
    useSyncTombstonedElementIds();

  useWindowScrollToTopOnMount();

  const jsxGraphWarmedRef = useRef(false);
  useEffect(() => {
    if (jsxGraphWarmedRef.current) return;
    jsxGraphWarmedRef.current = true;
    warmJsxGraphModule();
  }, []);

  // ---------------------------------------------------------------
  // Encryption key + sync client lifecycle
  // ---------------------------------------------------------------

  // Tutor-only: mint/persist the encryption key in localStorage + URL hash.
  // Students have their own key-read path (readStudentKeyFromHash /
  // sessionStorage fallback below). When enabled=false the hook is a
  // complete no-op — it must NOT mint a fresh key for students on the
  // post-login-redirect path (which has an empty hash + empty localStorage).
  const encryptionKey = useEncryptionKeyInHash(whiteboardSessionId, {
    enabled: role !== "student",
  });
  const syncClientRef = useRef<WhiteboardSyncClient | null>(null);
  const [syncReady, setSyncReady] = useState(false);

  // -----------------------------------------------------------------
  // Diagnostic: mount-phase timeline
  //
  // Logs a single console line each time the workspace transitions
  // through a major mount phase, with t=Nms relative to first mount.
  // Purpose: when the pilot reports "I had to hard refresh to make
  // anything work", the console will show exactly which phase
  // stalled or fired in the wrong order (e.g. mesh built before mic
  // acquired, sync-client never reached connected, first peer
  // joined but never reached ICE-connected, etc.).
  //
  // Every line is gated on a Set so the same phase only logs once
  // per workspace mount — prevents the play-loop or AV reconciler
  // from flooding the console mid-session. Keep the format
  // consistent with the rest of the workspace logs:
  // `[wb-mount] wbsid=<id> phase=<name> t=<ms>ms`.
  // -----------------------------------------------------------------
  const mountStartMsRef = useRef<number>(0);
  const phasesLoggedRef = useRef<Set<string>>(new Set());
  useEffect(() => {
    mountStartMsRef.current = performance.now();
    console.log(
      `[wb-mount] wbsid=${whiteboardSessionId} phase=mount t=0ms`
    );
    return () => {
      console.log(
        `[wb-mount] wbsid=${whiteboardSessionId} phase=unmount t=${Math.round(
          performance.now() - mountStartMsRef.current
        )}ms`
      );
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const logMountPhase = useCallback(
    (phase: string, extra?: string) => {
      if (phasesLoggedRef.current.has(phase)) return;
      phasesLoggedRef.current.add(phase);
      const dt = Math.round(performance.now() - mountStartMsRef.current);
      console.log(
        `[wb-mount] wbsid=${whiteboardSessionId} phase=${phase} t=${dt}ms${
          extra ? ` ${extra}` : ""
        }`
      );
    },
    [whiteboardSessionId]
  );
  useEffect(() => {
    if (encryptionKey) logMountPhase("encryption-key-ready");
  }, [encryptionKey, logMountPhase]);
  useEffect(() => {
    if (syncReady) logMountPhase("sync-client-ready");
  }, [syncReady, logMountPhase]);

  // ---------------------------------------------------------------
  // Live-A/V peer-id minting (Phase 4c)
  // ---------------------------------------------------------------
  //
  // ONE stable peer id per workspace mount, persisted in
  // `sessionStorage[wb-peer-id:<sessionId>]` (Phase 4d Commit 4)
  // so a tab reload reuses the SAME id and the peer-mesh idempotency
  // path (`event=add-skip reason=already-present`) handles the
  // rejoin as a normal re-establish rather than a fresh peer. We
  // thread it to BOTH `createWhiteboardSyncClient({peerId})` AND
  // `useLiveAV({localPeerId})` so the sync-client wire envelopes
  // carry the SAME peerId that peer-mesh + signaling use for
  // polite/impolite role + targetPeerId
  // demux. Resolves the open scoping question from PHASE-4B-STATUS:
  // we mint here (workspace = single source of truth) rather than
  // having sync-client expose its own minted id.
  //
  // `useMemo([])` is stable across renders within the same React
  // component instance. HMR remounts produce a new id along with a
  // new sync-client; both layers agree.
  const localPeerId = useMemo(
    () => getOrCreateLocalPeerId(whiteboardSessionId, role, identityKey),
    // role and identityKey are stable per-mount; including for completeness.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [whiteboardSessionId, role, identityKey]
  );
  // Epoch ms when this client minted its session — used as the "newest wins"
  // tiebreaker in dual-device takeover detection (identity-peerid workstream).
  // Minted once per component mount; changes on page reload (new timestamp).
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const localJoinedAt = useMemo(() => Date.now(), []);
  // Display label for the tutor's own presence frame. Server-side
  // doesn't pass the tutor's display name through props today; fall
  // back to "Tutor" so we don't block hook usage on the label being
  // present. Future polish: thread `adminUser.displayName` here.
  const localPeerLabel: string | undefined = "Tutor";

  // Captured from Excalidraw's `excalidrawAPI` callback — the toolbar
  // buttons (Insert PDF/image, etc.) call into this for scene mutation.
  // Stored in state (not just a ref) so children re-render when it
  // becomes available.
  const [excalidrawAPI, setExcalidrawAPI] = useState<ExcalidrawApiLike | null>(
    null
  );
  const excalidrawAPIRef = useRef<ExcalidrawApiLike | null>(null);
  /**
   * Ref for the .mynk-wb-canvas wrapper div, used by the center-preserving
   * resize ResizeObserver. Additive — no existing logic uses this ref.
   */
  const wbCanvasRef = useRef<HTMLDivElement | null>(null);
  const viewportFlushNowRef = useRef<((camera?: ViewportWireCamera) => void) | null>(
    null
  );
  /**
   * Frame-to-frame container dimensions tracked by the resize ResizeObserver.
   * See the resize useEffect below (search "Center-preserving viewport resize").
   */
  const prevWbWidthRef = useRef<number | null>(null);
  const prevWbHeightRef = useRef<number | null>(null);
  const followDebugTelemetry = useMemo(() => createWbFollowDebugTelemetry(), []);
  const applyingRemoteToCanvasRef = useRef(false);
  /**
   * Ref-count for programmatic `updateScene` when switching/adding board tabs.
   * This is separate from `applyingRemoteToCanvasRef` (used by async remote
   * merge) so a trailing Excalidraw onChange in a microtask cannot smear the
   * *previous* tab into the new `pageDataRef` key after a fast page flip.
   * We decrement from `setTimeout(0)` (macrotask) so microtask onChange runs
   * while this count is still positive. A stack covers several clicks before the first
   * timeout runs.
   */
  const pageSwitchProgrammaticRef = useRef(0);
  /**
   * Pan/zoom just written by a board switch. Excalidraw's getAppState can
   * still report the previous board until it commits, so the wire reads this.
   */
  const boardSwitchEmitCameraRef = useRef<BoardSwitchEmitCamera | null>(null);
  const tutorApplyIdRef = useRef(0);
  /** Skips debounced viewport flush while applying stored/programmatic camera. */
  const isApplyingViewportProgrammaticRef = useRef(false);
  const viewportPersistTimerRef = useRef<ReturnType<typeof setTimeout> | null>(
    null
  );
  /**
   * Phase 5 task 8 (replay viewport tier-c-lite). Captured below the
   * recorder hook call — let viewport-flush + page-switch handlers
   * (defined earlier in this component) reach `recorder.recordViewport`
   * without re-ordering the entire file. Refs are React's escape hatch
   * for exactly this "callback owns a stale closure" shape.
   */
  const recorderRecordViewportRef = useRef<
    ((panX: number, panY: number, zoom: number) => void) | null
  >(null);
  const recorderRecordPageSwitchRef = useRef<
    ((pageId: string, title: string) => void) | null
  >(null);
  /** `flushViewportPersistNow` is declared before `useTutorLiveDocumentWire`. */
  const scheduleDocumentBroadcastRef = useRef<() => void>(() => undefined);
  /**
   * Monotonic switch token — smoke-2 root cause.
   *
   * `selectTutorPage` awaits `hydrateRemoteImageFilesForScene` BEFORE
   * actually swapping the scene. Pre-fix that await window was a race:
   *   1. Switch P1 → P2 starts; `activePageIdRef` was bumped to P2;
   *      hydrate fetches assets; scene STILL shows P1.
   *   2. User clicks P3 before hydrate finishes.
   *   3. Second `selectTutorPage` reads `activePageIdRef = P2` as `from`,
   *      calls `getSceneElements()` which still returns P1 elements,
   *      writes `pageDataRef[P2] = P1's elements`. Page swap! That was
   *      the smoke-1 #3/#6/#7 and smoke-2 #1/#2 leak.
   *
   * Fix shape:
   *   - Every `selectTutorPage` / `addTutorPage` increments this token.
   *   - `selectTutorPage` checks `myToken === current` AFTER hydrate;
   *     if newer call won, it abandons without bumping
   *     `activePageIdRef` or touching the scene.
   *   - `activePageIdRef.current = nextId` now happens AFTER hydrate,
   *     immediately before `updateScene` — atomic swap, no window.
   *   - `addTutorPage` also bumps the token so an in-flight select
   *     abandons (otherwise the late select would clobber Add Page's
   *     new-page navigation).
   */
  const tutorSwitchTokenRef = useRef(0);
  /** Per-tab sessionStorage draft — see `session-scene-draft.ts`. */
  const sceneDraftTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const hasHydratedSessionDraftRef = useRef(false);

  useEffect(() => {
    return () => {
      if (sceneDraftTimerRef.current !== null) {
        clearTimeout(sceneDraftTimerRef.current);
        sceneDraftTimerRef.current = null;
      }
    };
  }, []);
  const loadedRemoteFileIdsForTutorRef = useRef(new Set<string>());
  const giveUpTutorFileIdsRef = useRef(new Set<string>());
  const warnDedupeTutorRef = useRef(new Set<string>());
  /** Native Excalidraw image inserts: cache fileId → blob URL after upload for sync + student hydrate. */
  const tutorNativeImageFileIdToAssetUrlRef = useRef(new Map<string, string>());
  const tutorNativeImageUploadInFlightRef = useRef(new Set<string>());
  /**
   * Populated every render after `useWhiteboardRecorder` returns — used by
   * `onNewRemotePeer` on the sync client so a student reload/new tab gets a
   * non-stale, visible-tab scene (see sync-client `new-user` handler).
   */
  const tutorResyncOnNewRemotePeerRef = useRef<() => void | Promise<void>>(
    () => undefined
  );

  // ---------------------------------------------------------------
  // Student-role state (dead branch for role="tutor")
  // All state vars are always declared (rules of hooks); gated in effects.
  // ---------------------------------------------------------------
  const params = useParams<{ joinToken: string }>();
  const pathJoinToken =
    (role === "student"
      ? typeof params?.joinToken === "string"
        ? params.joinToken
        : (joinToken ?? "")
      : (joinToken ?? ""));
  const studentWjgId = pathJoinToken.slice(0, 8);

  const [studentEncryptionKey, setStudentEncryptionKey] = useState<string | null>(null);
  const [studentKeyMissing, setStudentKeyMissing] = useState(false);
  const [hasLeft, setHasLeft] = useState(false);
  const [studentAvGeneration, setStudentAvGeneration] = useState(0);
  const [joinUnavailableReason, setJoinUnavailableReason] =
    useState<JoinUnavailableReason | null>(null);
  const [studentSyncClient, setStudentSyncClient] =
    useState<WhiteboardSyncClient | null>(null);
  const [studentConnected, setStudentConnected] = useState(false);
  const [studentOtherPeerCount, setStudentOtherPeerCount] = useState(0);
  /**
   * identity-peerid workstream: becomes true when another device in the room
   * is detected as the "newer" session for the same learner identity. When
   * true, the student sees a "you joined on another device" takeover screen
   * and sync/A/V is torn down.
   */
  const [deviceSuperseded, setDeviceSuperseded] = useState(false);
  /** Student mic/cam pickers stay enabled while sync connects — only block after leave / bad link. */
  const studentAvPickerDisabled =
    hasLeft || joinUnavailableReason !== null;

  // Student server-side timer state (mirrors tutor's timer for student chrome)
  const [studentServerActiveMs, setStudentServerActiveMs] = useState(
    role === "student" ? Math.max(0, initialActiveMs) : 0
  );
  const [studentServerLastActiveAtMs, setStudentServerLastActiveAtMs] =
    useState<number | null>(
      role === "student" && initialLastActiveAtIso
        ? new Date(initialLastActiveAtIso).getTime()
        : null
    );
  const [studentNow, setStudentNow] = useState(() => Date.now());
  const [independentView, setIndependentView] = useState(false);
  const [boardWaitElapsed, setBoardWaitElapsed] = useState(false);
  const [dismissedBoardWaitNotice, setDismissedBoardWaitNotice] = useState(false);
  const [studentMaterialNotice, setStudentMaterialNotice] = useState<"none" | "load" | "missing">("none");
  const [dismissedStudentMaterialNotice, setDismissedStudentMaterialNotice] = useState(false);
  const studentNativeImageFileIdToAssetUrlRef = useRef(new Map<string, string>());
  const studentNativeImageUploadInFlightRef = useRef(new Set<string>());

  // wjg logger (student join-gate lifecycle — only emits for role="student")
  const wjgLog = useCallback(
    (action: string, extra?: Record<string, string | number>) => {
      if (role !== "student") return;
      const tail = extra
        ? ` ${Object.entries(extra)
            .map(([k, v]) => `${k}=${v}`)
            .join(" ")}`
        : "";
      console.info(
        `[wjg] wjg=${studentWjgId} wbsid=${whiteboardSessionId} action=${action}${tail}`
      );
    },
    [role, studentWjgId, whiteboardSessionId]
  );

  const [pageList, setPageList] = useState<PageStripRow[]>(() => [
    { id: "p1", title: "Page 1" },
  ]);
  const sectionsRegistryRef = useRef<Record<string, { label: string }>>({});
  const [sectionsRegistry, setSectionsRegistry] = useState<
    Record<string, { label: string }>
  >({});
  /**
   * Same rows as `pageList`, updated synchronously before any wire
   * `getWireBroadcastExtras` call. React state lags by one frame — using it in
   * extras after "Add page" used to send `activePageId` for the new tab but a
   * one-tab `pageList`, and a trailing p1 flush could re-follow the student
   * to page 1 after they had already switched to the new tab.
   */
  const pageListRef = useRef(pageList);
  useEffect(() => {
    pageListRef.current = pageList;
  }, [pageList]);
  const [activePageId, setActivePageId] = useState("p1");
  const activePageIdRef = useRef("p1");
  useEffect(() => {
    activePageIdRef.current = activePageId;
  }, [activePageId]);
  /**
   * Monotonically-incrementing counter bumped on every committed board switch
   * (selectTutorPage atomic swap + addTutorPage). Guards the onChange async
   * image-URL back-fill path against the A→B→A page-id collision: two switches
   * that land back on the same pageId would pass the `activePageIdRef ===
   * onChangePageId` check but carry a stale generation number, preventing them
   * from writing old-page elements into the newly-active same-named page.
   */
  const boardGenerationRef = useRef(0);
  /**
   * BUG-3 / WS-X content-identity guard.
   *
   * Maps pageId → Set of anchor element IDs placed by the most recent
   * programmatic `updateScene` in `selectTutorPage`. In
   * `handleExcalidrawChange`, any incoming onChange that lacks ALL anchor
   * IDs is treated as a stale foreign scene (from a different board that
   * fired its debounced onChange after the guard released) and dropped.
   * `applyRemoteToCanvas` also consults this map: during the post-switch
   * fingerprint window, merge reads `pageDataRef[targetId]` (clean bucket)
   * instead of the transitional live canvas. Cleared on the first confirmed
   * legitimate onChange. Not set for blank-page switches (`next.length === 0`).
   */
  const pageSceneSetFingerprintRef = useRef<Map<string, Set<string>>>(new Map());
  /**
   * TEST SEAM — BUG-3 applyRemote bypass injection.
   * Holds the current `applyRemoteToCanvas` closure for
   * `window.__WBX_INJECT_APPLY_REMOTE__`. Only written when
   * `NEXT_PUBLIC_WB_E2E_SCENE_HOOK === "1"`.
   */
  const e2eApplyRemoteInvokerRef = useRef<
    | ((
        elements: ReadonlyArray<ExcalidrawLikeElement>,
        details?: Pick<WhiteboardWireRemoteDetails, "page" | "scenePageId">
      ) => Promise<RemoteSceneIngestLogHint | void>)
    | null
  >(null);
  /**
   * TEST SEAM — one-shot callback registered via window.__WBX_ON_GUARD_RELEASE__.
   * Fired synchronously inside selectTutorPage's releaseGuard when
   * pageSwitchProgrammaticRef drops to 0 and the fingerprint is still active
   * for the target page. Only active when NEXT_PUBLIC_WB_E2E_SCENE_HOOK === "1".
   */
  const onGuardReleaseCallbackRef = useRef<((pageId: string) => void) | null>(null);
  /**
   * BUG-3 / E4 page-foreign guard (secondary defense after fingerprint).
   *
   * When switching boards, records the LEAVING board's element IDs as
   * `forbiddenIds` on the target page. In `handleExcalidrawChange`, any
   * onChange carrying forbidden IDs is rejected as a stale debounced onChange
   * from the board we just left.
   *
   * `settledIds` holds element IDs already on the target at switch time.
   * Blank boards: empty settledIds — first non-forbidden stroke clears the
   * guard. PDF/non-blank boards: settledIds = initial content (e.g. PDF
   * images) so PDF-image-only onChange does not clear the guard while
   * fingerprint has already dropped.
   *
   * Covers `selectTutorPage`, `addTutorPage`, and PDF import via
   * `commitPdfBatch` → `selectTutorPage`.
   */
  type PageForeignGuard = {
    forbiddenIds: Set<string>;
    settledIds: Set<string>;
  };
  const pageForeignGuardRef = useRef<Map<string, PageForeignGuard>>(new Map());
  /**
   * TEST SEAM — E3 blank-board onChange injection.
   * Holds the current `handleExcalidrawChange` closure for
   * `window.__WBX_INJECT_HANDLE_CHANGE__`. Only written when
   * `NEXT_PUBLIC_WB_E2E_SCENE_HOOK === "1"`.
   */
  const e2eHandleChangeInvokerRef = useRef<
    | ((elements: ReadonlyArray<ExcalidrawLikeElement>) => void)
    | null
  >(null);
  /** In-memory per-tab scene (Excalidraw only shows one at a time). */
  const pageDataRef = useRef<Record<string, ReadonlyArray<ExcalidrawLikeElement>>>(
    Object.create(null)
  );

  /**
   * Image asset URL cache — maps pageId → elementId → {assetUrl, altText?}.
   *
   * PR-01 / Option A: `handleExcalidrawChange` stores raw Excalidraw elements
   * in `pageDataRef` (no clone per pointer-move) to eliminate the O(N)
   * `preserveImageAssetUrlsOnSceneWrite` clone on every paint. This cache
   * carries the last-known `assetUrl` for each image element so the
   * preservation can be applied lazily at wire/checkpoint build time.
   */
  const imageUrlCacheRef = useRef<
    Record<string, Record<string, { assetUrl: string; altText?: string }>>
  >({});

  const [peerImageMaterialNotice, setPeerImageMaterialNotice] = useState<
    "none" | "load" | "missing"
  >("none");

  // â”€â”€â”€ Mynk chrome UI state â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
  const [activeToolType, setActiveToolType] = useState<string>("selection");
  const activeToolTypeRef = useRef<string>("selection");
  /**
   * True while a pointer is pressed on the Excalidraw canvas. Used to defer
   * remote `updateScene` calls when the eraser is active — a mid-gesture
   * scene replace can corrupt Excalidraw's `elementsPendingErasure` appState,
   * causing the eraser to silently fail. Buffer the update in `pageDataRef`
   * and skip the live canvas write; the correct scene surfaces on pointer-up.
   */
  const isCanvasPointerDownRef = useRef(false);
  const [stripCollapsed, setStripCollapsed] = useState(false);
  const [moreStylesOpen, setMoreStylesOpen] = useState(false);
  const [selectedShapeTool, setSelectedShapeTool] =
    useState<WbShapeToolType>("line");
  // Single-open menu state — only one chrome popover/dropdown is open at a time.
  // Opening any menu closes all others; outside-click/Esc handled per-menu.
  const [openMenu, setOpenMenu] = useState<
    | "share"
    | "shapes"
    | "more"
    | "props"
    | "theme"
    | "topbar-more"
    | null
  >(null);
  const shareMenuOpen = openMenu === "share";
  const shapesDropdownOpen = openMenu === "shapes";
  const morePopoverOpen = openMenu === "more";
  const propsCompactOpen = openMenu === "props";
  const themeMenuOpen = openMenu === "theme";
  const topbarMoreOpen = openMenu === "topbar-more";
  const toggleMenu = (
    menu:
      | "share"
      | "shapes"
      | "more"
      | "props"
      | "theme"
      | "topbar-more"
  ) => setOpenMenu((p) => (p === menu ? null : menu));
  // Anchor positions for rail flyouts rendered as position:fixed portals.
  // Captured in onClickCapture before the toggle fires; batched together.
  const [propsFlyoutAnchor, setPropsFlyoutAnchor] = useState<{ top: number; left: number } | null>(null);
  const [shapesFlyoutAnchor, setShapesFlyoutAnchor] = useState<{ top: number; left: number } | null>(null);
  const [moreFlyoutAnchor, setMoreFlyoutAnchor] = useState<{ top: number; left: number } | null>(null);
  const dismissTouchSheets = useCallback(() => {
    setOpenMenu(null);
  }, []);
  const touchSheetOpen =
    openMenu === "props" ||
    openMenu === "shapes" ||
    openMenu === "more";
  const [gridEnabled, setGridEnabled] = useState(false);
  const [roughness, setRoughness] = useState(0);
  const [roundness, setRoundness] = useState<"sharp" | "round">("sharp");
  const { layoutMode, orientation } = useWbLayoutMode();
  const touchLayout = isTouchLayout(layoutMode);
  const [multipointActive, setMultipointActive] = useState(false);
  const [toolbarHidden, setToolbarHidden] = useState(false);
  // Wave5 #3 — freeze fix: when the layout switches (window resized past the
  // inline/touch breakpoint) close any open menu so the ⋯ overflow dropdown
  // cannot stay open after its trigger is CSS-hidden. An open dropdown while the
  // trigger is not rendered caused a listener/render loop that froze the page.
  useEffect(() => {
    setOpenMenu(null);
  }, [layoutMode]);
  // Desktop width hides More with a viewport query and does not change layoutMode.
  // Close the session menu when that button is no longer on screen.
  const sessionOptionsBtnRef = useRef<HTMLButtonElement | null>(null);
  useEffect(() => {
    const closeSessionMenuIfTriggerHidden = () => {
      const btn = sessionOptionsBtnRef.current;
      if (!btn) return;
      if (getComputedStyle(btn).display === "none") {
        setOpenMenu((current) => (current === "topbar-more" ? null : current));
      }
    };
    window.addEventListener("resize", closeSessionMenuIfTriggerHidden);
    return () => window.removeEventListener("resize", closeSessionMenuIfTriggerHidden);
  }, []);
  // Stroke props — tracked from Excalidraw onChange (appState).
  // Always initialize to EXCALIDRAW_STROKE_HEX (#1e293b) in both themes.
  // Excalidraw's dark-mode canvas filter (invert+hue-rotate) automatically
  // renders this near-black hex as white on the dark canvas — no white
  // override needed. Storing #ffffff in dark mode would invert to black.
  const initialWbStrokeColor = EXCALIDRAW_STROKE_HEX;
  const [strokeColor, setStrokeColor] = useState<string>(initialWbStrokeColor);
  const strokeColorRef = useRef<string>(initialWbStrokeColor);

  const [strokeWidth, setStrokeWidth] = useState<number>(0.5);
  const strokeWidthRef = useRef<number>(0.5);
  const [opacity, setOpacity] = useState<number>(100);
  const opacityRef = useRef<number>(100);

  // Smoke-4 (May 17, 2026): WB-activity latch for the audio-flow gate.
  // Declared up here (before `applyRemoteToCanvas`) so the temporal
  // dead-zone doesn't throw when `applyRemoteToCanvas`'s closure
  // captures `markWbActivity` in its dep array. We carry the latch
  // through a ref (cheap to read), and bump a small state to force
  // a re-render so the FSM evaluation re-reads the gate boolean.
  // The full release predicate is computed further down where
  // `everHadAudioFlowRef` and friends are in scope; here we only
  // own the WB-activity sub-latch + the marker callback.
  const everHadWbActivityRef = useRef(false);
  const [, bumpWbActivityRerender] = useState(0);
  const markWbActivity = useCallback(() => {
    if (everHadWbActivityRef.current) return;
    everHadWbActivityRef.current = true;
    bumpWbActivityRerender((n) => n + 1);
  }, []);

  const applyRemoteToCanvas = useCallback(
    async (
      elements: ReadonlyArray<ExcalidrawLikeElement>,
      details?: Pick<WhiteboardWireRemoteDetails, "page" | "scenePageId">
    ): Promise<RemoteSceneIngestLogHint | void> => {
      const api = excalidrawAPIRef.current;
      if (!api) return;
      // `scenePageId` is which page this `elements` snapshot belongs to (may
      // lag the tutor's visible tab when the wire diff is throttled).
      const targetId = details?.scenePageId ?? details?.page?.activePageId ?? "p1";
      const applyId = String((tutorApplyIdRef.current += 1));
      console.info(
        `[tutor-apply] wbsid=${whiteboardSessionId} wba=${applyId} author=student action=apply-v2-start page=${targetId} elements=${elements.length}`
      );

      // Smoke-3 root cause: this used to capture `curActive` BEFORE the
      // hydrate await and use it as the bucket key. During the await the
      // tutor could click another page; `activePageIdRef.current` would
      // move but the stale capture still pointed at the old page,
      // sending the merged peer scene into the WRONG `pageDataRef` slot
      // AND into the live scene of a now-different page (see
      // `docs/PHASE-PDF-STATUS.md` for the full trace). The bilateral
      // leakage the pilot saw — "p.1 and pdf p.1 already bled" — was
      // exactly this race firing on every page switch where a student
      // broadcast was in flight.
      //
      // The new contract:
      //   1. Read all "live" state AFTER the hydrate await (no captures).
      //   2. Use `pageDataRef[targetId]` as the merge local — never the
      //      live scene, because the live scene may belong to a different
      //      page right now.
      //   3. Only touch the live scene when we're STILL on `targetId` AND
      //      no programmatic page switch is mid-flight. Otherwise just
      //      update the bucket and let the next page-switch hydrate
      //      surface the change visually.
      const result = await hydrateRemoteImageFilesForScene(
        api,
        elements,
        loadedRemoteFileIdsForTutorRef.current,
        {
          logContext: "tutor",
          giveUpFileIds: giveUpTutorFileIdsRef.current,
          warnDedupe: warnDedupeTutorRef.current,
          resolveReadUrl: (u) =>
            resolveWhiteboardAssetReadUrl(u, {
              kind: "tutor",
              whiteboardSessionId,
            }),
        }
      );
      if (result.fetchFailed.length > 0) {
        setPeerImageMaterialNotice("load");
      } else if (result.missingAssetUrlFileIds.length > 0) {
        setPeerImageMaterialNotice((prev) =>
          prev === "load" ? "load" : "missing"
        );
      }

      // Read local at this exact tick:
      //   - If we're STILL on `targetId` and no page-switch swap is
      //     mid-flight, use the live canvas as the freshest source
      //     (captures tutor's in-flight stroke not yet committed via
      //     `onChange`). MUST use `getSceneElementsIncludingDeleted` —
      //     `getSceneElements` returns only non-deleted elements, so
      //     erased/undone elements (isDeleted:true) are absent from the
      //     local baseline. When a stale student broadcast then carries
      //     that element as non-deleted, `reconcileElements` second pass
      //     adds it back from remote → resurrection on tutor canvas.
      //   - Off-target: the live scene belongs to a different page; use
      //     `pageDataRef` (which contains isDeleted:true tombstones via
      //     the `onChange` → `getElementsIncludingDeleted` path).
      const onTargetReadTime =
        activePageIdRef.current === targetId &&
        pageSwitchProgrammaticRef.current === 0 &&
        !pageSceneSetFingerprintRef.current.has(targetId) &&
        !pageForeignGuardRef.current.has(targetId);
      const localForMerge: ReadonlyArray<ExcalidrawLikeElement> =
        onTargetReadTime
          ? readLiveSceneIncludingDeleted(api)
          : ((pageDataRef.current[targetId] as
              | ReadonlyArray<ExcalidrawLikeElement>
              | undefined) ?? []);
      const appState = api.getAppState() as unknown;
      const merged = await mergeScenesReconciled(
        localForMerge,
        elements,
        appState,
        { shouldDropRemoteElement }
      );
      let mergedToStore = merged as ReadonlyArray<ExcalidrawLikeElement>;
      const foreignGuardAtMerge = pageForeignGuardRef.current.get(targetId);
      if (foreignGuardAtMerge && foreignGuardAtMerge.forbiddenIds.size > 0) {
        const hasForbiddenInMerge = mergedToStore.some(
          (e) => e.id && foreignGuardAtMerge.forbiddenIds.has(e.id)
        );
        if (hasForbiddenInMerge) {
          mergedToStore = mergedToStore.filter(
            (e) => !e.id || !foreignGuardAtMerge.forbiddenIds.has(e.id)
          );
          console.info(
            `[wba] wbsid=${whiteboardSessionId} action=stale_foreign_scene_stripped pageId=${targetId} guard=apply_remote`
          );
        }
      }
      pageDataRef.current[targetId] = mergedToStore;

      // Re-check at write time. `mergeScenesReconciled` has a tiny
      // microtask await (dynamic import of `reconcileElements`); in
      // theory another microtask could have moved the active page, so
      // we don't reuse `onTargetReadTime`.
      const stillOnTargetWriteTime =
        activePageIdRef.current === targetId &&
        pageSwitchProgrammaticRef.current === 0;
      // Defer the live canvas write when the eraser tool is active and a
      // pointer gesture is in flight. A mid-gesture `updateScene` can corrupt
      // Excalidraw's internal `elementsPendingErasure` appState, causing the
      // erase to silently fail. The merged data is already buffered in
      // `pageDataRef[targetId]`; the correct scene surfaces on the next
      // onChange (pointer-up) which flushes the completed erase.
      const eraserActive =
        role === "tutor" &&
        activeToolTypeRef.current === "eraser" &&
        isCanvasPointerDownRef.current;
      if (stillOnTargetWriteTime && !eraserActive) {
        applyingRemoteToCanvasRef.current = true;
        try {
          // captureUpdate: "NEVER" — remote-origin scene merges must not
          // enter the local undo/redo stack. Without this, pressing undo
          // replays a student stroke rather than the tutor's own action,
          // and the eraser can appear to "undo" itself on the next remote
          // apply (the remote re-adds elements the eraser just deleted).
          (api as typeof api & {
            updateScene: (s: { elements: ReadonlyArray<unknown>; captureUpdate?: string }) => void;
          }).updateScene({ elements: mergedToStore as ReadonlyArray<unknown>, captureUpdate: "NEVER" });
        } finally {
          applyingRemoteToCanvasRef.current = false;
        }
        // Smoke-4 (May 17, 2026): on-target remote activity is
        // also proof-of-session — releases the audio-flow gate
        // even if both mics are silent / muted.
        markWbActivity();
        console.info(
          `[tutor-apply] wbsid=${whiteboardSessionId} wba=${applyId} author=student action=apply-v2-complete page=${targetId} mergedCount=${merged.length} writeToCanvas=true`
        );
        return { recordScene: merged };
      }
      const skipReason = eraserActive ? "eraser-deferred" : "off-target";
      console.info(
        `[tutor-apply] wbsid=${whiteboardSessionId} wba=${applyId} author=student action=apply-v2-complete page=${targetId} mergedCount=${merged.length} writeToCanvas=false reason=${skipReason}`
      );
      return { record: "skip" };
    },
    [markWbActivity, role, shouldDropRemoteElement, whiteboardSessionId]
  );

  useEffect(() => {
    if (role !== "tutor") return;
    if (!syncUrl || !encryptionKey) return;
    const client = createWhiteboardSyncClient({
      url: syncUrl,
      roomId: whiteboardSessionId,
      encryptionKeyBase64Url: encryptionKey,
      role: "tutor",
      // Phase 4c: same peerId is threaded into useLiveAV() below so
      // the presence + signaling envelopes match the mesh's
      // polite/impolite role assignment.
      peerId: localPeerId,
      localPeerLabel,
      onNewRemotePeer: () => {
        void tutorResyncOnNewRemotePeerRef.current();
      },
    });
    syncClientRef.current = client;
    setSyncReady(true);
    return () => {
      client.disconnect();
      syncClientRef.current = null;
      setSyncReady(false);
    };
  }, [
    role,
    encryptionKey,
    syncUrl,
    whiteboardSessionId,
    localPeerId,
    localPeerLabel,
  ]);

  // ---------------------------------------------------------------
  // Student sync client lifecycle (role="student" only)
  // ---------------------------------------------------------------

  // Step 1: read encryption key (student-only; tutor uses useEncryptionKeyInHash above).
  //
  // Primary: URL hash (#k=…). This is the happy path — student arrived
  // with the link the tutor shared.
  //
  // Fallback: sessionStorage[JOIN_HASH_STORAGE_PREFIX + whiteboardSessionId].
  // JoinAuthGate saves the hash here before redirecting to /students/login
  // so that the post-login-redirect path (where the browser strips the
  // fragment) can still recover the key. React runs child effects before
  // parent effects, so this effect fires BEFORE JoinHashRestorer (parent)
  // can restore the hash — we must read sessionStorage ourselves here.
  useEffect(() => {
    if (role !== "student") return;

    // --- primary: URL hash ---
    let k = readStudentKeyFromHash();
    let keySource: "hash" | "sessionStorage" | "missing" = "missing";
    if (k) {
      keySource = "hash";
    } else {
      // --- fallback: sessionStorage (post-login-redirect path) ---
      try {
        const stored = sessionStorage.getItem(
          JOIN_HASH_STORAGE_PREFIX + whiteboardSessionId
        );
        if (stored) {
          const ssParams = new URLSearchParams(
            stored.startsWith("#") ? stored.slice(1) : stored
          );
          const fromSs = ssParams.get("k");
          if (fromSs && fromSs.length >= 16) {
            k = fromSs;
            keySource = "sessionStorage";
            // Consume the entry so a subsequent refresh doesn't re-read it.
            sessionStorage.removeItem(JOIN_HASH_STORAGE_PREFIX + whiteboardSessionId);
            // Restore the hash so that any code that reads window.location.hash
            // later (including JoinHashRestorer, which will find a non-empty hash
            // and skip) sees the canonical key.
            window.location.hash = stored.startsWith("#") ? stored.slice(1) : stored;
          }
        }
      } catch {
        /* sessionStorage unavailable — stay on missing path */
      }
    }

    wjgLog("key_read", { key_source: keySource });
    if (!k) {
      setStudentKeyMissing(true);
      wjgLog("key_missing");
      return;
    }
    setStudentEncryptionKey(k);
    wjgLog("key_ok");
  }, [role, wjgLog, whiteboardSessionId]);

  useEffect(() => {
    if (role !== "student") return;
    wjgLog("mount", { role: "student" });
  }, [role, wjgLog]);

  // Step 2: create sync client once key + conditions are met
  useEffect(() => {
    if (role !== "student") return;
    if (!studentEncryptionKey) return;
    if (joinUnavailableReason !== null) return;
    if (hasLeft) return;
    if (!syncUrl) return;
    const syncPresenceLabel = `Student · ${localPeerId.replace(/-/g, "").slice(0, 6)}`;
    const client = createWhiteboardSyncClient({
      url: syncUrl,
      roomId: whiteboardSessionId,
      encryptionKeyBase64Url: studentEncryptionKey,
      role: "student",
      peerId: localPeerId,
      localPeerLabel: syncPresenceLabel,
      // identity-peerid workstream: broadcast identity fields so peers can
      // detect dual-device conflicts (tutor sees one tile; older device self-bumps).
      ...(identityKey !== undefined ? { localIdentityKey: identityKey } : {}),
      localJoinedAt,
    });
    setStudentSyncClient(client);
    setStudentConnected(client.isConnected());
    wjgLog("sync_connect");
    const offConnect = client.onConnect(() => {
      setStudentConnected(true);
      wjgLog("sync_connect");
    });
    const offDisconnect = client.onDisconnect(() => {
      setStudentConnected(false);
      wjgLog("sync_disconnect");
    });
    const offPeers = client.onPeerCountChange((n) => setStudentOtherPeerCount(n));
    return () => {
      offConnect();
      offDisconnect();
      offPeers();
      client.disconnect();
      setStudentSyncClient(null);
      setStudentConnected(false);
      wjgLog("sync_disconnect");
    };
  }, [
    role,
    studentEncryptionKey,
    syncUrl,
    whiteboardSessionId,
    localPeerId,
    joinUnavailableReason,
    hasLeft,
    wjgLog,
  ]);

  // identity-peerid workstream: dual-device takeover detection.
  // Subscribe to room peer changes and detect when another device with the
  // same identityKey has a strictly newer joinedAt (or lexicographically
  // greater peerId as a tiebreak). When true, this device is stale —
  // disconnect sync/A/V and show the "you joined on another device" screen.
  //
  // Invariant: same peerId = same device (sessionStorage-backed OR
  // localStorage-derived deterministic id) = reload = NOT a takeover.
  // Only a DIFFERENT peerId with same identityKey triggers takeover.
  useEffect(() => {
    if (role !== "student" || !studentSyncClient) return;
    const myParsed = parseStudentPeerId(localPeerId);
    if (!myParsed) return; // Not identity-derived — no identity features, skip.

    const unsub = studentSyncClient.onRoomPeersChange((peers) => {
      for (const peer of peers) {
        if (peer.role !== "student") continue;
        if (peer.peerId === localPeerId) continue; // skip self (shouldn't appear; guard)
        if (!peer.identityKey || peer.identityKey !== myParsed.identityKey) continue;
        // Same identityKey, different peerId = different device, same learner.
        const peerJoinedAt = peer.joinedAt ?? 0;
        const isNewerDevice =
          peerJoinedAt > localJoinedAt ||
          (peerJoinedAt === localJoinedAt && peer.peerId > localPeerId);
        if (isNewerDevice) {
          console.log(
            `[wjg] wjg=${localPeerId.slice(-8)} wbsid=${whiteboardSessionId} action=device_superseded by=${peer.peerId} theirJoinedAt=${peerJoinedAt} myJoinedAt=${localJoinedAt}`
          );
          setDeviceSuperseded(true);
          // Disconnect from sync to stop competing for presence.
          // The A/V mesh (useLiveAV) will naturally quiesce once sync is torn
          // down (no more onRoomPeersChange callbacks for new peer additions).
          studentSyncClient.disconnect();
          return; // No need to check other peers.
        }
      }
    });
    return unsub;
  }, [role, studentSyncClient, localPeerId, localJoinedAt, whiteboardSessionId]);

  const [orgForceEnd, setOrgForceEnd] = useState<{ atMs: number; sentence: string } | null>(null);
  const orgForceEndFiredRef = useRef(false);
  const readOrgForceEndNotice = (
    data: { forceEndAt?: string | null; pillSentence?: string | null }
  ) => {
    if (!data.forceEndAt || !data.pillSentence) {
      setOrgForceEnd(null);
      return;
    }
    const atMs = Date.parse(data.forceEndAt);
    if (!Number.isFinite(atMs)) {
      setOrgForceEnd(null);
      return;
    }
    setOrgForceEnd({ atMs, sentence: data.pillSentence });
  };

  // Learner device (C3c): the server's mode + capabilities for this session. Separate from the tutor's
  // waiting-room mode and capture capabilities so nothing here can arm a recorder on the learner device.
  const [learnerView, setLearnerView] = useState<{
    sessionMode: CapabilitySessionMode;
    sessionCapabilities: SessionCapabilities | null;
  }>(() => ({ sessionMode: learnerSessionMode, sessionCapabilities: learnerSessionCapabilities }));

  /** One join-timer answer (either auth branch). Phase, mode and capabilities land in one render. */
  const adoptJoinTimerAnswer = (data: JoinTimerAnswer) => {
    if (data.live === false) {
      const reason = joinUnavailableReasonFromServer(data.reason);
      setJoinUnavailableReason(reason);
      wjgLog("session_ended", { reason });
      return;
    }
    readOrgForceEndNotice(data);
    const treatAsLive =
      data.live === true ||
      (data.live === undefined && typeof data.activeMs === "number");
    if (!treatAsLive) return;
    if (typeof data.activeMs === "number") setStudentServerActiveMs(data.activeMs);
    if (data.lastActiveAt !== undefined) {
      setStudentServerLastActiveAtMs(
        data.lastActiveAt ? new Date(data.lastActiveAt).getTime() : null
      );
    }
    // PENDING→ACTIVE transition: update local phase when the server reports ACTIVE.
    if (data.sessionPhase === "ACTIVE") {
      setSessionPhase((prev) => (prev === "PENDING" ? "ACTIVE" : prev));
    }
    setLearnerView((prev) => {
      const sessionMode =
        data.sessionMode === "LIVE" || data.sessionMode === "IN_PERSON" || data.sessionMode === "UNKNOWN"
          ? data.sessionMode
          : prev.sessionMode;
      const sessionCapabilities = data.sessionCapabilities ?? prev.sessionCapabilities;
      if (
        sessionMode === prev.sessionMode &&
        JSON.stringify(sessionCapabilities) === JSON.stringify(prev.sessionCapabilities)
      ) {
        return prev;
      }
      return { sessionMode, sessionCapabilities };
    });
  };
  const adoptJoinTimerAnswerRef = useRef(adoptJoinTimerAnswer);
  adoptJoinTimerAnswerRef.current = adoptJoinTimerAnswer;

  // Student clock tick (drives student timer display)
  useEffect(() => {
    if (role !== "student") return;
    const id = setInterval(() => setStudentNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, [role]);

  // Student join-timer poll — token path (legacy /w/[joinToken] and redirect bridge)
  useEffect(() => {
    if (role !== "student") return;
    if (!pathJoinToken) return;
    if (joinUnavailableReason !== null) return;
    const refresh = async () => {
      try {
        const res = await fetch(
          `/api/whiteboard/${encodeURIComponent(whiteboardSessionId)}/join-timer?token=${encodeURIComponent(pathJoinToken)}`,
          { cache: "no-store", credentials: "same-origin" }
        );
        if (!res.ok) {
          if (res.status === 404) {
            // 404 during PENDING = session was deleted (cancel=delete path).
            // 404 outside PENDING = genuinely unknown/bad link.
            const reason: JoinUnavailableReason =
              sessionPhaseRef.current === "PENDING" ? "session_canceled" : "link_invalid";
            setJoinUnavailableReason((prev) => prev ?? reason);
            wjgLog("session_ended", { reason });
          }
          return;
        }
        adoptJoinTimerAnswerRef.current((await res.json()) as JoinTimerAnswer);
      } catch (err) {
        console.warn(
          `[wjg] wjg=${studentWjgId} wbsid=${whiteboardSessionId} action=join_timer_poll_error`,
          err
        );
      }
    };
    void refresh();
    const t = setInterval(() => void refresh(), 3_500);
    return () => clearInterval(t);
  }, [role, pathJoinToken, whiteboardSessionId, joinUnavailableReason, wjgLog]);

  // Student join-timer poll — learner-session path (/join/[sessionId], no join token)
  useEffect(() => {
    if (role !== "student") return;
    if (pathJoinToken) return; // token path handles this case
    if (joinUnavailableReason !== null) return;
    const refresh = async () => {
      try {
        const res = await fetch(
          `/api/whiteboard/${encodeURIComponent(whiteboardSessionId)}/join-timer`,
          { cache: "no-store", credentials: "same-origin" }
        );
        if (!res.ok) {
          if (res.status === 404) {
            // 404 during PENDING = session was deleted (cancel=delete path).
            // 404 outside PENDING = genuinely unknown/bad link.
            const reason: JoinUnavailableReason =
              sessionPhaseRef.current === "PENDING" ? "session_canceled" : "link_invalid";
            setJoinUnavailableReason((prev) => prev ?? reason);
            wjgLog("session_ended", { reason });
          }
          return;
        }
        adoptJoinTimerAnswerRef.current((await res.json()) as JoinTimerAnswer);
      } catch (err) {
        console.warn(
          `[wjg] wjg=${studentWjgId} wbsid=${whiteboardSessionId} action=join_timer_poll_error`,
          err
        );
      }
    };
    void refresh();
    const t = setInterval(() => void refresh(), 3_500);
    return () => clearInterval(t);
  }, [role, pathJoinToken, whiteboardSessionId, joinUnavailableReason, wjgLog]);

  // Student-side relay wind-down — subscribe to "session_ending" from the tutor's
  // sync client. This fires immediately on End confirm, so the student sees
  // "Session has ended" without waiting for the join-timer poll (~3.5 s).
  // The join-timer poll remains as durable backup truth (endedAt is canonical).
  useEffect(() => {
    if (role !== "student" || !studentSyncClient) return;
    const unsub = studentSyncClient.onRemoteSessionLifecycle((_fromPeerId, type) => {
      if (type === "session_ending") {
        setJoinUnavailableReason((prev) => prev ?? "session_ended");
        wjgLog("session_ended", { reason: "relay_signal" });
      }
    });
    return unsub;
  }, [role, studentSyncClient, wjgLog]);

  // ---------------------------------------------------------------
  // Recording lifecycle (audio + whiteboard composed)
  // ---------------------------------------------------------------
  //
  // `userWantsRecording` is recording intent (PRESARAH-1: always armed at
  // session activation; cleared only on end-session). Actual `recordingActive`
  // is the AND of intent + phase + consent + presence — see derivations below.

  const [userWantsRecording, setUserWantsRecording] = useState(
    initialUserWantsRecording
  );

  // WS-I hydration gate: React event handlers are not attached until after
  // client-side hydration. Without this, Playwright (and any other automation)
  // can click the mic button from SSR HTML before the React onClick fires —
  // the click is a DOM-level no-op, tutorRecordingMutedRef stays false, and
  // the graph builds with ref=false → gain=1 (the pre-hydration click bug).
  // clientMounted starts false (matching SSR), becomes true in the first
  // useEffect. Mic controls are disabled until then, so Playwright's
  // actionability check waits for the button to enable (which happens before
  // the mic graph is built), ensuring the click fires post-hydration.
  const clientMounted = useHydrated();

  // Session phase gate — PENDING = waiting room (A/V mesh live, but
  // capture + billing timer inert); ACTIVE = tutor has clicked Start.
  // Tutor flips PENDING→ACTIVE via activateSessionLive (below).
  // Default is ACTIVE so all pre-phase callers (tests, student path)
  // are unaffected.
  const [sessionPhase, setSessionPhase] = useState<"PENDING" | "ACTIVE">(
    initialSessionPhase
  );
  // Mutable ref kept in sync with sessionPhase so poll callbacks can read
  // the current phase without stale closure values (not in their deps arrays).
  const sessionPhaseRef = useRef<"PENDING" | "ACTIVE">(initialSessionPhase);
  sessionPhaseRef.current = sessionPhase;
  const phaseActive = sessionPhase === "ACTIVE";

  // Waiting-room mode — LIVE (remote) or IN_PERSON (student beside tutor).
  // Initialized from the prop (DB value at SSR time); tutor can toggle
  // before clicking Start. Persisted to DB at activation time.
  const [sessionMode, setSessionMode] = useState<WtrSessionMode>(
    initialSessionMode === "IN_PERSON" || onlineBlockedReason ? "IN_PERSON" : "LIVE"
  );
  // The mode the overlay shows and Start sends. When online cannot start, in person is the only offered mode, so
  // it is what is pressed: derived here (a render-time fact), never flipped by an effect, and never counted as a
  // choice (`modeChosen` stays false until the tutor toggles; pressing Start is what sends the mode).
  const overlaySessionMode: WtrSessionMode = onlineBlockedReason ? "IN_PERSON" : sessionMode;

  // Consent wave C3b (§ 4.1): the waiting room's mode is UNKNOWN until the tutor picks one (the overlay's default
  // highlight is not a choice). Once Start answers, its refrozen capabilities are adopted and nothing derived from
  // page-load consent arms anything after that.
  const [modeChosen, setModeChosen] = useState(initialSessionPhase !== "PENDING");
  const [adoptedCapabilities, setAdoptedCapabilities] = useState<SessionCapabilities | null>(null);
  const capabilityMode: CapabilitySessionMode = phaseActive || modeChosen ? sessionMode : "UNKNOWN";
  const { sessionCapabilities, micAcquire: tutorMicAcquire } = useMemo(() => {
    if (adoptedCapabilities) {
      return { sessionCapabilities: adoptedCapabilities, micAcquire: adoptedCapabilities.mic.acquire };
    }
    // Capture, banner and board policy follow the selected mode (M-3); the mic waits for an explicit choice.
    return {
      sessionCapabilities: deriveSessionCapabilities({ ...initialConsentInput, sessionMode }),
      micAcquire: deriveSessionCapabilities({ ...initialConsentInput, sessionMode: capabilityMode }).mic.acquire,
    };
  }, [adoptedCapabilities, initialConsentInput, sessionMode, capabilityMode]);
  const audioCapturePolicy = sessionCapabilities.audio.mode;
  const sessionCapabilitiesRef = useRef(sessionCapabilities);
  sessionCapabilitiesRef.current = sessionCapabilities;
  // A learner page without server capabilities (token-only DOM harness) keeps the pre-consent mic.
  // B11: once the student's join-unavailable screen ("Session has ended") is up there is no A/V UI, so the
  // mic capability goes to "no" — the recorder hook's own mic acquisition releases its stream on that flip.
  const micAcquireForRole: MicAcquire =
    role === "tutor"
      ? tutorMicAcquire
      : joinUnavailableReason !== null
        ? "no"
        : (learnerView.sessionCapabilities?.mic.acquire ?? "yes");
  const micLocked = micRequestBlockedReason(micAcquireForRole) !== null;
  const tutorMicLocked = role === "tutor" && micLocked;
  const studentMicLocked = role === "student" && micLocked;

  const recordingOffLines = useMemo(() => {
    if (role === "student") {
      const caps = learnerView.sessionCapabilities;
      if (!caps) return [];
      return recordingOffBannerLines({
        audience: "student",
        audioMode: caps.audio.mode,
        whiteboardOff: caps.off.includes("whiteboard"),
        notesOff: caps.off.includes("notes"),
      });
    }
    // Before a type is chosen, nothing is saved yet: the highlighted mode is not a choice.
    const caps =
      adoptedCapabilities ??
      deriveSessionCapabilities({
        ...initialConsentInput,
        sessionMode: phaseActive || modeChosen ? sessionMode : "UNKNOWN",
      });
    return recordingOffBannerLines({
      audience: "tutor",
      audioMode: caps.audio.mode,
      whiteboardOff: caps.off.includes("whiteboard"),
      notesOff: caps.off.includes("notes"),
    });
  }, [
    role,
    learnerView.sessionCapabilities,
    adoptedCapabilities,
    initialConsentInput,
    phaseActive,
    modeChosen,
    sessionMode,
  ]);
  const recordingOffBanner =
    recordingOffLines.length > 0 ? (
      <Banner tone="warning" testId="wb-audio-consent-banner">
        {recordingOffLines.map((line) => (
          <p key={line} style={{ margin: 0 }}>
            {line}
          </p>
        ))}
      </Banner>
    ) : null;

  const [audioConsentDraftCleared, setAudioConsentDraftCleared] =
    useState(false);

  // True while startWhiteboardSession is in-flight (prevents double-tap).
  const [isStarting, setIsStarting] = useState(false);
  const [sessionStartError, setSessionStartError] = useState<string | null>(null);
  const [isCancelling, setIsCancelling] = useState(false);
  const [cancelError, setCancelError] = useState<string | null>(null);
  // Owned here so a WaitingRoomOverlay remount cannot drop the confirm step.
  const [showCancelConfirm, setShowCancelConfirm] = useState(false);

  const sync = syncReady ? syncClientRef.current : null;

  // Peer count (= number of OTHER peers; >=1 means a student joined).
  const [peerCount, setPeerCount] = useState(0);

  useEffect(() => {
    if (!sync) return;
    const off = sync.onPeerCountChange((count) => {
      setPeerCount(count);
    });
    return off;
  }, [sync]);

  // Tutor's own socket state (independent of gated recording).
  const [tutorSyncConnected, setTutorSyncConnected] = useState(false);

  useEffect(() => {
    if (!sync) {
      setTutorSyncConnected(false);
      return;
    }
    const off1 = sync.onConnect(() => setTutorSyncConnected(true));
    const off2 = sync.onDisconnect(() => setTutorSyncConnected(false));
    setTutorSyncConnected(sync.isConnected());
    return () => {
      off1();
      off2();
    };
  }, [sync]);
  // ---------------------------------------------------------------
  // Student canvas sync + loading guard (role="student")
  // Hooks called unconditionally; gated via arguments per rules-of-hooks.
  // ---------------------------------------------------------------

  const onStudentRemoteHydrateResult = useCallback(
    (result: HydrateRemoteImageFilesResult) => {
      if (result.fetchFailed.length > 0) {
        setStudentMaterialNotice("load");
        setDismissedStudentMaterialNotice(false);
        return;
      }
      if (result.missingAssetUrlFileIds.length > 0) {
        setStudentMaterialNotice((prev) => (prev === "load" ? "load" : "missing"));
        setDismissedStudentMaterialNotice(false);
      }
    },
    []
  );

  // Loading guard (student). wjgLog is a no-op for role="tutor" so safe to call always.
  const {
    initialData: studentInitialData,
    stuckLoading,
    showLoadingGuardBanner,
    dismissStuckLoading,
    reloadFromGuard,
    markLoadingCleared,
  } = useExcalidrawLoadingGuard({ excalidrawAPI, wjgLog });

  const {
    onCanvasChange: studentOnCanvasChange,
    syncActivePageElements,
    snapToTutorView,
    getPageBroadcastExtras: getStudentPageBroadcastExtras,
    pageList: studentPageList,
    activePageId: studentActivePageId,
    activePageIdRef: studentActivePageIdRef,
    applyingRemoteRef: studentApplyingRemoteRef,
    tutorStreamReady,
    followViewLockContainerRef,
  } = useStudentWhiteboardCanvas(
    // For role="tutor", null keeps this hook inert (mutually exclusive with recorder sync-ingest)
    role === "student" ? studentSyncClient : null,
    excalidrawAPI,
    role === "student" ? onStudentRemoteHydrateResult : undefined,
    role === "student"
      ? {
          joinToken: pathJoinToken,
          whiteboardSessionId,
          followTutorView: !independentView,
          followDebugTelemetry,
          onViewportApplied: (camera) => {
            viewportFlushNowRef.current?.(camera);
          },
        }
      : undefined
  );

  const setWbCanvasRef = useCallback(
    (node: HTMLDivElement | null) => {
      wbCanvasRef.current = node;
      if (role === "student") {
        followViewLockContainerRef(node);
      }
    },
    [followViewLockContainerRef, role]
  );

  // Fast-poll trigger: if the tutor disconnects from the sync room while the
  // student is in PENDING (waiting room), immediately ping the join-timer
  // instead of waiting up to 3.5 s. This catches cancel-while-waiting faster.
  const tutorWasEverPresentRef = useRef(false);
  useEffect(() => {
    if (role !== "student") return;
    if (sessionPhase !== "PENDING") return;
    if (joinUnavailableReason !== null) return;
    if (studentOtherPeerCount >= 1) {
      tutorWasEverPresentRef.current = true;
      return;
    }
    if (!tutorWasEverPresentRef.current) return; // never seen tutor — not a drop
    // Tutor was present, now gone: immediately check whether the session was canceled.
    void fetch(
      `/api/whiteboard/${encodeURIComponent(whiteboardSessionId)}/join-timer`,
      { cache: "no-store", credentials: "same-origin" }
    ).then(async (res) => {
      if (res.status === 404) {
        setJoinUnavailableReason((prev) => prev ?? "session_canceled");
        wjgLog("session_ended", { reason: "session_canceled" });
      } else if (res.ok) {
        const data = (await res.json()) as { live?: boolean; reason?: string };
        if (data.live === false) {
          const r = data.reason;
          const mapped: JoinUnavailableReason =
            r === "session_ended" ? "session_ended" : "session_canceled";
          setJoinUnavailableReason((prev) => prev ?? mapped);
          wjgLog("session_ended", { reason: mapped });
        }
      }
    }).catch(() => {
      // fast poll failure is fine — regular 3.5s poll handles recovery
    });
  }, [role, sessionPhase, studentOtherPeerCount, joinUnavailableReason, whiteboardSessionId, wjgLog]);

  // Board-wait banner: student connected but no tutor stream after 8s
  useEffect(() => {
    if (role !== "student") return;
    if (!studentConnected || studentOtherPeerCount < 1) {
      setBoardWaitElapsed(false);
      return;
    }
    if (tutorStreamReady) {
      setBoardWaitElapsed(false);
      return;
    }
    const t = window.setTimeout(() => setBoardWaitElapsed(true), 8000);
    return () => clearTimeout(t);
  }, [role, studentConnected, studentOtherPeerCount, tutorStreamReady]);

  useEffect(() => {
    if (role !== "student") return;
    if (studentConnected && studentOtherPeerCount >= 1) {
      markLoadingCleared("remote_scene");
    }
  }, [role, studentConnected, studentOtherPeerCount, markLoadingCleared]);

  useEffect(() => {
    if (role !== "student") return;
    if (tutorStreamReady) {
      markLoadingCleared("remote_scene");
    }
  }, [role, tutorStreamReady, markLoadingCleared]);

  const effectivePointerSync =
    role === "student" ? studentSyncClient : sync;
  const syncConnectedForExtras =
    role === "student" ? studentConnected : tutorSyncConnected;

  // Laser + live cursor overlays (separate wire kinds; shared collaborators map)
  useCollaboratorLiveCursors(
    effectivePointerSync,
    excalidrawAPI,
    role === "student" ? studentApplyingRemoteRef : applyingRemoteToCanvasRef,
    role === "student" ? studentActivePageIdRef : activePageIdRef
  );

  useActiveEmbeddableRebind(excalidrawAPI);

  const peerPageView = usePeerPageViewState(effectivePointerSync, role);
  const fitPeerViewRef = useRef(peerPageView);
  fitPeerViewRef.current = peerPageView;
  useEffect(() => {
    emitFitPeerView();
  }, [peerPageView]);
  useViewportWireBroadcast({
    enabled: role === "student" && Boolean(studentSyncClient),
    sync: studentSyncClient,
    excalidrawAPI,
    activePageIdRef: studentActivePageIdRef,
    canvasMountRef: wbCanvasRef,
    flushNowRef: viewportFlushNowRef,
    viewLocked: role === "student" ? !independentView : undefined,
  });
  useInvertWheelZoom({ canvasMountRef: wbCanvasRef });
  const sessionChat = useSessionChat(
    effectivePointerSync,
    syncConnectedForExtras
  );
  //
  //   bothPartiesInRoomSync  — sync-socket presence only (peerCount ≥ 1).
  //                            Drives: board-syncing UX, split-brain
  //                            detection, gate-timeout trigger.
  //
  //   bothPartiesInRoom      — WebRTC reachable (peerConnectionState=connected
  //                            AND iceConnectionState âˆˆ {connected,completed}).
  //                            Drives: billing pings and session timer. Debounced
  //                            on loss to avoid timer flicker on brief ICE blips.
  //                            lifecycleParticipants (FSM/recording gate) has its
  //                            own parallel debounce effect declared below liveAv.
  //
  // The split-brain scenario: bothPartiesInRoomSync=true but bothPartiesInRoom=false.
  // In that case the UI shows a warning banner and recording pauses.
  const bothPartiesInRoomSync = tutorSyncConnected && peerCount >= 1;

  const [bothPartiesInRoom, setBothPartiesInRoom] = useState(false);

  // Sticky latch: once both parties have truly established a WebRTC call
  // this session, future "auto-pauses" are reconnect waits, not first-join
  // waits. Latched on WebRTC reachability (NOT sync-join) so the initial
  // connecting window (sync socket up, ICE not yet established) does NOT
  // trigger the "Student disconnected — recording paused" state.
  //
  // The latch itself lives here; the write happens below (after liveAv is
  // declared) because it reads liveAv.reachableParticipants. Placing the
  // ref declaration here keeps the render-order constraints visible.
  const everBothPresentRef = useRef(false);

  // Start-button latch: once the student achieves real A/V reachability
  // (bothPartiesInRoom), keep Start enabled even if ICE briefly flaps.
  // Without this, a transient ICE drop re-disables the button while the
  // student is genuinely present — "dead Start button" on real hardware.
  // Written synchronously in the render body (idempotent latch — only
  // ever set to true, never cleared) so no separate effect is needed.
  // The write appears below in the overlay-props section where
  // bothPartiesInRoom and phaseActive are both in scope.
  const studentHasConnectedOnceRef = useRef(false);

  // UI-honesty: "Student connected — syncing board…" for a brief window
  // after a student joins. The relay socket being up does NOT mean the
  // student has received and applied the welcome push yet. After 5 s the
  // pill graduates to the positive green "Student connected" label. This is
  // a conservative bound — the actual welcome push completes in < 2 s on
  // a healthy connection; the extra time covers slow devices and mobile.
  // Uses sync presence (not WebRTC) — board sync is relay-level, not WebRTC.
  const [boardSyncing, setBoardSyncing] = useState(false);
  const boardSyncingTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    if (bothPartiesInRoomSync) {
      setBoardSyncing(true);
      if (boardSyncingTimerRef.current !== null) {
        clearTimeout(boardSyncingTimerRef.current);
      }
      boardSyncingTimerRef.current = setTimeout(() => {
        boardSyncingTimerRef.current = null;
        setBoardSyncing(false);
      }, 5000);
    } else {
      // Student disconnected (sync): reset so the next join shows the syncing state.
      if (boardSyncingTimerRef.current !== null) {
        clearTimeout(boardSyncingTimerRef.current);
        boardSyncingTimerRef.current = null;
      }
      setBoardSyncing(false);
    }
    return () => {
      if (boardSyncingTimerRef.current !== null) {
        clearTimeout(boardSyncingTimerRef.current);
        boardSyncingTimerRef.current = null;
      }
    };
  }, [bothPartiesInRoomSync]);

  const allowRecordSoloUntilStudentJoin =
    typeof process !== "undefined" &&
    process.env.NEXT_PUBLIC_WB_RECORD_SOLO_UNTIL_STUDENT === "1";

  // Phase 1a Pillar 1: replace the Phase-0 `deriveRecordingPresence`
  // helper with the multi-stream / multi-participant lifecycle FSM.
  // Same observable behaviour for the 1:1 case Sarah uses today; the
  // FSM is structurally ready for group sessions and the Phase-1b
  // outbox. Inputs:
  //
  //  - `participants`        — synthesised peer-id Set sized by the
  //                            sync-client peerCount. Until Phase 4
  //                            wires real per-peer ids, the ids are
  //                            stable per-render placeholders; the
  //                            FSM only consumes `.size`.
  //  - `everHadParticipants` — driven by the existing
  //                            `everBothPresentRef` latch.
  //  - `soloEnabled`         — surfaces the
  //                            NEXT_PUBLIC_WB_RECORD_SOLO_UNTIL_STUDENT
  //                            grace window the workspace already
  //                            honored. The FSM does the AND with
  //                            `!everHadParticipants` itself.
  //  - `inputStreams`        — for Phase 1a the only stream the
  //                            workspace knows about is the tutor
  //                            mic, and only while the tutor wants
  //                            recording. Marked `ok` because the
  //                            audio bridge owns liveness today;
  //                            Phase 1b/4 will wire real health.
  //  - `networkOk`           — kept `true` (default) so we don't
  //                            introduce new pause behaviour in
  //                            Phase 1a. Phase 1b/4 will plumb
  //                            `navigator.onLine` + sync-transport
  //                            health through here.
  //  - `endIntent`           — undefined (Phase 1b wires the End
  //                            flow through the FSM).
  // ---------------------------------------------------------------
  // Audio recording hook (must come before liveAv so we can pass
  // localMicStream to useLiveAV to avoid double getUserMedia)
  // ---------------------------------------------------------------
  // NOTE: lifecycleParticipants (FSM input from reachableParticipants)
  // lives below the `const liveAv = useLiveAV(...)` declaration because
  // it reads liveAv.reachableParticipants in its dependency array.

  /**
   * WS-B: the interrupted-recording draft found on mount. It is ENQUEUED into the upload
   * outbox automatically (no tutor click); this state only drives the informational
   * "we recovered N:NN of audio" banner.
   */
  const [audioDraftRecovery, setAudioDraftRecovery] =
    useState<DraftSegmentRow | null>(null);
  /** Set when the recovered audio could not be handed to the upload queue. The draft stays in IDB. */
  const [audioDraftRecoveryFailed, setAudioDraftRecoveryFailed] =
    useState<DraftSegmentRow | null>(null);
  /**
   * Recovery scan runs once per mount (plus one deferred re-scan when Web Locks are unavailable
   * and the draft still looks fresh). A later re-run would find the LIVE segment's draft.
   */
  const audioDraftScanDoneRef = useRef(false);

  /**
   * p3-clock: monotonic-clock accessor, read by callbacks that are defined
   * BEFORE the clock itself. `useAudioMsClock` depends on `wbSignal`, which
   * depends on the FSM, which is declared far below `useAudioRecorder`; this
   * ref breaks that ordering cycle (same pattern as
   * `recorderRecordViewportRef`). Assigned once `getAudioMs` exists.
   */
  const getAudioMsRef = useRef<() => number>(() => 0);

  /**
   * p3-clock: monotonic session-clock offset (ms) at the START of the
   * audio segment currently being recorded. Carried forward as each
   * segment finishes so the transcription producer stamps a real
   * `recordingTimeOffsetMs` off the single session clock — superseding the
   * Phase-1 wall-clock approximation (which advanced during pauses). Because
   * the clock is pause-aware, a disconnect gap collapses to a single offset.
   */
  const audioSegmentStartOffsetMsRef = useRef(
    initialPersistedState && initialPersistedState.recordingSegmentCount > 0
      ? Math.max(0, initialActiveMs)
      : 0
  );

  /**
   * Hand `useAudioRecorder` a callback that drops every finished
   * segment into the IndexedDB outbox. From Commit 4 on, the
   * workspace doesn't need to track in-flight Promises here — the
   * outbox owns the segment lifecycle and the audio bridge observes
   * outbox state directly to drive End-session UI copy.
   *
   * On auto-rollover (VAD cuts), the hook passes local bytes only — the
   * outbox persists them at cut (`blobRemoteUrl: null`) and the worker
   * uploads from IndexedDB (WS-N, mirrors remote-stream-recorder). On the
   * final/tail segment the hook still uploads inline and passes
   * `blobRemoteUrl` through on enqueue.
   */
  const onWorkspaceAudioRecorded = useCallback(
    async (
      audioSeg: {
        blobUrl?: string;
        mimeType: string;
        sizeBytes: number;
        blob?: Blob;
        durationSeconds?: number;
      },
      meta?: { autoRollover?: boolean; segmentId?: string }
    ) => {
      // Use the draft's own segment id when the recorder passes it: a draft recovered after a kill
      // between this enqueue and the draft clear below then dedupes onto THIS row (outbox key is
      // session/stream/segmentId) instead of uploading the same audio twice.
      const segmentId =
        meta?.segmentId ??
        (typeof globalThis.crypto?.randomUUID === "function"
          ? globalThis.crypto.randomUUID()
          : `seg-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`);

      // p3-clock: capture THIS segment's start offset and advance the
      // carried-forward anchor SYNCHRONOUSLY at callback entry — before any
      // `await`. Two callbacks can be in flight at once (an autoRollover
      // segment and the final End-session segment), and doing the read +
      // advance across an `await` boundary would let them interleave and
      // invert their offsets. Reading here (segment END, pre-upload-latency)
      // also gives a tighter end value than reading after enqueue. On enqueue
      // failure the offset is still consumed, which is correct: the segment
      // occupied real session time regardless of upload outcome, so the next
      // segment's start is unaffected. First segment = 0.
      const recordingTimeOffsetMs = audioSegmentStartOffsetMsRef.current;
      audioSegmentStartOffsetMsRef.current = getAudioMsRef.current();

      try {
        const outbox = getOrCreateUploadOutbox();
        await outbox.enqueue({
          sessionId: whiteboardSessionId,
          // Phase 1b hardcodes the tutor mic stream here — Phase 4
          // will pass `studentMicStreamId(peerId)` for student
          // capture by mapping over peer connections, not by
          // adding a new code path.
          streamId: TUTOR_MIC_STREAM_ID,
          segmentId,
          blobLocalRef: audioSeg.blob ?? null,
          blobRemoteUrl: audioSeg.blobUrl ?? null,
          mimeType: audioSeg.mimeType,
          sizeBytes: audioSeg.sizeBytes,
          recordingTimeOffsetMs,
          ...(typeof audioSeg.durationSeconds === "number" &&
            audioSeg.durationSeconds > 0 && {
              durationSeconds: audioSeg.durationSeconds,
            }),
          // Outbox segment ordering key stays WALL-CLOCK on purpose: it is
          // the sort key for the single mixdown replay stream (End-session
          // orders by audioStartedAtMs), it must stay consistent with the
          // draft-recovery path (which persists a wall-clock firstChunkMs and
          // survives refresh), and per-speaker transcription lanes — not the
          // mixdown — carry the monotonic offset (recordingTimeOffsetMs) that
          // p3-finalize merges by. Switching this to the monotonic clock is
          // deferred until cross-stream replay ordering needs it (would
          // require converting the draft path in lockstep).
          audioStartedAtMs: Date.now(),
        });
        try {
          const draftStore = getOrCreateRecordingDraftStore();
          // Only this segment's draft: after a rollover the row may already be the NEW segment's.
          await draftStore.clearIfSegment(whiteboardSessionId, TUTOR_MIC_STREAM_ID, segmentId);
        } catch (clearErr) {
          console.warn(
            `[WhiteboardWorkspaceClient] wbsid=${whiteboardSessionId} draft clear after enqueue failed`,
            clearErr
          );
        }
      } catch (err) {
        // Never throw — useAudioRecorder.onRecorded swallows the
        // return value; surfacing this as a banner would race with
        // the outbox's own "failed" state. Log + carry on.
        console.error(
          `[WhiteboardWorkspaceClient] wbsid=${whiteboardSessionId} outbox.enqueue failed`,
          err
        );
      }
    },
    [whiteboardSessionId]
  );

  const workspaceAudio = useAudioRecorder({
    studentId,
    onRecorded: onWorkspaceAudioRecorded,
    avLogSessionId: whiteboardSessionId,
    recordingDraft:
      audioCapturePolicy !== "none"
        ? {
            sessionId: whiteboardSessionId,
            streamId: TUTOR_MIC_STREAM_ID,
          }
        : undefined,
    // Seed the displayed recording timer at the session's already-elapsed
    // time so a page refresh doesn't reset it to 0 while the session
    // timer stays at e.g. "12:34". Uses the server-truth value from SSR.
    initialElapsedSeconds: Math.floor(initialActiveMs / 1000),
    getAudioMs: () => getAudioMsRef.current(),
    micAcquire: micAcquireForRole,
  });
  const workspaceAudioRef = useRef(workspaceAudio);
  workspaceAudioRef.current = workspaceAudio;

  useEffect(() => {
    if (typeof window === "undefined") return;
    if (audioCapturePolicy !== "none") return;
    let cancelled = false;
    void (async () => {
      try {
        const draftStore = getOrCreateRecordingDraftStore();
        await draftStore.clear(whiteboardSessionId, TUTOR_MIC_STREAM_ID);
        if (!cancelled) {
          setAudioConsentDraftCleared(true);
        }
      } catch (err) {
        console.warn(
          `[WhiteboardWorkspaceClient] wbsid=${whiteboardSessionId} consent-denied draft clear failed`,
          err
        );
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [audioCapturePolicy, whiteboardSessionId]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    if (audioCapturePolicy === "none") return;
    if (audioDraftScanDoneRef.current) return;
    let cancelled = false;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;

    const scan = async (isRetry: boolean) => {
      const dft = Math.random().toString(36).slice(2, 7);
      let row: DraftSegmentRow | null = null;
      try {
        const draftStore = getOrCreateRecordingDraftStore();
        row = await draftStore.findInProgress(
          whiteboardSessionId,
          TUTOR_MIC_STREAM_ID
        );
        if (cancelled) return;
        if (!draftHasRecoverableAudio(row) || row === null) {
          audioDraftScanDoneRef.current = true;
          return;
        }

        // WS-B: enqueue the interrupted segment into the outbox NOW, with no tutor click. The
        // recovery used to wait behind a Keep/Discard banner; a tutor who ignored it, or who
        // reloaded again, lost the audio (the next segment's first checkpoint overwrites the
        // single draft row for this stream). The outbox dedupes on (session, stream, segmentId),
        // so a repeat enqueue of the same draft is harmless.
        //
        // The row may belong to a LIVE recorder (another tab, or this tab's new segment if the
        // scan lands after its first checkpoint). Recover only when we can take that segment's
        // Web Lock. Without locks, a checkpoint newer than ~3 timeslices is left alone and
        // scanned once more after that window.
        const found = row;
        const outcome = await recoverDraftIfNotLive(found, async () => {
          const blob = draftStore.assemble(found);
          const recordingTimeOffsetMs =
            typeof found.recordingTimeOffsetMs === "number" ? found.recordingTimeOffsetMs : 0;
          await getOrCreateUploadOutbox().enqueue({
            sessionId: whiteboardSessionId,
            streamId: TUTOR_MIC_STREAM_ID,
            segmentId: found.segmentId,
            blobLocalRef: blob,
            blobRemoteUrl: null,
            mimeType: found.mimeType,
            sizeBytes: blob.size,
            audioStartedAtMs: found.firstChunkMs,
            recordingTimeOffsetMs,
          });
          console.log(
            `[WhiteboardWorkspaceClient] dft=${dft} recover-and-enqueue wbsid=${whiteboardSessionId} streamId=${TUTOR_MIC_STREAM_ID} segmentId=${found.segmentId} sizeBytes=${blob.size} offsetMs=${recordingTimeOffsetMs}`
          );
          // Only this segment's draft: a newer segment may already own the shared row.
          try {
            await draftStore.clearIfSegment(
              whiteboardSessionId,
              TUTOR_MIC_STREAM_ID,
              found.segmentId
            );
          } catch (clearErr) {
            console.warn(
              `[WhiteboardWorkspaceClient] wbsid=${whiteboardSessionId} draft clear after recovery failed`,
              clearErr
            );
          }
          return found;
        });
        if (cancelled) return;
        if (outcome.status === "recovered") {
          audioDraftScanDoneRef.current = true;
          setAudioDraftRecoveryFailed(null);
          setAudioDraftRecovery(outcome.value);
          return;
        }
        if (!isRetry) {
          const delay = draftRescanDelayMs(found.checkpointedAt);
          if (delay !== null) {
            // A little past the window, so the re-read is not still "fresh" by a timer tick.
            // A live recorder rewrites the row every timeslice, so this slack cannot age a
            // live checkpoint out of the window.
            retryTimer = setTimeout(() => {
              if (!cancelled) void scan(true);
            }, delay + 250);
            return;
          }
        }
        // A live recorder owns this draft (lock held, or still fresh after the one re-scan).
        audioDraftScanDoneRef.current = true;
      } catch (err) {
        if (cancelled) return;
        // Enqueue failed: the draft stays in IndexedDB, so the next open retries.
        audioDraftScanDoneRef.current = true;
        console.warn(
          `[WhiteboardWorkspaceClient] dft=${dft} wbsid=${whiteboardSessionId} audio draft recovery failed`,
          err
        );
        if (row && draftHasRecoverableAudio(row)) {
          setAudioDraftRecovery(null);
          setAudioDraftRecoveryFailed(row);
        }
      }
    };

    void scan(false);
    return () => {
      cancelled = true;
      if (retryTimer) clearTimeout(retryTimer);
    };
  }, [whiteboardSessionId, audioCapturePolicy]);

  // ---------------------------------------------------------------
  // Live-A/V hook (Phase 4c)
  // ---------------------------------------------------------------
  //
  // Threads the same `localPeerId` as the sync-client envelope so
  // peer-mesh's polite/impolite role + signaling's targetPeerId demux
  // see one consistent id. The hook is INERT until the
  // AVPermissionsPrompt below calls `requestMic()` / `requestCam()`,
  // so workspace mount alone does NOT prompt the tutor for camera
  // access. This is a 4b realignment contract.
  //
  // externalAudioStream: tutor passes the recorder's publishStream so
  // useLiveAV doesn't call getUserMedia a second time (see LIVE-AV.md
  // invariant 8). Student stays undefined today (raw getUserMedia via
  // requestMic); future mic unification may wire a publish-ONLY graph
  // here — never recordingDest / MediaRecorder (invariant 13: live
  // send gated by allowLiveSession, persistence by allowAudioRecording).
  const liveAv = useLiveAV({
    syncClient: role === "student" ? studentSyncClient : sync,
    localPeerId,
    sessionId: whiteboardSessionId,
    externalAudioStream: role === "tutor" ? workspaceAudio.localMicStream : undefined,
    swapMicDevice: role === "tutor" ? workspaceAudio.swapMicDevice : undefined,
    swapMicDeviceBySlot:
      role === "tutor" ? workspaceAudio.swapMicDeviceBySlot : undefined,
    learnerProfileId: role === "student" ? learnerProfileId : undefined,
    learnerAvGeneration: role === "student" ? studentAvGeneration : undefined,
    micAcquire: micAcquireForRole,
  });

  // Stable handle to the latest liveAv return so reconcile effects and A/V
  // callbacks can read participants/methods without depending on the whole
  // hook object (which changes identity each render). This removes listener
  // re-subscription churn and is the stable-primitive seam the
  // useLiveAvCoordinator extraction threads in.
  const liveAvRef = useRef(liveAv);
  liveAvRef.current = liveAv;

  const handleStudentExit = useCallback(() => {
    wjgLog("student_exit");
    liveAv.leaveAllPeers();
    try {
      studentSyncClient?.disconnect();
    } catch (err) {
      console.warn(
        `[WhiteboardWorkspaceClient] wbsid=${whiteboardSessionId} student_exit disconnect failed`,
        err
      );
    }
    setHasLeft(true);
  }, [wjgLog, liveAv, studentSyncClient, whiteboardSessionId]);

  // B11: the student's join-unavailable screen ("Session has ended", etc.) has
  // no A/V UI, so the camera and mic hardware must be released the moment it
  // shows — otherwise the camera light stays on and other apps cannot use the
  // devices. Additive: runs once when the reason first becomes non-null.
  useEffect(() => {
    if (role !== "student" || joinUnavailableReason === null) return;
    liveAvRef.current.leaveAllPeers();
    liveAvRef.current.releaseLocalMedia();
  }, [role, joinUnavailableReason]);

  // Fix 2 (A4 adversarial item): latch everBothPresentRef on first WebRTC
  // reachability rather than sync-join. This prevents the false
  // "Student disconnected — recording paused" banner that appeared for
  // 1–3s every session start (between sync-join and ICE connected).
  if (liveAv.reachableParticipants.length >= 1 && !everBothPresentRef.current) {
    everBothPresentRef.current = true;
  }

  // Use WebRTC-reachable participants (not raw sync peerCount) as the
  // FSM input. This is the core split-brain fix: the FSM now sees
  // participants.size=0 when sync says "connected" but WebRTC is dead,
  // causing it to transition to paused(all_participants_disconnected)
  // → recording pauses rather than silently capturing tutor-only audio.
  //
  // Fix 1 (A4 adversarial item): the original useMemo emptied immediately
  // on any ICE `disconnected` event, pausing recording on transient blips.
  // Replaced with a useState+useEffect that mirrors adding peers immediately
  // (recovery is prompt) but debounces peer *removal* by
  // REACHABLE_LOSS_DEBOUNCE_MS (~8s — long enough to survive normal ICE
  // keepalive hysteresis; short enough that a true drop loses only bounded
  // audio, not a whole silent session). A sustained drop beyond the window
  // DOES pause recording and is the correct behaviour.
  const [lifecycleParticipants, setLifecycleParticipants] = useState<ReadonlySet<string>>(
    () => new Set<string>()
  );

  const reachablePeerIdsKey = useMemo(
    () =>
      liveAv.reachableParticipants
        .map((p) => p.peerId)
        .sort()
        .join("|"),
    [liveAv.reachableParticipants]
  );

  // A/V reconcile effects extracted into useLiveAvCoordinator (p1b): student
  // bootstrap, device-list refresh, symmetric sync-reconnect mesh-restart
  // (student + tutor), tutor roster-rejoin restart, per-session latch reset,
  // camera-on-by-default, the lifecycle-participant debounce (FSM input), and
  // the bothPartiesInRoom WebRTC-reachable gate. Behavior-preserving move — see
  // the hook. Placed after lifecycleParticipants/reachablePeerIdsKey so their
  // setter + memo are in scope.
  useLiveAvCoordinator({
    role,
    sync,
    studentSyncClient,
    peerCount,
    whiteboardSessionId,
    liveAvRef,
    studentHasConnectedOnceRef,
    joinUnavailableReason,
    hasLeft,
    studentMicAcquire: micAcquireForRole,
    openMenu,
    hasCamPermission: liveAv.hasCamPermission,
    tutorMicAcquireSettled:
      role === "tutor" ? workspaceAudio.micAcquireSettled : true,
    reachablePeerIdsKey,
    reachableParticipantsCount: liveAv.reachableParticipants.length,
    tutorSyncConnected,
    studentConnected,
    setLifecycleParticipants,
    setBothPartiesInRoom,
  });

  // -----------------------------------------------------------------------
  // Waiting-room telemetry (wtr prefix)
  // -----------------------------------------------------------------------
  // Log overlay_shown once on mount when phase is PENDING.
  const wtrShownLoggedRef = useRef(false);
  useEffect(() => {
    if (phaseActive) return;
    if (wtrShownLoggedRef.current) return;
    wtrShownLoggedRef.current = true;
    console.info(
      `[wtr] wbsid=${whiteboardSessionId} role=${role} action=waiting_shown`
    );
  }, [phaseActive, whiteboardSessionId, role]);

  // Log student_connected when bothPartiesInRoom first becomes true while PENDING.
  const wtrStudentConnectedLoggedRef = useRef(false);
  useEffect(() => {
    if (phaseActive) return;
    if (!bothPartiesInRoom) return;
    if (wtrStudentConnectedLoggedRef.current) return;
    wtrStudentConnectedLoggedRef.current = true;
    console.info(
      `[wtr] wbsid=${whiteboardSessionId} role=${role} action=student_connected`
    );
  }, [phaseActive, bothPartiesInRoom, whiteboardSessionId, role]);

  // -----------------------------------------------------------------
  // Diagnostic: AV mount phases — surfaces the gap between
  // "AVPermissionsPrompt rendered" and "first peer ICE-connected"
  // so we can root-cause the "had to hard refresh to allow camera /
  // got stuck in Connecting…" pilot symptoms.
  // -----------------------------------------------------------------
  useEffect(() => {
    if (liveAv.localAudioStream) {
      logMountPhase(
        "av-local-audio-ready",
        `tracks=${liveAv.localAudioStream.getAudioTracks().length}`
      );
    }
  }, [liveAv.localAudioStream, logMountPhase]);
  useEffect(() => {
    if (liveAv.localVideoStream) {
      logMountPhase(
        "av-local-video-ready",
        `tracks=${liveAv.localVideoStream.getVideoTracks().length}`
      );
    }
  }, [liveAv.localVideoStream, logMountPhase]);
  useEffect(() => {
    if (liveAv.participants.length > 0) {
      logMountPhase(
        "av-first-peer-joined",
        `peer=${liveAv.participants[0]!.peerId} role=${liveAv.participants[0]!.role}`
      );
      const firstConnected = liveAv.participants.find(
        (p) => p.peerConnectionState === "connected"
      );
      if (firstConnected) {
        logMountPhase(
          "av-first-peer-connected",
          `peer=${firstConnected.peerId}`
        );
      }
    }
  }, [liveAv.participants, logMountPhase]);

  // Phase 4c: per-peer "Don't record this student" moderation. State
  // is host-owned (workspace) so the recorder hook stays pure. Wire-
  // level mute (asking the remote peer to actually stop transmitting)
  // stays post-v1 and out of scope.
  const [mutedPeerIdsInRecording, setMutedPeerIdsInRecording] = useState<
    ReadonlySet<string>
  >(() => new Set());
  const handleToggleParticipantMod = useCallback(
    (peerId: string, nextMutedInRecording: boolean) => {
      setMutedPeerIdsInRecording((prev) => {
        const next = new Set(prev);
        if (nextMutedInRecording) next.add(peerId);
        else next.delete(peerId);
        console.log(
          `[WhiteboardWorkspaceClient] wbsid=${whiteboardSessionId} avx=${whiteboardSessionId} peer=${peerId} moderation=${
            nextMutedInRecording ? "muted-in-recording" : "unmuted"
          }`
        );
        return next;
      });
    },
    [whiteboardSessionId]
  );

  const lifecycleInputStreams = useMemo<
    ReadonlyMap<string, StreamHealth>
  >(() => {
    const map = new Map<string, StreamHealth>();
    if (userWantsRecording && audioCapturePolicy !== "none") {
      map.set(TUTOR_MIC_STREAM_ID, "ok");
    }
    // Phase 4c: one input-stream entry per live participant audio
    // stream. The FSM's `shouldCapture(streamId)` predicate is what
    // each `remote-stream-recorder` reads to decide start/stop, so
    // the recording state and the live-A/V state stay coupled
    // through one decision point.
    for (const p of liveAv.participants) {
      if (!p.audioStream) continue;
      let health: StreamHealth;
      switch (p.peerConnectionState) {
        case "connected":
          health = "ok";
          break;
        case "new":
        case "connecting":
        case "disconnected":
          health = "degraded";
          break;
        case "failed":
        case "closed":
          health = "failed";
          break;
        default:
          health = "degraded";
      }
      map.set(studentMicStreamId(p.peerId), health);
    }
    return map;
  }, [userWantsRecording, audioCapturePolicy, liveAv.participants]);

  // Phase 4d Commit 6: audio-flow gate. Detects per-peer whether the
  // remote audio track is actually carrying frames (not just
  // negotiated). Threaded into the FSM so the MediaRecorder doesn't
  // start until the student's audio is live — fixes the pilot bug
  // where the first 200-2000ms of student speech was lost to silence.
  //
  // We map the real WebRTC peer ids back into the synthetic `peer-N`
  // namespace `lifecycleParticipants` already uses (legacy contract
  // from Phase 1a — only `.size` matters to the FSM in the
  // pre-gate path). Mapping is by index in `liveAv.participants`:
  // synthetic `peer-i` is flowing iff `liveAv.participants[i]` is in
  // the audio-flow set. For 1:1 sessions (the pilot's only shape)
  // this is exact; for groups it's a permissive heuristic (any
  // flowing peer unblocks recording), which is the intended FSM
  // semantics — see `evaluateLifecycle()` step 4b.
  const audioFlowingPeerIds = useAudioFlowConfirmation(liveAv.participants);
  // Use real peerId strings to match lifecycleParticipants (which now
  // also uses real peerId strings). The FSM only checks intersection
  // size, so the namespace just needs to be consistent.
  const participantsWithFlowingAudio = useMemo<ReadonlySet<string>>(() => {
    if (liveAv.participants.length === 0) return EMPTY_FLOW_SET;
    const flowing = new Set<string>();
    for (const p of liveAv.participants) {
      if (audioFlowingPeerIds.has(p.peerId)) {
        flowing.add(p.peerId);
      }
    }
    return flowing;
  }, [liveAv.participants, audioFlowingPeerIds]);

  // Sticky latch — once we've seen audio flow this session, we stay
  // committed to the "recording" path. Same pattern as
  // `everBothPresentRef`. Prevents a mid-session audio-flow blip
  // (network hiccup, peer's mic glitches) from causing
  // record-stop/restart churn inside the FSM.
  const everHadAudioFlowRef = useRef(false);
  if (audioFlowingPeerIds.size > 0 && !everHadAudioFlowRef.current) {
    everHadAudioFlowRef.current = true;
  }

  // Smoke-4 (May 17, 2026): the audio-flow gate as-shipped relied
  // exclusively on REMOTE peer flow. If both parties mute mics at
  // session start (Andrew's exact scenario: phone joined → "we
  // muted to stop the feedback" → audio-flow latch never flipped →
  // FSM held in armed/awaiting_audio_flow → no recording, no audio,
  // no event log, empty replay). That's a billing/audit hole and
  // a real abuse vector — a tutor could mute both ends, deliver
  // the session, and have no recording to bill against. We layer
  // THREE additional release conditions on top of the existing
  // peer-flow latch; ANY of them releases the gate, all sticky:
  //
  //   1. Tutor's OWN local mic flow detected (their device is
  //      producing audio frames). Matches Sarah's mental model
  //      ("session starts as soon as someone is talking") and
  //      is robust to the remote peer being muted at start.
  //   2. Any whiteboard activity (tutor stroke / image insert /
  //      PDF insert; or on-target peer stroke via
  //      `applyRemoteToCanvas`'s recordScene return). A real
  //      session has WB activity within seconds.
  //   3. A 10 s hard timeout after both parties are in the room —
  //      bounded worst case of dead-air-no-recording.
  //
  // Together these make "silent-loss of the entire recording"
  // extremely difficult to trigger by accident or design. The
  // 10 s timeout is the floor; if all other signals fail we still
  // capture the session after at most a 10 s gap.

  // Sub-latch 1 — tutor's own mic flow. Reuses the same
  // `track.muted === false && readyState === "live"` heuristic
  // as `useAudioFlowConfirmation`, applied to the local stream.
  const [everHadTutorAudioFlow, setEverHadTutorAudioFlow] = useState(false);
  useEffect(() => {
    if (everHadTutorAudioFlow) return;
    const stream = liveAv.localAudioStream;
    if (!stream) return;
    const tracks = stream.getAudioTracks();
    if (tracks.length === 0) return;
    let cancelled = false;
    const check = (): void => {
      if (cancelled || everHadTutorAudioFlow) return;
      if (tracks.some((t) => !t.muted && t.readyState === "live")) {
        setEverHadTutorAudioFlow(true);
      }
    };
    check();
    const cleanups: Array<() => void> = [];
    for (const t of tracks) {
      const onAny = () => check();
      try {
        t.addEventListener("unmute", onAny);
        t.addEventListener("mute", onAny);
        t.addEventListener("ended", onAny);
        cleanups.push(() => {
          try {
            t.removeEventListener("unmute", onAny);
            t.removeEventListener("mute", onAny);
            t.removeEventListener("ended", onAny);
          } catch {
            // ignore
          }
        });
      } catch {
        (t as MediaStreamTrack).onunmute = onAny;
        (t as MediaStreamTrack).onmute = onAny;
        (t as MediaStreamTrack).onended = onAny;
        cleanups.push(() => {
          (t as MediaStreamTrack).onunmute = null;
          (t as MediaStreamTrack).onmute = null;
          (t as MediaStreamTrack).onended = null;
        });
      }
    }
    return () => {
      cancelled = true;
      for (const c of cleanups) c();
    };
  }, [liveAv.localAudioStream, everHadTutorAudioFlow]);

  // Sub-latch 2 — any whiteboard activity. The `everHadWbActivityRef`
  // ref + `markWbActivity` callback are declared higher up in the
  // component (above `applyRemoteToCanvas`) because both that
  // function and `handleExcalidrawChange` capture `markWbActivity`
  // in their dep arrays; the ref pattern dodges the temporal
  // dead-zone we'd hit if the latch lived only here. Re-render is
  // forced by `bumpWbActivityRerender` so the FSM evaluation below
  // re-reads `everHadWbActivityRef.current`.

  // Sub-latch 3 — 10 s hard timeout once both parties are present.
  // Restarts on disconnect, fires once, sticky thereafter.
  // Uses sync presence (bothPartiesInRoomSync) so the fallback fires
  // even when WebRTC hasn't converged yet (e.g. TURN not deployed,
  // NAT traversal failed). This bounds the worst-case dead-air window.
  const [gateTimeoutFired, setGateTimeoutFired] = useState(false);
  useEffect(() => {
    if (gateTimeoutFired) return;
    if (!bothPartiesInRoomSync) return;
    const t = setTimeout(
      () => setGateTimeoutFired(true),
      AUDIO_FLOW_GATE_TIMEOUT_MS
    );
    return () => clearTimeout(t);
  }, [bothPartiesInRoomSync, gateTimeoutFired]);

  // Combined gate-release boolean. We pass this in place of the raw
  // peer-flow latch so the existing FSM signature is preserved.
  // Renaming `everHadAudioFlow` → `everHadSessionActivity` is a
  // follow-up; the FSM tests + Phase-4d Commit-6 documentation
  // still refer to the old name. The OR is sticky — any sub-latch
  // flipping permanently releases the gate.
  const sessionGateReleased =
    everHadAudioFlowRef.current ||
    everHadTutorAudioFlow ||
    everHadWbActivityRef.current ||
    gateTimeoutFired;

  const lifecycle = evaluateLifecycle({
    tutorWantsRecording:
      userWantsRecording && phaseActive && audioCapturePolicy !== "none",
    participants: lifecycleParticipants,
    everHadParticipants: everBothPresentRef.current,
    soloEnabled: allowRecordSoloUntilStudentJoin,
    syncEnabled: !!syncUrl,
    inputStreams: lifecycleInputStreams,
    networkOk: true,
    // p3-clock: thread the single session clock so the FSM's wbClockMs
    // output reflects the real epoch (read via ref — the clock is declared
    // below this call; see getAudioMsRef). Passthrough-only in the FSM
    // today (no decision reads it), so a first-render 0 is harmless.
    audioClockMs: getAudioMsRef.current(),
    participantsWithFlowingAudio,
    everHadAudioFlow: sessionGateReleased,
    inPersonMode: sessionMode === "IN_PERSON",
  });

  const presence = derivePresentation(lifecycle, {
    tutorWantsRecording: userWantsRecording,
    participants: lifecycleParticipants,
    everHadParticipants: everBothPresentRef.current,
    syncEnabled: !!syncUrl,
    syncRosterHasStudent: bothPartiesInRoomSync,
    inPersonMode: sessionMode === "IN_PERSON",
  });
  const recordingActive = presence.recordingActive;

  // CF-2/MB-4: whiteboard event capture is decoupled from audio-capture policy.
  // FSM `tutorWantsRecording` still gates audio (`audioCapturePolicy !== "none"`);
  // replayable stroke logs must persist for IN_PERSON + denied (policy=none).
  const wbEventsActive =
    role !== "student" && phaseActive && userWantsRecording;
  const wbSignal =
    audioCapturePolicy !== "none" ? recordingActive : wbEventsActive;

  // p3-clock (disconnect pause/freeze): the WB-recorder capture gate. It is
  // BROADER than `wbSignal` during a pause — on a stable student disconnect
  // (FSM `paused`) audio recording + the session clock freeze, but the tutor
  // keeps drawing; those strokes stay captured and stamp at the FROZEN clock
  // (getAudioMs is driven by wbSignal, which is false while paused), so they
  // collapse to the pause instant on replay (ratified 2026-07-02). Armed /
  // idle still gate WB capture OFF (CF-2.1 armed-gate preserved), including
  // on a reopen — the WS-N5 exception is `armed` only, not idle or failed.
  // Audio recording itself is unaffected — the AudioBridge keys off FSM
  // recordingActive, not this.
  const wbCaptureActive = deriveWbCaptureActive({
    audioMode: audioCapturePolicy,
    recordingActive,
    isPaused: lifecycle.state === "paused",
    isArmed: lifecycle.state === "armed",
    wbEventsActive,
    // WS-N5: mounted on an already-started session (a reopen) — `everBothPresentRef`
    // was reset by the reload, so the FSM sits `armed` until a student reconnects;
    // strokes drawn meanwhile must still be recorded.
    reopenedStartedSession: initialSessionPhase === "ACTIVE",
  });

  // Split-brain detection: sync says the student is present (peerCount ≥ 1)
  // but WebRTC reachability is 0 (media path dead). After the first real
  // session connection this is a reliability issue requiring a banner.
  // Only shown when the tutor is actively recording (otherwise the FSM
  // already shows the appropriate armed/paused banner).
  const splitBrainActive =
    bothPartiesInRoomSync &&
    liveAv.reachableParticipants.length === 0 &&
    everBothPresentRef.current;

  // Mandatory log: emit avx=/wbsid= log when recording pauses due to
  // split-brain (sync present + WebRTC dead). This gives prod debugging
  // the transition point. Only fires on the specific paused reason.
  const prevRecordingActiveRef = useRef(false);
  useEffect(() => {
    const prevActive = prevRecordingActiveRef.current;
    prevRecordingActiveRef.current = recordingActive;
    if (!prevActive || recordingActive) return;
    if (lifecycle.pausedReason !== "all_participants_disconnected") return;
    if (!splitBrainActive) return;
    console.log(
      `[WhiteboardWorkspaceClient] avx=${whiteboardSessionId} wbsid=${whiteboardSessionId}` +
      ` event=recording-paused-split-brain sync_peers=${peerCount}` +
      ` reachable_peers=0 reason=webrtc_link_dead`
    );
  // eslint-disable-next-line react-hooks/exhaustive-deps -- whiteboardSessionId is stable for session lifetime
  }, [recordingActive, splitBrainActive, lifecycle.pausedReason, peerCount]);

  // Phase 4c (May 15 redesign): record EVERYONE into a single audio
  // mixdown rather than one MediaRecorder per peer. Why:
  //
  //   - The replay UI plays a single audio file per session (the
  //     "first audio recording by createdAt"). With per-peer recorders,
  //     whichever stream's first segment uploaded first won the race
  //     and became the replay audio, so sessions inconsistently played
  //     back EITHER the tutor's voice OR the student's voice — never
  //     both. A mixdown sidesteps the multi-stream-sync problem in the
  //     replay UI entirely.
  //   - Web Audio sums implicitly: every node connected to the same
  //     MediaStreamDestination is mixed automatically. The graph in
  //     `mic-recorder-audio.ts` already owns recordingStream; we just
  //     attach each remote participant's audioStream as an additional
  //     input.
  //   - Per-peer moderation ("Don't record this student") becomes a
  //     post-v1 backlog item — see BACKLOG.md "tutor-side per-peer
  //     audio moderation" entry. v1 falls back to the tutor verbally
  //     asking the student to mute. The UI moderation toggle still
  //     renders so it remains discoverable when we wire it back up.
  //
  // The reconcile effect below maintains a per-stream unsubscribe
  // map keyed on `MediaStream` identity. It runs whenever the
  // participants list changes OR when the audio graph transitions
  // from null → ready (workspaceAudio.localMicStream changes).
  const remoteAudioSubsRef = useRef(new Map<MediaStream, () => void>());
  const workspaceAudioAddRemoteAudio = workspaceAudio.addRemoteAudio;
  const workspaceAudioLocalMicStream = workspaceAudio.localMicStream;
  useEffect(() => {
    // Gate E: remote streams attach to recordingDest only when policy is
    // full. tutor_only/none skip attach — live A/V playback is separate.
    if (role !== "tutor") return;
    const attachRemoteToMixdown =
      shouldAttachRemoteStreamToRecordingMixdown(audioCapturePolicy);
    const subs = remoteAudioSubsRef.current;
    if (!workspaceAudioLocalMicStream) {
      // Graph not ready (mic not acquired yet) or graph just got
      // disposed. Drop any stale subs — they reference an audio
      // context that's gone — and wait. The effect will re-run when
      // the graph rebuilds (workspaceAudio.localMicStream flips
      // non-null again).
      for (const u of subs.values()) {
        try {
          u();
        } catch {
          /* ignore */
        }
      }
      subs.clear();
      return;
    }
    const seen = new Set<MediaStream>();
    for (const p of liveAv.participants) {
      if (!p.audioStream) continue;
      seen.add(p.audioStream);
      if (!attachRemoteToMixdown || subs.has(p.audioStream)) continue;
      try {
        const unsub = workspaceAudioAddRemoteAudio(p.audioStream);
        subs.set(p.audioStream, unsub);
        console.log(
          `[WhiteboardWorkspaceClient] wbsid=${whiteboardSessionId} avx=${whiteboardSessionId} mixdown-attach peer=${p.peerId} streamId=${studentMicStreamId(p.peerId)}`
        );
      } catch (err) {
        console.warn(
          `[WhiteboardWorkspaceClient] wbsid=${whiteboardSessionId} mixdown-attach failed peer=${p.peerId}`,
          (err as Error)?.message ?? String(err)
        );
      }
    }
    for (const [stream, unsub] of [...subs.entries()]) {
      if (attachRemoteToMixdown && seen.has(stream)) continue;
      try {
        unsub();
      } catch {
        /* ignore */
      }
      subs.delete(stream);
    }
  }, [
    role,
    audioCapturePolicy,
    liveAv.participants,
    workspaceAudioAddRemoteAudio,
    workspaceAudioLocalMicStream,
    whiteboardSessionId,
  ]);

  // Phase 4d Commit 7 + Gate F: per-peer recording-mute reconcile. After
  // the attach effect above wires participant streams into the graph
  // (when policy is full), this effect flips each stream's GainNode to
  // 0 or 1 based on `mutedPeerIdsInRecording` OR tutor_only consent.
  // Replay sees a clean silence during the muted window (not a gap)
  // because the source stays connected — important for the single-
  // blob / single-row replay pipeline.
  //
  // Wire-level mute (asking the remote peer to stop transmitting)
  // stays out of scope — the student's voice is still audible in
  // the tutor's live A/V playback (the `<audio>` element on the
  // AVTile is independent of the recording graph). Only the
  // recording mixdown is affected.
  const workspaceAudioSetRemoteGain = workspaceAudio.setRemoteRecordingGain;
  const workspaceAudioSetTutorRecordingMute =
    workspaceAudio.setTutorRecordingMute;
  useEffect(() => {
    if (role !== "tutor") return;
    // WS-I stomp fix — two-part guard:
    //
    // (1) workspaceAudioLocalMicStream is intentionally NOT a dep. When the
    //     audio graph becomes ready, graph-build already applies
    //     tutorRecordingMutedRef.current directly (useAudioRecorder.ts
    //     graph.setTutorRecordingMute(ref.current)). The stream dep made this
    //     effect re-fire on graph-ready with stale isMicMuted React state and
    //     stomp the ref back to false.
    //
    // (2) Only push mute=true from this effect. When isMicMuted is false —
    //     whether from initial mount, a legitimate unmute, or a spurious reset
    //     that useLiveAV can emit when externalAudioStream changes identity
    //     (the publish stream appears after graph-build) — we do NOT call
    //     setTutorRecordingMute(false). The click wrapper
    //     (handleToggleMicWithRecordingMute) owns the false/unmute path: it
    //     calls workspaceAudio.setTutorRecordingMute(nextMuted) synchronously
    //     before liveAv.toggleMic(), so any isMicMuted=false transition that
    //     matters has already been applied. Gating here prevents the spurious
    //     useLiveAV reset from undoing a pre-start mute.
    if (!liveAv.isMicMuted) return;
    try {
      workspaceAudioSetTutorRecordingMute(true);
    } catch (err) {
      console.warn(
        `[WhiteboardWorkspaceClient] wbsid=${whiteboardSessionId} setTutorRecordingMute failed`,
        (err as Error)?.message ?? String(err)
      );
    }
  }, [
    role,
    liveAv.isMicMuted,
    workspaceAudioSetTutorRecordingMute,
    whiteboardSessionId,
  ]);

  useEffect(() => {
    if (role !== "tutor") return;
    if (!workspaceAudioLocalMicStream) return;
    for (const p of liveAv.participants) {
      if (!p.audioStream) continue;
      const gain = resolveRemoteRecordingGainLinear(
        audioCapturePolicy,
        p.peerId,
        mutedPeerIdsInRecording
      );
      try {
        workspaceAudioSetRemoteGain(p.audioStream, gain);
      } catch (err) {
        console.warn(
          `[WhiteboardWorkspaceClient] wbsid=${whiteboardSessionId} setRemoteRecordingGain failed peer=${p.peerId}`,
          (err as Error)?.message ?? String(err)
        );
      }
    }
  }, [
    role,
    audioCapturePolicy,
    liveAv.participants,
    mutedPeerIdsInRecording,
    workspaceAudioSetRemoteGain,
    workspaceAudioLocalMicStream,
    whiteboardSessionId,
  ]);

  // Drop every sub on unmount as a belt-and-suspenders teardown —
  // disposing the audio graph already detaches them implicitly, but
  // calling our own unsubs first keeps the bookkeeping clean if
  // useAudioRecorder's dispose order ever changes.
  useEffect(() => {
    return () => {
      const subs = remoteAudioSubsRef.current;
      for (const u of subs.values()) {
        try {
          u();
        } catch {
          /* ignore */
        }
      }
      subs.clear();
    };
  }, []);

  /**
   * Register (sessionId, studentId) with the outbox so the production
   * uploader can scope per-student Blob pathnames the same way
   * `uploadAudioDirect` does in the legacy path. Idempotent — re-mounts
   * call it again and it overwrites the same key.
   */
  useEffect(() => {
    if (typeof window === "undefined") return;
    registerSessionStudentId(whiteboardSessionId, studentId);
  }, [whiteboardSessionId, studentId]);

  const getAudioMs = useAudioMsClock(wbSignal, initialActiveMs);
  // p3-clock: publish the clock to callbacks/FSM declared above this point.
  getAudioMsRef.current = getAudioMs;

  // WS-A A3: per-speaker transcription lanes (tap-before-mix, transcriptionOnly).
  // Gated on full consent policy + claimed LearnerProfile — replay stays tutor:mic mixdown.
  const uploadOutboxForPerSpeaker = useMemo(() => {
    if (typeof window === "undefined") return null;
    try {
      return getOrCreateUploadOutbox();
    } catch {
      return null;
    }
  }, []);
  // A learner lane exists only once capability is known: ACTIVE (Start's adopted answer, or the frozen snapshot on
  // reload), never in the waiting room (A2b).
  const perSpeakerLanesEnabled =
    role === "tutor" &&
    phaseActive &&
    audioCapturePolicy === "full" &&
    studentLearnerProfileId != null &&
    studentLearnerProfileId.length > 0;
  const resolveSpeakerIdForPeer = useCallback(
    (p: AvParticipant) => {
      if (!studentLearnerProfileId || p.role !== "student") return undefined;
      return studentLearnerProfileId;
    },
    [studentLearnerProfileId]
  );
  useRemoteMicRecorders({
    participants: liveAv.participants,
    sessionId: whiteboardSessionId,
    shouldCapture: lifecycle.shouldCapture,
    mutedPeerIdsInRecording,
    outbox: uploadOutboxForPerSpeaker,
    enabled: perSpeakerLanesEnabled && uploadOutboxForPerSpeaker != null,
    resolveSpeakerIdForPeer,
    getRecordingTimeOffsetMs: getAudioMs,
  });

  // p3-clock: emit the single-session-clock anchor once, when the clock
  // first starts advancing (FSM enters recording / MediaRecorder.start() —
  // same gate = same t=0 epoch for WB events, FSM, and transcription).
  const clockStartLoggedRef = useRef(false);
  useEffect(() => {
    if (!wbSignal || clockStartLoggedRef.current) return;
    clockStartLoggedRef.current = true;
    const clockStartMode =
      sessionMode === "IN_PERSON"
        ? "in_person"
        : !syncUrl
          ? "solo"
          : "live";
    console.log(
      `[WhiteboardWorkspaceClient] rid=${whiteboardSessionId} wbsid=${whiteboardSessionId} action=clock_start t0=${getAudioMs()} mode=${clockStartMode}`
    );
  }, [wbSignal, whiteboardSessionId, getAudioMs, sessionMode, syncUrl]);

  // p3-clock: log the freeze/resume transitions of the single session clock.
  // The clock freezes whenever `wbSignal` drops while the FSM is `paused`
  // (the disconnect / network-gap window driven by
  // REACHABLE_LOSS_DEBOUNCE_MS). Without these lines a "WB timestamps look
  // wrong after a reconnect" prod ticket is un-debuggable: we log the frozen
  // clock value + pause reason on freeze, and the resume clock value + the
  // wall-clock gap that elapsed while frozen on resume. `gap_ms` is wall
  // time (Date.now) because the whole point is to measure the real gap the
  // monotonic clock deliberately did NOT count. Guarded on an actual state
  // change so it fires once per transition, not every render.
  const clockFrozenPrevRef = useRef(false);
  const clockFreezeWallMsRef = useRef<number | null>(null);
  useEffect(() => {
    const frozen = !wbSignal && lifecycle.state === "paused";
    if (frozen === clockFrozenPrevRef.current) return;
    clockFrozenPrevRef.current = frozen;
    if (frozen) {
      clockFreezeWallMsRef.current = Date.now();
      console.log(
        `[WhiteboardWorkspaceClient] rid=${whiteboardSessionId} wbsid=${whiteboardSessionId} action=clock_paused t_frozen=${getAudioMs()} reason=${lifecycle.pausedReason ?? "unknown"}`
      );
    } else if (clockFreezeWallMsRef.current !== null) {
      const gapMs = Date.now() - clockFreezeWallMsRef.current;
      clockFreezeWallMsRef.current = null;
      console.log(
        `[WhiteboardWorkspaceClient] rid=${whiteboardSessionId} wbsid=${whiteboardSessionId} action=clock_resumed t_resume=${getAudioMs()} gap_ms=${gapMs}`
      );
    }
  }, [
    wbSignal,
    lifecycle.state,
    lifecycle.pausedReason,
    whiteboardSessionId,
    getAudioMs,
  ]);

  const getWireBroadcastExtras = useCallback(():
    | WhiteboardWireBroadcastExtras
    | null => {
    if (!syncUrl) return null;
    const api = excalidrawAPIRef.current;
    if (!api) return null;
    const st = api.getAppState() as {
      scrollX: number;
      scrollY: number;
      zoom: { value: number };
      width?: number;
      height?: number;
      offsetLeft?: number;
      offsetTop?: number;
    };
    const follow =
      followWireFromTutorAppState(st) ?? {
        centerSceneX: 0,
        centerSceneY: 0,
        zoom: st.zoom.value,
        scrollX: st.scrollX,
        scrollY: st.scrollY,
      };
    return {
      follow,
      page: {
        // Ref — not React state — so rapid tab switches don’t lag one frame
        // behind the canvas (state updates async; ref updates in selectTutorPage).
        activePageId: activePageIdRef.current,
        pageList: pageListRef.current.map((p) => ({
          id: p.id,
          title: p.title,
          ...(p.section ? { section: p.section } : {}),
          ...(p.viewState ? { viewState: { ...p.viewState } } : {}),
        })),
        ...(Object.keys(sectionsRegistryRef.current).length > 0
          ? { sections: { ...sectionsRegistryRef.current } }
          : {}),
      },
      // Same ref as throttled flush — immediate broadcast (e.g. native image) stays consistent.
      scenePageId: activePageIdRef.current,
    };
  }, [syncUrl]);

  /**
   * PR-01 Option A: apply the image URL cache to snapshot elements.
   * Called only at wire/checkpoint build time, never per pointer-move.
   * Invariant P5: assetUrl preserved before any peer-visible snapshot/v3 send.
   */
  const applyImageUrlCacheToElements = useCallback(
    (
      elements: ReadonlyArray<ExcalidrawLikeElement>,
      pageCache: Record<string, { assetUrl: string; altText?: string }> | undefined
    ): ExcalidrawLikeElement[] => {
      if (!pageCache || Object.keys(pageCache).length === 0) {
        return elements.map((e) => ({ ...e }) as ExcalidrawLikeElement);
      }
      return elements.map((el) => {
        if (el.type !== "image") return { ...el } as ExcalidrawLikeElement;
        const cached = pageCache[el.id];
        if (!cached) return { ...el } as ExcalidrawLikeElement;
        const url = el.customData?.assetUrl;
        if (typeof url === "string" && url.length >= 8) {
          return { ...el } as ExcalidrawLikeElement;
        }
        return {
          ...el,
          customData: {
            ...(el.customData ?? {}),
            assetUrl: cached.assetUrl,
            ...(cached.altText && !el.customData?.altText
              ? { altText: cached.altText }
              : {}),
          },
        } as ExcalidrawLikeElement;
      });
    },
    []
  );

  const getTutorDocumentPagesSnapshot = useCallback(() => {
    const api = excalidrawAPIRef.current;
    const cur = activePageIdRef.current;
    const out: Record<string, ReadonlyArray<ExcalidrawLikeElement>> = {};
    for (const p of pageListRef.current) {
      // PR-01 Option A: apply image URL cache at snapshot/wire build time (not per-move)
      const pageCache = imageUrlCacheRef.current[p.id];
      if (p.id === cur && api) {
        // `pageDataRef` is updated from onChange; trust it over getSceneElements()
        // to avoid shipping the previous tab on a fast page flip.
        const cached = pageDataRef.current[p.id] as
          | ExcalidrawLikeElement[]
          | undefined;
        if (cached !== undefined) {
          out[p.id] = applyImageUrlCacheToElements(cached, pageCache);
        } else {
          const live = api.getSceneElements() as ExcalidrawLikeElement[];
          out[p.id] = applyImageUrlCacheToElements(live, pageCache);
        }
      } else {
        const stored = (pageDataRef.current[p.id] ?? []) as ExcalidrawLikeElement[];
        out[p.id] = applyImageUrlCacheToElements(stored, pageCache);
      }
    }
    return out;
  }, [applyImageUrlCacheToElements]);

  /** IndexedDB checkpoint + sessionStorage: full multi-page snapshot. */
  const buildBoardDocumentForCheckpoint =
    useCallback((): WhiteboardBoardDocumentV1 | null => {
      const perTab = getTutorDocumentPagesSnapshot();
      if (Object.keys(perTab).length === 0) return null;
      const pages: Record<string, ReadonlyArray<unknown>> = {};
      for (const [id, els] of Object.entries(perTab)) {
        pages[id] = (els as ExcalidrawLikeElement[]).map(
          (e) => ({ ...e }) as ExcalidrawLikeElement
        ) as unknown as ReadonlyArray<unknown>;
      }
      return {
        v: 1,
        pageList: pageListRef.current.map((p) => ({
          id: p.id,
          title: p.title,
          ...(p.section ? { section: p.section } : {}),
          ...(p.viewState ? { viewState: { ...p.viewState } } : {}),
        })),
        activePageId: activePageIdRef.current,
        pages,
        ...(Object.keys(sectionsRegistryRef.current).length > 0
          ? { sections: { ...sectionsRegistryRef.current } }
          : {}),
      };
    }, [getTutorDocumentPagesSnapshot]);

  /** W6: persist immediately on tab hide / refresh — do not rely only on the 800ms debounced `onChange` draft save. */
  const flushSessionBoardDocumentNow = useCallback(() => {
    try {
      const doc = buildBoardDocumentForCheckpoint();
      if (doc) {
        saveSessionBoardDocument(whiteboardSessionId, doc);
      }
    } catch {
      // sessionStorage quota / private mode
    }
  }, [buildBoardDocumentForCheckpoint, whiteboardSessionId]);

  const clearViewportPersistTimer = useCallback(() => {
    if (viewportPersistTimerRef.current !== null) {
      clearTimeout(viewportPersistTimerRef.current);
      viewportPersistTimerRef.current = null;
    }
  }, []);

  const emitTutorPageViewState = useCallback((
    pageId: string,
    camera?: { panX: number; panY: number; zoom: number }
  ) => {
    const api = excalidrawAPIRef.current;
    if (!api || !sync || !syncUrl) return;
    const st = api.getAppState() as {
      scrollX: number;
      scrollY: number;
      zoom: { value: number };
      width?: number;
      height?: number;
    };
    const visible = wbCanvasRef.current
      ? measureVisibleViewport(wbCanvasRef.current)
      : null;
    sync.broadcastPageViewState({
      pageId,
      panX: camera?.panX ?? st.scrollX,
      panY: camera?.panY ?? st.scrollY,
      zoom: camera?.zoom ?? st.zoom.value,
      ...visibleViewportWireFields(visible, { width: st.width, height: st.height }),
    });
  }, [sync, syncUrl]);

  const flushViewportPersistNow = useCallback(
    (source: "debounced" | "page-switch-preflush" | "visibility") => {
      clearViewportPersistTimer();
      const api = excalidrawAPIRef.current;
      if (!api) return;
      if (isApplyingViewportProgrammaticRef.current) return;
      if (source === "debounced" && pageSwitchProgrammaticRef.current > 0) return;
      const pid = activePageIdRef.current;
      const st = api.getAppState() as {
        scrollX: number;
        scrollY: number;
        zoom: { value: number };
        width?: number;
        height?: number;
      };
      const vs: PageViewState = {
        panX: st.scrollX,
        panY: st.scrollY,
        zoom: st.zoom.value,
      };
      const nextList = upsertPageStripViewState(pageListRef.current, pid, vs);
      pageListRef.current = nextList;
      setPageList(nextList);
      const srcTag =
        source === "debounced"
          ? "debounced-flush"
          : source === "page-switch-preflush"
            ? "page-switch"
            : "visibility";
      if (role !== "student") {
        console.info(
          `[pvs] pvs=${pid} action=flush source=${srcTag} panX=${vs.panX} panY=${vs.panY} zoom=${vs.zoom}`
        );
      }
      if (sync && syncUrl) {
        emitTutorPageViewState(pid);
        if (role !== "student") {
          console.info(
            `[pvs] pvs=${pid} action=wire-emit source=${srcTag} panX=${vs.panX} panY=${vs.panY} zoom=${vs.zoom}`
          );
        }
        // v3 document carries `follow` + per-row viewState; pageViewState alone
        // is not enough for first-time origin-aligned follow on the student.
        scheduleDocumentBroadcastRef.current();
      }
      // Replay viewport log is tutor-only (student recordingActive is always false).
      if (role !== "student") {
        recorderRecordViewportRef.current?.(vs.panX, vs.panY, vs.zoom);
      }
      flushSessionBoardDocumentNow();
    },
    [
      clearViewportPersistTimer,
      emitTutorPageViewState,
      flushSessionBoardDocumentNow,
      role,
      sync,
      syncUrl,
    ]
  );

  const broadcastActivePageViewNow = useCallback((camera?: BoardSwitchEmitCamera) => {
    if (role === "student") return;
    emitTutorPageViewState(camera?.pageId ?? activePageIdRef.current, camera);
  }, [emitTutorPageViewState, role]);

  const scheduleViewportPersist = useCallback(() => {
    if (isApplyingViewportProgrammaticRef.current) return;
    if (pageSwitchProgrammaticRef.current > 0) return;
    if (viewportPersistTimerRef.current !== null) {
      clearTimeout(viewportPersistTimerRef.current);
    }
    viewportPersistTimerRef.current = setTimeout(() => {
      viewportPersistTimerRef.current = null;
      flushViewportPersistNow("debounced");
    }, 200);
  }, [flushViewportPersistNow]);

  const recenterTutorView = useCallback(() => {
    if (role === "student") return;
    const api = excalidrawAPIRef.current;
    if (!api) return;
    const st = api.getAppState() as {
      zoom?: { value?: number };
      width?: number;
      height?: number;
    };
    const zoom =
      typeof st.zoom?.value === "number" && st.zoom.value > 0 ? st.zoom.value : 1;
    const visible = wbCanvasRef.current
      ? measureVisibleViewport(wbCanvasRef.current)
      : null;
    const size = visibleViewportWireFields(visible, {
      width: st.width,
      height: st.height,
    });
    const next = tutorRecenterScroll({
      elements: api.getSceneElements() as Array<{
        x?: number;
        y?: number;
        width?: number;
        height?: number;
        isDeleted?: boolean;
      }>,
      zoom,
      viewportWidth: size.viewportWidth ?? 0,
      viewportHeight: size.viewportHeight ?? 0,
      visibleLeft: visible?.left ?? 0,
      visibleTop: visible?.top ?? 0,
    });
    const prev = api.getAppState() as Record<string, unknown>;
    const writer = api as ExcalidrawApiLike & {
      updateScene: (s: { appState?: unknown; captureUpdate?: string }) => void;
    };
    writer.updateScene({
      appState: {
        ...prev,
        scrollX: next.scrollX,
        scrollY: next.scrollY,
        zoom: { value: next.zoom },
      },
      captureUpdate: "NEVER",
    });
    scheduleViewportPersist();
  }, [role, scheduleViewportPersist]);

  useEffect(() => {
    const onVisibility = () => {
      if (document.visibilityState !== "hidden") return;
      flushViewportPersistNow("visibility");
    };
    const onPageHide = () => {
      flushViewportPersistNow("visibility");
    };
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      flushViewportPersistNow("visibility");
      if (phaseActive && recordingActive) {
        e.preventDefault();
        e.returnValue =
          "You have an active recording. Leaving now may interrupt your session.";
        return e.returnValue;
      }
    };
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("pagehide", onPageHide);
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => {
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("pagehide", onPageHide);
      window.removeEventListener("beforeunload", onBeforeUnload);
    };
  }, [flushViewportPersistNow, phaseActive, recordingActive]);

  useEffect(() => {
    return () => clearViewportPersistTimer();
  }, [clearViewportPersistTimer]);

  const getTutorLiveFollow = useCallback((): WhiteboardWireFollow => {
    const api = excalidrawAPIRef.current;
    if (!api) {
      return { centerSceneX: 0, centerSceneY: 0, zoom: 1 };
    }
    const st = api.getAppState() as {
      scrollX: number;
      scrollY: number;
      zoom: { value: number };
      width?: number;
      height?: number;
      offsetLeft?: number;
      offsetTop?: number;
    };
    const override = boardSwitchEmitCameraRef.current;
    const scrollX = override ? override.panX : st.scrollX;
    const scrollY = override ? override.panY : st.scrollY;
    const zoomValue = override ? override.zoom : st.zoom.value;
    const cameraSt = {
      ...st,
      scrollX,
      scrollY,
      zoom: { value: zoomValue },
    };
    return (
      followWireFromTutorAppState(cameraSt) ?? {
        centerSceneX: 0,
        centerSceneY: 0,
        zoom: zoomValue,
        scrollX,
        scrollY,
      }
    );
  }, []);

  const getTutorPageListAndActive = useCallback(
    () => ({
      pageList: pageListRef.current,
      activePageId: activePageIdRef.current,
      sections:
        Object.keys(sectionsRegistryRef.current).length > 0
          ? { ...sectionsRegistryRef.current }
          : undefined,
    }),
    []
  );

  const onFollowDocumentEmitted = useCallback(
    (follow: WhiteboardWireFollow) => {
      const prev = followDebugTelemetry.lastSentFollow.current;
      followDebugTelemetry.lastSentTrigger.current = inferBroadcastTrigger(
        prev,
        follow
      );
      followDebugTelemetry.lastSentFollow.current = follow;
      followDebugTelemetry.lastSentAt.current = Date.now();
    },
    [followDebugTelemetry]
  );

  const { scheduleDocumentBroadcast, flushDocumentBroadcastNow } =
    useTutorLiveDocumentWire({
      enabled: Boolean(sync) && Boolean(syncUrl),
      sync,
      getPagesSnapshot: getTutorDocumentPagesSnapshot,
      getPageListAndActive: getTutorPageListAndActive,
      getFollow: getTutorLiveFollow,
      onDocumentEmitted: onFollowDocumentEmitted,
    });
  scheduleDocumentBroadcastRef.current = scheduleDocumentBroadcast;

  const recorder = useWhiteboardRecorder({
    whiteboardSessionId,
    adminUserId,
    studentId,
    startedAtIso,
    getAudioMs,
    // Student role: recording is never active; sync-ingest is off (student uses useStudentWhiteboardCanvas).
    // Tutor: wbCaptureActive (not wbSignal) so WB strokes keep recording at
    // the frozen clock through a disconnect pause (p3-clock).
    recordingActive: role === "student" ? false : wbCaptureActive,
    sync: role === "student" ? null : sync,
    applyRemoteToCanvas,
    getScenePageIdForBroadcast: () => activePageIdRef.current,
    getWireBroadcastExtras: syncUrl ? getWireBroadcastExtras : undefined,
    /** v3 full-document path owns tutor → student live bytes; v2 from recorder is off. */
    includeLiveSyncBroadcast: !sync,
    getBoardDocumentForCheckpoint: buildBoardDocumentForCheckpoint,
    initialPersistedState,
    sessionPhase: initialSessionPhase,
  });
  const { flushThrottledFrameNow, onCanvasChange: recorderOnCanvasChange } =
    recorder;
  // Phase 5 task 8 — keep the recorderRecordViewportRef pointed at the
  // current recorder instance so earlier-in-file callbacks
  // (flushViewportPersistNow, selectTutorPage) can append viewport
  // events without circular hook-ordering.
  recorderRecordViewportRef.current = recorder.recordViewport;
  recorderRecordPageSwitchRef.current = recorder.recordPageSwitch;
  tutorResyncOnNewRemotePeerRef.current = async () => {
    flushThrottledFrameNow();
    flushDocumentBroadcastNow();
  };

  // Consent Q6: once per workspace load, drop this device's copies of ended whiteboard-off sessions (any student).
  useEffect(() => {
    if (role !== "tutor" || !adminUserId) return;
    let cancelled = false;
    void clearEndedUnkeptBoardCopies(adminUserId, whiteboardSessionId, () => cancelled);
    return () => {
      cancelled = true;
    };
  }, [role, adminUserId, whiteboardSessionId]);

  useEffect(() => {
    if (recorder.checkpointStatus !== "error" || !recorder.checkpointError) {
      return;
    }
    console.warn(
      `[WhiteboardWorkspaceClient] wbsid=${whiteboardSessionId} checkpoint_save_failed`,
      recorder.checkpointError
    );
  }, [recorder.checkpointStatus, recorder.checkpointError, whiteboardSessionId]);

  useEffect(() => {
    if (process.env.NEXT_PUBLIC_WB_E2E_SCENE_HOOK !== "1") return;
    if (role === "student") {
      registerWbE2eSceneMutationHook("student", () => {
        const api = excalidrawAPIRef.current;
        if (!api) return;
        studentOnCanvasChange(api.getSceneElements());
      });
      return;
    }
    registerWbE2eSceneMutationHook("tutor", () => {
      const api = excalidrawAPIRef.current;
      if (!api) return;
      pageDataRef.current[activePageIdRef.current] = [
        ...(api.getSceneElements() as ExcalidrawLikeElement[]),
      ];
      scheduleDocumentBroadcast();
      recorderOnCanvasChange(
        api.getSceneElements() as ReadonlyArray<ExcalidrawLikeElement>
      );
    });
    // BUG-3 / WS-X — deterministic applyRemote bypass injection seam.
    // Playwright calls `window.__WBX_INJECT_APPLY_REMOTE__(pageId, elements)`
    // during the post-page-switch fingerprint window to reproduce the
    // transitional-live-canvas merge leak without relying on wire timing.
    const win = window as Window & {
      __WBX_INJECT_APPLY_REMOTE__?: (
        pageId: string,
        els: unknown
      ) => Promise<void>;
      __WBX_FORCE_LIVE_SCENE__?: (els: unknown) => void;
      __WBX_FINGERPRINT_HAS__?: (pageId: string) => boolean;
      __WBX_GET_ACTIVE_PAGE_ID__?: () => string;
      __WBX_ON_GUARD_RELEASE__?: (cb: (pageId: string) => void) => void;
      /** E3 blank-board guard seam — inject a synthetic stale onChange. */
      __WBX_INJECT_HANDLE_CHANGE__?: (els: unknown) => void;
      /** E3 oracle seam — read element IDs from pageDataRef[pageId] directly. */
      __WBX_GET_PAGE_DATA_IDS__?: (pageId: string) => string[];
    };
    win.__WBX_INJECT_APPLY_REMOTE__ = async (pageId, elsRaw) => {
      const invoke = e2eApplyRemoteInvokerRef.current;
      if (!invoke) return;
      await invoke(elsRaw as ReadonlyArray<ExcalidrawLikeElement>, {
        scenePageId: pageId,
      });
    };
    win.__WBX_FORCE_LIVE_SCENE__ = (elsRaw) => {
      const api = excalidrawAPIRef.current;
      if (!api) return;
      (api as typeof api & {
        updateScene: (s: {
          elements: ReadonlyArray<unknown>;
          captureUpdate?: string;
        }) => void;
      }).updateScene({
        elements: elsRaw as ReadonlyArray<unknown>,
        captureUpdate: "NEVER",
      });
    };
    win.__WBX_FINGERPRINT_HAS__ = (pageId) =>
      pageSceneSetFingerprintRef.current.has(pageId);
    win.__WBX_GET_ACTIVE_PAGE_ID__ = () => activePageIdRef.current;
    win.__WBX_ON_GUARD_RELEASE__ = (cb) => {
      onGuardReleaseCallbackRef.current = cb;
    };
    // E3 seam: inject a synthetic stale onChange. Calls the current
    // handleExcalidrawChange closure directly, simulating Excalidraw's debounced
    // onChange firing after a board switch with stale leaving-board elements.
    win.__WBX_INJECT_HANDLE_CHANGE__ = (elsRaw) => {
      e2eHandleChangeInvokerRef.current?.(
        elsRaw as ReadonlyArray<ExcalidrawLikeElement>
      );
    };
    // E3 oracle seam: read element IDs directly from pageDataRef[pageId].
    // The test oracle uses this to detect contamination without relying on
    // the live Excalidraw scene (handleExcalidrawChange only writes pageDataRef,
    // not the live scene).
    win.__WBX_GET_PAGE_DATA_IDS__ = (pageId) =>
      (
        (pageDataRef.current[pageId] ?? []) as ReadonlyArray<{ id?: string }>
      ).map((e) => e.id ?? "").filter(Boolean);
    return () => {
      delete win.__WBX_INJECT_APPLY_REMOTE__;
      delete win.__WBX_FORCE_LIVE_SCENE__;
      delete win.__WBX_FINGERPRINT_HAS__;
      delete win.__WBX_GET_ACTIVE_PAGE_ID__;
      delete win.__WBX_ON_GUARD_RELEASE__;
      delete win.__WBX_INJECT_HANDLE_CHANGE__;
      delete win.__WBX_GET_PAGE_DATA_IDS__;
    };
  }, [role, scheduleDocumentBroadcast, recorderOnCanvasChange, studentOnCanvasChange]);

  // BUG-3 / WS-X test seam: keep e2eApplyRemoteInvokerRef current so the
  // window.__WBX_INJECT_APPLY_REMOTE__ hook always calls the latest
  // applyRemoteToCanvas closure (useCallback deps change over time).
  useEffect(() => {
    if (process.env.NEXT_PUBLIC_WB_E2E_SCENE_HOOK !== "1" || role !== "tutor") return;
    e2eApplyRemoteInvokerRef.current = applyRemoteToCanvas;
  }, [applyRemoteToCanvas, role]);

  // Phase 5 task 8 — anchor replay's camera at t≈0 by emitting one
  // viewport event when recording becomes active. Without this, replay's
  // first frames have no viewport event ≤ currentTime and fall back to
  // camera-fit, which would jump on the first tutor pan/zoom afterwards.
  useEffect(() => {
    if (!wbSignal) return;
    const api = excalidrawAPIRef.current;
    if (!api) return;
    try {
      const st = api.getAppState() as {
        scrollX?: number;
        scrollY?: number;
        zoom?: { value?: number };
      };
      if (
        typeof st.scrollX === "number" &&
        typeof st.scrollY === "number" &&
        typeof st.zoom?.value === "number"
      ) {
        recorder.recordViewport(st.scrollX, st.scrollY, st.zoom.value);
        console.info(
          `[pvs] pvs=${activePageIdRef.current} action=anchor source=recording-start panX=${st.scrollX} panY=${st.scrollY} zoom=${st.zoom.value}`
        );
      }
    } catch (err) {
      console.warn(
        `[WhiteboardWorkspaceClient] wbsid=${whiteboardSessionId} viewport-anchor at recording-start failed (replay first frames will auto-fit):`,
        (err as Error)?.message ?? err
      );
    }
  }, [wbSignal, recorder, whiteboardSessionId]);

  /** Arm secondary foreign-element guard on a page-switch target. */
  const armPageForeignGuard = (
    targetPageId: string,
    fromElements: ReadonlyArray<{ id?: string }>,
    settledElements: ReadonlyArray<{ id?: string }>
  ) => {
    const forbiddenIds = new Set(
      fromElements.map((e) => e.id ?? "").filter(Boolean)
    );
    if (forbiddenIds.size === 0) return;
    const settledIds = new Set(
      settledElements.map((e) => e.id ?? "").filter(Boolean)
    );
    pageForeignGuardRef.current.set(targetPageId, { forbiddenIds, settledIds });
    console.info(
      `[wba] wbsid=${whiteboardSessionId} action=page_foreign_guard_set pageId=${targetPageId} forbidden_count=${forbiddenIds.size} settled_count=${settledIds.size}`
    );
  };

  const emitBoardSwitchCamera = useCallback((camera: BoardSwitchEmitCamera | null) => {
    commitBoardSwitchCamera({
      cameraRef: boardSwitchEmitCameraRef,
      camera,
      flushDocument: flushDocumentBroadcastNow,
      broadcastPageView: broadcastActivePageViewNow,
    });
  }, [broadcastActivePageViewNow, flushDocumentBroadcastNow]);

  const selectTutorPage = useCallback(
    async (nextId: string) => {
      // Bump the token FIRST so any in-flight switch abandons even when
      // the user re-clicks the page they're already on (cancel pattern).
      const myToken = ++tutorSwitchTokenRef.current;
      if (nextId === activePageIdRef.current) return;
      const api = excalidrawAPIRef.current;
      if (!api) {
        activePageIdRef.current = nextId;
        setActivePageId(nextId);
        return;
      }
      // Drain the throttled onChange+event log for the old tab *before* we
      // capture its scene.
      flushThrottledFrameNow();
      flushViewportPersistNow("page-switch-preflush");
      const from = activePageIdRef.current;
      if (api) {
        const st = api.getAppState() as {
          scrollX: number;
          scrollY: number;
          zoom: { value: number };
        };
        const vs: PageViewState = {
          panX: st.scrollX,
          panY: st.scrollY,
          zoom: st.zoom.value,
        };
        console.info(
          `[pvs] pvs=${from} action=capture source=page-switch panX=${vs.panX} panY=${vs.panY} zoom=${vs.zoom}`
        );
        const capturedList = upsertPageStripViewState(pageListRef.current, from, vs);
        pageListRef.current = capturedList;
        setPageList(capturedList);
      }
      // Freeze the leaving scene. Safe because activePageIdRef has NOT
      // moved yet — any prior in-flight switch is still hydrating and
      // hasn't bumped activePageIdRef either (see atomic swap below).
      const frozenFromElements = api.getSceneElements() as ReadonlyArray<ExcalidrawLikeElement>;
      pageDataRef.current[from] = frozenFromElements;
      const next =
        (pageDataRef.current[nextId] as
          | ReadonlyArray<ExcalidrawLikeElement>
          | undefined) ?? [];

      // Hold the programmatic-switch guard across the entire hydrate.
      // onChange events during this window are dropped (any user input
      // mid-switch is intentionally lost — they just clicked away).
      pageSwitchProgrammaticRef.current += 1;
      let committed = false;
      try {
        const hydrateRes = await hydrateRemoteImageFilesForScene(
          api,
          next,
          loadedRemoteFileIdsForTutorRef.current,
          {
            logContext: "tutor",
            giveUpFileIds: giveUpTutorFileIdsRef.current,
            warnDedupe: warnDedupeTutorRef.current,
            resolveReadUrl: (u) =>
              resolveWhiteboardAssetReadUrl(u, {
                kind: "tutor",
                whiteboardSessionId,
              }),
          }
        );
        // ABANDON: a newer selectTutorPage / addTutorPage call won the
        // race during our hydrate. Do NOT bump activePageIdRef, do NOT
        // touch the scene. The newer call's atomic swap owns the
        // final state. (Guard is still released in finally.)
        if (myToken !== tutorSwitchTokenRef.current) return;
        if (hydrateRes.fetchFailed.length > 0) {
          setPeerImageMaterialNotice("load");
        } else if (hydrateRes.missingAssetUrlFileIds.length > 0) {
          setPeerImageMaterialNotice((prev) => (prev === "load" ? "load" : "missing"));
        }
        // Atomic swap: activePageIdRef and the rendered scene move
        // together in the same synchronous block. NO async gap exists
        // between them, so a parallel selectTutorPage cannot read a
        // stale (activePageIdRef = new, scene = old) state.
        activePageIdRef.current = nextId;
        // Bump generation so the onChange async image-URL back-fill
        // rejects stale patched elements from a previous page (the
        // A→B→A same-pageId collision guard).
        boardGenerationRef.current += 1;
        const vsNext = pageListRef.current.find((p) => p.id === nextId)?.viewState;
        // captureUpdate: "NEVER" — board-switch element replacement must never
        // be recorded in Excalidraw's undo/redo stack. Without this, undo on
        // Board N would replay the switch in reverse and inject Board (N-1)
        // elements into the current scene.
        const aDual = api as ExcalidrawApiLike & {
          updateScene: (s: {
            appState?: unknown;
            elements?: unknown;
            captureUpdate?: string;
          }) => void;
          history?: { clear: () => void };
        };
        // Single updateScene so we never paint new tab elements under the old
        // tab's camera (avoids a one-frame misalignment Sarah saw after reload).
        if (vsNext) {
          isApplyingViewportProgrammaticRef.current = true;
          try {
            // Spread prevState here (page switch, canvas fully laid out) so
            // Excalidraw keeps its live width/height for pointer→scene mapping.
            // Without it strokes land above/below the cursor because coordinate
            // transform uses stale dimensions. Contrast with applyBoardDocumentV1
            // (initial mount, canvas may still be 0×0) where we must NOT spread.
            const prevState = api.getAppState() as Record<string, unknown>;
            aDual.updateScene({
              elements: next as ReadonlyArray<unknown>,
              appState: {
                ...prevState,
                scrollX: vsNext.panX,
                scrollY: vsNext.panY,
                zoom: { value: vsNext.zoom },
              },
              captureUpdate: "NEVER",
            });
            console.info(
              `[pvs] pvs=${nextId} action=restore source=page-switch panX=${vsNext.panX} panY=${vsNext.panY} zoom=${vsNext.zoom}`
            );
            // Phase 5 task 8 (replay tier-c-lite): replay sees the
            // camera-jump on page-switch as a viewport event. The
            // page-switch-preflush above already captured the OUTGOING
            // page's final viewport; this captures the INCOMING page's
            // restored viewport so replay knows to move the camera.
            recorderRecordViewportRef.current?.(
              vsNext.panX,
              vsNext.panY,
              vsNext.zoom
            );
          } finally {
            queueMicrotask(() => {
              isApplyingViewportProgrammaticRef.current = false;
            });
          }
        } else {
          aDual.updateScene({ elements: next as ReadonlyArray<unknown>, captureUpdate: "NEVER" });
          console.info(
            `[pvs] pvs=${nextId} action=restore source=page-switch viewState=absent`
          );
        }
        // BUG-3 / WS-X: record anchor element IDs for the content-identity guard.
        // `handleExcalidrawChange` uses this to reject stale foreign onChanges
        // (carrying elements from the page we just LEFT) that fire after the
        // pageSwitchProgrammaticRef guard drops to 0. Blank-page switches are
        // excluded from the fingerprint guard (next.length === 0 → no anchors to
        // validate against) but are covered by the separate blank-board guard below.
        if (next.length > 0) {
          pageSceneSetFingerprintRef.current.set(
            nextId,
            new Set(
              (next as ReadonlyArray<{ id?: string }>)
                .map((e) => e.id ?? "")
                .filter(Boolean)
            )
          );
        }
        // BUG-3 / E4: secondary guard for ALL page switches (blank + PDF).
        // Fingerprint covers non-blank targets until first legitimate onChange;
        // this guard stays active through PDF-image-only onChange so stale
        // leaving-board onChange is still rejected after fingerprint clears.
        armPageForeignGuard(nextId, frozenFromElements, next);
        // Scope undo/redo history to the current board. Excalidraw's history
        // stack is global to the single instance — without clearing it on every
        // board switch, undo on Board 2 can replay Board 1 operations and inject
        // Board 1 elements into the Board 2 scene (P0 cross-board contamination).
        aDual.history?.clear();
        committed = true;
      } finally {
        // Hold the guard across two animation frames + a microtask tail
        // so Excalidraw's debounced onChange (which fires on the next
        // frame) is still dropped if it carries stale elements.
        const releaseGuard = () => {
          pageSwitchProgrammaticRef.current = Math.max(
            0,
            pageSwitchProgrammaticRef.current - 1
          );
          // TEST SEAM (E2E only) — fire the one-shot guard-release callback
          // synchronously while the fingerprint is still active. The callback
          // can call __WBX_FORCE_LIVE_SCENE__ + __WBX_INJECT_APPLY_REMOTE__ to
          // reproduce the applyRemote-during-fingerprint-window race.
          if (
            process.env.NEXT_PUBLIC_WB_E2E_SCENE_HOOK === "1" &&
            pageSwitchProgrammaticRef.current === 0 &&
            pageSceneSetFingerprintRef.current.has(nextId)
          ) {
            const cb = onGuardReleaseCallbackRef.current;
            if (cb) {
              onGuardReleaseCallbackRef.current = null;
              cb(nextId);
            }
          }
        };
        if (typeof window !== "undefined" && typeof window.requestAnimationFrame === "function") {
          window.requestAnimationFrame(() =>
            window.requestAnimationFrame(() => {
              window.setTimeout(releaseGuard, 0);
            })
          );
        } else {
          setTimeout(releaseGuard, 32);
        }
      }
      if (!committed) return;
      const pageMeta = pageListRef.current.find((p) => p.id === nextId);
      recorderRecordPageSwitchRef.current?.(
        nextId,
        pageMeta?.title ?? `Page ${pageListRef.current.findIndex((p) => p.id === nextId) + 1}`
      );
      setActivePageId(nextId);
      const restored = pageListRef.current.find((p) => p.id === nextId)?.viewState;
      const emitCamera = restored
        ? { pageId: nextId, panX: restored.panX, panY: restored.panY, zoom: restored.zoom }
        : null;
      emitBoardSwitchCamera(emitCamera);
    },
    [emitBoardSwitchCamera, flushThrottledFrameNow, flushViewportPersistNow, whiteboardSessionId]
  );

  const renameTutorPage = useCallback((id: string, title: string) => {
    const nextTitle = capBoardTitle(title);
    if (!nextTitle) return;
    const retitle = <T extends { id: string; title: string }>(pages: T[]): T[] =>
      pages.map((page) => (page.id === id ? { ...page, title: nextTitle } : page));
    // Functional update so a tab added or removed while this handler runs
    // is not replaced by a list captured earlier. The ref is what the wire
    // and the session draft read; React state catches up on the next commit.
    pageListRef.current = retitle(pageListRef.current);
    setPageList((prev) => retitle(prev));
    // Session board document (sessionStorage) is what a same-tab reload
    // hydrates. A rename does not touch the canvas, so the debounced
    // onChange draft would keep the old title. Not a replay page-switch.
    flushSessionBoardDocumentNow();
    flushDocumentBroadcastNow();
  }, [flushDocumentBroadcastNow, flushSessionBoardDocumentNow]);

  const addTutorPage = useCallback(() => {
    // Bump the switch token: any in-flight selectTutorPage will abandon
    // when its hydrate finishes (otherwise that late select would
    // clobber Add Page's navigation + scene, reintroducing the leak).
    tutorSwitchTokenRef.current += 1;
    const api = excalidrawAPIRef.current;
    const from = activePageIdRef.current;
    flushThrottledFrameNow();
    flushViewportPersistNow("page-switch-preflush");
    let frozenFromElements: ReadonlyArray<ExcalidrawLikeElement> = [];
    let inheritedCamera: PageViewState | null = null;
    if (api) {
      const st = api.getAppState() as {
        scrollX: number;
        scrollY: number;
        zoom: { value: number };
      };
      const vs: PageViewState = {
        panX: st.scrollX,
        panY: st.scrollY,
        zoom: st.zoom.value,
      };
      inheritedCamera = vs;
      console.info(
        `[pvs] pvs=${from} action=capture source=page-switch panX=${vs.panX} panY=${vs.panY} zoom=${vs.zoom}`
      );
      const capList = upsertPageStripViewState(pageListRef.current, from, vs);
      pageListRef.current = capList;
      setPageList(capList);
      // Freeze the leaving scene unconditionally — see selectTutorPage
      // comment for the same guard rationale.
      frozenFromElements = api.getSceneElements() as ReadonlyArray<ExcalidrawLikeElement>;
      pageDataRef.current[from] = frozenFromElements;
    }
    // Smoke-1 #5: pick the smallest unused "Page N" label so adding a
    // page after a PDF section produces a sensible "Page 2", not "Page 9".
    const usedNumbers = new Set<number>();
    for (const p of pageListRef.current) {
      const m = /^Page (\d+)$/.exec(p.title);
      if (m) usedNumbers.add(Number(m[1]));
    }
    let nextN = 2;
    while (usedNumbers.has(nextN)) nextN += 1;
    // New pages append at the end of the strip; navigation jumps to the new tab.
    const newId = `p${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const nextList = [
      ...pageListRef.current,
      { id: newId, title: `Page ${nextN}` },
    ];
    pageListRef.current = nextList;
    setPageList(nextList);
    pageDataRef.current[newId] = [];
    // BUG-3 / E4 page-foreign guard: same secondary guard as selectTutorPage.
    armPageForeignGuard(newId, frozenFromElements, []);
    if (api) {
      pageSwitchProgrammaticRef.current += 1;
      const apiH = api as typeof api & {
        updateScene: (s: { elements?: ReadonlyArray<unknown>; captureUpdate?: string }) => void;
        history?: { clear: () => void };
      };
      try {
        activePageIdRef.current = newId;
        boardGenerationRef.current += 1;
        // captureUpdate: "NEVER" — same reason as selectTutorPage: the new-board
        // element wipe must not create a history entry, and history must be
        // cleared so undo cannot reach across boards.
        apiH.updateScene({ elements: [], captureUpdate: "NEVER" });
        apiH.history?.clear();
      } finally {
        const releaseGuard = () => {
          pageSwitchProgrammaticRef.current = Math.max(
            0,
            pageSwitchProgrammaticRef.current - 1
          );
        };
        if (typeof window !== "undefined" && typeof window.requestAnimationFrame === "function") {
          window.requestAnimationFrame(() =>
            window.requestAnimationFrame(() => {
              window.setTimeout(releaseGuard, 0);
            })
          );
        } else {
          setTimeout(releaseGuard, 32);
        }
      }
    } else {
      activePageIdRef.current = newId;
    }
    setActivePageId(newId);
    recorderRecordPageSwitchRef.current?.(newId, `Page ${nextN}`);
    if (api) {
      const emitCamera = inheritedCamera
        ? {
            pageId: newId,
            panX: inheritedCamera.panX,
            panY: inheritedCamera.panY,
            zoom: inheritedCamera.zoom,
          }
        : { pageId: newId, panX: 0, panY: 0, zoom: 1 };
      emitBoardSwitchCamera(emitCamera);
    }
  }, [emitBoardSwitchCamera, flushThrottledFrameNow, flushViewportPersistNow]);

  const removeTutorPage = useCallback(
    (pageId: string) => {
      if (pageListRef.current.length <= 1) return;
      const idx = pageListRef.current.findIndex((p) => p.id === pageId);
      if (idx < 0) return;
      const api = excalidrawAPIRef.current;
      const curActive = activePageIdRef.current;
      if (api && curActive === pageId) {
        flushThrottledFrameNow();
      }
      const nextList = pageListRef.current.filter((p) => p.id !== pageId);
      pageListRef.current = nextList;
      setPageList(nextList);
      const nextData = { ...pageDataRef.current };
      delete nextData[pageId];
      pageDataRef.current = nextData;

      const referenced = new Set<string>();
      for (const p of nextList) {
        if (p.section) referenced.add(p.section);
      }
      const nextSecs: Record<string, { label: string }> = {};
      for (const [sid, meta] of Object.entries(sectionsRegistryRef.current)) {
        if (referenced.has(sid)) nextSecs[sid] = meta;
      }
      sectionsRegistryRef.current = nextSecs;
      setSectionsRegistry(nextSecs);

      if (curActive === pageId) {
        const fallback =
          nextList[Math.max(0, idx - 1)]?.id ??
          nextList[0]?.id ??
          curActive;
        void selectTutorPage(fallback);
      } else {
        flushThrottledFrameNow();
        flushDocumentBroadcastNow();
      }
    },
    [flushDocumentBroadcastNow, flushThrottledFrameNow, selectTutorPage]
  );

  const pdfBoardIntegrate = useMemo<InsertPdfBoardPagesIntegrate>(
    () => ({
      getActivePageId: () => activePageIdRef.current,
      // Atomic batch commit — see InsertPdfBoardPagesIntegrate JSDoc.
      // Before this redesign (smoke-1), each PDF page mutated pageListRef
      // and pageDataRef incrementally, and intermediate `setPageList`
      // re-renders + Excalidraw onChange races could leak the leaving
      // page's elements into the new PDF pages. The single commit closes
      // the window: freeze anchor scene → append rows → register files →
      // navigate, all before the next React tick or v3 broadcast fires.
      commitPdfBatch: ({
        sectionId,
        sectionLabel,
        anchorActivePageId,
        rows,
        firstPageId,
      }) => {
        if (rows.length === 0) return;
        // E2 (BUG-3): abandon any in-flight selectTutorPage hydrate and
        // suppress handleExcalidrawChange BEFORE bucket writes — the step-7
        // guard alone left a window where stale onChange from the anchor
        // tab could stamp board-3 strokes into the new PDF page buckets.
        tutorSwitchTokenRef.current += 1;
        pageSwitchProgrammaticRef.current += 1;
        flushThrottledFrameNow();
        // 1. Freeze the anchor page's scene so its drawings can't be
        // overwritten by any onChange that arrives during the commit.
        const api = excalidrawAPIRef.current;
        const frozenAnchorElements: ReadonlyArray<ExcalidrawLikeElement> = api
          ? (api.getSceneElements() as ReadonlyArray<ExcalidrawLikeElement>)
          : ((pageDataRef.current[anchorActivePageId] as
              | ReadonlyArray<ExcalidrawLikeElement>
              | undefined) ?? []);
        if (api) {
          pageDataRef.current[anchorActivePageId] = frozenAnchorElements;
        }
        // 2. Seed the section registry.
        sectionsRegistryRef.current = {
          ...sectionsRegistryRef.current,
          [sectionId]: { label: sectionLabel },
        };
        setSectionsRegistry({ ...sectionsRegistryRef.current });
        // 3. Write per-page elements BEFORE appending to pageList — so
        // any intermediate `getTutorDocumentPagesSnapshot` read sees
        // populated data rather than `[]`.
        for (const row of rows) {
          pageDataRef.current[row.pageId] =
            row.elements as ReadonlyArray<ExcalidrawLikeElement>;
        }
        // E4: arm page-foreign guard on every new PDF board BEFORE navigation
        // so post-fingerprint stale anchor onChange cannot stamp into buckets.
        {
          const forbiddenIds = new Set(
            frozenAnchorElements
              .map((e) => (e as { id?: string }).id ?? "")
              .filter(Boolean)
          );
          if (forbiddenIds.size > 0) {
            for (const row of rows) {
              const settledIds = new Set(
                (row.elements as ReadonlyArray<{ id?: string }>)
                  .map((e) => e.id ?? "")
                  .filter(Boolean)
              );
              pageForeignGuardRef.current.set(row.pageId, {
                forbiddenIds,
                settledIds,
              });
              console.info(
                `[wba] wbsid=${whiteboardSessionId} action=page_foreign_guard_set pageId=${row.pageId} via=commitPdfBatch forbidden_count=${forbiddenIds.size} settled_count=${settledIds.size}`
              );
            }
          }
        }
        // 4. Append all new page rows to the list in one shot. Carry
        // through any per-row `viewState` (Phase 5 task 8 — PDF auto-
        // fit) so `selectTutorPage(firstPageId)` below restores the
        // camera centered on the PDF instead of inheriting the anchor
        // page's pan/zoom.
        const nextList = [
          ...pageListRef.current,
          ...rows.map((r) =>
            enrichPageStripRow({
              id: r.pageId,
              title: r.title,
              section: sectionId,
              ...(r.viewState ? { viewState: r.viewState } : {}),
            })
          ),
        ];
        pageListRef.current = nextList;
        setPageList(nextList);
        // 5. Register BinaryFiles in one addFiles call (still on anchor
        // tab; we navigate next).
        if (api) {
          api.addFiles(rows.map((r) => r.file));
        }
        // 6. Log per-page inserts AFTER state is settled.
        for (const row of rows) {
          console.info(
            `[whiteboard] wbsid=${whiteboardSessionId} pdf-page-insert pageId=${row.pageId} sectionId=${sectionId}`
          );
        }
        // Publish the new boards while the tutor is still on the anchor.
        // The student's v3 apply switches `activePageId` before it replaces
        // the live scene. If the first document that contains the new page
        // already has that page active, the empty prefetch leaves the anchor
        // stroke on the canvas, onChange stores it in the new page bucket,
        // and reconcile keeps the stroke beside the image. This flush lets
        // the student store the image-only bucket first; selectTutorPage
        // then sends the page-switch packet.
        flushDocumentBroadcastNow();
        // 7. Navigate to first imported page IF tutor still on anchor.
        // Entry guard (+1 above) covers steps 1–6; selectTutorPage adds
        // its own +1 during hydrate. Release the entry guard after
        // selectTutorPage's 2×rAF+timeout tail (or immediately if we
        // skip navigation).
        const releasePdfBatchGuard = () => {
          pageSwitchProgrammaticRef.current = Math.max(
            0,
            pageSwitchProgrammaticRef.current - 1
          );
        };
        if (activePageIdRef.current === anchorActivePageId) {
          void selectTutorPage(firstPageId).finally(releasePdfBatchGuard);
        } else {
          flushDocumentBroadcastNow();
          releasePdfBatchGuard();
        }
      },
    }),
    [
      flushDocumentBroadcastNow,
      flushThrottledFrameNow,
      selectTutorPage,
      whiteboardSessionId,
    ]
  );

  // ---------------------------------------------------------------
  // Live timer — Wyzant-style "both connected" billable clock
  // ---------------------------------------------------------------
  //
  // Sarah's expectation (Apr 2026): the timer should PAUSE whenever
  // the student isn't in the room. Wall-clock from a single anchor
  // doesn't satisfy that — a student dropping off mid-session would
  // keep the clock running.
  //
  // Implementation:
  //   1. Watch sync-client peer count + tutor's own connection state
  //      to decide "are both parties present right now?".
  //   2. While both-present, POST a heartbeat to /active-ping every
  //      ~10s. The server adds (now - lastActiveAt) to the persisted
  //      `activeMs` (with a staleness cap so a closed tab doesn't
  //      retroactively bill).
  //   3. On flip to NOT-present, fire a `false` ping immediately.
  //   4. On window unload, fire a `false` beacon so the segment
  //      closes even if the tutor closes the tab abruptly.
  //   5. Display `activeMs (server) + (now - lastActiveAt)` while
  //      we're locally active so the pill keeps ticking between
  //      heartbeats; otherwise display the server value verbatim.
  //   6. On mount and every ~30s, GET /timer-anchor to stay in sync
  //      with cross-device tutor refreshes.
  //
  // Legacy `bothConnectedAt` is still stamped (by the student page on
  // first open + by the active-ping route on first positive ping)
  // so the read-only review surface keeps showing "first overlap
  // at HH:MM" — but the displayed live timer no longer reads from it.
  void bothConnectedAtIso; // kept on the prop boundary for SSR; not used here

  // Server-truth state, refreshed by the polling effect below.
  const [serverActiveMs, setServerActiveMs] = useState<number>(initialActiveMs);
  const [serverLastActiveAtMs, setServerLastActiveAtMs] = useState<
    number | null
  >(initialLastActiveAtIso ? new Date(initialLastActiveAtIso).getTime() : null);

  // `bothPartiesInRoom` (peer count + tutor socket) drives active-ping /
  // billable anchors. Recording presence may additionally allow solo rehearsal
  // via `NEXT_PUBLIC_WB_RECORD_SOLO_UNTIL_STUDENT` — see `deriveRecordingPresence`.

  // POST a single ping. Returns the server's new state on success.
  const pingActive = useCallback(
    async (active: boolean): Promise<void> => {
      try {
        const res = await fetch(
          `/api/whiteboard/${whiteboardSessionId}/active-ping`,
          {
            method: "POST",
            credentials: "same-origin",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ active }),
            keepalive: true, // best-effort persist on tab close
          }
        );
        if (!res.ok) return;
        const data = (await res.json()) as {
          activeMs: number;
          lastActiveAt: string | null;
        };
        setServerActiveMs(data.activeMs);
        setServerLastActiveAtMs(
          data.lastActiveAt ? new Date(data.lastActiveAt).getTime() : null
        );
      } catch {
        // Network hiccup — the next heartbeat will retry. We never
        // surface ping failures to the UI; they're an internal
        // accounting concern, not a tutor-facing error.
      }
    },
    [whiteboardSessionId]
  );

  // Fire a ping immediately whenever overlap flips, and run a
  // ~10s heartbeat while it stays true.
  useEffect(() => {
    if (role !== "tutor") return; // billable timer is tutor-only; student uses join-timer
    if (!syncUrl) return; // tutor-solo mode — no billable timer
    const billingActive = bothPartiesInRoom && phaseActive;
    void pingActive(billingActive);
    if (!billingActive) return;
    const HEARTBEAT_MS = 10_000;
    const id = setInterval(() => {
      void pingActive(true);
    }, HEARTBEAT_MS);
    return () => clearInterval(id);
  }, [role, bothPartiesInRoom, phaseActive, pingActive, syncUrl]);

  // Best-effort "I'm leaving" beacon. sendBeacon is the only way to
  // get a reliable POST off during pagehide on most browsers; we fall
  // back to fetch with keepalive when sendBeacon is unavailable.
  useEffect(() => {
    if (role !== "tutor") return; // billable timer is tutor-only; student uses join-timer
    if (!syncUrl) return;
    const url = `/api/whiteboard/${whiteboardSessionId}/active-ping`;
    const beacon = () => {
      const payload = JSON.stringify({ active: false });
      try {
        if (
          typeof navigator !== "undefined" &&
          typeof navigator.sendBeacon === "function"
        ) {
          const blob = new Blob([payload], { type: "application/json" });
          navigator.sendBeacon(url, blob);
          return;
        }
      } catch {
        // fall through to fetch
      }
      try {
        void fetch(url, {
          method: "POST",
          credentials: "same-origin",
          headers: { "Content-Type": "application/json" },
          body: payload,
          keepalive: true,
        });
      } catch {
        // best-effort only; ignore failures on unload
      }
    };
    window.addEventListener("pagehide", beacon);
    window.addEventListener("beforeunload", beacon);
    return () => {
      window.removeEventListener("pagehide", beacon);
      window.removeEventListener("beforeunload", beacon);
    };
  }, [role, syncUrl, whiteboardSessionId]);

  // Periodic refetch of the server-truth state. Catches: another
  // device for the same tutor wrote (cross-device sessions are
  // single-tutor in practice but the refetch is cheap insurance),
  // and any drift between the client's optimistic state and what
  // landed in the DB.
  useEffect(() => {
    if (!syncUrl) return;
    const ANCHOR_REFRESH_MS = 30_000;
    const refresh = async () => {
      try {
        const res = await fetch(
          `/api/whiteboard/${whiteboardSessionId}/timer-anchor`,
          { credentials: "same-origin" }
        );
        if (!res.ok) return;
        const data = (await res.json()) as {
          activeMs?: number;
          lastActiveAt?: string | null;
          forceEndAt?: string | null;
          pillSentence?: string | null;
        };
        if (typeof data.activeMs === "number") setServerActiveMs(data.activeMs);
        if (data.lastActiveAt !== undefined) {
          setServerLastActiveAtMs(
            data.lastActiveAt ? new Date(data.lastActiveAt).getTime() : null
          );
        }
        if (role === "tutor") readOrgForceEndNotice(data);
      } catch {
        // ignore — next tick will retry
      }
    };
    void refresh();
    const id = setInterval(refresh, ANCHOR_REFRESH_MS);
    return () => clearInterval(id);
  }, [syncUrl, whiteboardSessionId, role]);

  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, []);

  const liveTimerMs = useMemo(
    () =>
      computeDisplayActiveMs({
        nowMs: now,
        serverActiveMs,
        serverLastActiveAtMs,
        clientActiveNow: bothPartiesInRoom,
        staleThresholdMs: ACTIVE_PING_STALE_MS,
      }),
    [now, serverActiveMs, serverLastActiveAtMs, bothPartiesInRoom]
  );

  // ---------------------------------------------------------------
  // Copy student link
  // ---------------------------------------------------------------

  const [copyState, setCopyState] = useState<"idle" | "copying" | "copied" | "error">("idle");
  const [copyError, setCopyError] = useState<string | null>(null);

  const handleCopyStudentLink = useCallback(async () => {
    if (!encryptionKey) {
      setCopyState("error");
      setCopyError("Encryption key isn't ready yet — wait a moment and try again.");
      return;
    }
    if (!syncUrl) {
      setCopyState("error");
      setCopyError("Live student collab is disabled in this environment.");
      return;
    }
    setCopyState("copying");
    setCopyError(null);
    try {
      // Full retirement: authenticated /join path always. No join token needed
      // in the link — the student's learner session is the auth credential.
      // issueJoinToken is no longer called here; existing tokens remain valid
      // for the /w/[joinToken] redirect bridge (old in-flight links).
      const origin =
        typeof window !== "undefined" ? window.location.origin : "";
      const link = `${origin}/join/${whiteboardSessionId}#k=${encryptionKey}`;
      // Clipboard API can fail silently on some browsers. `copyTextToClipboard`
      // falls back to execCommand + prompt so we do not show a false error.
      await copyTextToClipboard(link);
      setCopyState("copied");
      setTimeout(() => setCopyState("idle"), 3000);
    } catch (err) {
      setCopyState("error");
      setCopyError((err as Error)?.message ?? "Could not generate the link.");
    }
  }, [encryptionKey, syncUrl, whiteboardSessionId]);

  // ---------------------------------------------------------------
  // End-session flow
  // ---------------------------------------------------------------

  const [endingState, setEndingState] = useState<
    "idle" | "finalizing" | "ending" | "error"
  >("idle");
  const [finalizingSegmentCount, setFinalizingSegmentCount] = useState(0);
  const [finalizingOutboxState, setFinalizingOutboxState] = useState<
    "idle" | "uploading" | "registering" | "failed"
  >("idle");
  const [endingError, setEndingError] = useState<string | null>(null);
  const [showEndConfirm, setShowEndConfirm] = useState(false);
  const audioBridgeRef = useRef<WhiteboardWorkspaceAudioBridgeHandle | null>(
    null
  );

  /**
   * Live outbox observer state while End-session is in the upload/drain
   * phase. Copy uses `inFlightStreamCount` only when `state ===
   * "uploading"` (meaningful N); otherwise "Finalizing…" so we never
   * show a bare "0 segments" after uploads finish-before-enqueue.
   *
   * Scoped to `endingState === "finalizing"` so we don't pay the IDB
   * round-trip during normal recording.
   */
  useEffect(() => {
    if (endingState !== "finalizing") return;
    if (typeof window === "undefined" || !globalThis.indexedDB) return;
    const outbox = getOrCreateUploadOutbox();
    const obs = outbox.observe(whiteboardSessionId);
    const initial = obs.getState();
    setFinalizingSegmentCount(initial.inFlightStreamCount);
    setFinalizingOutboxState(initial.state);
    return obs.subscribe((next) => {
      setFinalizingSegmentCount(next.inFlightStreamCount);
      setFinalizingOutboxState(next.state);
    });
  }, [endingState, whiteboardSessionId]);

  useEffect(() => {
    if (role !== "tutor") {
      setCaptureDeferActive("wwc", false);
      return;
    }
    const shouldDefer =
      ["recording", "paused", "stopping", "uploading"].includes(lifecycle.state) ||
      endingState === "finalizing" ||
      endingState === "ending" ||
      endingState === "error";
    setCaptureDeferActive("wwc", shouldDefer);
  }, [role, lifecycle.state, endingState]);

  useEffect(() => {
    return () => setCaptureDeferActive("wwc", false);
  }, []);

  // Tutor Start affordance — transitions the session from PENDING to ACTIVE.
  // Called from the WaitingRoomOverlay Start button with the chosen mode.
  const activateSessionLive = useCallback(async (mode: WtrSessionMode) => {
    if (isStarting) return;
    setIsStarting(true);
    setSessionStartError(null);
    console.info(
      `[slc] wbsid=${whiteboardSessionId} action=session_activate_clicked phase=pending->active`
    );
    console.info(
      `[wtr] wbsid=${whiteboardSessionId} role=${role} action=start_clicked mode=${mode.toLowerCase()}`
    );
    try {
      const started = await startWhiteboardSession(whiteboardSessionId, mode);
      if (!started.ok) {
        // A refused Start is RETURNED as data (a thrown server-action error is redacted by
        // Next in a production build). Stay in the waiting room and say why; the button
        // re-enables via the finally block. The daily AI cap is a message, not an entry reason.
        const message =
          "error" in started && started.error
            ? started.error
            : "reason" in started
              ? entryRefusalMessage(started.reason, studentName)
              : "Couldn't start the session. Please refresh and try again.";
        setSessionStartError(message);
        console.warn(
          `[wtr] wbsid=${whiteboardSessionId} role=${role} action=start_refused mode=${mode.toLowerCase()} reason=${"reason" in started ? started.reason : "ai_cap"}`
        );
        return;
      }
      setSessionStartError(null);
      // Adopt Start's refrozen answer in the same render that flips the phase, so nothing (recorder, mic, lane
      // recorder, checkpoint) ever arms on ACTIVE from the page-load capabilities.
      setAdoptedCapabilities(started.capabilities);
      setSessionMode(started.sessionMode);
      setSessionPhase("ACTIVE");
      console.info(
        `[cns] wbsid=${whiteboardSessionId} action=capabilities_adopted audio=${started.capabilities.audio.mode} wb=${started.capabilities.whiteboard.persist} mic=${started.capabilities.mic.acquire} mode=${started.sessionMode.toLowerCase()}`
      );
      console.info(
        `[wtr] wbsid=${whiteboardSessionId} role=${role} action=live_entered mode=${mode.toLowerCase()}`
      );
    } catch (err) {
      // Unexpected failure only (a refused Start is returned above). Mirror
      // StartWhiteboardSession.tsx — generic tutor copy + digest for log
      // correlation (ownership/notFound, redacted prod errors, etc.).
      const digest =
        err && typeof err === "object" && "digest" in err
          ? String((err as { digest?: unknown }).digest ?? "")
          : "";
      const friendlyBase =
        "Couldn't start the session. Please refresh and try again — if you recently switched or exited an impersonated account in another tab, reload this page first.";
      setSessionStartError(
        digest
          ? `${friendlyBase}\n\nError ID: ${digest}\n(copy this and send it back so we can find the failure in the server logs).`
          : friendlyBase
      );
      // Log the failure so a future hardware repro is debuggable.
      // The button re-enables via the finally block — no stuck state.
      console.error(
        `[wtr] wbsid=${whiteboardSessionId} role=${role} action=start_failed mode=${mode.toLowerCase()}`,
        err
      );
    } finally {
      setIsStarting(false);
    }
  }, [whiteboardSessionId, role, isStarting, studentName]);

  const handleCancelPendingSession = useCallback(async () => {
    if (isCancelling) return;
    setIsCancelling(true);
    setCancelError(null);
    console.log(
      `[nsi] wbsid=${whiteboardSessionId} action=cancel_pending`
    );
    const rosterUrl = `/admin/students/${studentId}`;
    const fallbackError = "Could not cancel the session. Please try again.";
    const result = await awaitSessionDataDelete(whiteboardSessionId, fallbackError, {
      thrownLine: `[nsi] wbsid=${whiteboardSessionId} action=cancel_pending_failed`,
    });
    if (!result.ok) {
      setCancelError(result.error);
      setIsCancelling(false);
      return;
    }
    // The delete has committed. A throw from key cleanup or navigation is not
    // a failed cancel — that copy would offer a retry of a session that is gone.
    try {
      // Parity with End: clear the local encryption key so a BFCache restore
      // of this workspace cannot re-copy the deleted session id.
      clearEncryptionKeyForSession(whiteboardSessionId);
    } catch (err: unknown) {
      console.error(
        `[nsi] wbsid=${whiteboardSessionId} action=cancel_pending_nav_failed`,
        err
      );
    }
    try {
      // replace (not assign) removes this deleted workspace from the history
      // stack — Back will skip it and go to the page before the workspace.
      window.location.replace(rosterUrl);
    } catch (err: unknown) {
      console.error(
        `[nsi] wbsid=${whiteboardSessionId} action=cancel_pending_nav_failed`,
        err
      );
      try {
        window.location.assign(rosterUrl);
      } catch (assignErr: unknown) {
        console.error(
          `[nsi] wbsid=${whiteboardSessionId} action=cancel_pending_nav_failed`,
          assignErr
        );
      }
    }
  }, [whiteboardSessionId, studentId, isCancelling]);

  const handleEndSession = useCallback(async () => {
    setShowEndConfirm(false);
    setEndingState("finalizing");
    setEndingError(null);
    setFinalizingSegmentCount(0);
    setFinalizingOutboxState("idle");
    // Broadcast session_ending relay signal immediately so the student sees
    // "Session has ended" without waiting for the join-timer poll (~3.5 s).
    // endedAt remains the durable truth; the poll is still the backup.
    const currentSync = syncClientRef.current;
    if (currentSync) {
      try {
        currentSync.broadcastSessionLifecycle({ type: "session_ending" });
      } catch {
        // Non-fatal — the join-timer poll will pick it up.
      }
    }
    try {
      // Step 1 — stop the recorder. Two things have to happen here
      // synchronously, BEFORE we start awaiting anything:
      //
      //  a) Flip the FSM so any re-render (and our own visible state)
      //     stops treating recording as active.
      //  b) Trigger MediaRecorder.stop() directly. We DO NOT rely on the
      //     audio bridge's "stop on userWantsRecording=false" useEffect
      //     because that effect runs after React's render-commit pass —
      //     which means by the time the bridge calls stopAndUpload, we
      //     would already have started awaiting drainOutboxOrTimeout
      //     below. That's the Phase 1b smoke regression we hit on
      //     master: drain returned ok against an empty outbox, then the
      //     bridge stopped the recorder, then onstop fired async, then
      //     the segment finally got enqueued after end-session had
      //     already finalized. Console evidence:
      //       drainOutboxOrTimeout ok
      //       enqueued ... segmentId=26bc... hasRemoteUrl=true
      //       finalized rowsDeleted=1
      //     i.e. the segment was uploaded, enqueued, then *deleted* by
      //     finalize because nothing was waiting on it. Calling
      //     stopAndUpload here registers the pending-upload Promise
      //     synchronously, so step 2 below has something to await.
      setUserWantsRecording(false);
      const audioApi = workspaceAudioRef.current;
      if (audioApi.state === "recording" || audioApi.state === "paused") {
        audioApi.stopAndUpload("final");
      }

      // Step 2 — wait for the recorder's upload + onRecorded chain.
      // Resolves once every MediaRecorder.onstop fired by this hook has
      // finished, including the `await onRecorded(...)` inside, which
      // is where `onWorkspaceAudioRecorded` does `outbox.enqueue(...)`.
      // By the time this returns, the trailing segment (and any
      // rollover segment still in flight) is in IndexedDB with
      // `hasRemoteUrl=true`. The audio recorder already uploaded the
      // Blob to Vercel Blob; the outbox just records that fact for
      // the atomic end-session payload.
      await audioApi.flushPendingUploads();

      // Step 3 — wait for the outbox to land every pending segment.
      // The plan calls for 15s; we surface the in-flight count so
      // the End button's copy keeps updating during the wait.
      // Only a drain TIMEOUT (rows still uploading at the deadline) aborts End,
      // with a retry message — the rows stay in IDB and re-clicking End retries
      // once the network heals. A permanent-fail row is NOT in flight, so it does
      // not abort End: the drain settles, End proceeds without that segment, and
      // outbox finalize drops the row (docs/BACKLOG.md, "un-uploaded at End").
      const drainResult = await drainOutboxOrTimeout(whiteboardSessionId);
      if (drainResult.timedOut) {
        const remaining = drainResult.remainingCount;
        setFinalizingSegmentCount(remaining);
        console.warn(
          `[WhiteboardWorkspaceClient] wbsid=${whiteboardSessionId} end-session aborted: outbox drain timed out remaining=${remaining} lastError=${drainResult.lastError ?? "<none>"}`
        );
        setEndingState("error");
        setEndingError(
          "Still saving audio — your work is safe. Try again once your connection is healthy."
        );
        return;
      }

      // Step 4 — read the (now-stable) uploaded outbox into the
      // atomic end-session payload. listUploadedSegments returns a
      // deterministic order so a retried end call produces the same
      // server-side orderIndex sequence.
      const segments = await assembleEndSessionSegments(whiteboardSessionId);

      // Step 5 — upload the final events.json. We do this AFTER the
      // outbox drain (rather than in parallel) so the End button's
      // "Saving last N" copy is honest about what we're waiting on,
      // and so a flaky events upload doesn't double-bill the tutor's
      // patience clock.
      setEndingState("ending");
      await recorder.flushServerPersist();
      // Whiteboard off (consent § 3): the board is not stored after the session, so the client uploads no events
      // log and no snapshot image. The server finalize does not depend on either (both are optional inputs).
      const boardPersists = sessionCapabilitiesRef.current.whiteboard.persist;
      if (!boardPersists) {
        console.info(
          `[slc] wbsid=${whiteboardSessionId} action=board_upload_skipped reason=whiteboard_off`
        );
      }
      let upload: Awaited<ReturnType<typeof uploadWhiteboardEvents>> | null = null;
      if (boardPersists) {
        upload = await uploadWhiteboardEvents({
          whiteboardSessionId,
          studentId,
          eventsJson: recorder.buildFinalEventsJson(),
        });
        if (!upload.ok) {
          throw new Error(upload.error);
        }
      }

      // Step 5b — best-effort snapshot PNG. Phase 1c (Pillar 4
      // follow-on, Task 5). Generation + upload are wrapped so a
      // snapshot failure NEVER blocks the atomic end-session — the
      // tutor's events + audio are already durable at this point and
      // the parent share's "open as image" link gracefully hides
      // when `snapshotBlobUrl` is null. See snapshot-png.ts header
      // for the reliability rationale.
      let snapshotBlobUrl: string | undefined;
      if (boardPersists) {
      try {
        const snap = await generateSessionSnapshotPng(
          excalidrawAPIRef.current,
          { whiteboardSessionId }
        );
        if (snap) {
          const snapUpload = await uploadWhiteboardSnapshot({
            whiteboardSessionId,
            studentId,
            png: snap.blob,
          });
          if (snapUpload.ok) {
            snapshotBlobUrl = snapUpload.blobUrl;
            console.log(
              `[WhiteboardWorkspaceClient] wbsid=${whiteboardSessionId} snapshot uploaded sizeBytes=${snap.sizeBytes}`
            );
          } else {
            console.warn(
              `[WhiteboardWorkspaceClient] wbsid=${whiteboardSessionId} snapshot upload failed, continuing without: ${snapUpload.error}`
            );
          }
        } else {
          console.log(
            `[WhiteboardWorkspaceClient] wbsid=${whiteboardSessionId} snapshot generation skipped (see snapshot-png log)`
          );
        }
      } catch (snapErr) {
        console.warn(
          `[WhiteboardWorkspaceClient] wbsid=${whiteboardSessionId} snapshot pipeline threw, continuing without:`,
          (snapErr as Error)?.message ?? snapErr
        );
      }
      }

      // Step 6 — WS-C server finalize: assemble from backend + delegate to
      // endWhiteboardSession (consent/erasure/token revoke inherited).
      const finalizeResult = await finalizeWhiteboardSessionFromBackend(
        whiteboardSessionId,
        {
          finalEventsBlobUrl: upload?.ok ? upload.blobUrl : undefined,
          snapshotBlobUrl,
          extraSegments: segments,
        }
      );
      if (!finalizeResult.ok) {
        throw new Error(finalizeResult.error);
      }

      // Step 7 — drop the persisted outbox rows. Server has them; we
      // don't want the next mount of this workspace to find them
      // again and ask "are these new?".
      try {
        await finalizeOutboxAfterEnd(whiteboardSessionId);
      } catch (finalizeErr) {
        // Non-fatal: the rows will sit in IDB until the next
        // finalize sweep. Surface as a warning so a pilot session
        // with a transient IDB error doesn't escape unlogged.
        console.warn(
          `[WhiteboardWorkspaceClient] wbsid=${whiteboardSessionId} finalizeOutboxAfterEnd:`,
          (finalizeErr as Error)?.message ?? finalizeErr
        );
      }

      // Slice 3 — post-end notes pipeline is triggered server-side by C1
      // (`finalizeWhiteboardSessionFromBackend`). Surface only if C1 reported
      // a notes failure via logs; client no longer duplicates the fire.

      // Revoke is idempotent with the transaction above; don't block navigation.
      await revokeJoinTokensForSession(whiteboardSessionId).catch(() => undefined);

      // Drop the persisted encryption key for this session — once a
      // session is ended, a future re-open of its URL should land on
      // the read-only review surface, not a "ready to reconnect"
      // workspace state. Leaving the key in localStorage would let a
      // stale browser tab silently rejoin a dead session. Failure to
      // clear is non-fatal (it's just a cleanup step; the
      // session.endedAt server-side gate is the real guard).
      clearEncryptionKeyForSession(whiteboardSessionId);

      // A3 in-shell review (Phase A): flip the shell to review mode rather
      // than navigating away. The shell's onSessionEnded sets mode="review",
      // which unmounts this client subtree — firing all existing cleanup
      // effects (sync disconnect, useLiveAV mesh/signaling dispose,
      // active-ping interval clear). markPersisted + clearSessionSceneDraft
      // below still run because onSessionEnded() is a synchronous React
      // state-update dispatch; React schedules the unmount for the next
      // render, so this async function continues before the subtree tears down.
      //
      // Fallback: if onSessionEnded is not provided (e.g. a future caller
      // that doesn't use WhiteboardSessionShell), use the legacy router
      // navigation so behaviour is unchanged for those paths.
      if (onSessionEnded) {
        onSessionEnded();
      } else {
        const reviewHref = `/admin/students/${studentId}/whiteboard/${whiteboardSessionId}/workspace`;
        router.replace(reviewHref);
        router.refresh();
      }

      try {
        await recorder.markPersisted();
      } catch (persistErr) {
        console.warn(
          `[WhiteboardWorkspaceClient] wbsid=${whiteboardSessionId} markPersisted after end:`,
          (persistErr as Error)?.message ?? persistErr
        );
      }
      try {
        clearSessionSceneDraft(whiteboardSessionId);
      } catch (draftErr) {
        console.warn(
          `[WhiteboardWorkspaceClient] wbsid=${whiteboardSessionId} clearSceneDraft after end:`,
          (draftErr as Error)?.message ?? draftErr
        );
      }
    } catch (err) {
      setEndingState("error");
      const msg = (err as Error)?.message ?? "Could not end the session.";
      console.error(
        `[WhiteboardWorkspaceClient] wbsid=${whiteboardSessionId} end-session failed:`,
        msg
      );
      setEndingError(
        "Still saving audio — your work is safe. Try \"End session\" again in a moment."
      );
      // Don't auto-retry — the tutor decides whether to retry End or
      // keep the session open and try again.
    }
  }, [onSessionEnded, recorder, router, studentId, whiteboardSessionId]);

  // ---------------------------------------------------------------
  // SSG-2 anti-orphan: auto-end-once when intent=endreview.
  //
  // When the tutor clicks "End and review" from the student-detail roster,
  // the workspace URL carries ?intent=endreview. The WorkspaceResumeGate
  // auto-consents so this component mounts. We then fire handleEndSession
  // exactly ONCE — the ref guard prevents double-fire on strict-mode
  // double-mount and on any subsequent re-renders.
  //
  // This is intentionally NOT in handleEndSession's deps because we want
  // it to fire at mount using the then-current handleEndSession. The
  // handleEndSessionRef keeps the closure fresh.
  // ---------------------------------------------------------------
  const autoEndFiredRef = useRef(false);
  const handleEndSessionRef = useRef(handleEndSession);
  handleEndSessionRef.current = handleEndSession;

  useEffect(() => {
    if (role !== "tutor" || !orgForceEnd) return;
    if (orgForceEndFiredRef.current) return;
    if (now < orgForceEnd.atMs) return;
    orgForceEndFiredRef.current = true;
    void handleEndSessionRef.current();
  }, [role, orgForceEnd, now]);

  useEffect(() => {
    if (!LEGACY_INTENT_ENDREVIEW_AUTO_END) return;
    if (initialIntent !== "endreview" || role !== "tutor") return;
    if (autoEndFiredRef.current) return;
    autoEndFiredRef.current = true;
    console.log(
      `[wjg] wbsid=${whiteboardSessionId} action=auto_end_fired intent=endreview`
    );
    void handleEndSessionRef.current();
    // initialIntent and role are stable (from props, never changed after mount).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initialIntent, role]);

  // ---------------------------------------------------------------
  // After refresh: (1) auto-paint after stale-room "Resume session" when
  // the hook applied an IndexedDB snapshot to memory, (2) else restore
  // per-tab sessionStorage (strokes while "waiting for student"). Waits
  // for `checkpointMountResolved` so (1) wins over a stale session draft.
  // ---------------------------------------------------------------

  const hydrateTutorImageAssetsForElements = useCallback(
    async (
      api: ExcalidrawApiLike,
      elements: ReadonlyArray<ExcalidrawLikeElement>
    ) => {
      const hydrateRes = await hydrateRemoteImageFilesForScene(
        api,
        elements,
        loadedRemoteFileIdsForTutorRef.current,
        {
          logContext: "tutor",
          giveUpFileIds: giveUpTutorFileIdsRef.current,
          warnDedupe: warnDedupeTutorRef.current,
          resolveReadUrl: (u) =>
            resolveWhiteboardAssetReadUrl(u, {
              kind: "tutor",
              whiteboardSessionId,
            }),
        }
      );
      if (hydrateRes.fetchFailed.length > 0) {
        setPeerImageMaterialNotice("load");
      } else if (hydrateRes.missingAssetUrlFileIds.length > 0) {
        setPeerImageMaterialNotice((prev) =>
          prev === "load" ? "load" : "missing"
        );
      }
    },
    [whiteboardSessionId]
  );

  const applyBoardDocumentV1ToExcalidraw = useCallback(
    async (doc: WhiteboardBoardDocumentV1) => {
      const api = excalidrawAPIRef.current;
      if (!api) return;
      const { restoreElements } = await import("@excalidraw/excalidraw");
      const list = doc.pageList.map((p) =>
        enrichPageStripRow({
          id: p.id,
          title: p.title,
          ...(p.section ? { section: p.section } : {}),
          ...(p.viewState ? { viewState: { ...p.viewState } } : {}),
        })
      );
      pageListRef.current = list;
      setPageList(list);
      const secs =
        doc.sections && typeof doc.sections === "object"
          ? { ...doc.sections }
          : {};
      sectionsRegistryRef.current = secs;
      setSectionsRegistry(secs);
      activePageIdRef.current = doc.activePageId;
      setActivePageId(doc.activePageId);

      // Replace per-tab buckets wholesale. Merging into pageDataRef leaves
      // orphan keys when a second hydrate (browser draft → IndexedDB "Load
      // draft") narrows or changes ids — that matched strokes from one tab
      // appearing under another tab's viewport.
      const nextBucket: Record<string, ReadonlyArray<ExcalidrawLikeElement>> =
        Object.create(null);
      for (const row of doc.pageList) {
        const raw = doc.pages[row.id];
        nextBucket[row.id] =
          raw !== undefined
            ? ((raw as ReadonlyArray<unknown>).map(
                (e) => ({ ...(e as object) })
              ) as ExcalidrawLikeElement[])
            : [];
      }
      pageDataRef.current = nextBucket;

      const activeEls = nextBucket[doc.activePageId] ?? [];
      // Board-document elements are already Excalidraw-shaped (the
      // sender adapted from WBElement before broadcasting). Pass them
      // through the engine's restore + sanitize pipeline so the
      // workspace inherits the same theme/zoom/scroll invariants and
      // restoreElements-failure fallback as the replay player.
      const rough = (activeEls as ExcalidrawLikeElement[]).map((e) => ({
        ...e,
      }));
      let toPaint: ReadonlyArray<unknown> = restoreAndSanitizeForPaint(
        rough,
        restoreElements
      );
      await hydrateTutorImageAssetsForElements(
        api,
        toPaint as ReadonlyArray<ExcalidrawLikeElement>
      );
      const vs0 = doc.pageList.find((p) => p.id === doc.activePageId)?.viewState;
      const aDual = api as ExcalidrawApiLike & {
        updateScene: (s: {
          appState?: unknown;
          elements?: unknown;
        }) => void;
      };

      applyingRemoteToCanvasRef.current = true;
      try {
        if (vs0) {
          isApplyingViewportProgrammaticRef.current = true;
          try {
            aDual.updateScene({
              elements: toPaint,
              appState: {
                scrollX: vs0.panX,
                scrollY: vs0.panY,
                zoom: { value: vs0.zoom },
              },
            });
            console.info(
              `[pvs] pvs=${doc.activePageId} action=restore source=reload-restore panX=${vs0.panX} panY=${vs0.panY} zoom=${vs0.zoom}`
            );
          } finally {
            queueMicrotask(() => {
              isApplyingViewportProgrammaticRef.current = false;
            });
          }
        } else {
          api.updateScene({ elements: toPaint });
          console.info(
            `[pvs] pvs=${doc.activePageId} action=restore source=reload-restore viewState=absent`
          );
        }
      } finally {
        applyingRemoteToCanvasRef.current = false;
      }
      if (sync && syncUrl) {
        flushDocumentBroadcastNow();
      }
    },
    [
      flushDocumentBroadcastNow,
      hydrateTutorImageAssetsForElements,
      sync,
      syncUrl,
    ]
  );

  const paintRecoveredSceneIntoExcalidraw = useCallback(
    async (result: ResumeResult) => {
      const api = excalidrawAPIRef.current;
      if (!api) return;
      if (result.boardDocument?.v === 1) {
        await applyBoardDocumentV1ToExcalidraw(result.boardDocument);
        clearSessionSceneDraft(whiteboardSessionId);
        return;
      }
      const { restoreElements } = await import("@excalidraw/excalidraw");
      // Resume path: canonical WBElements → Excalidraw-shaped roughs
      // (`adaptWBElementsToExcalidraw`) → engine restore + sanitize. Same
      // pipeline the replay player runs on every paint, so resume can
      // never silently drift on Excalidraw-required-defaults handling.
      const { rough } = adaptWBElementsToExcalidraw(result.elements);
      let toPaint: ReadonlyArray<unknown> = restoreAndSanitizeForPaint(
        rough,
        restoreElements
      );
      if (toPaint.length === 0) {
        const recovery = loadTutorSessionRecoveryDraft(whiteboardSessionId);
        if (recovery) {
          await applyBoardDocumentV1ToExcalidraw(recovery);
          clearSessionSceneDraft(whiteboardSessionId);
          return;
        }
      }
      // IndexedDB / event log carry `customData.assetUrl` for PDF + uploads,
      // but Excalidraw has no BinaryFiles after a full navigation — same as
      // multi–board-page eviction; fetch from Blob before we paint.
      await hydrateTutorImageAssetsForElements(
        api,
        toPaint as ReadonlyArray<ExcalidrawLikeElement>
      );
      applyingRemoteToCanvasRef.current = true;
      try {
        api.updateScene({ elements: toPaint });
      } finally {
        applyingRemoteToCanvasRef.current = false;
      }
      clearSessionSceneDraft(whiteboardSessionId);
    },
    [
      applyBoardDocumentV1ToExcalidraw,
      hydrateTutorImageAssetsForElements,
      whiteboardSessionId,
    ]
  );

  useEffect(() => {
    if (!excalidrawAPI) return;
    if (!recorder.checkpointMountResolved) return;
    if (hasHydratedSessionDraftRef.current) return;

    if (recorder.postGateAutoCanvas) {
      hasHydratedSessionDraftRef.current = true;
      const payload = recorder.postGateAutoCanvas;
      void (async () => {
        try {
          await paintRecoveredSceneIntoExcalidraw(payload);
        } finally {
          recorder.acknowledgePostGateAutoCanvas();
        }
      })();
      return;
    }

    const recovery = loadTutorSessionRecoveryDraft(whiteboardSessionId);
    if (!recovery) {
      hasHydratedSessionDraftRef.current = true;
      return;
    }
    void (async () => {
      try {
        await applyBoardDocumentV1ToExcalidraw(recovery);
      } finally {
        hasHydratedSessionDraftRef.current = true;
      }
    })();
  }, [
    applyBoardDocumentV1ToExcalidraw,
    excalidrawAPI,
    paintRecoveredSceneIntoExcalidraw,
    recorder.acknowledgePostGateAutoCanvas,
    recorder.checkpointMountResolved,
    recorder.postGateAutoCanvas,
    whiteboardSessionId,
  ]);

  // ---------------------------------------------------------------
  // IndexedDB checkpoint "Resume" — the hook recovers the log, but the
  // live canvas only updates if we push elements into Excalidraw here.
  // ---------------------------------------------------------------

  const handleAcceptCheckpointResume = useCallback(async () => {
    const result = await recorder.acceptResume();
    if (!result) return;
    await paintRecoveredSceneIntoExcalidraw(result);
  }, [recorder, paintRecoveredSceneIntoExcalidraw]);

  // ---------------------------------------------------------------
  // Excalidraw onPointerUpdate wiring — laser sync (B9 pilot fix)
  // ---------------------------------------------------------------

  // Throttle pointer broadcasts to ~16ms max cadence (≈60fps ceiling).
  // This is entirely separate from the 50ms document throttle; the laser
  // path NEVER enters handleExcalidrawChange / scheduleDocumentBroadcast.
  const pointerThrottleRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastPointerEmitRef = useRef<number>(0);

  const handlePointerUpdate = useCallback(
    (payload: {
      pointer: { x: number; y: number; tool: "pointer" | "laser" };
      button: "down" | "up";
    }) => {
      // Role-discriminated: tutor uses tutor sync client + page ref; student uses student client.
      const effectiveSync = role === "student" ? studentSyncClient : sync;
      if (!effectiveSync) return;
      if (role === "tutor" && !syncUrl) return;
      const isLaserTool = activeToolTypeRef.current === "laser";
      if (isLaserTool && payload.pointer.tool !== "laser") return;
      if (
        !isLaserTool &&
        typeof effectiveSync.broadcastCursor !== "function"
      ) {
        return;
      }

      const now = Date.now();
      const elapsed = now - lastPointerEmitRef.current;
      const MIN_INTERVAL_MS = 16;

      const emit = () => {
        lastPointerEmitRef.current = Date.now();
        const pageId =
          role === "student"
            ? studentActivePageIdRef.current
            : activePageIdRef.current;
        const color = laserColorForRole(role);
        if (isLaserTool) {
          effectiveSync.broadcastPointer({
            pageId,
            x: payload.pointer.x,
            y: payload.pointer.y,
            tool: "laser",
            button: payload.button,
            color,
          });
        } else {
          effectiveSync.broadcastCursor({
            pageId,
            x: payload.pointer.x,
            y: payload.pointer.y,
            button: payload.button,
            color,
          });
        }
      };

      if (elapsed >= MIN_INTERVAL_MS) {
        if (pointerThrottleRef.current !== null) {
          clearTimeout(pointerThrottleRef.current);
          pointerThrottleRef.current = null;
        }
        emit();
      } else {
        if (pointerThrottleRef.current === null) {
          pointerThrottleRef.current = setTimeout(() => {
            pointerThrottleRef.current = null;
            emit();
          }, MIN_INTERVAL_MS - elapsed);
        }
      }
    },
    [role, sync, syncUrl, studentSyncClient, studentActivePageIdRef]
  );

  // ---------------------------------------------------------------
  // Excalidraw onChange wiring
  // ---------------------------------------------------------------

  // PR-01 Option E: pointer-up flush — ensures last stroke segment is never dropped
  // when the throttled frame and document broadcast are deferred. Guards respected.
  // Also tracks pointer-down/up so applyRemoteToCanvas can defer canvas writes
  // while an eraser gesture is in progress (prevents mid-gesture scene clobber).
  useEffect(() => {
    const handlePointerDown = () => {
      isCanvasPointerDownRef.current = true;
    };
    const handlePointerUp = () => {
      isCanvasPointerDownRef.current = false;
      if (applyingRemoteToCanvasRef.current) return;
      if (pageSwitchProgrammaticRef.current > 0) return;
      flushThrottledFrameNow();
      if (sync && syncUrl) {
        flushDocumentBroadcastNow();
      }
    };
    window.addEventListener("pointerdown", handlePointerDown);
    window.addEventListener("pointerup", handlePointerUp);
    window.addEventListener("pointercancel", handlePointerUp);
    return () => {
      window.removeEventListener("pointerdown", handlePointerDown);
      window.removeEventListener("pointerup", handlePointerUp);
      window.removeEventListener("pointercancel", handlePointerUp);
    };
  }, [flushThrottledFrameNow, flushDocumentBroadcastNow, sync, syncUrl]);

  const handleExcalidrawChange = useCallback(
    (
      elements: ReadonlyArray<unknown>,
      _appState?: unknown,
      files?: Readonly<Record<string, BinaryFileFromExcalidraw>>
    ) => {
      if (_appState != null && typeof _appState === "object") {
        const multi = (_appState as { multiElement?: unknown }).multiElement;
        setMultipointActive(multi != null);
      }
      // ---- Student path (role="student"): student canvas sync ----
      if (role === "student") {
        // While an apply is in flight the hook marks the change and commits
        // it after the apply.
        studentOnCanvasChange(elements, _appState, files);
        if (studentApplyingRemoteRef.current) return;
        markLoadingCleared("remote_scene");
        const api = excalidrawAPIRef.current;
        if (api) {
          const onChangePageId = studentActivePageIdRef.current;
          void (async () => {
            try {
              const getFiles = (): Record<string, BinaryFileFromExcalidraw> => {
                const raw = api.getFiles?.();
                return raw && typeof raw === "object"
                  ? (raw as Record<string, BinaryFileFromExcalidraw>)
                  : {};
              };
              const patched = await ensureNativeImageAssetUrlsForSync({
                elements,
                files: files as Record<string, BinaryFileFromExcalidraw> | undefined,
                getFiles,
                whiteboardSessionId,
                studentId,
                joinToken: pathJoinToken,
                fileIdToAssetUrl: studentNativeImageFileIdToAssetUrlRef.current,
                inFlight: studentNativeImageUploadInFlightRef.current,
              });
              if (patched) {
                const live = excalidrawAPIRef.current;
                if (live) {
                  syncActivePageElements(patched as ReadonlyArray<ExcalidrawLikeElement>);
                  // captureUpdate: "NEVER" — asset-URL back-fill is a
                  // background patch, not a user action; must not pollute
                  // the student's undo/redo stack.
                  (live as typeof live & {
                    updateScene: (s: { elements: ReadonlyArray<unknown>; captureUpdate?: string }) => void;
                  }).updateScene({ elements: patched, captureUpdate: "NEVER" });
                  studentSyncClient?.broadcastScene(
                    patched as ReadonlyArray<ExcalidrawLikeElement>,
                    getStudentPageBroadcastExtras()
                  );
                }
              }
            } catch {
              //
            }
          })();
        }
        return;
      }
      // ---- Tutor path (role="tutor"): unchanged engine logic ----
      if (applyingRemoteToCanvasRef.current) return;
      if (pageSwitchProgrammaticRef.current > 0) return;
      const els = elements as ReadonlyArray<ExcalidrawLikeElement>;
      const pageId = activePageIdRef.current;
      // BUG-3 / WS-X content-identity guard — reject stale foreign onChanges
      // that carry elements from the page we just LEFT (debounced onChange
      // firing after pageSwitchProgrammaticRef drops to 0).
      const fingerprint = pageSceneSetFingerprintRef.current.get(pageId);
      if (fingerprint && fingerprint.size > 0) {
        const incomingIds = new Set(
          (els as ReadonlyArray<{ id?: string }>)
            .map((e) => e.id ?? "")
            .filter(Boolean)
        );
        const allAnchorsPresent = Array.from(fingerprint).every((anchorId) =>
          incomingIds.has(anchorId)
        );
        if (!allAnchorsPresent) {
          const anchorIds = Array.from(fingerprint);
          console.info(
            `[wba] wbsid=${whiteboardSessionId} action=stale_foreign_scene_rejected pageId=${pageId} anchors=${anchorIds.join(",")}`
          );
          return;
        }
        // First confirmed legitimate onChange — clear the fingerprint so
        // subsequent edits (including deletes of anchor elements) are
        // never gated.
        pageSceneSetFingerprintRef.current.delete(pageId);
      }
      // BUG-3 / E4 / E5 page-foreign guard: secondary guard for switches onto
      // any board (blank or PDF). Rejects stale debounced onChange carrying the
      // leaving board's elements. The guard is PERMANENT for the board's
      // lifetime — it is only replaced by `armPageForeignGuard` on the next
      // page switch. We previously cleared it on the "first new user element"
      // (`hasNewUserElement`) but that opened a window: Excalidraw can fire an
      // onChange with a new element ID during image loading / file hydration
      // (status "saved"→"loaded" callbacks or internal normalization) before
      // the debounced stale Board-N onChange fires. That new element cleared
      // the guard prematurely, letting the stale onChange bleed through.
      // Non-forbidden elements always pass the guard regardless (the guard only
      // blocks `forbiddenIds`), so removing the clearing is safe — normal user
      // edits on the new board are never affected.
      const foreignGuard = pageForeignGuardRef.current.get(pageId);
      if (foreignGuard && foreignGuard.forbiddenIds.size > 0) {
        if (els.length === 0) {
          // Empty onChange — Excalidraw reporting the scene we programmatically
          // set. Keep the guard active; the stale leaving-board onChange may
          // fire later. For PDF/non-blank targets, do not clobber settled
          // pageDataRef with [].
          if (foreignGuard.settledIds.size > 0) {
            return;
          }
          // Blank board: fall through so pageDataRef is updated to [] (correct).
        } else {
          const hasForeignElement = (
            els as ReadonlyArray<{ id?: string }>
          ).some((e) => e.id && foreignGuard.forbiddenIds.has(e.id));
          if (hasForeignElement) {
            console.info(
              `[wba] wbsid=${whiteboardSessionId} action=stale_foreign_scene_rejected pageId=${pageId} guard=page_foreign`
            );
            return;
          }
          // Non-forbidden elements pass through (user's new strokes, image
          // updates, etc.). The guard stays active until the next page switch
          // calls armPageForeignGuard with fresh forbiddenIds.
        }
      }
      // PR-01 Option A: store raw elements ref — no per-move clone.
      // preserveImageAssetUrlsOnSceneWrite now runs only at wire/checkpoint build time.
      pageDataRef.current[pageId] = els as ExcalidrawLikeElement[];
      // Update image URL cache (lightweight: only scans image-type elements).
      // This preserves assetUrl across the deferred window (invariant P5).
      for (const el of els) {
        const e = el as ExcalidrawLikeElement;
        if (
          e.type === "image" &&
          typeof e.customData?.assetUrl === "string" &&
          e.customData.assetUrl.length >= 8
        ) {
          (imageUrlCacheRef.current[pageId] ??= {})[e.id] = {
            assetUrl: e.customData.assetUrl,
            ...(typeof e.customData?.altText === "string"
              ? { altText: e.customData.altText }
              : {}),
          };
        }
      }
      onLocalElementSnapshot(elements);
      // Smoke-4 (May 17, 2026): real local activity counts as
      // proof-of-session for the audio-flow gate (see
      // `sessionGateReleased`). We hit this branch only AFTER the
      // `applyingRemoteToCanvasRef` and `pageSwitchProgrammaticRef`
      // early-returns, so programmatic scene swaps don't fire it
      // (which is correct — a page switch isn't user activity).
      markWbActivity();
      if (sceneDraftTimerRef.current !== null) {
        clearTimeout(sceneDraftTimerRef.current);
        sceneDraftTimerRef.current = null;
      }
      sceneDraftTimerRef.current = setTimeout(() => {
        const doc = buildBoardDocumentForCheckpoint();
        if (doc) {
          saveSessionBoardDocument(whiteboardSessionId, doc);
        }
        sceneDraftTimerRef.current = null;
      }, 800);
      // Cast through ExcalidrawLikeElement — the adapter only reads the
      // structural fields we declared. We keep the parameter typed as
      // unknown[] so a future Excalidraw upgrade with a stricter type
      // doesn't break the call site.
      recorderOnCanvasChange(elements as ReadonlyArray<ExcalidrawLikeElement>);
      if (sync && syncUrl) {
        scheduleDocumentBroadcast();
      }
      if (!isApplyingViewportProgrammaticRef.current) {
        scheduleViewportPersist();
      }

      // Excalidraw's own image tool / library / drop: elements carry
      // fileId but no customData.assetUrl. Upload from local BinaryFiles
      // so the student can hydrate (our Insert PDF/image path already
      // sets assetUrl at insert time).
      const api = excalidrawAPIRef.current;
      if (api) {
        // smoke-1 #6: capture the page the onChange fired on. If the
        // tutor switches pages while this async upload is in flight,
        // we must NOT write the (page A) patched elements into
        // (page B)'s pageDataRef — that's how Page 1 â†” Page 9 leaked.
        const onChangePageId = activePageIdRef.current;
        // boardGenerationRef guards the A→B→A same-pageId collision:
        // two page switches back to the same id would pass the
        // activePageIdRef check but carry a stale generation number.
        const onChangeGeneration = boardGenerationRef.current;
        void (async () => {
          try {
            const getFiles = (): Record<string, BinaryFileFromExcalidraw> => {
              const raw = api.getFiles?.();
              return raw && typeof raw === "object"
                ? (raw as Record<string, BinaryFileFromExcalidraw>)
                : {};
            };
            const patched = await ensureNativeImageAssetUrlsForSync({
              elements,
              files: files as Record<string, BinaryFileFromExcalidraw> | undefined,
              getFiles,
              whiteboardSessionId,
              studentId,
              fileIdToAssetUrl: tutorNativeImageFileIdToAssetUrlRef.current,
              inFlight: tutorNativeImageUploadInFlightRef.current,
            });
            if (patched && excalidrawAPIRef.current) {
              // smoke-1 #6 guard: tutor may have switched pages while
              // ensureNativeImageAssetUrlsForSync was awaiting the upload.
              // If so, the patched elements belong to the page the
              // onChange originated on, not the current one. Stamp into
              // pageDataRef[onChangePageId] unconditionally, but only
              // hot-swap the live scene if we're still ON that page.
              pageDataRef.current[onChangePageId] =
                patched as ReadonlyArray<ExcalidrawLikeElement>;
              if (
                activePageIdRef.current === onChangePageId &&
                boardGenerationRef.current === onChangeGeneration
              ) {
                excalidrawAPIRef.current.updateScene({ elements: patched });
                recorderOnCanvasChange(
                  patched as ReadonlyArray<ExcalidrawLikeElement>
                );
                flushThrottledFrameNow();
              }
              if (sync && syncUrl) {
                flushDocumentBroadcastNow();
              }
            }
          } catch (err) {
            console.warn(
              "[WhiteboardWorkspaceClient] native image asset URL back-fill failed:",
              (err as Error)?.message ?? String(err)
            );
          }
        })();
      }
    },
    [
      buildBoardDocumentForCheckpoint,
      flushDocumentBroadcastNow,
      flushThrottledFrameNow,
      markLoadingCleared,
      markWbActivity,
      onLocalElementSnapshot,
      pathJoinToken,
      recorderOnCanvasChange,
      role,
      scheduleDocumentBroadcast,
      scheduleViewportPersist,
      studentActivePageIdRef,
      studentApplyingRemoteRef,
      studentOnCanvasChange,
      studentSyncClient,
      syncActivePageElements,
      getStudentPageBroadcastExtras,
      studentId,
      sync,
      syncUrl,
      whiteboardSessionId,
    ]
  );

  // E3 test seam: keep e2eHandleChangeInvokerRef current so
  // window.__WBX_INJECT_HANDLE_CHANGE__ always calls the latest
  // handleExcalidrawChange closure (simulates stale debounced onChange).
  // MUST appear AFTER handleExcalidrawChange to avoid TDZ.
  useEffect(() => {
    if (process.env.NEXT_PUBLIC_WB_E2E_SCENE_HOOK !== "1" || role !== "tutor") return;
    e2eHandleChangeInvokerRef.current = (els) =>
      handleExcalidrawChange(els as ReadonlyArray<unknown>);
  }, [handleExcalidrawChange, role]);

  const handleGraphPersisted = useCallback(() => {
    const api = excalidrawAPIRef.current;
    if (!api) return;
    if (role === "student") {
      studentOnCanvasChange(api.getSceneElements());
    } else if (sync && syncUrl) {
      scheduleDocumentBroadcast();
    }
  }, [role, scheduleDocumentBroadcast, studentOnCanvasChange, sync, syncUrl]);

  const renderGraphEmbeddable = useCallback((element: unknown) => {
    const el = element as {
      link?: string;
      customData?: { wbType?: string };
    };
    if (el.link === GRAPH_EMBED_LINK || el.customData?.wbType === "graph") {
      return (
        // Wave5 #4 — bidirectional graph sync for tutor and student.
        // excalidrawAPI state (not ref) so GraphEmbeddable mounts with a live API
        // and persistGraphElementState can write graphStateJson back to the scene.
        <GraphEmbeddable
          element={element as { id?: string; width?: number; height?: number; customData?: Record<string, unknown> }}
          excalidrawAPI={excalidrawAPI}
          excalidrawAPIRef={excalidrawAPIRef}
          readOnly={false}
          syncFromBoard
          onAfterPersist={handleGraphPersisted}
          fitPeerViewRef={role === "tutor" ? fitPeerViewRef : undefined}
          fitPageIdRef={role === "tutor" ? activePageIdRef : undefined}
        />
      );
    }
    return undefined;
  }, [excalidrawAPI, handleGraphPersisted, role, fitPeerViewRef, activePageIdRef]);

  const handleExcalidrawLinkOpen = useCallback(
    (
      element: { link?: string | null; customData?: { wbType?: string } },
      event: { preventDefault: () => void }
    ) => {
      if (
        element.link === GRAPH_EMBED_LINK ||
        element.customData?.wbType === "graph"
      ) {
        event.preventDefault();
      }
    },
    []
  );

  // â”€â”€â”€ Chrome: selectTool + updateStrokeStyle callbacks â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

  type WbChromeApiExt = ExcalidrawApiLike & {
    setActiveTool?: (tool: { type: string; locked?: boolean }) => void;
    updateScene?: (data: { elements?: ReadonlyArray<unknown>; appState?: Record<string, unknown> }) => void;
  };

  const selectTool = useCallback((type: string) => {
    const api = excalidrawAPIRef.current as WbChromeApiExt | null;
    if (!api) return;
    api.setActiveTool?.({ type, locked: type !== "selection" });
    activeToolTypeRef.current = type;
    setActiveToolType(type);
    if (WB_SHAPE_TOOLS.some((s) => s.type === type)) {
      setSelectedShapeTool(type as WbShapeToolType);
    }
    setOpenMenu(null);
  }, []);

  const updateStrokeStyle = useCallback((
    updates: { color?: string; width?: number; opacity?: number; roughness?: number }
  ) => {
    const api = excalidrawAPIRef.current as WbChromeApiExt | null;
    if (!api) return;
    const appState: Record<string, unknown> = {};
    if (updates.color !== undefined) {
      appState.currentItemStrokeColor = updates.color;
      strokeColorRef.current = updates.color;
      setStrokeColor(updates.color);
    }
    if (updates.width !== undefined) {
      appState.currentItemStrokeWidth = updates.width;
      strokeWidthRef.current = updates.width;
      setStrokeWidth(updates.width);
    }
    if (updates.opacity !== undefined) {
      appState.currentItemOpacity = updates.opacity;
      opacityRef.current = updates.opacity;
      setOpacity(updates.opacity);
    }
    if (updates.roughness !== undefined) {
      appState.currentItemRoughness = updates.roughness;
      setRoughness(updates.roughness);
    }
    api.updateScene?.({
      appState,
      captureUpdate: "IMMEDIATELY",
    } as Parameters<NonNullable<typeof api.updateScene>>[0]);
  }, []);

  const updateRoundness = useCallback((value: "sharp" | "round") => {
    const api = excalidrawAPIRef.current as WbChromeApiExt | null;
    if (!api) return;
    api.updateScene?.({ appState: { currentItemRoundness: value } });
    setRoundness(value);
  }, []);

  const toggleGrid = useCallback((enabled: boolean) => {
    setGridEnabled(enabled);
    const api = excalidrawAPIRef.current as WbChromeApiExt | null;
    api?.updateScene?.({ appState: { gridModeEnabled: enabled } });
  }, []);

  const handleAcquireMic = useCallback(async () => {
    if (!workspaceAudio.localMicStream && !liveAvRef.current.localAudioStream) {
      await liveAvRef.current.requestMic();
    }
  }, [workspaceAudio.localMicStream]);

  // WS-I fix: synchronously write recording-mute intent before any async
  // boundary so the mount-effect acquireMic graph-build reads the correct
  // tutorRecordingMutedRef value. The ref update + graph call in
  // setTutorRecordingMute happen in the same JS turn as the live-AV toggle.
  const handleToggleMicWithRecordingMute = useCallback(() => {
    const nextMuted = !liveAvRef.current.isMicMuted;
    workspaceAudio.setTutorRecordingMute(nextMuted);
    liveAvRef.current.toggleMic();
  }, [workspaceAudio.setTutorRecordingMute]);

  const handleTopBarCam = useCallback(async () => {
    if (!liveAvRef.current.localVideoStream) {
      // Camera already starting: this tap cancels (or re-arms) the pending start.
      if (liveAvRef.current.isCamStarting) {
        liveAvRef.current.toggleCam();
        return;
      }
      // requestCam() already sets isCamMuted=false on success.
      // Do NOT call toggleCam() after — that would immediately re-mute.
      await liveAvRef.current.requestCam();
      return;
    }
    liveAvRef.current.toggleCam();
  }, []);

  const handleTopBarMic = useCallback(async () => {
    if (!liveAvRef.current.localAudioStream) {
      await liveAvRef.current.requestMic();
      return;
    }
    liveAvRef.current.toggleMic();
  }, []);

  const roughnessLabel =
    roughness === 0 ? "Architect" : roughness === 1 ? "Artist" : "Cartoon";
  const roundnessLabel = roundness === "sharp" ? "Sharp" : "Round";

  // WS-R: mirror Excalidraw hasStrokeStyle / canChangeRoundness — hide dead knobs.
  const showRoughnessChrome =
    activeToolType === "rectangle" ||
    activeToolType === "ellipse" ||
    activeToolType === "diamond" ||
    activeToolType === "arrow" ||
    activeToolType === "line";
  const showRoundnessChrome =
    activeToolType === "rectangle" ||
    activeToolType === "ellipse" ||
    activeToolType === "diamond";

  const showPropsChrome =
    activeToolType !== "selection" &&
    activeToolType !== "hand" &&
    activeToolType !== "laser";

  // ---------------------------------------------------------------
  // Render helpers — chrome
  // ---------------------------------------------------------------

  const renderSidebarPropsCompact = () => (
    <div
      className={`mynk-wb-props-sidebar mynk-wb-props-compact${propsCompactOpen ? " mynk-wb-props-compact--open" : ""}`}
      data-testid="wb-props-popover"
      onPointerDown={(e) => e.stopPropagation()}
      onClickCapture={(e) => {
        // Capture the trigger button's viewport rect before the toggle fires
        // so the portal panel can be positioned via position:fixed.
        const btn = (e.target as Element).closest(".mynk-wb-props-compact__summary");
        if (btn) {
          const rect = btn.getBoundingClientRect();
          setPropsFlyoutAnchor({ top: rect.top, left: rect.right + 4 });
        }
      }}
    >
      <button
        type="button"
        className="mynk-wb-props-compact__summary"
        aria-label="Stroke properties — click to expand"
        aria-expanded={propsCompactOpen}
        data-testid="wb-props-compact-trigger"
        onClick={(e) => {
          e.stopPropagation();
          toggleMenu("props");
        }}
      >
        <span
          className="mynk-wb-summary-swatch"
          style={{
            backgroundColor: inkDisplayHex(strokeColor, excalidrawTheme),
          }}
        />
        <span className="mynk-wb-summary-stroke" aria-hidden>
          <StrokeWidthIcon
            lineH={
              WB_STROKE_WIDTHS.find((w) => w.value === strokeWidth)?.lineH ?? 2
            }
          />
        </span>
        {showRoughnessChrome && (
          <span
            className="mynk-wb-summary-chip"
            title={roughnessLabel}
            aria-label={roughnessLabel}
            style={{ padding: "2px 4px", background: "transparent" }}
          >
            <RoughnessIcon level={roughness as 0 | 1 | 2} />
          </span>
        )}
        {showRoundnessChrome && (
          <span
            className="mynk-wb-summary-chip"
            title={roundnessLabel}
            aria-label={roundnessLabel}
            style={{ padding: "2px 4px", background: "transparent" }}
          >
            <SharpnessIcon type={roundness} />
          </span>
        )}
      </button>
      {/* Panel is portaled to document.body as position:fixed so it escapes
          the rail's overflow:hidden without any overflow-clip-margin tricks. */}
      {propsCompactOpen && propsFlyoutAnchor && createPortal(
        <div
          className="mynk-wb-props-compact__panel"
          role="dialog"
          aria-label="Stroke properties"
          data-testid="wb-props-panel"
          style={{
            display: "block",
            position: "fixed",
            left: propsFlyoutAnchor.left,
            top: propsFlyoutAnchor.top,
            zIndex: 200,
          }}
          onPointerDown={(e) => e.stopPropagation()}
          onClick={(e) => e.stopPropagation()}
        >
          <WbStrokePropsPanel
            strokeColor={strokeColor}
            strokeWidth={strokeWidth}
            opacity={opacity}
            roughness={roughness}
            roundness={roundness}
            moreStylesOpen={moreStylesOpen}
            inkHex={excalidrawTheme === "dark" ? EXCALIDRAW_STROKE_DARK_HEX : EXCALIDRAW_STROKE_HEX}
            onStrokeChange={updateStrokeStyle}
            onMoreStylesToggle={() => setMoreStylesOpen((p) => !p)}
            onRoughnessChange={(r) => updateStrokeStyle({ roughness: r })}
            onRoundnessChange={updateRoundness}
            showRoughness={showRoughnessChrome}
            showRoundness={showRoundnessChrome}
          />
        </div>,
        document.body
      )}
    </div>
  );

  const renderOverflowMenuItems = (closeAfterAction: boolean) => (
    <>
      {touchLayout && (
        <>
          <button
            type="button"
            className="mynk-wb-menu-item"
            onClick={() => {
              selectTool("text");
              if (closeAfterAction) setOpenMenu(null);
            }}
          >
            <span>Text</span>
            <span className="mynk-wb-menu-item__kbd">T</span>
          </button>
          <div className="mynk-wb-popover-sep" />
        </>
      )}
      <button
        type="button"
        className="mynk-wb-menu-item"
        onClick={() => {
          triggerSendToBack();
          if (closeAfterAction) setOpenMenu(null);
        }}
      >
        <span>Send to back</span>
        <span className="mynk-wb-menu-item__kbd">Ctrl+Shift+[</span>
      </button>
      <button
        type="button"
        className="mynk-wb-menu-item"
        onClick={() => {
          triggerSendBackward();
          if (closeAfterAction) setOpenMenu(null);
        }}
      >
        <span>↓ Send backward</span>
        <span className="mynk-wb-menu-item__kbd">Ctrl+[</span>
      </button>
      <button
        type="button"
        className="mynk-wb-menu-item"
        onClick={() => {
          triggerBringForward();
          if (closeAfterAction) setOpenMenu(null);
        }}
      >
        <span>↑ Bring forward</span>
        <span className="mynk-wb-menu-item__kbd">Ctrl+]</span>
      </button>
      <button
        type="button"
        className="mynk-wb-menu-item"
        onClick={() => {
          triggerBringToFront();
          if (closeAfterAction) setOpenMenu(null);
        }}
      >
        <span>Bring to front</span>
        <span className="mynk-wb-menu-item__kbd">Ctrl+Shift+]</span>
      </button>
      <div className="mynk-wb-popover-sep" />
      <button
        type="button"
        className="mynk-wb-menu-item mynk-wb-menu-item--destructive"
        onClick={() => {
          triggerDeleteSelected();
          setOpenMenu(null);
        }}
        aria-label="Delete selected elements"
      >
        <span>Delete selected</span>
        <span className="mynk-wb-menu-item__kbd">Delete</span>
      </button>
      <div className="mynk-wb-popover-sep" />
      <button
        type="button"
        className="mynk-wb-menu-item"
        onClick={() => {
          selectTool("hand");
          setOpenMenu(null);
        }}
      >
        <span>Hand / pan</span>
        <span className="mynk-wb-menu-item__kbd">H</span>
      </button>
      <div className="mynk-wb-popover-sep" />
      <p className="mynk-wb-info-note">
        PDF pages are always below your drawing.
      </p>
    </>
  );

  // Student render-time computed values (used by top bar + overflow helpers)
  const studentCallConnected = liveAv.reachableParticipants.length >= 1;
  const studentConnectionPillLabel = !studentConnected
    ? "Joining…"
    : liveAv.participants.length > 0 && !studentCallConnected
      ? "Call reconnecting…"
      : "Connected";
  const studentConnectionPillOk =
    studentConnected &&
    (liveAv.participants.length === 0 || studentCallConnected);
  const studentBothPresentForTimer = studentConnected && studentCallConnected;
  const studentLiveTimerMs = computeDisplayActiveMs({
    nowMs: studentNow,
    serverActiveMs: studentServerActiveMs,
    serverLastActiveAtMs: studentServerLastActiveAtMs,
    clientActiveNow: studentBothPresentForTimer,
    staleThresholdMs: ACTIVE_PING_STALE_MS,
  });
  const studentShowWaitingForOther =
    studentServerActiveMs === 0 && !studentBothPresentForTimer && studentConnected;

  const renderGridToggleButton = (extraClassName = "mynk-wb-topbar__desktop-only") => (
    <button
      type="button"
      className={`mynk-wb-tb-btn mynk-wb-tb-btn--icon${gridEnabled ? " mynk-wb-tb-btn--grid-on" : ""}${extraClassName ? ` ${extraClassName}` : ""}`}
      title={gridEnabled ? "Hide canvas grid" : "Show canvas grid"}
      aria-label={gridEnabled ? "Hide canvas grid" : "Show canvas grid"}
      aria-pressed={gridEnabled}
      data-testid="wb-grid-toggle"
      onClick={(e) => {
        e.stopPropagation();
        toggleGrid(!gridEnabled);
      }}
    >
      <WbIconGrid size={14} />
    </button>
  );

  const renderGridOverflowMenuItem = () => (
    <button
      type="button"
      className={`mynk-wb-menu-item${gridEnabled ? " mynk-wb-menu-item--active" : ""}`}
      aria-pressed={gridEnabled}
      data-testid="wb-overflow-grid-toggle"
      onClick={() => toggleGrid(!gridEnabled)}
    >
      <span className="mynk-wb-menu-item__icon" aria-hidden>
        <WbIconGrid size={14} />
      </span>
      <span>{gridEnabled ? "Hide canvas grid" : "Show canvas grid"}</span>
    </button>
  );

  const renderTopbarOverflowControl = (testId: string) => (
    <div className="mynk-wb-topbar-overflow-wrap" onClick={(e) => e.stopPropagation()}>
      <button
        type="button"
        className="mynk-wb-tb-btn mynk-wb-tb-btn--icon mynk-wb-topbar__overflow-btn mynk-wb-session-options-btn"
        ref={sessionOptionsBtnRef}
        title="More session options"
        aria-label="More session options"
        aria-expanded={topbarMoreOpen}
        onClick={(e) => {
          e.stopPropagation();
          toggleMenu("topbar-more");
        }}
        data-testid={testId}
      >
        <WbIconSessionOptions size={16} />
      </button>
      {topbarMoreOpen && (
        <div
          className="mynk-wb-topbar-overflow-dropdown"
          role="dialog"
          aria-label="More session options"
          data-testid="wb-topbar-overflow-dropdown"
          onClick={(e) => e.stopPropagation()}
        >
          <WbMenuScrollCue>{renderTopBarOverflowItems()}</WbMenuScrollCue>
        </div>
      )}
    </div>
  );

  const renderTopBarOverflowItems = () => {
    const undoRedoDisabled = role === "student" ? !studentConnected : endingBusy;
    const micDisabled =
      role === "student"
        ? studentAvPickerDisabled || liveAv.hasMicPermission === "denied" || studentMicLocked
        : endingBusy || liveAv.hasMicPermission === "denied" || tutorMicLocked;
    const camDisabled =
      role === "student"
        ? studentAvPickerDisabled ||
          liveAv.hasCamPermission === "denied" ||
          (liveAv.videoDevices?.length ?? 1) === 0
        : endingBusy ||
          liveAv.hasCamPermission === "denied" ||
          (liveAv.videoDevices?.length ?? 1) === 0;

    return (
    <div className="mynk-wb-action-sheet__menu-list">
      {role === "student" && touchLayout && (
        <>
          <p className="mynk-wb-info-note" style={{ margin: "0 0 8px" }}>
            This session is being recorded by your tutor. What you draw is visible
            live.
          </p>
          <div className="mynk-wb-popover-sep" />
          <p className="mynk-wb-info-note" style={{ margin: "0 0 8px" }}>
            {studentConnectionPillLabel}
            {" · "}
            {studentShowWaitingForOther
              ? `${formatTimerMinutesOnly(studentLiveTimerMs)} (waiting)`
              : formatTimerMinutesOnly(studentLiveTimerMs)}
          </p>
          <div className="mynk-wb-popover-sep" />
          {layoutMode === "narrow" && (
            <>
              <button
                type="button"
                className="mynk-wb-menu-item"
                data-testid="wb-overflow-toolbar-toggle"
                onClick={() => {
                  setToolbarHidden((hidden) => !hidden);
                  setOpenMenu(null);
                }}
              >
                <span>
                  {toolbarHidden ? "Show tools" : "Hide tools"}
                </span>
              </button>
              <div className="mynk-wb-popover-sep" />
            </>
          )}
          <div
            className="mynk-wb-overflow-av-pickers"
            onClick={(e) => e.stopPropagation()}
          >
            <AudioControls
              devices={liveAv.audioDevices ?? []}
              selectedPickerSlot={liveAv.pickedMicSlot}
              onPickMicSlot={(slot) =>
                void liveAv.setMicDeviceBySlot(slot, { force: true })
              }
              isLive={liveAv.localAudioStream !== null}
              disabled={studentAvPickerDisabled}
            />
            <VideoControls
              devices={liveAv.videoDevices ?? []}
              selectedPickerSlot={liveAv.pickedVideoCameraSlot}
              onPickCameraSlot={(slot) =>
                void liveAv.setVideoCameraBySlot(slot, { force: true })
              }
              isLive={liveAv.localVideoStream !== null}
              disabled={studentAvPickerDisabled}
            />
          </div>
          <div className="mynk-wb-popover-sep" />
        </>
      )}
      {role === "student" && !touchLayout && (
        <>
          <p className="mynk-wb-info-note" style={{ margin: "0 0 8px" }}>
            This session is being recorded by your tutor. What you draw is visible
            live.
          </p>
          <div className="mynk-wb-popover-sep" />
          <label className="mynk-wb-view-item mynk-wb-menu-item">
            <input
              type="checkbox"
              checked={!independentView}
              onChange={(e) => setIndependentView(!e.target.checked)}
            />
            <span className="mynk-wb-menu-item__icon" aria-hidden>
              <WbIconFollowSync size={14} />
            </span>
            <span>Follow tutor view</span>
          </label>
          <button
            type="button"
            className="mynk-wb-menu-item"
            disabled={!studentConnected}
            onClick={() => snapToTutorView()}
            data-testid="wb-overflow-match-view"
          >
            <span className="mynk-wb-menu-item__icon" aria-hidden>
              <WbIconMatchView size={14} />
            </span>
            <span>Match tutor&apos;s view</span>
          </button>
          <div className="mynk-wb-popover-sep" />
          {/* 8b: device pickers always available in student overflow regardless of
              touch/desktop, so narrow-desktop students can change mic/cam when
              the inline controls are hidden by the responsive compaction CSS. */}
          <div
            className="mynk-wb-overflow-av-pickers"
            data-testid="wb-student-overflow-av-pickers"
            onClick={(e) => e.stopPropagation()}
          >
            <AudioControls
              devices={liveAv.audioDevices ?? []}
              selectedPickerSlot={liveAv.pickedMicSlot}
              onPickMicSlot={(slot) =>
                void liveAv.setMicDeviceBySlot(slot, { force: true })
              }
              isLive={liveAv.localAudioStream !== null}
              disabled={studentAvPickerDisabled}
            />
            <VideoControls
              devices={liveAv.videoDevices ?? []}
              selectedPickerSlot={liveAv.pickedVideoCameraSlot}
              onPickCameraSlot={(slot) =>
                void liveAv.setVideoCameraBySlot(slot, { force: true })
              }
              isLive={liveAv.localVideoStream !== null}
              disabled={studentAvPickerDisabled}
            />
          </div>
          <div className="mynk-wb-popover-sep" />
        </>
      )}
      {role === "tutor" && (
        <>
          <button
            type="button"
            className="mynk-wb-menu-item"
            disabled={!syncUrl || copyState === "copying"}
            onClick={() => {
              void handleCopyStudentLink();
              setOpenMenu(null);
            }}
            data-testid="wb-overflow-copy-link"
          >
            <WbIconShare />
            <span>
              {copyState === "copying"
                ? "Copying…"
                : copyState === "copied"
                  ? "Copied!"
                  : "Copy student join link"}
            </span>
          </button>
          <div className="mynk-wb-popover-sep" />
        </>
      )}
      <button
        type="button"
        className="mynk-wb-menu-item"
        disabled={undoRedoDisabled}
        onClick={() => {
          triggerUndo();
        }}
        data-testid="wb-overflow-undo"
      >
        <WbIconUndo />
        <span>Undo</span>
      </button>
      <button
        type="button"
        className="mynk-wb-menu-item"
        disabled={undoRedoDisabled}
        onClick={() => {
          triggerRedo();
        }}
        data-testid="wb-overflow-redo"
      >
        <WbIconRedo />
        <span>Redo</span>
      </button>
      <button
        type="button"
        className="mynk-wb-menu-item"
        disabled={micDisabled}
        onClick={() => {
          void handleTopBarMic();
        }}
        data-testid="wb-overflow-mic"
      >
        <WbIconMic size={14} />
        <span>
          {liveAv.isMicMuted ? "Turn microphone on" : "Turn microphone off"}
        </span>
      </button>
      <button
        type="button"
        className="mynk-wb-menu-item"
        disabled={camDisabled}
        onClick={() => {
          void handleTopBarCam();
        }}
        data-testid="wb-overflow-cam"
      >
        <WbIconCamera size={14} />
        <span>
          {liveAv.isCamMuted ? "Turn camera on" : "Turn camera off"}
        </span>
      </button>
      {role === "student" && touchLayout && (
        <>
          <div className="mynk-wb-popover-sep" />
          <label className="mynk-wb-view-item mynk-wb-menu-item">
            <input
              type="checkbox"
              checked={!independentView}
              onChange={(e) => setIndependentView(!e.target.checked)}
            />
            <span className="mynk-wb-menu-item__icon" aria-hidden>
              <WbIconFollowSync size={14} />
            </span>
            <span>Follow tutor view</span>
          </label>
          <button
            type="button"
            className="mynk-wb-menu-item"
            disabled={!studentConnected}
            onClick={() => snapToTutorView()}
            data-testid="wb-overflow-match-view"
          >
            <span className="mynk-wb-menu-item__icon" aria-hidden>
              <WbIconMatchView size={14} />
            </span>
            <span>Match tutor&apos;s view</span>
          </button>
        </>
      )}
      <div className="mynk-wb-popover-sep" />
      {renderGridOverflowMenuItem()}
      {role === "tutor" ? (
        <WbRecenterViewButton variant="menu" onRecenter={recenterTutorView} />
      ) : null}
      <div className="mynk-wb-popover-sep" />
      <div className="mynk-wb-topbar-overflow-theme" role="group" aria-label="Theme">
        {(
          [
            { mode: "light" as const, label: "Light theme" },
            { mode: "dark" as const, label: "Dark theme" },
            { mode: "system" as const, label: "System theme" },
          ] as const
        ).map(({ mode, label }) => (
          <button
            key={mode}
            type="button"
            className={`mynk-wb-menu-item${themeMode === mode ? " mynk-wb-menu-item--active" : ""}`}
            aria-pressed={themeMode === mode}
            onClick={() => setThemeMode(mode)}
          >
            <span>{label}</span>
          </button>
        ))}
      </div>
      {role === "tutor" && (
        <>
          <div className="mynk-wb-popover-sep" />
          <div className="mynk-wb-topbar-overflow-inserts">
            <PdfImageUploadButton
              excalidrawAPI={excalidrawAPI}
              whiteboardSessionId={whiteboardSessionId}
              studentId={studentId}
              disabled={endingBusy}
              integrate={pdfBoardIntegrate}
              chrome
            />
            <MathInsertButton
              excalidrawAPI={excalidrawAPI}
              whiteboardSessionId={whiteboardSessionId}
              studentId={studentId}
              disabled={endingBusy}
              chrome
            />
            <GraphInsertButton
              excalidrawAPI={excalidrawAPI}
              whiteboardSessionId={whiteboardSessionId}
              studentId={studentId}
              disabled={endingBusy}
              chrome
            />
          </div>
        </>
      )}
      {role === "student" && touchLayout && (
        <>
          <div className="mynk-wb-popover-sep" />
          <LearnerSignOutButton
            variant="menu"
            onSignOutClick={() => setOpenMenu(null)}
          />
        </>
      )}
    </div>
    );
  };

  const renderMoreOverflowMenu = (iconSize = 16) => (
    <>
      <div
        className="mynk-wb-more-menu"
        onClickCapture={(e) => {
          const btn = (e.target as Element).closest(".mynk-wb-tool-btn");
          if (btn) {
            const rect = btn.getBoundingClientRect();
            setMoreFlyoutAnchor({ top: rect.top, left: rect.right + 4 });
          }
        }}
      >
        <WbToolBtn
          icon={<WbIconMore size={iconSize} />}
          label="More — z-order, delete, hand"
          active={morePopoverOpen}
          onClick={() => {
            toggleMenu("more");
          }}
        />
      </div>
      {!touchLayout && morePopoverOpen && moreFlyoutAnchor && createPortal(
        <div
          className="mynk-wb-more-popover"
          role="dialog"
          aria-label="More drawing options"
          data-testid="wb-more-popover"
          style={{
            position: "fixed",
            left: moreFlyoutAnchor.left,
            top: moreFlyoutAnchor.top,
            zIndex: 200,
          }}
          onPointerDown={(e) => e.stopPropagation()}
        >
          {renderOverflowMenuItems(false)}
        </div>,
        document.body
      )}
    </>
  );

  const renderShapesSheetItems = () => (
    <div className="mynk-wb-action-sheet__shapes-list" role="menu">
      {WB_SHAPE_TOOLS.map(({ type, label, Icon }) => (
        <button
          key={type}
          type="button"
          role="menuitem"
          className={`mynk-wb-shapes-item${
            (activeToolType === type || selectedShapeTool === type) &&
            WB_SHAPE_TOOLS.some((s) => s.type === activeToolType)
              ? " mynk-wb-shapes-item--active"
              : selectedShapeTool === type
                ? " mynk-wb-shapes-item--active"
                : ""
          }`}
          onClick={() => selectTool(type)}
        >
          <Icon size={16} />
          {label}
        </button>
      ))}
    </div>
  );

  const renderShapesMenu = (iconSize: number) => (
    <div
      className="mynk-wb-shapes-menu"
      onClickCapture={(e) => {
        const btn = (e.target as Element).closest(".mynk-wb-tool-btn");
        if (btn) {
          const rect = btn.getBoundingClientRect();
          setShapesFlyoutAnchor({ top: rect.top, left: rect.right + 4 });
        }
      }}
    >
      <WbToolBtn
        icon={shapeIconFor(
          WB_SHAPE_TOOLS.some((s) => s.type === activeToolType)
            ? activeToolType
            : selectedShapeTool,
          iconSize
        )}
        label="Shapes"
        active={WB_SHAPE_TOOLS.some((s) => s.type === activeToolType)}
        onClick={() => {
          selectTool(
            WB_SHAPE_TOOLS.some((s) => s.type === activeToolType)
              ? activeToolType
              : selectedShapeTool
          );
        }}
        pulldown
        onPulldown={() => toggleMenu("shapes")}
      />
      {!touchLayout && shapesDropdownOpen && shapesFlyoutAnchor && createPortal(
        <div
          className="mynk-wb-shapes-dropdown"
          role="menu"
          style={{
            position: "fixed",
            left: shapesFlyoutAnchor.left,
            top: shapesFlyoutAnchor.top,
            zIndex: 200,
          }}
          onPointerDown={(e) => e.stopPropagation()}
        >
          {WB_SHAPE_TOOLS.map(({ type, label, Icon }) => (
            <button
              key={type}
              type="button"
              role="menuitem"
              className={`mynk-wb-shapes-item${
                (activeToolType === type || selectedShapeTool === type) &&
                WB_SHAPE_TOOLS.some((s) => s.type === activeToolType)
                  ? " mynk-wb-shapes-item--active"
                  : selectedShapeTool === type
                    ? " mynk-wb-shapes-item--active"
                    : ""
              }`}
              onClick={() => selectTool(type)}
            >
              <Icon size={14} />
              {label}
            </button>
          ))}
        </div>,
        document.body
      )}
    </div>
  );

  const renderToolStripButtons = (large = false) => {
    const iconSize = large ? 18 : 16;
    const coreTools = (
      <>
        <WbToolBtn
          icon={<WbIconSelect size={iconSize} />}
          label="Select (V)"
          active={activeToolType === "selection"}
          onClick={() => selectTool("selection")}
        />
        <WbToolBtn
          icon={<WbIconPencil size={iconSize} />}
          label="Pencil (P)"
          active={activeToolType === "freedraw"}
          onClick={() => selectTool("freedraw")}
        />
        <WbToolBtn
          icon={<WbIconEraser size={iconSize} />}
          label="Eraser (E)"
          active={activeToolType === "eraser"}
          onClick={() => selectTool("eraser")}
        />
      </>
    );
    const textTool = (
      <WbToolBtn
        icon={<WbIconText size={iconSize} />}
        label="Text (T)"
        active={activeToolType === "text"}
        onClick={() => selectTool("text")}
      />
    );
    const stylesTool = (
      <WbToolBtn
        icon={<WbIconStyles size={iconSize} />}
        label="Styles"
        active={openMenu === "props"}
        onClick={() => toggleMenu("props")}
      />
    );
    const wandTool = (
      <WbToolBtn
        icon={<WbIconWand size={iconSize} />}
        label="Pointer wand (K)"
        active={activeToolType === "laser"}
        onClick={() => selectTool("laser")}
        accent
      />
    );

    if (touchLayout) {
      // TB-12 touch tier-1: Select · Pencil · Eraser · Shapes▾ · Styles · Wand · ⋮
      return (
        <>
          {coreTools}
          {renderShapesMenu(iconSize)}
          {stylesTool}
          {wandTool}
          {renderMoreOverflowMenu(iconSize)}
        </>
      );
    }

    // Desktop left strip — unchanged order
    return (
      <>
        {coreTools}
        {textTool}
        {wandTool}
        {renderShapesMenu(iconSize)}
        {renderMoreOverflowMenu(iconSize)}
      </>
    );
  };

  // ---------------------------------------------------------------
  // Center-preserving viewport resize (additive — does not touch
  // page-switch, student-follow, recording FSM, or pvs logic).
  // ---------------------------------------------------------------
  //
  // Uses the same frame-to-frame formula as the replay surface:
  //   scrollX_new = scrollX_old + (newWidth - oldWidth) / (2 * zoom)
  // scrollX_old is read live from api.getAppState() at resize time so it
  // always reflects the tutor's current pan (no snapshot race).
  // prevWbWidthRef tracks the previous observed container width so oldWidth
  // is independent of Excalidraw's appState.width (which updates before our
  // observer fires). The viewport change naturally flows through onChange →
  // scheduleViewportPersist → broadcast, which is the correct behavior
  // (students following the tutor re-center to match).
  useEffect(() => {
    const container = wbCanvasRef.current;
    if (!container) return;

    prevWbWidthRef.current = null;
    prevWbHeightRef.current = null;

    const handleResize = () => {
      const rect = container.getBoundingClientRect();
      if (!(rect.width > 0 && rect.height > 0)) return;

      const prevW = prevWbWidthRef.current;
      const prevH = prevWbHeightRef.current;

      if (
        prevW !== null &&
        prevH !== null &&
        prevW > 0 &&
        prevH > 0 &&
        (rect.width !== prevW || rect.height !== prevH)
      ) {
        const api = excalidrawAPIRef.current as (ExcalidrawApiLike & {
            updateScene?: (data: { appState?: Record<string, unknown> }) => void;
          }) | null;
        try {
          if (api) {
            const st = api.getAppState() as {
              scrollX?: number;
              scrollY?: number;
              zoom?: { value?: number };
            };
            const z =
              typeof st.zoom?.value === "number" ? st.zoom.value : 1;
            const scrollX =
              typeof st.scrollX === "number" ? st.scrollX : 0;
            const scrollY =
              typeof st.scrollY === "number" ? st.scrollY : 0;
            const newScroll = computeResizeScroll({
              scrollX,
              scrollY,
              zoom: z,
              oldWidth: prevW,
              oldHeight: prevH,
              newWidth: rect.width,
              newHeight: rect.height,
            });
            api.updateScene?.({
              appState: {
                scrollX: newScroll.scrollX,
                scrollY: newScroll.scrollY,
                zoom: { value: z },
              },
            });
          }
        } catch {
          // best-effort — never crash the live board
        }
      }

      prevWbWidthRef.current = rect.width;
      prevWbHeightRef.current = rect.height;
    };

    // ResizeObserver is a browser API not available in jsdom test environments.
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(handleResize);
    ro.observe(container);
    return () => ro.disconnect();
  }, []); // wbCanvasRef and excalidrawAPIRef are stable refs — no deps needed

  // ---------------------------------------------------------------
  // Render — Mynk whiteboard chrome
  // ---------------------------------------------------------------

  const endingBusy = endingState === "ending" || endingState === "finalizing";
  const debugOverlayVisible = useWbChromeDebugOverlayVisible();
  const syncPill = deriveSyncPillState({
    tutorSyncConnected,
    // Use sync presence for the board-syncing pill — board sync is
    // relay-level, not WebRTC. The pill shows "Student connected"
    // based on sync roster, not WebRTC reachability.
    bothPartiesInRoom: bothPartiesInRoomSync,
    boardSyncing,
  });

  // Cloned mic stream for inline metering on the student overlay — never tap the
  // publish stream (Web Audio on the WebRTC track can silence the peer).
  const overlayMicMeterStream = useMemo(() => {
    const track = liveAv.localAudioStream?.getAudioTracks()[0];
    if (!track) return null;
    try {
      return new MediaStream([track.clone()]);
    } catch {
      return null;
    }
  }, [liveAv.localAudioStream]);

  // ---------------------------------------------------------------
  // Student early-return gates (Slice 5: join gate states)
  // Must be AFTER all hooks; conditional returns are only allowed here.
  // ---------------------------------------------------------------
  if (role === "student" && hasLeft) {
    return (
      <WbRoleProvider role={role}>
        <div className="container" style={{ maxWidth: 720, padding: 24 }}>
          <div className="card" role="status">
            <h1 style={{ marginTop: 0 }}>You left the session</h1>
            <p>
              You can close this tab. If you need to rejoin, ask {tutorName} for
              the link again.
            </p>
            <button
              type="button"
              className="btn btn-primary"
              data-testid="wb-student-rejoin"
              onClick={() => {
                setHasLeft(false);
                setStudentAvGeneration((g) => g + 1);
              }}
            >
              Rejoin session
            </button>
          </div>
        </div>
      </WbRoleProvider>
    );
  }

  // identity-peerid workstream: takeover screen — another device (same learner,
  // newer joinedAt) has taken over. Show a gentle explanation and let the
  // learner rejoin by reloading (which mints a new joinedAt, making THIS
  // device the newest one and completing the takeover cycle).
  if (role === "student" && deviceSuperseded) {
    return (
      <WbRoleProvider role={role}>
        <div className="container" style={{ maxWidth: 720, padding: 24 }}>
          <div className="card">
            <h1 style={{ marginTop: 0 }}>You joined on another device</h1>
            <p>
              It looks like you opened this session on a different device or browser.
              Only one connection is active at a time — your other device is now live.
            </p>
            <button
              className="button button--primary"
              onClick={() => window.location.reload()}
            >
              Rejoin on this device
            </button>
          </div>
        </div>
      </WbRoleProvider>
    );
  }

  if (role === "student" && studentKeyMissing) {
    return (
      <WbRoleProvider role={role}>
        <div className="container" style={{ maxWidth: 720, padding: 24 }}>
          <div className="card">
            <h1 style={{ marginTop: 0 }}>Whiteboard link is incomplete</h1>
            <p>
              This link is missing the encryption key. Please ask {tutorName} for
              a fresh link.
            </p>
            <button
              type="button"
              className="button button--primary"
              data-testid="wb-student-key-missing-close"
              onClick={() => {
                try {
                  window.close();
                } catch {
                  // Browsers may block close for tabs not opened by script.
                }
              }}
            >
              Close this page
            </button>
          </div>
        </div>
      </WbRoleProvider>
    );
  }

  if (role === "student" && joinUnavailableReason) {
    const { title, body } = joinUnavailableCopy(joinUnavailableReason, tutorName);
    return (
      <WbRoleProvider role={role}>
        <div className="container" style={{ maxWidth: 720, padding: 24 }}>
          <div className="card" role="status">
            <h1 style={{ marginTop: 0 }}>{title}</h1>
            <p>{body}</p>
            <button
              type="button"
              className="button button--primary"
              data-testid="wb-student-join-unavailable-close"
              onClick={() => {
                try {
                  window.close();
                } catch {
                  // Browsers may block close for tabs not opened by script.
                }
              }}
            >
              Close this page
            </button>
          </div>
        </div>
      </WbRoleProvider>
    );
  }

  const showBoardWaitBanner =
    boardWaitElapsed && !dismissedBoardWaitNotice && !stuckLoading;
  const chromeLocalTileLabel = role === "student" ? "You" : localPeerLabel;
  const chromePageList = role === "student" ? studentPageList : pageList;
  const wbCaps = deriveWbCapabilities(role);

  // ── Waiting-room overlay props ──────────────────────────────────────────
  // Latch: once student achieved real A/V reachability, keep Start enabled
  // even if ICE briefly flaps (prevents "dead Start button" on hardware).
  // Writing the ref here in render is safe — it is idempotent (true-only),
  // and the re-render is already triggered by bothPartiesInRoom state change.
  if (!phaseActive && bothPartiesInRoom) {
    studentHasConnectedOnceRef.current = true;
  }
  // LIVE: gate on latch (not instantaneous reachability) to survive ICE flaps.
  const overlayStudentConnected =
    studentHasConnectedOnceRef.current || bothPartiesInRoom;
  // LIVE: gate on student connected (latched). IN_PERSON: always startable.
  const overlayCantStart =
    sessionMode === "LIVE" ? !overlayStudentConnected : false;
  const overlayCanStart = !overlayCantStart;

  // Pre-built mic control for the overlay. Both tutor and student use
  // WbTopBarMicControlLive with a cloned overlayMicMeterStream for inline
  // metering — NOT WbTopBarMicControl, which binds workspaceAudio.meterBarRef.
  // The live top bar (WbTopBarMicControl, ~line 6143) remains the sole
  // meterBarRef host; the overlay's stream-based metering is independent.
  // Tutor dropdown: full MicControls (recorder panel) via hideLevelMeter.
  const overlayRecorderMicControls =
    role === "tutor"
      ? {
          meterBarRef: workspaceAudio.meterBarRef,
          devices: workspaceAudio.devices,
          selectedPickerSlot: workspaceAudio.pickedMicSlot,
          onPickMicSlot: (slot: number) =>
            void liveAv.setMicDeviceBySlot(slot, { force: true }),
          gainLinear: workspaceAudio.gainLinear,
          onGainChange: workspaceAudio.setGainLinear,
          isLive: workspaceAudio.isLive,
          lockDevice: workspaceAudio.lockDevice,
          chimeEnabled: workspaceAudio.chimeEnabled,
          onChimeEnabledChange: workspaceAudio.setChimeEnabled,
          chimeVolume: workspaceAudio.chimeVolume,
          onChimeVolumeChange: workspaceAudio.setChimeVolume,
          hideLevelMeter: true as const,
          hideDevicePicker: true as const,
        }
      : undefined;
  const overlayStudentMicControls =
    role === "student"
      ? {
          meterBarRef: { current: null },
          devices: liveAv.audioDevices ?? [],
          selectedPickerSlot: liveAv.pickedMicSlot,
          onPickMicSlot: () => {},
          gainLinear: liveAv.gainLinear,
          onGainChange: liveAv.setGainLinear,
          isLive: liveAv.localAudioStream !== null,
          lockDevice: false,
          chimeEnabled: false,
          onChimeEnabledChange: () => {},
          chimeVolume: 0.75,
          onChimeVolumeChange: () => {},
          hideLevelMeter: true as const,
          hideDevicePicker: true as const,
          hideChime: true as const,
        }
      : undefined;
  const overlayMicNode = (
    <WbTopBarMicControlLive
      isMicMuted={liveAv.isMicMuted}
      hasMicPermission={liveAv.hasMicPermission}
      hasMicStream={liveAv.localAudioStream !== null}
      audioDevices={liveAv.audioDevices ?? []}
      selectedPickerSlot={liveAv.pickedMicSlot}
      isAcquiring={liveAv.isAcquiring}
      showInlineMeter
      micStream={overlayMicMeterStream}
      showDevicePickerInDropdown
      dropdownVariant="recorder"
      recorderMicControls={
        role === "tutor"
          ? overlayRecorderMicControls
          : overlayStudentMicControls
      }
      onToggleMute={role === "tutor" ? handleToggleMicWithRecordingMute : liveAv.toggleMic}
      onAcquireMic={handleAcquireMic}
      onPickMicSlot={(slot) =>
        void liveAv.setMicDeviceBySlot(slot, { force: true })
      }
      onRefreshDevices={() => void liveAv.refreshAudioDeviceList()}
      disabled={
        !clientMounted ||
        (role === "student" ? studentAvPickerDisabled || studentMicLocked : endingBusy || tutorMicLocked)
      }
      describedByBanner={role === "student" ? studentMicLocked : tutorMicLocked}
    />
  );

  // Pre-built cam control node for the overlay — chip-toggle pattern (same CSS
  // as follow-toggle). Top-bar cam controls are unchanged.
  const overlayAVTilesNode = (
    <AVTilesPanel
      participants={liveAv.participants}
      localTile={{
        peerId: localPeerId,
        role,
        label: chromeLocalTileLabel,
        audioStream: liveAv.localAudioStream,
        videoStream: liveAv.localVideoStream,
        isMicMuted: liveAv.isMicMuted,
        isCamMuted: liveAv.isCamMuted,
      }}
      onReconnect={liveAv.reconnectPeer}
      resolveLabel={(participant) =>
        resolveParticipantLabel(participant, {
          studentName,
          tutorName,
          totalRemotePeers: liveAv.participants.length,
        })
      }
      testId="wb-waiting-room-av-tiles"
    />
  );

  const overlayCamNode = (
    <WbTopBarCamControlLive
      isCamMuted={liveAv.isCamMuted}
      hasCamPermission={liveAv.hasCamPermission}
      hasCamStream={liveAv.localVideoStream !== null}
      onToggleCam={() => void handleTopBarCam()}
      onAcquireCam={() => void handleTopBarCam()}
      disabled={role === "student" ? studentAvPickerDisabled : endingBusy}
    />
  );

  // Device pickers (AudioControls / VideoControls) surfaced in the overlay.
  // Reuses the same wired-up components from the top-bar overflow menu — no
  // new bespoke pickers, no new A/V coupling. Switching device here calls
  // the same setMicDeviceBySlot / setVideoCameraBySlot handlers that the
  // overflow menu uses, so the active track changes immediately.
  const overlayMicPickerNode = (
    <AudioControls
      devices={liveAv.audioDevices ?? []}
      selectedPickerSlot={liveAv.pickedMicSlot}
      onPickMicSlot={(slot) =>
        void liveAv.setMicDeviceBySlot(slot, { force: true })
      }
      isLive={liveAv.localAudioStream !== null}
      disabled={studentAvPickerDisabled}
    />
  );
  const overlayCamPickerNode = (
    <VideoControls
      devices={liveAv.videoDevices ?? []}
      selectedPickerSlot={liveAv.pickedVideoCameraSlot}
      onPickCameraSlot={(slot) =>
        void liveAv.setVideoCameraBySlot(slot, { force: true })
      }
      isLive={liveAv.localVideoStream !== null}
      disabled={studentAvPickerDisabled}
    />
  );
  // ────────────────────────────────────────────────────────────────────────

  return (
    <WbRoleProvider role={role}>
    <GraphPhoneTrayProvider>
    <LiveBoardChrome
      layoutMode={layoutMode}
      orientation={orientation}
      role={role}
      toolbarHidden={toolbarHidden}
      sessionMode={role === "student" ? learnerView.sessionMode : capabilityMode}
      micAcquire={micAcquireForRole}
      onChromeClick={(e) => {
        const target = e.target as HTMLElement;
        if (!target.closest?.(".mynk-wb-end-confirm-wrap")) {
          setShowEndConfirm(false);
        }
        if (target.closest?.(".mynk-wb-topbar")) return;
        setOpenMenu(null);
      }}
      nonVisualMounts={
      <>
      <WhiteboardWorkspaceAudioBridge
        ref={audioBridgeRef}
        audio={workspaceAudio}
        whiteboardSessionId={whiteboardSessionId}
        userWantsRecording={userWantsRecording}
        recordingActive={recordingActive}
        audioCapturePolicy={audioCapturePolicy}
        panelDisabled={endingBusy || !userWantsRecording}
        onMicDeviceChange={(deviceId) => void liveAv.setMicDevice(deviceId)}
        showPanel={false}
      />
      {audioConsentDraftCleared ? (
        <span data-testid="wb-audio-consent-draft-cleared" hidden aria-hidden />
      ) : null}
      </>
      }
      topBar={
      role === "student" ? (
      <header
        className="mynk-wb-topbar bg-card border-b border-border"
        role="toolbar"
        aria-label="Session controls"
        onClick={(e) => e.stopPropagation()}
        data-testid="wb-student-topbar"
      >
        {layoutMode === "narrow" ? (
          <>
            <span className="mynk-wb-wordmark" aria-label="Mynk">
              Mynk<span className="mynk-wb-wordmark__dot">·</span>
            </span>
            <div className="mynk-wb-topbar__zone">
              <WbStudentConnectionStatus
                connectionPillOk={studentConnectionPillOk}
                connectionPillLabel={studentConnectionPillLabel}
                liveTimerMs={studentLiveTimerMs}
                showWaitingForOther={studentShowWaitingForOther}
                formatTimerMinutesOnly={formatTimerMinutesOnly}
              />
            </div>
            <div className="mynk-wb-topbar__spacer" aria-hidden />
            <div
              className="mynk-wb-topbar__zone mynk-wb-topbar__zone--trailing"
              onClick={(e) => e.stopPropagation()}
            >
              {!touchLayout && <LearnerSignOutButton />}
              {renderTopbarOverflowControl("wb-student-topbar-overflow")}
              {wbCaps.showLeaveInsteadOfEnd && (
                <WbExitButton onExit={handleStudentExit} />
              )}
            </div>
          </>
        ) : (
        <>
        <span className="mynk-wb-wordmark" aria-label="Mynk">
          Mynk<span className="mynk-wb-wordmark__dot">·</span>
        </span>
        {tutorName && (
          <span className="mynk-wb-student-tutor-name">{tutorName}</span>
        )}
        <span className="mynk-wb-topbar__sep" aria-hidden />

        {/* Zone 2: Connected pill + timer + disclosure (disclosure hides on touch via desktop-only) */}
        <div className="mynk-wb-topbar__zone">
          <WbStudentConnectionStatus
            connectionPillOk={studentConnectionPillOk}
            connectionPillLabel={studentConnectionPillLabel}
            liveTimerMs={studentLiveTimerMs}
            showWaitingForOther={studentShowWaitingForOther}
            formatTimerMinutesOnly={formatTimerMinutesOnly}
          />
          <span
            className="mynk-wb-student-disclosure mynk-wb-topbar__desktop-only"
            data-testid="wb-student-recording-disclosure"
          >
            This session is being recorded by your tutor. What you draw is visible
            live.
          </span>
        </div>

        <WbToolbarToggle
          testId="wb-student-toolbar-toggle"
          toolbarHidden={toolbarHidden}
          onToggle={(e) => {
            e.stopPropagation();
            setToolbarHidden((hidden) => !hidden);
          }}
        />

        <div style={{ flex: 1, minWidth: 0 }} />

        <div className="mynk-wb-topbar__zone" onClick={(e) => e.stopPropagation()}>
          {/* Follow toggle — desktop-only (overflow sheet on touch via renderTopBarOverflowItems) */}
          {wbCaps.showFollowControls && (
          <div className="mynk-wb-student-follow mynk-wb-topbar__desktop-only">
            <label
              className={`mynk-wb-follow-toggle mynk-wb-chip${!independentView ? " mynk-wb-follow-toggle--synced" : ""}`}
            >
              <input
                type="checkbox"
                checked={!independentView}
                aria-label="Follow tutor view"
                data-testid="wb-student-follow-toggle"
                onChange={(e) => setIndependentView(!e.target.checked)}
              />
              <span className="mynk-wb-menu-item__icon" aria-hidden>
                <WbIconFollowSync size={12} />
              </span>
              <span className="mynk-wb-follow-toggle__label">Follow tutor view</span>
            </label>
            <button
              type="button"
              className="mynk-wb-tb-btn mynk-wb-tb-btn--icon mynk-wb-tb-btn--match-view"
              data-testid="wb-student-match-view"
              aria-label="Match tutor's view"
              title="Match tutor's view"
              disabled={!studentConnected}
              onClick={() => snapToTutorView()}
            >
              <WbIconMatchView size={14} />
            </button>
          </div>
          )}

          <span className="mynk-wb-topbar__sep mynk-wb-topbar__desktop-only" aria-hidden />

          <WbTopBarMicControlLive
            isMicMuted={liveAv.isMicMuted}
            hasMicPermission={liveAv.hasMicPermission}
            hasMicStream={liveAv.localAudioStream !== null}
            audioDevices={liveAv.audioDevices ?? []}
            selectedPickerSlot={liveAv.pickedMicSlot}
            isAcquiring={liveAv.isAcquiring}
            showInlineMeter
            micStream={overlayMicMeterStream}
            dropdownVariant="recorder"
            recorderMicControls={overlayStudentMicControls}
            onToggleMute={liveAv.toggleMic}
            onAcquireMic={handleAcquireMic}
            onPickMicSlot={(slot) =>
              void liveAv.setMicDeviceBySlot(slot, { force: true })
            }
            onRefreshDevices={() => void liveAv.refreshAudioDeviceList()}
            disabled={studentAvPickerDisabled || studentMicLocked}
            describedByBanner={studentMicLocked}
          />
          <WbTopBarCamControl
            isCamMuted={liveAv.isCamMuted}
            hasCamPermission={liveAv.hasCamPermission}
            onToggleCam={() => void handleTopBarCam()}
            videoDevices={liveAv.videoDevices ?? []}
            selectedPickerSlot={liveAv.pickedVideoCameraSlot}
            onPickCameraSlot={(slot) => void liveAv.setVideoCameraBySlot(slot)}
            isLive={liveAv.localVideoStream !== null}
            onRefreshDevices={() => void liveAv.refreshVideoDeviceList()}
            disabled={studentAvPickerDisabled}
          />

          <span className="mynk-wb-topbar__sep mynk-wb-topbar__desktop-only" aria-hidden />

          <WbUndoRedoButtons
            undoTestId="wb-student-undo"
            redoTestId="wb-student-redo"
            disabled={!studentConnected}
            onUndo={() => triggerUndo()}
            onRedo={() => triggerRedo()}
          />

          <span className="mynk-wb-topbar__sep mynk-wb-topbar__desktop-only" aria-hidden />

          {renderGridToggleButton()}

          <div className="mynk-wb-topbar__desktop-only">
            <WbThemeToggle
              open={openMenu === "theme"}
              onOpenChange={(open) => setOpenMenu(open ? "theme" : null)}
            />
          </div>
        </div>

        <div className="mynk-wb-topbar__zone mynk-wb-topbar__zone--trailing">
          {!touchLayout && <LearnerSignOutButton />}
          {renderTopbarOverflowControl("wb-student-topbar-overflow")}
          {wbCaps.showLeaveInsteadOfEnd && (
            <WbExitButton onExit={handleStudentExit} />
          )}
        </div>
        </>
        )}
      </header>
      ) : (
      <header
        className="mynk-wb-topbar bg-card border-b border-border"
        role="toolbar"
        aria-label="Session controls"
        onClick={(e) => e.stopPropagation()}
      >
        <span className="mynk-wb-wordmark" aria-label="Mynk">
          Mynk<span className="mynk-wb-wordmark__dot">·</span>
        </span>
        <span className="mynk-wb-topbar__sep" aria-hidden />

        <div className="mynk-wb-topbar__zone">
          <div
            className={`mynk-wb-live-badge${
              presence.pillColor === "red"
                ? ""
                : ` mynk-wb-live-badge--${presence.pillColor}`
            }`}
            data-testid="wb-recording-pill"
          >
            <span
              className={`mynk-wb-live-badge__dot${
                presence.pillColor === "red"
                  ? ""
                  : ` mynk-wb-live-badge__dot--${presence.pillColor}`
              }`}
              aria-hidden
            />
            {presence.pillLabel}
          </div>
          <span className="mynk-wb-timer" data-testid="wb-timer">
            {formatTimerMinutesOnly(liveTimerMs)}
          </span>
          {syncPill.show && (
            <span
              className={`mynk-wb-sync-pill mynk-wb-sync-pill--${syncPill.color}`}
              data-testid="wb-sync-pill"
              aria-live="polite"
            >
              {syncPill.label}
            </span>
          )}
        </div>

        <WbToolbarToggle
          testId="wb-toolbar-toggle"
          toolbarHidden={toolbarHidden}
          onToggle={(e) => {
            e.stopPropagation();
            setToolbarHidden((hidden) => !hidden);
          }}
        />

        <div style={{ flex: 1, minWidth: 0 }} />

        <div className="mynk-wb-topbar__zone" onClick={(e) => e.stopPropagation()}>
          {/* Share + Copied — desktop top bar; touch uses overflow sheet */}
          {wbCaps.canShareLink && (
          <div className="mynk-wb-share-wrap mynk-wb-topbar__desktop-only">
            <button
              type="button"
              className={`mynk-wb-tb-btn${copyState === "copied" ? " mynk-wb-tb-btn--copied" : ""}`}
              title="Copy session link"
              onClick={handleCopyStudentLink}
              disabled={!syncUrl || copyState === "copying"}
              data-testid="wb-copy-student-link"
            >
              <WbIconShare />
              <span>{copyState === "copying" ? "…" : copyState === "copied" ? "Copied" : "Share"}</span>
            </button>
            <button
              type="button"
              className="mynk-wb-tb-btn mynk-wb-tb-btn--icon mynk-wb-share-caret"
              title="Share options"
              aria-label="Share options"
              aria-expanded={shareMenuOpen}
              disabled={!syncUrl}
              onClick={(e) => {
                e.stopPropagation();
                toggleMenu("share");
              }}
              data-testid="wb-share-options"
            >
              <span className="mynk-wb-share-chevron">▾</span>
            </button>
            {shareMenuOpen && (
              <div
                className="mynk-wb-share-dropdown"
                role="menu"
                aria-label="Share options"
                onClick={(e) => e.stopPropagation()}
              >
                <button
                  type="button"
                  role="menuitem"
                  className="mynk-wb-menu-item"
                  disabled={copyState === "copying"}
                  onClick={() => {
                    void handleCopyStudentLink();
                    setOpenMenu(null);
                  }}
                >
                  <span>Copy student join link</span>
                </button>
              </div>
            )}
          </div>
          )}

          {wbCaps.canShareLink && (
          <span className="mynk-wb-topbar__sep mynk-wb-topbar__desktop-only" aria-hidden />
          )}

          <WbTopBarMicControl
            audio={workspaceAudio}
            isMicMuted={liveAv.isMicMuted}
            onToggleMute={handleToggleMicWithRecordingMute}
            onAcquireMic={handleAcquireMic}
            onPickMicSlot={(slot) =>
              void liveAv.setMicDeviceBySlot(slot, { force: true })
            }
            disabled={!clientMounted || endingBusy || tutorMicLocked}
            describedByBanner={tutorMicLocked}
          />
          <WbTopBarCamControl
            isCamMuted={liveAv.isCamMuted}
            hasCamPermission={liveAv.hasCamPermission}
            onToggleCam={() => void handleTopBarCam()}
            videoDevices={liveAv.videoDevices ?? []}
            selectedPickerSlot={liveAv.pickedVideoCameraSlot}
            onPickCameraSlot={(slot) => void liveAv.setVideoCameraBySlot(slot)}
            isLive={liveAv.localVideoStream !== null}
            onRefreshDevices={() => void liveAv.refreshVideoDeviceList()}
            disabled={endingBusy}
          />

          <span className="mynk-wb-topbar__sep mynk-wb-topbar__desktop-only" aria-hidden />

          <WbUndoRedoButtons
            undoTestId="wb-undo"
            redoTestId="wb-redo"
            disabled={endingBusy}
            onUndo={() => triggerUndo()}
            onRedo={() => triggerRedo()}
          />

          {wbCaps.canInsertAssets && (
          <>
          <span
            className="mynk-wb-topbar__sep mynk-wb-topbar__inserts mynk-wb-topbar__desktop-only"
            aria-hidden
          />

          <div className="mynk-wb-topbar__zone mynk-wb-topbar__inserts mynk-wb-topbar__desktop-only">
            <PdfImageUploadButton
              excalidrawAPI={excalidrawAPI}
              whiteboardSessionId={whiteboardSessionId}
              studentId={studentId}
              disabled={endingBusy}
              integrate={pdfBoardIntegrate}
              chrome
            />
            <MathInsertButton
              excalidrawAPI={excalidrawAPI}
              whiteboardSessionId={whiteboardSessionId}
              studentId={studentId}
              disabled={endingBusy}
              chrome
            />
            <GraphInsertButton
              excalidrawAPI={excalidrawAPI}
              whiteboardSessionId={whiteboardSessionId}
              studentId={studentId}
              disabled={endingBusy}
              chrome
            />
          </div>
          </>
          )}

          <span className="mynk-wb-topbar__sep mynk-wb-topbar__desktop-only" aria-hidden />

          {renderGridToggleButton()}
          <WbRecenterViewButton onRecenter={recenterTutorView} />

          <div className="mynk-wb-topbar__desktop-only">
            <WbThemeToggle
              open={themeMenuOpen}
              onOpenChange={(v) => setOpenMenu(v ? "theme" : null)}
            />
          </div>
        </div>

        <div className="mynk-wb-topbar__zone mynk-wb-topbar__zone--trailing">
          {renderTopbarOverflowControl("wb-topbar-overflow")}
          {wbCaps.canEndSession && (() => {
            const endSessionLabel =
              endingState === "finalizing"
                ? finalizingOutboxState === "uploading" &&
                  finalizingSegmentCount > 0
                  ? "Saving your recording…"
                  : "Finalizing…"
                : endingState === "ending"
                  ? "Finalizing…"
                  : "End session";
            return (
              <div className="mynk-wb-end-confirm-wrap">
                <button
                  type="button"
                  className={`mynk-wb-tb-btn mynk-wb-tb-btn--primary${touchLayout ? " mynk-wb-tb-btn--end-touch" : ""}`}
                  onClick={() => {
                    if (endingBusy) return;
                    setShowEndConfirm(true);
                  }}
                  disabled={endingBusy}
                  data-testid="wb-end-session"
                  aria-label={endSessionLabel}
                  title={endSessionLabel}
                  aria-expanded={showEndConfirm}
                  aria-haspopup="dialog"
                >
                  {touchLayout ? (
                    <>
                      <WbIconEndSession size={14} />
                      <span className="mynk-wb-sr-only">{endSessionLabel}</span>
                    </>
                  ) : (
                    endSessionLabel
                  )}
                </button>
                {showEndConfirm && !endingBusy && (
                  <div
                    role="alertdialog"
                    aria-labelledby="wb-end-confirm-title"
                    aria-describedby="wb-end-confirm-body"
                    className="mynk-wb-end-confirm"
                    data-testid="wb-end-session-confirm"
                    onClick={(e) => e.stopPropagation()}
                  >
                    <p id="wb-end-confirm-title" className="mynk-wb-end-confirm__title">
                      End this session?
                    </p>
                    <p id="wb-end-confirm-body" className="mynk-wb-end-confirm__body">
                      You&apos;ll go to review to save your notes.
                    </p>
                    <div className="mynk-wb-end-confirm__actions">
                      <button
                        type="button"
                        className="mynk-wb-tb-btn mynk-wb-tb-btn--primary"
                        data-testid="wb-end-session-confirm-yes"
                        onClick={() => void handleEndSession()}
                      >
                        End session
                      </button>
                      <button
                        type="button"
                        className="mynk-wb-tb-btn"
                        data-testid="wb-end-session-confirm-cancel"
                        onClick={() => setShowEndConfirm(false)}
                      >
                        Keep going
                      </button>
                    </div>
                  </div>
                )}
              </div>
            );
          })()}
        </div>
      </header>
      )
      }
      toolStrip={
        <nav
          className={`mynk-wb-strip bg-card border-r border-border${stripCollapsed ? " mynk-wb-strip--collapsed" : ""}`}
          aria-label={stripCollapsed ? "Drawing tools (collapsed)" : "Drawing tools"}
          data-testid={
            role === "student"
              ? (stripCollapsed ? "wb-student-tool-strip-collapsed" : "wb-student-tool-strip")
              : (stripCollapsed ? "wb-tool-strip-collapsed" : "wb-tool-strip")
          }
          onClick={(e) => e.stopPropagation()}
        >
          <div className="mynk-wb-strip__tools">
            {renderToolStripButtons()}
            {showPropsChrome && !touchLayout && renderSidebarPropsCompact()}
          </div>
          <div className="mynk-wb-strip__spacer" />
          <div className="mynk-wb-strip__sep" aria-hidden />
          <WbToolBtn
            icon={
              <span
                className="mynk-wb-strip__collapse-icon"
                style={{ display: "inline-flex", transform: stripCollapsed ? "rotate(180deg)" : undefined }}
              >
                <WbIconCollapse size={14} />
              </span>
            }
            label={stripCollapsed ? "Expand tools" : "Collapse tools"}
            active={false}
            collapseControl
            onClick={() => setStripCollapsed((c) => !c)}
          />
        </nav>
      }
      canvas={
        <div
          ref={setWbCanvasRef}
          className="mynk-wb-canvas"
          data-testid={role === "student" ? "student-whiteboard-canvas-mount" : "tutor-whiteboard-canvas-mount"}
          onClick={() => {
            setOpenMenu(null);
          }}
          onContextMenuCapture={(event) => {
            // Right-click during multi-point line/arrow drawing finalizes the
            // stroke (same as Esc). Applies to both tutor and student roles.
            const api = excalidrawAPIRef.current;
            if (!api) return;
            const st = api.getAppState() as { multiElement?: unknown };
            if (st.multiElement == null) return;
            event.preventDefault();
            event.stopPropagation();
            triggerFinalize();
            console.debug(
              `[whiteboard] wbsid=${whiteboardSessionId} action=finalize-multipoint-line`
            );
          }}
        >
          {touchLayout && multipointActive && (
            <button
              type="button"
              className="mynk-wb-multipoint-done"
              data-testid="wb-multipoint-done"
              aria-label="Finish drawing"
              onClick={(e) => {
                e.stopPropagation();
                triggerFinalize();
              }}
            >
              Done
            </button>
          )}
          {/* Banners overlay */}
          <div className="mynk-wb-banners">
            {role === "student" && showLoadingGuardBanner && (
              <div
                role="alert"
                className="mynk-wb-canvas-banner"
                data-testid="student-excalidraw-loading-guard"
              >
                <p style={{ margin: 0 }}>Board is taking too long to load.</p>
                <div style={{ display: "flex", gap: 8, flexShrink: 0 }}>
                  <button type="button" className="btn" onClick={reloadFromGuard}>
                    Reload
                  </button>
                  <button type="button" className="btn" onClick={dismissStuckLoading}>
                    Dismiss
                  </button>
                </div>
              </div>
            )}
            {role === "student" && showBoardWaitBanner && (
              <div
                role="status"
                className="mynk-wb-canvas-banner"
                data-testid="student-board-sync-wait-banner"
              >
                <p style={{ margin: 0 }}>
                  The board is still empty after several seconds. Try reload — or ask
                  your tutor to draw or switch a page.
                </p>
                <div style={{ display: "flex", gap: 8, flexShrink: 0 }}>
                  <button
                    type="button"
                    className="btn"
                    onClick={() => window.location.reload()}
                  >
                    Reload
                  </button>
                  <button
                    type="button"
                    className="btn"
                    onClick={() => setDismissedBoardWaitNotice(true)}
                  >
                    Dismiss
                  </button>
                </div>
              </div>
            )}
            {role === "student" &&
              studentMaterialNotice !== "none" &&
              !dismissedStudentMaterialNotice && (
                <div
                  role="status"
                  className="mynk-wb-canvas-banner mynk-wb-canvas-banner--warn"
                  data-testid="student-material-safeguards-banner"
                >
                  <p style={{ margin: 0 }}>
                    {studentMaterialNotice === "load"
                      ? "We couldn't load a worksheet or image. Check your network or ask your tutor to re-insert the file."
                      : "A drawing on the board can't be shared with a file link. Ask your tutor to add the material using the insert buttons."}
                  </p>
                  <button
                    type="button"
                    className="btn"
                    onClick={() => setDismissedStudentMaterialNotice(true)}
                  >
                    Dismiss
                  </button>
                </div>
              )}
            {phaseActive ? recordingOffBanner : null}
            {audioDraftRecovery && (
              <Banner
                tone="info"
                testId="wb-audio-draft-recovery-banner"
                onDismiss={() => setAudioDraftRecovery(null)}
              >
                {audioRecoveryBannerHeadline(
                  estimatedDurationSecFromDraft(audioDraftRecovery)
                )}{" "}
                {AUDIO_RECOVERY_QUEUED_COPY}
              </Banner>
            )}
            {audioDraftRecoveryFailed && (
              <Banner
                tone="warning"
                testId="wb-audio-draft-recovery-failed-banner"
                onDismiss={() => setAudioDraftRecoveryFailed(null)}
              >
                {audioRecoveryFailedMessage(
                  estimatedDurationSecFromDraft(audioDraftRecoveryFailed)
                )}
              </Banner>
            )}
            {presence.bannerMessage && (
              <Banner tone="warning" testId="wb-recording-autopause-banner">
                {presence.bannerMessage}
              </Banner>
            )}
            {splitBrainActive && !presence.bannerMessage && (
              <Banner tone="warning" testId="wb-split-brain-banner">
                {recordingActive
                  ? "Student's video connection lost — recording paused until the call reconnects."
                  : "Student's video connection lost — Waiting for your student's connection to come back."}
              </Banner>
            )}
            {copyState === "error" && copyError && (
              <Banner tone="error" onDismiss={() => setCopyState("idle")}>
                Could not copy student link: {copyError}
              </Banner>
            )}
            {peerImageMaterialNotice !== "none" && (
              <Banner
                tone="warning"
                testId="wb-peer-material-notice"
                onDismiss={() => setPeerImageMaterialNotice("none")}
              >
                {peerImageMaterialNotice === "load" ? (
                  <>
                    Couldn&apos;t load a shared image. Re-insert the worksheet
                    with PDF/image if the board looks wrong.
                  </>
                ) : (
                  <>
                    A pasted image has no file link. Re-inserting from PDF/image
                    is more reliable for shared viewing.
                  </>
                )}
              </Banner>
            )}
            {endingState === "error" && endingError && (
              <Banner
                tone="error"
                onDismiss={() => {
                  setEndingState("idle");
                  setEndingError(null);
                }}
              >
                {endingError}
              </Banner>
            )}
            {recorder.checkpointStatus === "error" && recorder.checkpointError && (
              <Banner tone="warning">
                We couldn&apos;t save a backup of your board — still recording in
                this tab. We&apos;ll try again automatically.
              </Banner>
            )}
            {role === "tutor" &&
              recorder.resumePrompt &&
              !initialPersistedState && (
              <Banner tone="info" testId="wb-board-draft-recovery-banner">
                We found an unsaved draft of your board from{" "}
                {new Date(recorder.resumePrompt.startedAt).toLocaleString()} (~
                {formatDuration(recorder.resumePrompt.durationMs)} of work).{" "}
                <button
                  type="button"
                  className="btn"
                  style={{ marginLeft: 8 }}
                  disabled={!excalidrawAPI}
                  onClick={() => void handleAcceptCheckpointResume()}
                >
                  Load draft into board
                </button>
                <button
                  type="button"
                  className="btn"
                  style={{ marginLeft: 4 }}
                  onClick={() => void recorder.declineResume()}
                >
                  Discard
                </button>
              </Banner>
            )}
          </div>

          {/* Board-ending overlay — covers the canvas the moment End is confirmed
              so neither tutor nor student can draw during finalization. Positioned
              absolutely over the entire canvas area. data-testid target for Playwright. */}
          {endingState !== "idle" && (
            <div
              data-testid="wb-board-ending-overlay"
              aria-label="Session is ending"
              style={{
                position: "absolute",
                inset: 0,
                zIndex: 10,
                background: "var(--overlay-scrim)",
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                pointerEvents: "all",
                cursor: "not-allowed",
              }}
            />
          )}

          {/* Excalidraw canvas — zenModeEnabled hides native chrome */}
          <ExcalidrawDynamic
            style={{ width: "100%", height: "100%" }}
            zenModeEnabled
            onChange={handleExcalidrawChange}
            excalidrawAPI={(api: unknown) => {
              const like = api as ExcalidrawApiLike;
              excalidrawAPIRef.current = like;
              setExcalidrawAPI(like);
              registerWbE2eSceneBridge(role, like);
            }}
            theme={excalidrawTheme}
            UIOptions={{
              canvasActions: { saveToActiveFile: false, loadScene: false },
            }}
            validateEmbeddable={validateExcalidrawEmbeddable}
            renderEmbeddable={renderGraphEmbeddable}
            onLinkOpen={handleExcalidrawLinkOpen}
            isCollaborating={Boolean(sync && syncUrl)}
            onPointerUpdate={handlePointerUpdate}
            initialData={{
              appState: {
                currentItemRoughness: 0,
                currentItemRoundness: "sharp",
                currentItemStrokeWidth: 0.5,
                currentItemStrokeColor: initialWbStrokeColor,
                gridModeEnabled: false,
              },
            }}
          />

          <WhiteboardDebugHud
            role={role}
            syncOn={role === "student" ? !independentView : Boolean(syncUrl)}
            activePageId={role === "student" ? studentActivePageId : activePageId}
            excalidrawAPI={excalidrawAPI}
            telemetry={followDebugTelemetry}
            canvasMountRef={wbCanvasRef}
          />

          {role === "student" && !independentView ? (
            <WbViewLockedIndicator onUnlock={() => setIndependentView(true)} />
          ) : null}

          {orgForceEnd ? <WbOrgForceEndPill sentence={orgForceEnd.sentence} /> : null}

          <WbGhostViewportOverlay
            excalidrawAPI={excalidrawAPI}
            activePageId={
              role === "student" ? studentActivePageId : activePageId
            }
            peerView={peerPageView}
            label={role === "tutor" ? "Student view" : "Tutor view"}
          />

          <WbCollaboratorCursorScale />

          <WbSessionChat
            chatAvailable={sessionChat.chatAvailable}
            messages={sessionChat.messages}
            onSend={sessionChat.send}
            viewerRole={role}
            tutorName={tutorName}
            studentName={studentName}
          />

          {/* SR-04 — AV cluster */}
          <WbAVCluster
            layoutMode={layoutMode}
            isMicMuted={liveAv.isMicMuted}
            isCamMuted={liveAv.isCamMuted}
            onToggleMic={liveAv.toggleMic}
            onToggleCam={() => void handleTopBarCam()}
            disabled={role === "student" ? studentAvPickerDisabled : endingBusy}
            camDisabled={liveAv.hasCamPermission === "denied"}
            participants={liveAv.participants}
            localTile={{
              peerId: localPeerId,
              role,
              label: chromeLocalTileLabel,
              audioStream: liveAv.localAudioStream,
              videoStream: liveAv.localVideoStream,
              isMicMuted: liveAv.isMicMuted,
              isCamMuted: liveAv.isCamMuted,
            }}
            onReconnect={liveAv.reconnectPeer}
            testId={role === "student" ? "wb-student-av-row" : "wb-tutor-av-row"}
            resolveLabel={(participant) =>
              resolveParticipantLabel(participant, {
                studentName,
                tutorName,
                totalRemotePeers: liveAv.participants.length,
              })
            }
          />

          {/* Touch props bottom sheet — moved to chrome root (TM-13) */}

          {role === "tutor" && debugOverlayVisible && (
            <div className="mynk-wb-debug-footer" aria-hidden>
              wbsid={whiteboardSessionId.slice(0, 8)} · events={recorder.eventCount} ·
              rec={formatDuration(recorder.durationMs)} · {recorder.checkpointStatus}
              {recorder.lastCheckpointAt
                ? ` (${new Date(recorder.lastCheckpointAt).toLocaleTimeString()})`
                : ""}
            </div>
          )}
        </div>
      }
      propsMobileBar={touchLayout && showPropsChrome ? (
        <div className="mynk-wb-props-mobile-bar">
          <button
            type="button"
            className="mynk-wb-props-mobile-btn"
            onClick={(e) => {
              e.stopPropagation();
              toggleMenu("props");
            }}
            aria-label="Stroke properties — tap to expand"
          >
            <span
              className="mynk-wb-summary-swatch"
              style={{
                backgroundColor: inkDisplayHex(strokeColor, excalidrawTheme),
              }}
            />
            <span className="mynk-wb-summary-stroke" aria-hidden>
              <StrokeWidthIcon
                lineH={
                  WB_STROKE_WIDTHS.find((w) => w.value === strokeWidth)?.lineH ?? 2
                }
              />
            </span>
            {showRoughnessChrome && (
              <span
                className="mynk-wb-summary-chip"
                title={roughnessLabel}
                aria-label={roughnessLabel}
                style={{ padding: "2px 4px", background: "transparent" }}
              >
                <RoughnessIcon level={roughness as 0 | 1 | 2} />
              </span>
            )}
            {showRoundnessChrome && (
              <span
                className="mynk-wb-summary-chip"
                title={roundnessLabel}
                aria-label={roundnessLabel}
                style={{ padding: "2px 4px", background: "transparent" }}
              >
                <SharpnessIcon type={roundness} />
              </span>
            )}
            <span style={{ marginLeft: "auto", fontSize: 11, color: "var(--text-muted)" }}>
              Colors &amp; styles
            </span>
          </button>
        </div>
      ) : null}
      bottomToolbar={touchLayout ? (
      <nav
        className="mynk-wb-bottom-toolbar"
        aria-label="Drawing tools (mobile)"
        data-testid="wb-bottom-toolbar"
        onClick={(e) => e.stopPropagation()}
      >
        {renderToolStripButtons(true)}
      </nav>
      ) : undefined}
      boardTabStrip={
      <footer
        className="mynk-wb-pagestrip bg-card border-t border-border"
        aria-label="Boards"
      >
        <WbModifierHints activeTool={activeToolType} />
        <BoardTabStrip
          pageList={chromePageList}
          activePageId={role === "student" ? (studentActivePageIdRef.current ?? activePageId) : activePageId}
          disabled={endingBusy}
          readOnly={role === "student"}
          maxPages={20}
          onSelectPage={role === "student" ? undefined : (id) => void selectTutorPage(id)}
          onAddPage={role === "student" ? undefined : addTutorPage}
          onDeletePage={role === "student" ? undefined : removeTutorPage}
          onRenamePage={role === "student" ? undefined : renameTutorPage}
          testId={role === "student" ? "wb-student-page-strip" : undefined}
        />
      </footer>
      }
      actionSheets={
        <>
          {touchLayout ? (
        <WbChromeErrorBoundary>
          <>
            <WbActionSheetBackdrop open={touchSheetOpen} onDismiss={dismissTouchSheets} />
            <WbActionSheet
              open={openMenu === "props"}
              onDismiss={dismissTouchSheets}
              ariaLabel="Stroke properties"
              testId="wb-props-sheet"
            >
              <WbStrokePropsPanel
                strokeColor={strokeColor}
                strokeWidth={strokeWidth}
                opacity={opacity}
                roughness={roughness}
                roundness={roundness}
                moreStylesOpen={moreStylesOpen}
                inkHex={excalidrawTheme === "dark" ? EXCALIDRAW_STROKE_DARK_HEX : EXCALIDRAW_STROKE_HEX}
                onStrokeChange={updateStrokeStyle}
                onMoreStylesToggle={() => setMoreStylesOpen((p) => !p)}
                onRoughnessChange={(r) => updateStrokeStyle({ roughness: r })}
                onRoundnessChange={updateRoundness}
                showRoughness={showRoughnessChrome}
                showRoundness={showRoundnessChrome}
              />
            </WbActionSheet>
            <WbActionSheet
              open={openMenu === "shapes"}
              onDismiss={dismissTouchSheets}
              ariaLabel="Shape tools"
              testId="wb-shapes-sheet"
            >
              {renderShapesSheetItems()}
            </WbActionSheet>
            <WbActionSheet
              open={openMenu === "more"}
              onDismiss={dismissTouchSheets}
              ariaLabel="More drawing options"
              testId="wb-more-sheet"
            >
              <div className="mynk-wb-action-sheet__menu-list">{renderOverflowMenuItems(true)}</div>
            </WbActionSheet>
          </>
        </WbChromeErrorBoundary>
          ) : null}
          <WbGraphExprTray />
        </>
      }
    />
    </GraphPhoneTrayProvider>
    {/* Waiting-room overlay — rendered OVER the board; board stays mounted so
        A/V mesh is continuous. Dismissed when phaseActive flips to true
        (tutor clicks Start → activateSessionLive sets sessionPhase=ACTIVE). */}
    {!phaseActive && (
      <WaitingRoomOverlay
        role={role}
        sessionMode={overlaySessionMode}
        studentConnected={overlayStudentConnected}
        tutorName={tutorName}
        studentLabel={studentName || "your student"}
        canStart={overlayCanStart}
        isStarting={isStarting}
        startError={sessionStartError}
        onStart={() => void activateSessionLive(overlaySessionMode)}
        onSessionModeChange={(m) => {
          setSessionMode(m);
          setModeChosen(true);
        }}
        onlineBlockedReason={role === "tutor" ? onlineBlockedReason : null}
        recordingOffNotice={phaseActive ? null : recordingOffBanner}
        startBlockedMessage={
          role === "tutor" && startBlockedReason
            ? entryRefusalMessage(startBlockedReason, studentName)
            : null
        }
        micControlNode={overlayMicNode}
        camControlNode={overlayCamNode}
        micPickerNode={overlayMicPickerNode}
        camPickerNode={overlayCamPickerNode}
        avTilesNode={overlayAVTilesNode}
        onCopyStudentLink={role === "tutor" ? handleCopyStudentLink : undefined}
        copyStudentLinkState={copyState}
        copyStudentLinkDisabled={!syncUrl || copyState === "copying"}
        themeToggleNode={<WbThemeToggle />}
        onCancel={role === "tutor" ? handleCancelPendingSession : undefined}
        onLeave={role === "student" ? handleStudentExit : undefined}
        cancelError={cancelError}
        isCancelling={isCancelling}
        actionsEnabled={clientMounted}
        showCancelConfirm={showCancelConfirm}
        onShowCancelConfirmChange={setShowCancelConfirm}
      />
    )}
    </WbRoleProvider>
  );
}

function Banner({
  tone,
  children,
  onDismiss,
  testId,
}: {
  tone: "error" | "warning" | "info";
  children: React.ReactNode;
  onDismiss?: () => void;
  testId?: string;
}) {
  const palette = {
    error: { bg: "var(--error-soft)", border: "var(--error-border)" },
    warning: { bg: "var(--warning-soft)", border: "var(--warning-border)" },
    info: { bg: "var(--info-soft)", border: "var(--info-border)" },
  }[tone];
  return (
    <div
      role={tone === "error" ? "alert" : "status"}
      id={testId}
      data-testid={testId}
      className="card"
      style={{
        padding: "10px 14px",
        background: palette.bg,
        border: `1px solid ${palette.border}`,
        display: "flex",
        alignItems: "center",
        justifyContent: "space-between",
        gap: 12,
      }}
    >
      <div style={{ fontSize: 13 }}>{children}</div>
      {onDismiss && (
        <button
          type="button"
          className="btn"
          aria-label="Dismiss"
          onClick={onDismiss}
        >
          ×
        </button>
      )}
    </div>
  );
}
