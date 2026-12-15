"use client";

/**
 * Single participant tile — Phase 4c shipped, Phase 4d polished.
 *
 * Renders one entry from `useLiveAV().participants[]` (remote) or a
 * synthetic local-tile descriptor (tutor's own preview). Audio +
 * video element wiring, connection-state pill, cam-off placeholder.
 *
 * Audio-doubling avoidance (unchanged from 4c):
 *
 *   - `<video>` is always rendered with `muted` so its audio track
 *     (which is the same RTP source as the audioStream below) does
 *     not play through the page. This is the trap called out in the
 *     Phase 4b handoff.
 *
 *   - `<audio autoplay>` plays the dedicated audioStream. Remote
 *     audio comes from here ONLY, so there's no double playback at
 *     different decoder latencies (the cause of perceptible echo on
 *     low-end hardware).
 *
 *   - On the LOCAL tile, the host passes `isLocal=true` which also
 *     omits the `<audio>` element entirely. Playing one's own mic
 *     back into one's own speakers is a guaranteed feedback loop.
 *
 * Phase 4d additions:
 *
 *   - Connection-state pill mapping moved to
 *     `connection-state-mapping.ts` (testable in isolation; copy +
 *     colour updated per the polish bullet — `connected` no longer
 *     renders a green badge to reduce visual noise; `disconnected`
 *     reads "Reconnecting…" instead of the raw ICE state; `failed`
 *     surfaces an explicit Retry button).
 *
 *   - Cam-off placeholder now shows initials in a deterministic
 *     colour circle (via `initials-from-label.ts`) instead of the
 *     plain "Camera off" text. The "Waiting for video…" copy is
 *     preserved for the still-connecting case so the tutor can tell
 *     "their cam is off" from "we're still negotiating".
 *
 * `srcObject` is assigned via a ref-effect rather than the React
 * `srcObject` prop because (a) React 18 still treats the
 * `srcObject` prop as a string for legacy types in some setups, and
 * (b) re-assigning the same MediaStream is a no-op in browsers,
 * which is the cheapest update path.
 */

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";

import type { AvParticipant } from "@/hooks/useLiveAV";
import {
  getConnectionStatePill,
  SELF_STATE,
  shouldHidePill,
  type ConnectionStateColor,
} from "@/components/av/connection-state-mapping";
import {
  getDeterministicColorFromPeerId,
  getInitialsFromLabel,
} from "@/components/av/initials-from-label";
import { WbIconCamera, WbIconMic } from "@/components/whiteboard/chrome/wb-icons";
import { afterToggleRefreshHover } from "@/lib/refresh-hover-under-pointer";
import { hasPresentableVideoTrack } from "@/lib/av/video-track-presentable";

/** Same on the server and the first client render. The real peer id is sessionStorage-backed and must not be in the hydrated HTML. */
const PEER_ID_UNTIL_HYDRATED = "pending";

function useHydratedDomPeerId(peerId: string): string {
  const [ready, setReady] = useState(false);
  useEffect(() => {
    setReady(true);
  }, []);
  return ready ? peerId : PEER_ID_UNTIL_HYDRATED;
}

/**
 * Subset of `AvParticipant` the tile actually reads. The host passes
 * a remote participant verbatim, or a synthetic descriptor for the
 * local tile (no peerConnectionState — local always "connected" to
 * itself, by definition).
 */
export type AVTileParticipant =
  | (AvParticipant & { isLocal?: false })
  | {
      peerId: string;
      role: "tutor" | "student";
      label?: string;
      audioStream: MediaStream | null;
      videoStream: MediaStream | null;
      isLocal: true;
    };

/** Mic/cam toggles overlaid on the local preview tile (self only). */
export type AVTileLocalMediaControls = {
  onToggleMic: () => void;
  onToggleCam: () => void;
  disabled?: boolean;
  camDisabled?: boolean;
};

