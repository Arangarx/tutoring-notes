import type { Page } from "@playwright/test";

import type { PwCaptureWindow } from "./peer-connection-stats";

/**
 * Console lines from both peers for failure messages. One copy, shared by
 * the relay specs and the preview lesson.
 */
export function attachMeshLogs(tutorPage: Page, studentPage: Page): string[] {
  const meshLogs: string[] = [];
  const keepMeshLog = (tag: string) => (msg: { text: () => string }) => {
    const text = msg.text();
    if (
      !/\[peer-mesh\]|signal-apply-fail|renegotiation|offer-send|offer-ignore|event=answer|event=evict-stale|event=peer-instance-replaced|cam acquired|mic acquired|requestMicAndCam acquired|requestCam start|requestMicAndCam start/.test(
        text
      )
    ) {
      return;
    }
    // Prefix the source page so tutor vs student lines are distinguishable.
    meshLogs.push(`${tag}${text.slice(0, 360)}`);
    if (meshLogs.length > 120) meshLogs.shift();
  };
  tutorPage.on("console", keepMeshLog("T| "));
  studentPage.on("console", keepMeshLog("S| "));
  return meshLogs;
}

/** Last N mesh log lines for failure messages. `PW_MESH_TAIL=60` for a fuller diagnosis run. */
const MESH_TAIL = Math.max(1, Number(process.env.PW_MESH_TAIL ?? 8) || 8);
export function meshTail(meshLogs: string[]): string {
  return meshLogs.slice(-MESH_TAIL).join(" || ") || "none";
}

/** Diagnosis only — not the pass/fail oracle. */
export async function peerConnectionSummary(page: Page): Promise<string> {
  try {
    return await page.evaluate(async () => {
      const w = window as PwCaptureWindow;
      const pcs = w.__pwPcs ?? [];
      const live = w.__pwLivePcs?.() ?? [];
      const rows = await Promise.all((live.length > 0 ? live : pcs).map(async (pc) => {
        let send = "no-senders";
        try {
          const kinds = pc
            .getSenders()
            .map((sender) => sender.track?.kind ?? "empty");
          if (kinds.length > 0) send = kinds.join("+");
        } catch {
          send = "senders-threw";
        }
        let tr = "";
        try {
          tr = pc
            .getTransceivers()
            .map(
              (t) =>
                `${t.receiver.track.kind}:${t.direction}/${t.currentDirection ?? "null"}` +
                `/mid=${t.mid ?? "null"}/rx${t.receiver.track.muted ? "M" : "u"}${t.receiver.track.readyState === "live" ? "" : "E"}` +
                `/tx${t.sender.track ? (t.sender.track.enabled ? "on" : "off") : "none"}`
            )
            .join(",");
        } catch {
          tr = "tr-threw";
        }
        let rtp = "";
        try {
          const stats = await pc.getStats();
          const parts: string[] = [];
          stats.forEach((r) => {
            if (r.kind !== "video") return;
            if (r.type === "inbound-rtp") parts.push(`vIn=${r.packetsReceived ?? 0}`);
            if (r.type === "outbound-rtp") parts.push(`vOut=${r.packetsSent ?? 0}`);
          });
          rtp = parts.join(",");
        } catch {
          rtp = "stats-threw";
        }
        return `${pc.signalingState}/${pc.connectionState}/ice=${pc.iceConnectionState}/send=${send}/tr=[${tr}]/rtp=[${rtp}]`;
      }));
      return rows.length > 0 ? rows.join(" | ") : "none";
    });
  } catch (err) {
    return `unread (${err instanceof Error ? err.message : String(err)})`;
  }
}
