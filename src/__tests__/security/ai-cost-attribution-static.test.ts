/**
 * Static guards for AI spend:
 * 1. Every AI-kind logCostEvent call names adminUserId.
 * 2. Every exported server action or route that can reach Whisper, notes
 *    generation, or the notes reduce entry must call assertWithinAiBudget,
 *    unless it is an automatic path listed below.
 *
 * Guard 2 would have caught generateNotesFromWhiteboardSessionAction
 * gating only when session.endedAt was set: a live-session call skipped
 * the budget check.
 */

import fs from "node:fs";
import path from "node:path";

const AI_KINDS = [
  "WHISPER_TRANSCRIPTION",
  "GPT_NOTES_GENERATION",
  "GPT_ASSESSMENT_EXTRACTION",
];

const SPEND_MARKERS = [
  "transcribeAudio(",
  "generateSessionNote(",
  "enqueueNotesReduce(",
  "processNotesReduceJob(",
  "processLiveReduceJob(",
];

/**
 * Automatic paths. Each entry is a file:export that may spend without a
 * user-triggered budget gate, with the reason.
 */
const ALLOWLIST: Record<string, string> = {
  // In-progress chunk transcription during an ACTIVE session. Over the AI
  // cap those chunks still finish; S4b applies a 5× backstop instead.
  "src/app/admin/students/[id]/whiteboard/actions.ts:enqueueChunkTranscriptionAction":
    "ACTIVE-session chunk enqueue; in-progress transcription completes",
  // Automatic end-of-session notes. The End path runs immediately; a later
  // user retry is gated after 15 minutes (S2).
  "src/app/admin/students/[id]/whiteboard/notes-actions.ts:triggerNotesGenerationAction":
    "automatic end-of-session notes; gated only after 15 minutes",
  // Automatic end-of-session chunk kick. Same 15-minute late-retry gate.
  "src/app/admin/students/[id]/whiteboard/notes-actions.ts:kickSessionChunksAction":
    "automatic end-of-session chunk kick; gated only after 15 minutes",
  // Playwright harness seam, not a production tutor action.
  "src/app/api/test/consent/invoke-action/route.ts:POST":
    "Playwright harness invokes actions that already carry their own gates",
  // Playwright harness seam that seeds a sealed session for notes tests.
  "src/app/api/test/whiteboard/[sessionId]/seal-and-enqueue-notes/route.ts:POST":
    "Playwright harness; production End path is triggerNotesGenerationAction",
  // Cron sweep retries already-enqueued automatic work.
  "src/app/api/cron/transcribe-sweep/route.ts:GET":
    "cron backstop for automatic transcription and notes already started",
  // Queue worker for chunks already accepted at enqueue time.
  "src/app/api/queues/chunk-transcribe/route.ts:POST":
    "worker for chunks already accepted; enqueue is the gate",
};

function walk(dir: string, out: string[]): void {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "__tests__" || entry.name === "node_modules") continue;
      walk(full, out);
      continue;
    }
    if (entry.name.endsWith(".ts") || entry.name.endsWith(".tsx")) out.push(full);
  }
}

function callBlocks(source: string): string[] {
  const blocks: string[] = [];
  const needle = "logCostEvent(";
  let from = 0;
  while (from < source.length) {
    const start = source.indexOf(needle, from);
    if (start < 0) break;
    const open = source.indexOf("{", start);
    if (open < 0) break;
    let depth = 0;
    let i = open;
    for (; i < source.length; i++) {
      if (source[i] === "{") depth++;
      else if (source[i] === "}") {
        depth--;
        if (depth === 0) {
          i++;
          break;
        }
      }
    }
    blocks.push(source.slice(open, i));
    from = i;
  }
  return blocks;
}

function exportedFunctions(source: string): Array<{ name: string; body: string }> {
  const out: Array<{ name: string; body: string }> = [];
  const re = /export async function (\w+)\s*\(/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(source))) {
    const name = match[1]!;
    const start = match.index;
    const next = source.slice(start + 1).search(/\nexport async function /);
    const body = next < 0 ? source.slice(start) : source.slice(start, start + 1 + next);
    out.push({ name, body });
  }
  return out;
}

function reachesSpend(body: string): boolean {
  return SPEND_MARKERS.some((marker) => body.includes(marker));
}

function budgetCallIsEndedOnly(body: string): boolean {
  if (!body.includes("assertWithinAiBudget")) return false;
  const endedGate = /if\s*\(\s*session\.endedAt\s*\)\s*\{[\s\S]*?assertWithinAiBudget/;
  const unconditional = body
    .split("assertWithinAiBudget")
    .slice(0, -1)
    .some((before) => !/if\s*\(\s*session\.endedAt\s*\)\s*\{[^}]*$/.test(before));
  return endedGate.test(body) && !unconditional;
}

describe("AI cost attribution", () => {
  it("includes adminUserId on every AI-kind logCostEvent call", () => {
    const files: string[] = [];
    walk(path.join(process.cwd(), "src"), files);
    const missing: string[] = [];
    for (const file of files) {
      const text = fs.readFileSync(file, "utf8");
      if (!text.includes("logCostEvent(")) continue;
      const rel = path.relative(process.cwd(), file).replace(/\\/g, "/");
      callBlocks(text).forEach((block, index) => {
        if (!AI_KINDS.some((kind) => block.includes(kind))) return;
        if (!block.includes("adminUserId")) missing.push(`${rel}#${index}`);
      });
    }
    expect(missing).toEqual([]);
  });
});

describe("AI budget gate on spend entry points", () => {
  it("requires assertWithinAiBudget or an allowlisted automatic path", () => {
    const files: string[] = [];
    walk(path.join(process.cwd(), "src", "app"), files);
    const missing: string[] = [];
    for (const file of files) {
      const text = fs.readFileSync(file, "utf8");
      const rel = path.relative(process.cwd(), file).replace(/\\/g, "/");
      const isRoute = rel.endsWith("/route.ts");
      const isAction = text.includes('"use server"') || text.includes("'use server'");
      if (!isRoute && !isAction) continue;
      for (const fn of exportedFunctions(text)) {
        if (!reachesSpend(fn.body) && !fn.body.includes("enqueueChunkTranscribe(")) continue;
        const key = `${rel}:${fn.name}`;
        if (ALLOWLIST[key]) continue;
        if (!fn.body.includes("assertWithinAiBudget") || budgetCallIsEndedOnly(fn.body)) {
          missing.push(key);
        }
      }
    }
    expect(missing).toEqual([]);
  });

  it("would have caught generateNotesFromWhiteboardSessionAction gating only ended sessions", () => {
    const source = fs.readFileSync(
      path.join(process.cwd(), "src/app/admin/students/[id]/whiteboard/actions.ts"),
      "utf8"
    );
    const fn = exportedFunctions(source).find(
      (entry) => entry.name === "generateNotesFromWhiteboardSessionAction"
    );
    expect(fn).toBeDefined();
    expect(reachesSpend(fn!.body)).toBe(true);
    expect(budgetCallIsEndedOnly(fn!.body)).toBe(false);
    expect(fn!.body.includes("assertWithinAiBudget")).toBe(true);
  });
});
