import type { Page } from "@playwright/test";

import type { PwCaptureWindow } from "./peer-connection-stats";

/** One browser console line, stamped when Playwright delivered it. */
export type ConsoleTranscriptLine = {
  at: string;
  page: string;
  type: string;
  text: string;
};

/**
 * Query and hash names whose values are credentials.
 * Exact names, plus any name ending in token, secret, key, or signature
 * (`joinToken`, `access_token`, `api_key`, `client_secret`, `file_signature`).
 * `x-amz-credential` is exact: it does not end in those suffixes.
 * `X-Amz-Signature` / `X-Amz-Security-Token` also match the signature and
 * token suffixes. `code` and `state` are exact so `signalingState=` and
 * `connectionState=` stay readable. Space-separated `iceKey=` is a debug
 * field; `&iceKey=` is a query param and is redacted.
 */
const SENSITIVE_PARAM_EXACT = new Set([
  "k",
  "token",
  "jointoken",
  "sig",
  "signature",
  "_vercel_share",
  "x-vercel-protection-bypass",
  "code",
  "state",
  "access_token",
  "id_token",
  "x-amz-credential",
  "x-amz-signature",
  "x-amz-security-token",
]);

function isSensitiveParam(name: string): boolean {
  const lower = name.toLowerCase();
  return SENSITIVE_PARAM_EXACT.has(lower) || /(?:token|secret|key|signature)$/.test(lower);
}

/**
 * Failure files must not keep secrets that show up in console text,
 * request URLs, or page errors.
 *
 * The copy-student-link builder writes `/join/<sessionId>#k=<key>`
 * (`WhiteboardWorkspaceClient`). The session id is a uuid, not a
 * capability, so that path stays. The key is the `k` hash param.
 * Legacy join tokens (`generateJoinToken`: 32 bytes, unpadded base64url,
 * 43 chars; `issueJoinToken` returns `/w/<token>`, and the asset proxy
 * is `/api/w/<token>/...`) are the capability. Those path segments are
 * redacted. `/join/<sessionId>` is not.
 *
 * The same name list covers raw query separators, percent-encoded
 * `%3F` / `%26` / `%3D` separators, and JSON string fields.
 * `Authorization: <scheme> <credential>` is scrubbed for every scheme.
 * Blob-host scans are left-anchored: an unanchored `[a-z0-9.-]+.blob`
 * backtracks per character on a long miss. Input is clipped first.
 */
const REDACT_INPUT_CAP = 64_000;

type RedactReplace = string | ((match: string, ...groups: string[]) => string);

type RedactRule = {
  pattern: RegExp;
  replace: RedactReplace;
};