export type AVTileProps = {
  participant: AVTileParticipant;
  /**
   * When true, this is the host's own preview tile. The `<audio>`
   * element is omitted (no self-echo) and the video is mirrored
   * horizontally so it reads like a mirror, matching every other
   * video call app.
   */
  isLocal?: boolean;
  /**
   * When true, the local mic / cam are muted by the host. Used only
   * for the local tile to show a small overlay; remote-tile mute
   * state is reflected via the audioStream/videoStream becoming
   * null (or empty tracks) rather than this prop.
   */
  localMicMuted?: boolean;
  localCamMuted?: boolean;
  /**
   * Optional callback fired when the user clicks the "Retry" button
   * on a tile whose connection has terminally failed. Closure over
   * the peerId, so the host can pass `() => liveAv.reconnectPeer(peerId)`
   * directly. When omitted, the Retry affordance is hidden (e.g.
   * tests that render a failed tile without a recovery path).
   */
  onReconnect?: () => void;
  /**
   * Optional data-testid passthrough so workspace + student dom
   * tests can grab a specific tile when multiple are rendered.
   */
  testId?: string;
  /**
   * When set on the local tile, renders mic/cam toggles as an overlay
   * on the self preview (not a shared cluster footer — avoids "controls
   * for the other person" confusion).
   */
  localMediaControls?: AVTileLocalMediaControls;
};

/**
 * Tile component. Encapsulates the audio + video element wiring and
 * the state pill. Layout-only — host slots tiles into a panel via
 * `AVTilesPanel`.
 */
