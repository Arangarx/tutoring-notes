import type { BrowserContext, Page } from "@playwright/test";

/** Test-side captures installed by `installPeerConnectionCapture`. */
export type PwCaptureWindow = Window & {
  /** Every RTCPeerConnection the page constructed. */
  __pwPcs?: RTCPeerConnection[];
  /** The captured PCs that are not closed (the single "live PCs" definition). */
  __pwLivePcs?: () => RTCPeerConnection[];
  /** Every video track getUserMedia handed out. */
  __pwGumVideoTracks?: MediaStreamTrack[];
  /** Every audio track getUserMedia handed out (B11: hardware release oracle). */
  __pwGumAudioTracks?: MediaStreamTrack[];
  /**
   * Times `createOffer({ iceRestart: true })` ran on a PC whose ICE state
   * had never been `connected` or `completed`. Independent of app logs.
   * This is not "only the 0→1 roster edge": a polite auto-restart on
   * `failed`, the forced renegotiation watchdog, and manual Retry increment
   * it too when that PC has never been ICE-connected. The glare test in
   * `tests/integration/wb-av-mesh.spec.ts` (`first-join glare:`) samples it
   * 500ms after the tutor's `event=add`, on the relay-only TURN link
   * (local coturn). That window is past the ~10ms roster-edge restart and
   * before ICE can go `failed` or the 3s watchdog can fire, so those
   * legitimate restarts are not in the sample.
   */
  __pwIceRestartBeforeConnected?: number;
};

/**
 * Init-script capture shared by the A/V specs and the preview suite: records
 * each RTCPeerConnection (+ a `__pwLivePcs()` non-closed filter) and each
 * getUserMedia video track. `relayOnly` additionally forces
 * `iceTransportPolicy: "relay"` (TURN test: stand-in for a network with no
 * direct path).
 */
export async function installPeerConnectionCapture(
  context: BrowserContext,
  { relayOnly = false }: { relayOnly?: boolean } = {}
): Promise<void> {
  await context.addInitScript((forceRelay: boolean) => {
    const w = window as PwCaptureWindow;
    const Native = window.RTCPeerConnection;
    const made: RTCPeerConnection[] = [];
    w.__pwPcs = made;
    w.__pwLivePcs = () =>
      made.filter(
        (pc) => pc.signalingState !== "closed" && pc.connectionState !== "closed"
      );
    // iceRestart offers on a PC that has never been ICE-connected.
    // Legitimate failed / watchdog / manual restarts count too; the glare
    // spec samples this before those fire. See PwCaptureWindow.
    w.__pwIceRestartBeforeConnected = 0;
    const everIceConnected = new WeakMap<RTCPeerConnection, boolean>();
    const origCreateOffer = Native.prototype.createOffer as (
      this: RTCPeerConnection,
      options?: RTCOfferOptions
    ) => Promise<RTCSessionDescriptionInit>;
    Native.prototype.createOffer = function (
      this: RTCPeerConnection,
      options?: RTCOfferOptions
    ): Promise<RTCSessionDescriptionInit> {
      if (options?.iceRestart === true && everIceConnected.get(this) !== true) {
        w.__pwIceRestartBeforeConnected = (w.__pwIceRestartBeforeConnected ?? 0) + 1;
      }
      return origCreateOffer.call(this, options);
    } as typeof Native.prototype.createOffer;
    class CapturingPeerConnection extends Native {
      constructor(config?: RTCConfiguration) {
        super(forceRelay ? { ...(config ?? {}), iceTransportPolicy: "relay" } : config);
        made.push(this);
        const markConnected = () => {
          if (
            this.iceConnectionState === "connected" ||
            this.iceConnectionState === "completed"
          ) {
            everIceConnected.set(this, true);
          }
        };
        markConnected();
        this.addEventListener("iceconnectionstatechange", markConnected);
      }
    }
    window.RTCPeerConnection = CapturingPeerConnection;

    // Independent oracle for the single-acquisition invariant: every video
    // track getUserMedia hands out, whatever the app does with it afterwards.
    const gumTracks: MediaStreamTrack[] = [];
    const gumAudioTracks: MediaStreamTrack[] = [];
    w.__pwGumVideoTracks = gumTracks;
    w.__pwGumAudioTracks = gumAudioTracks;
    const md = navigator.mediaDevices;
    if (md && typeof md.getUserMedia === "function") {
      const nativeGum = md.getUserMedia.bind(md);
      md.getUserMedia = async (constraints?: MediaStreamConstraints) => {
        const stream = await nativeGum(constraints);
        for (const t of stream.getVideoTracks()) gumTracks.push(t);
        for (const t of stream.getAudioTracks()) gumAudioTracks.push(t);
        return stream;
      };
    }
  }, relayOnly);
}