/** One scrubber, one rule list. Patterns are applied in order. */
const REDACT_RULES: readonly RedactRule[] = [
  {
    // `(?<![a-z0-9.-])` is the left anchor. Without it, a long alphanumeric
    // line retries the host scan at every character.
    pattern:
      /(?<![a-z0-9.-])((?:https?:\/\/)?[a-z0-9.-]+\.blob\.vercel-storage\.com\/[^\s"'<>?#)]*)\?[^\s"'<>#)]+/gi,
    replace: "$1?<redacted>",
  },
  {
    pattern:
      /(?<![a-z0-9.-])((?:https?%3A%2F%2F)?[a-z0-9.-]+\.blob\.vercel-storage\.com(?:%2F[^\s"'<>%?#)]*)*)%3F[^\s"'<>&#)]+/gi,
    replace: "$1%3F<redacted>",
  },
  {
    pattern: /"([A-Za-z0-9_-]+)"(\s*:\s*)"([^"]*)"/g,
    replace: (match, name: string, gap: string) => {
      if (!isSensitiveParam(name)) return match;
      return `"${name}"${gap}"<redacted>"`;
    },
  },
  {
    pattern: /([#&?])([A-Za-z0-9_-]+)=([^&#\s"'<>]+)/g,
    replace: (match, sep: string, name: string) => {
      if (!isSensitiveParam(name)) return match;
      return `${sep}${name}=<redacted>`;
    },
  },
  {
    // Encoded separator may be a prefix (`%26`, `%3F`) or absent (`token%3D`).
    // The lookbehind keeps this off the quadratic path on a long miss.
    pattern:
      /((?:%3[Ff]|%26|%23)|(?<=^|[^A-Za-z0-9_-]))([A-Za-z0-9_-]+)%3[Dd]((?:%(?!3[Ff]|26|23)[0-9A-Fa-f]{2}|[^&#\s"'<>%])+)/g,
    replace: (match, sep: string, name: string) => {
      if (!isSensitiveParam(name)) return match;
      const eq = /%3[Dd]/.exec(match);
      return `${sep}${name}${eq?.[0] ?? "%3D"}<redacted>`;
    },
  },
  {
    // Legacy capability token. 40 is the floor `joinToken.test.ts` uses;
    // production tokens are 43 chars. Shorter `/w/short` segments stay.
    pattern: /(\/(?:api\/)?w\/)[A-Za-z0-9_-]{40,}/g,
    replace: "$1<redacted>",
  },
  {
    pattern: /\bAuthorization(\s*:\s*)([A-Za-z][A-Za-z0-9._+-]*)(\s+)\S+/gi,
    replace: "Authorization$1$2$3<redacted>",
  },
  {
    pattern: /\bBearer\s+["']?[A-Za-z0-9\-._~+/]+=*["']?/gi,
    replace: "Bearer <redacted>",
  },
  {
    pattern: /\b[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}\b/g,
    replace: "<redacted>",
  },
];

export function redactConsoleText(text: string): string {
  let out = text.length > REDACT_INPUT_CAP ? text.slice(0, REDACT_INPUT_CAP) : text;
  for (const rule of REDACT_RULES) {
    rule.pattern.lastIndex = 0;
    out =
      typeof rule.replace === "string"
        ? out.replace(rule.pattern, rule.replace)
        : out.replace(rule.pattern, rule.replace);
  }
  return out;
}

const CONSOLE_LINE_MAX = 16_000;

function clipConsoleText(text: string): string {
  const raw = redactConsoleText(text);
  return raw.length > CONSOLE_LINE_MAX ? `${raw.slice(0, CONSOLE_LINE_MAX)}…` : raw;
}

const EVIDENCE_ONLY_TYPES = new Set(["pageerror", "requestfailed", "crash"]);

const MESH_LINE =
  /\[peer-mesh\]|signal-apply-fail|renegotiation|offer-send|offer-ignore|event=answer|event=evict-stale|event=peer-instance-replaced|cam acquired|mic acquired|requestMicAndCam acquired|requestCam start|requestMicAndCam start/;

const MESH_KEEP = 120;
const MESH_CHARS = 360;

function meshTag(label: string): string {
  if (label === "tutor") return "T| ";
  if (label === "learner" || label === "student") return "S| ";
  return `${label}| `;
}

function rememberMeshLine(meshLogs: string[], tag: string, text: string): void {
  const redacted = redactConsoleText(text);
  if (!MESH_LINE.test(redacted)) return;
  meshLogs.push(`${tag}${redacted.slice(0, MESH_CHARS)}`);
  if (meshLogs.length > MESH_KEEP) meshLogs.shift();
}

/**
 * Mesh tail for a transcript already collected by `attachConsoleTranscript`.
 * Page errors, failed requests, and crashes stay in the transcript only.
 */
export function meshLinesFromTranscript(lines: readonly ConsoleTranscriptLine[]): string[] {
  const meshLogs: string[] = [];
  for (const line of lines) {
    if (EVIDENCE_ONLY_TYPES.has(line.type)) continue;
    rememberMeshLine(meshLogs, meshTag(line.page), line.text);
  }
  return meshLogs;
}

function pushTranscript(
  lines: ConsoleTranscriptLine[],
  label: string,
  type: string,
  text: string
): void {
  lines.push({
    at: new Date().toISOString(),
    page: label,
    type,
    text: clipConsoleText(text),
  });
}

/**
 * One collector per page: console, pageerror, requestfailed, and crash.
 * Pass `lines` to append another page onto an existing transcript.
 * Call it as soon as each page exists so the transcript covers the whole test.
 * The preview lesson derives its mesh tail from this transcript. Relay specs
 * that only need the mesh tail still call `attachMeshLogs`.
 */
export function attachConsoleTranscript(
  pages: ReadonlyArray<{ page: Page; label: string }>,
  lines: ConsoleTranscriptLine[] = []
): ConsoleTranscriptLine[] {
  for (const { page, label } of pages) {
    page.on("console", (msg) => {
      pushTranscript(lines, label, msg.type(), msg.text());
    });
    page.on("pageerror", (err) => {
      pushTranscript(lines, label, "pageerror", err.stack || err.message);
    });
    page.on("requestfailed", (request) => {
      const failure = request.failure()?.errorText ?? "";
      pushTranscript(
        lines,
        label,
        "requestfailed",
        `${request.method()} ${request.url()} ${failure}`.trim()
      );
    });
    page.on("crash", () => {
      pushTranscript(lines, label, "crash", "page crashed");
    });
  }
  return lines;
}

/** One page's transcript, timestamp on every line, plus a header timestamp. */
export function formatConsoleTranscript(
  lines: readonly ConsoleTranscriptLine[],
  label: string,
  capturedAt: string
): string {
  const mine = lines.filter((line) => line.page === label);
  const header = `# page=${label} capturedAt=${capturedAt} lines=${mine.length}`;
  const body = mine.map((line) => `${line.at} [${line.type}] ${line.text}`).join("\n");
  return body.length > 0 ? `${header}\n${body}\n` : `${header}\n`;
}

/**
 * Console lines from both peers for relay-spec failure messages.
 * The preview lesson does not call this — it already has
 * `attachConsoleTranscript` on those pages and derives the tail with
 * `meshLinesFromTranscript`, so each page has one console listener.
 */
export function attachMeshLogs(tutorPage: Page, studentPage: Page): string[] {
  const meshLogs: string[] = [];
  const keepMeshLog = (tag: string) => (msg: { text: () => string }) => {
    rememberMeshLine(meshLogs, tag, msg.text());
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