export function AVTile({
  participant,
  isLocal,
  localMicMuted,
  localCamMuted,
  onReconnect,
  testId,
  localMediaControls,
}: AVTileProps) {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const tileBodyRef = useRef<HTMLDivElement | null>(null);
  /**
   * True when the browser refused to autoplay the remote audio
   * element. iOS Safari and Chrome Android frequently block
   * `<audio autoPlay>` for inbound remote streams even after the
   * user has tapped "Allow mic" on the same page — the gesture
   * token is per-element on some implementations, and the audio
   * element is created AFTER the gesture by React. We surface a
   * one-tap "Tap to hear audio" overlay so the student can recover
   * without us having to add a global "click anywhere to enable
   * audio" interstitial.
   */
  const [audioBlocked, setAudioBlocked] = useState(false);
  /**
   * Stream+track identity whose `<video>` has reported `videoWidth > 0`.
   * A mismatch (new stream or new track) means we have no frame evidence yet.
   */
  const [paintedVideoKey, setPaintedVideoKey] = useState("");
  const domPeerId = useHydratedDomPeerId(participant.peerId);

  useEffect(() => {
    const el = videoRef.current;
    if (!el) return;
    el.srcObject = participant.videoStream ?? null;
    if (!participant.videoStream) return;
    // Mechanism B (part 1): forced synchronous layout flush immediately after
    // srcObject assignment. Reading offsetHeight forces the browser to compute
    // layout geometry for this element right now, giving the compositor concrete
    // pixel dimensions before the deferred play() call. This is the same
    // technique as reading a layout property to "cancel" a CSS batching optimisation.
    void el.offsetHeight;
    // Belt-and-suspenders explicit play() after srcObject assignment.
    //
    // Root fix for "black video until manual resize" is the key-remount below
    // (videoKey): when videoStream arrives, React mounts a fresh <video> that
    // starts life as display:block, which wires Chrome's compositor immediately.
    // This double-RAF play() guards against browsers that do not auto-start a
    // muted autoPlay video without an explicit play() call, and against any
    // remaining timing edge cases on the freshly-mounted element.
    const stream = participant.videoStream;
    let innerRaf: number | null = null;
    const outerRaf = requestAnimationFrame(() => {
      innerRaf = requestAnimationFrame(() => {
        const cur = videoRef.current;
        if (!cur || cur.srcObject !== stream) return;
        const p =
          typeof cur.play === "function"
            ? (cur.play() as Promise<void> | undefined)
            : undefined;
        p?.catch(() => {});
      });
    });
    return () => {
      cancelAnimationFrame(outerRaf);
      if (innerRaf !== null) cancelAnimationFrame(innerRaf);
    };
  }, [participant.videoStream]);

  // Frame evidence, not `track.muted`. A receiver track exists before any RTP,
  // and after a reload `muted` can stay true while frames flow (G1). Keep the
  // <video> mounted at display:block (Chrome wires the compositor only on a
  // visible element) and cover it until videoWidth > 0. Do not time this off
  // `muted` — that flag lies. A new stream or track id drops the evidence.
  const videoFrameKey = (() => {
    const stream = participant.videoStream;
    if (!stream) return "";
    const ids = stream
      .getVideoTracks()
      .map((t, i) => (t.id && t.id.length > 0 ? t.id : `idx${i}`));
    return `${stream.id}|${ids.join(",")}`;
  })();
  const videoFrameKeyRef = useRef(videoFrameKey);
  videoFrameKeyRef.current = videoFrameKey;
  const hasFrameEvidence =
    videoFrameKey !== "" && paintedVideoKey === videoFrameKey;

  useEffect(() => {
    const el = videoRef.current;
    const key = videoFrameKey;
    if (!el || !key) return;
    const mark = () => {
      if (videoFrameKeyRef.current !== key) return;
      if (videoRef.current !== el) return;
      if (el.videoWidth > 0) setPaintedVideoKey(key);
    };
    el.addEventListener("loadeddata", mark);
    el.addEventListener("resize", mark);
    const withRvfc = el as HTMLVideoElement & {
      requestVideoFrameCallback?: (cb: () => void) => number;
      cancelVideoFrameCallback?: (handle: number) => void;
    };
    let rvfcHandle: number | null = null;
    const armRvfc = () => {
      if (typeof withRvfc.requestVideoFrameCallback !== "function") return;
      rvfcHandle = withRvfc.requestVideoFrameCallback(() => {
        mark();
        // A callback can land before the element has a non-zero width.
        // Re-arm only while this stream still has no frame evidence.
        if (
          videoRef.current === el &&
          videoFrameKeyRef.current === key &&
          el.videoWidth <= 0
        ) {
          armRvfc();
        }
      });
    };
    armRvfc();
    mark();
    return () => {
      el.removeEventListener("loadeddata", mark);
      el.removeEventListener("resize", mark);
      if (
        rvfcHandle !== null &&
        typeof withRvfc.cancelVideoFrameCallback === "function"
      ) {
        withRvfc.cancelVideoFrameCallback(rvfcHandle);
      }
    };
  }, [videoFrameKey]);

  // Mechanism B (part 2): ResizeObserver-driven reflow + play().
  //
  // Fires when the video tile's layout box grows from zero to a concrete non-zero
  // size. This catches the case where srcObject was assigned while the cluster was
  // still in CSS-flex auto height (no concrete pixel box) — Mechanism A fixes that
  // via a cluster-level state change, but the observer here is an independent
  // last-resort: the moment the element gets a real bounding box we force another
  // layout flush and call play().  One-shot: disconnects after the first non-zero
  // entry so it does not loop on every subsequent resize.
  useEffect(() => {
    const el = videoRef.current;
    if (!el || !participant.videoStream) return;
    // ResizeObserver is not available in jsdom; guard so tests can run without it.
    if (typeof ResizeObserver === "undefined") return;
    const stream = participant.videoStream;
    const ro = new ResizeObserver((entries) => {
      for (const entry of entries) {
        if (entry.contentRect.width > 0 && entry.contentRect.height > 0) {
          ro.disconnect();
          const cur = videoRef.current;
          if (!cur || cur.srcObject !== stream) break;
          void cur.offsetHeight;
          (cur.play?.() as Promise<void> | undefined)?.catch(() => {});
          break;
        }
      }
    });
    ro.observe(el);
    return () => {
      ro.disconnect();
    };
  }, [participant.videoStream]);

  useEffect(() => {
    const el = audioRef.current;
    if (!el) return;
    el.srcObject = participant.audioStream ?? null;
    setAudioBlocked(false);
    if (!participant.audioStream) return;
    // Explicit play() in addition to the autoPlay attribute. Mobile
    // browsers ignore autoPlay for non-muted media even with a prior
    // user gesture in many cases; calling play() returns a promise
    // we can catch on rejection and surface an unblock UI.
    const playPromise =
      typeof el.play === "function"
        ? (el.play() as Promise<void> | undefined)
        : undefined;
    if (playPromise && typeof playPromise.catch === "function") {
      playPromise.catch((err) => {
        // NotAllowedError / AbortError are the autoplay-block cases;
        // log so the tutor can see in the student's mobile console
        // why the audio is silent.
        // eslint-disable-next-line no-console
        console.warn(
          `[av-tile] peer=${participant.peerId} audio autoplay blocked: ${
            (err as Error)?.name ?? "?"
          }: ${(err as Error)?.message ?? String(err)}`
        );
        setAudioBlocked(true);
      });
    }
  }, [participant.audioStream, participant.peerId]);

  const handleTapToHear = useCallback(() => {
    const el = audioRef.current;
    if (!el) return;
    const playPromise =
      typeof el.play === "function"
        ? (el.play() as Promise<void> | undefined)
        : undefined;
    if (playPromise && typeof playPromise.then === "function") {
      playPromise
        .then(() => setAudioBlocked(false))
        .catch((err) => {
          // eslint-disable-next-line no-console
          console.warn(
            `[av-tile] peer=${participant.peerId} audio tap-to-hear still blocked: ${
              (err as Error)?.name ?? "?"
            }: ${(err as Error)?.message ?? String(err)}`
          );
        });
    } else {
      setAudioBlocked(false);
    }
  }, [participant.peerId]);

  const isLocalTile = isLocal === true || participant.isLocal === true;

  // Key-remount: when videoStream transitions null → non-null for the FIRST time
  // (or after a genuine new stream arrives), produce a different key so React
  // replaces the <video> element with a fresh instance that starts life as
  // display:block. Chrome only wires the compositor pipeline on freshly mounted
  // visible video elements; transitioning an existing display:none element to
  // display:block does NOT trigger that wiring until a subsequent layout event.
  //
  // Stabilization (Fix 2.3): during renegotiation a participant's videoStream
  // briefly goes null → stream (same stream id) as hasVideoTrack flips. Without
  // stabilization the key changes null→stream→null→stream, producing a visible
  // flash as the <video> element remounts. We hold the last known non-null stream
  // id in a ref so a TEMPORARY null transition keeps the same key (no remount)
  // while a FIRST-TIME null→stream or a genuinely new stream still produces a
  // different key (triggering the needed compositor-wire remount).
  const lastVideoStreamIdRef = useRef<string | null>(null);
  if (participant.videoStream?.id != null) {
    lastVideoStreamIdRef.current = participant.videoStream.id;
  }
  // "vid-inactive" (no prior stream) vs stream id for remount on first arrival;
  // stays at the last stream id during brief null windows to avoid flash.
  const videoKey =
    participant.videoStream?.id ??
    lastVideoStreamIdRef.current ??
    "vid-inactive";

  const pill = useMemo(() => {
    if (isLocalTile) return getConnectionStatePill(SELF_STATE, SELF_STATE);
    const remote = participant as AvParticipant;
    return getConnectionStatePill(
      remote.peerConnectionState,
      remote.iceConnectionState
    );
  }, [
    isLocalTile,
    (participant as AvParticipant).peerConnectionState,
    (participant as AvParticipant).iceConnectionState,
  ]);

  const labelText =
    participant.label && participant.label.trim().length > 0
      ? participant.label
      : participant.role === "tutor"
        ? "Tutor"
        : "Student";

  // A muted remote cam still carries a disabled video track — treat as cam-off
  // so initials render instead of a black <video> frame. When the peer
  // presence-signaled `camOn === false`, trust that over inbound track state
  // (remote track enabled/muted does not propagate reliably to receivers).
  // When the stream IS presentable (including camOn===true while the receiver
  // track is still muted), keep the video mounted but show "Waiting for
  // video…" until a decoded frame arrives. `track.muted` is not that signal.
  const remoteParticipant = !isLocalTile ? (participant as AvParticipant) : null;
  const remoteReportsCamOff = remoteParticipant?.camOn === false;
  const hasActiveVideoTrack =
    !remoteReportsCamOff &&
    hasPresentableVideoTrack(participant.videoStream, remoteParticipant?.camOn);
  const localCamHeldOff = isLocalTile && localCamMuted === true;
  const awaitingFirstFrame =
    hasActiveVideoTrack && !hasFrameEvidence && !localCamHeldOff;
  const showCamPlaceholder =
    remoteReportsCamOff ||
    !hasActiveVideoTrack ||
    awaitingFirstFrame ||
    localCamHeldOff;

  const remote = remoteParticipant;
  const remoteAwaitingVideo =
    awaitingFirstFrame ||
    (!!remote &&
      !hasActiveVideoTrack &&
      remote.camOn !== false &&
      (remote.peerConnectionState === "connecting" ||
        remote.peerConnectionState === "new"));

  const palette: Record<
    ConnectionStateColor,
    { bg: string; fg: string; dot: string }
  > = {
    green: {
      bg: "var(--success-soft)",
      fg: "var(--badge-success-fg-on-dark)",
      dot: "var(--badge-success-fg-on-dark)",
    },
    amber: {
      bg: "var(--warning-soft)",
      fg: "var(--badge-warning-fg-on-dark)",
      dot: "var(--badge-warning-fg-on-dark)",
    },
    red: {
      bg: "var(--error-soft)",
      fg: "var(--badge-error-fg-on-dark)",
      dot: "var(--badge-error-fg-on-dark)",
    },
    grey: {
      bg: "var(--badge-neutral-bg)",
      fg: "var(--badge-neutral-fg-on-dark)",
      dot: "var(--badge-neutral-dot)",
    },
    blue: {
      bg: "var(--info-soft)",
      fg: "var(--badge-info-fg-on-dark)",
      dot: "var(--badge-info-fg-on-dark)",
    },
  };
  const pillPaletteAttr = JSON.stringify(
    Object.fromEntries(
      Object.entries(palette).map(([name, colors]) => [name, { bg: colors.bg, fg: colors.fg }])
    )
  );
  const p = palette[pill.color];

  const placeholderInitials = useMemo(
    () => getInitialsFromLabel(labelText, participant.role),
    [labelText, participant.role]
  );
  const placeholderColor = useMemo(
    () => getDeterministicColorFromPeerId(domPeerId),
    [domPeerId]
  );

  const pillHidden = shouldHidePill(pill);

  // Mechanism B (part 3 — placeholder reflow): force a layout flush when the tile
  // is in cam-off/initials/awaiting-video mode and Mechanism A has just given the
  // cluster a concrete height. Without this, layout batching can leave the
  // absolute-positioned placeholder <div> with zero computed height until the
  // next manual resize. Reading offsetHeight from the tile body forces the browser
  // to compute layout so the placeholder paints correctly.
  //
  // NOTE: jsdom blind spot — offsetHeight is always 0 in jsdom; this effect is
  // only observable in a real browser. The hardware smoke is the gate.
  useLayoutEffect(() => {
    if (!showCamPlaceholder) return;
    const el = tileBodyRef.current;
    if (!el) return;
    void el.offsetHeight;
  }, [showCamPlaceholder]);

  return (
    <div
      data-testid={testId ?? `av-tile-${domPeerId}`}
      data-peer-id={domPeerId}
      data-role={participant.role}
      data-is-local={isLocalTile ? "true" : "false"}
      data-state-kind={pill.kind}
      data-av-pill-palette={pillPaletteAttr}
      {...(remoteParticipant
        ? {
            "data-cam-on":
              remoteParticipant.camOn === true
                ? "true"
                : remoteParticipant.camOn === false
                  ? "false"
                  : "unknown",
          }
        : {})}
      style={{
        display: "flex",
        flexDirection: "column",
        width: 160,
        background: "var(--surface-tile)",
        color: "white",
        borderRadius: 8,
        overflow: "hidden",
        position: "relative",
      }}
    >
      <div
        ref={tileBodyRef}
        style={{
          position: "relative",
          width: "100%",
          aspectRatio: "4 / 3",
          background: "var(--surface-tile-solid)",
          overflow: "hidden",
        }}
      >
        <video
          key={videoKey}
          ref={videoRef}
          autoPlay
          muted
          playsInline
          data-testid={`av-tile-video-${domPeerId}`}
          style={{
            position: "absolute",
            inset: 0,
            width: "100%",
            height: "100%",
            objectFit: "cover",
            transform: isLocalTile ? "scaleX(-1)" : undefined,
            // display:none never wires Chrome's compositor (black until a
            // later resize). While the first frame is still missing, stay
            // display:block and opacity:0; the placeholder paints on top.
            display:
              showCamPlaceholder && !awaitingFirstFrame ? "none" : "block",
            opacity: awaitingFirstFrame ? 0 : 1,
          }}
        />
        {showCamPlaceholder &&
          (remoteAwaitingVideo ? (
            <div
              data-testid={`av-tile-cam-placeholder-${domPeerId}`}
              data-placeholder-kind="awaiting-video"
              style={{
                position: "absolute",
                inset: 0,
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                color: "var(--text-on-dark)",
                fontSize: 12,
                textAlign: "center",
                padding: "0 6px",
              }}
            >
              Waiting for video…
            </div>
          ) : (
            <div
              data-testid={`av-tile-cam-placeholder-${domPeerId}`}
              data-placeholder-kind="initials"
              style={{
                position: "absolute",
                inset: 0,
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                background: placeholderColor,
              }}
            >
              <span
                data-testid={`av-tile-initials-${domPeerId}`}
                style={{
                  display: "inline-flex",
                  alignItems: "center",
                  justifyContent: "center",
                  width: 56,
                  height: 56,
                  borderRadius: "50%",
                  background: "var(--surface-tile)",
                  color: "white",
                  fontSize: 22,
                  fontWeight: 700,
                  letterSpacing: "0.04em",
                  textTransform: "uppercase",
                  border: "2px solid var(--text-inverse)",
                }}
              >
                {placeholderInitials}
              </span>
            </div>
          ))}
        {!isLocalTile && (
          <audio
            ref={audioRef}
            autoPlay
            data-testid={`av-tile-audio-${domPeerId}`}
            style={{ display: "none" }}
          />
        )}
        {!isLocalTile && audioBlocked && (
          <button
            type="button"
            data-testid={`av-tile-audio-unblock-${domPeerId}`}
            onClick={handleTapToHear}
            style={{
              position: "absolute",
              inset: 0,
              border: 0,
              background: "var(--surface-tile)",
              color: "white",
              fontSize: 12,
              fontWeight: 600,
              cursor: "pointer",
              padding: "0 8px",
              textAlign: "center",
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
            }}
          >
            Tap to hear audio
          </button>
        )}
        {isLocalTile && localMediaControls && (
          <div
            className="mynk-wb-av-tile-local-controls"
            data-testid="av-controls"
          >
            <button
              type="button"
              className={`mynk-wb-tb-btn mynk-wb-tb-btn--icon${
                localMicMuted ? " mynk-wb-tb-btn--mic-off" : " mynk-wb-tb-btn--mic-on"
              }`}
              title={localMicMuted ? "Unmute your microphone" : "Mute your microphone"}
              aria-label={localMicMuted ? "Unmute your microphone" : "Mute your microphone"}
              aria-pressed={!localMicMuted}
              disabled={localMediaControls.disabled}
              onClick={(e) =>
                afterToggleRefreshHover(e.currentTarget, localMediaControls.onToggleMic)
              }
              data-testid="av-controls-toggle-mic"
            >
              <WbIconMic size={13} />
            </button>
            <button
              type="button"
              className={`mynk-wb-tb-btn mynk-wb-tb-btn--icon${
                localCamMuted ? " mynk-wb-tb-btn--cam-off" : " mynk-wb-tb-btn--cam-on"
              }`}
              title={
                localMediaControls.camDisabled
                  ? "Camera unavailable"
                  : localCamMuted
                    ? "Turn your camera on"
                    : "Turn your camera off"
              }
              aria-label={
                localMediaControls.camDisabled
                  ? "Camera unavailable"
                  : localCamMuted
                    ? "Turn your camera on"
                    : "Turn your camera off"
              }
              aria-pressed={!localCamMuted}
              disabled={localMediaControls.disabled || localMediaControls.camDisabled}
              onClick={(e) =>
                afterToggleRefreshHover(e.currentTarget, localMediaControls.onToggleCam)
              }
              data-testid="av-controls-toggle-cam"
            >
              <WbIconCamera size={13} />
            </button>
          </div>
        )}
      </div>
      <div
        style={{
          padding: "6px 8px",
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 6,
          background: "var(--surface-tile-solid)",
        }}
      >
        <span
          data-testid={`av-tile-label-${domPeerId}`}
          style={{
            fontSize: 12,
            fontWeight: 600,
            whiteSpace: "nowrap",
            overflow: "hidden",
            textOverflow: "ellipsis",
          }}
        >
          {labelText}
        </span>
        {!pillHidden && (
          <span
            data-testid={`av-tile-state-${domPeerId}`}
            style={{
              display: "inline-flex",
              alignItems: "center",
              gap: 4,
              padding: "2px 6px",
              borderRadius: 999,
              fontSize: 10,
              fontWeight: 600,
              background: p.bg,
              color: p.fg,
              flexShrink: 0,
            }}
          >
            <span
              aria-hidden="true"
              style={{
                width: 6,
                height: 6,
                borderRadius: "50%",
                background: p.dot,
              }}
            />
            {pill.label}
            {pill.showRetry && onReconnect ? (
              <button
                type="button"
                onClick={onReconnect}
                data-testid={`av-tile-retry-${domPeerId}`}
                style={{
                  marginLeft: 4,
                  padding: "0 6px",
                  fontSize: 10,
                  fontWeight: 700,
                  lineHeight: "16px",
                  borderRadius: 4,
                  border: "1px solid var(--error-border)",
                  background: "var(--text-inverse)",
                  color: "var(--sign-out)",
                  cursor: "pointer",
                }}
              >
                Retry
              </button>
            ) : null}
          </span>
        )}
      </div>
    </div>
  );
}