/** Candidate type of the local end of each connected pair on the page. */
export async function selectedLocalCandidateTypes(page: Page): Promise<string[]> {
  return page.evaluate(async () => {
    const pcs = (window as PwCaptureWindow).__pwPcs ?? [];
    const types: string[] = [];
    for (const pc of pcs) {
      const stats = await pc.getStats();
      stats.forEach((r) => {
        if (r.type === "candidate-pair" && r.state === "succeeded" && r.nominated) {
          const local = stats.get(r.localCandidateId);
          if (local?.candidateType) types.push(local.candidateType as string);
        }
      });
    }
    return types;
  });
}

/** What the browser says about each non-closed PC: ICE state, connectionState, inbound RTP. */
export async function readPcStates(page: Page): Promise<
  Array<{ ice: string; conn: string; audioIn: number; videoIn: number }>
> {
  return page.evaluate(async () => {
    const live = (window as PwCaptureWindow).__pwLivePcs?.() ?? [];
    return Promise.all(
      live.map(async (pc) => {
        let audioIn = 0;
        let videoIn = 0;
        const stats = await pc.getStats();
        stats.forEach((r) => {
          if (r.type !== "inbound-rtp") return;
          if (r.kind === "audio") audioIn += r.packetsReceived ?? 0;
          if (r.kind === "video") videoIn += r.packetsReceived ?? 0;
        });
        return { ice: pc.iceConnectionState, conn: pc.connectionState, audioIn, videoIn };
      })
    );
  });
}

/**
 * Inbound audio energy on the live captured peers. Preview uses this beside
 * `packetsReceived` (`readPcStates`) so a silent relay cannot pass.
 */
export async function readLiveInboundAudioSignal(page: Page): Promise<{
  packetsReceived: number;
  totalAudioEnergy: number;
  audioLevel: number;
}> {
  return page.evaluate(async () => {
    const live = (window as PwCaptureWindow).__pwLivePcs?.() ?? [];
    let packetsReceived = 0;
    let totalAudioEnergy = 0;
    let audioLevel = 0;
    for (const pc of live) {
      const stats = await pc.getStats();
      stats.forEach((report) => {
        const row = report as {
          type?: string;
          kind?: string;
          packetsReceived?: number;
          totalAudioEnergy?: number;
          audioLevel?: number;
        };
        if (row.type !== "inbound-rtp" || row.kind !== "audio") return;
        packetsReceived += row.packetsReceived ?? 0;
        totalAudioEnergy += row.totalAudioEnergy ?? 0;
        audioLevel = Math.max(audioLevel, row.audioLevel ?? 0);
      });
    }
    return { packetsReceived, totalAudioEnergy, audioLevel };
  });
}

/**
 * Inbound audio moved since `base`: at least 25 more packets, and
 * `totalAudioEnergy` rose. `audioLevel` is not an oracle.
 */
export function inboundAudioGrew(
  base: { packetsReceived: number; totalAudioEnergy: number },
  next: { packetsReceived: number; totalAudioEnergy: number }
): boolean {
  return (
    next.packetsReceived >= base.packetsReceived + 25 &&
    next.totalAudioEnergy > base.totalAudioEnergy
  );
}

/**
 * How many iceRestart offers this page issued before that PC's ICE ever
 * connected. Includes legitimate failed, watchdog, and manual restarts.
 * See `PwCaptureWindow.__pwIceRestartBeforeConnected`.
 */
export async function readIceRestartBeforeConnected(page: Page): Promise<number> {
  return page.evaluate(
    () => (window as PwCaptureWindow).__pwIceRestartBeforeConnected ?? 0
  );
}

export type TransceiverDumpRow = {
  mid: string | null;
  direction: string;
  currentDirection: string | null;
  senderKind: string | null;
  senderReadyState: string | null;
};

/** Per live PC: transceiver mid, direction, and the sender track. Failure attachment, not the oracle. */
export async function readTransceiverDump(page: Page): Promise<TransceiverDumpRow[][]> {
  return page.evaluate(() => {
    const live = (window as PwCaptureWindow).__pwLivePcs?.() ?? [];
    return live.map((pc) =>
      pc.getTransceivers().map((t) => ({
        mid: t.mid,
        direction: t.direction,
        currentDirection: t.currentDirection,
        senderKind: t.sender.track?.kind ?? null,
        senderReadyState: t.sender.track?.readyState ?? null,
      }))
    );
  });
}

/** The tutor's received audio from remote peers: inbound-rtp `bytesReceived` summed over every open PC. */
export async function tutorInboundAudioBytes(page: Page): Promise<number> {
  return page.evaluate(async () => {
    // Reads `__c3cPcs`, which only wb-consent-mic installs.
    const pcs = (window as unknown as { __c3cPcs?: RTCPeerConnection[] }).__c3cPcs ?? [];
    let total = 0;
    for (const pc of pcs) {
      if (pc.connectionState === "closed") continue;
      const stats = await pc.getStats();
      stats.forEach((r: { type?: string; kind?: string; bytesReceived?: number }) => {
        if (r.type === "inbound-rtp" && r.kind === "audio") total += r.bytesReceived ?? 0;
      });
    }
    return total;
  });
}
