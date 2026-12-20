/**
 * Static guards for AI spend:
 * 1. Every AI-kind logCostEvent call names adminUserId.
 * 2. Every exported server action, route, or spend wrapper that can reach
 *    Whisper, notes generation, or the notes reduce entry must call
 *    assertWithinAiBudget, unless it is an automatic path listed below.
 *
 * Guard 2 would have caught generateNotesFromWhiteboardSessionAction
 * gating only when the session was already ended: a live-session call
 * skipped the budget check.
 */

import fs from "node:fs";
import path from "node:path";
import ts from "typescript";

const AI_KINDS = [
  "WHISPER_TRANSCRIPTION",
  "GPT_NOTES_GENERATION",
  "GPT_ASSESSMENT_EXTRACTION",
];

const BASE_SPEND_MARKERS = [
  "transcribeAudio",
  "generateSessionNote",
  "enqueueNotesReduce",
  "processNotesReduceJob",
  "processLiveReduceJob",
  "enqueueChunkTranscribe",
];

/**
 * Automatic paths. Each entry is a file:export that may spend without a
 * user-triggered budget gate, with the reason.
 */
const ALLOWLIST: Record<string, string> = {
  "src/app/admin/students/[id]/whiteboard/actions.ts:enqueueChunkTranscriptionAction":
    "ACTIVE-session chunk enqueue; in-progress transcription completes",
  "src/app/admin/students/[id]/whiteboard/notes-actions.ts:triggerNotesGenerationAction":
    "automatic end-of-session notes; gated only after 15 minutes",
  "src/app/admin/students/[id]/whiteboard/notes-actions.ts:kickSessionChunksAction":
    "automatic end-of-session chunk kick; gated only after 15 minutes",
  "src/app/api/test/consent/invoke-action/route.ts:POST":
    "Playwright harness invokes actions that already carry their own gates",
  "src/app/api/test/whiteboard/[sessionId]/seal-and-enqueue-notes/route.ts:POST":
    "Playwright harness; production End path is triggerNotesGenerationAction",
  "src/app/api/cron/transcribe-sweep/route.ts:GET":
    "cron backstop for automatic transcription and notes already started",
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

function parse(file: string, source: string): ts.SourceFile {
  return ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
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

type ExportedFn = { name: string; body: string; node: ts.Node };

function exportedFunctions(file: string, source: string): ExportedFn[] {
  const sf = parse(file, source);
  const out: ExportedFn[] = [];

  const visit = (node: ts.Node) => {
    if (ts.isFunctionDeclaration(node) && node.name && node.body) {
      const exported = node.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword);
      if (exported) {
        out.push({
          name: node.name.text,
          body: node.body.getText(sf),
          node,
        });
      }
    }
    if (ts.isVariableStatement(node)) {
      const exported = node.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword);
      if (exported) {
        for (const decl of node.declarationList.declarations) {
          if (!ts.isIdentifier(decl.name) || !decl.initializer) continue;
          const init = decl.initializer;
          if (ts.isFunctionExpression(init) || ts.isArrowFunction(init)) {
            out.push({
              name: decl.name.text,
              body: init.body.getText(sf),
              node: init,
            });
          }
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return out;
}

function identifiersIn(body: string): Set<string> {
  const ids = new Set<string>();
  const re = /\b([A-Za-z_][A-Za-z0-9_]*)\s*\(/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(body))) ids.add(match[1]!);
  return ids;
}

function collectSpendWrappers(): Set<string> {
  const wrappers = new Set(BASE_SPEND_MARKERS);
  const files: string[] = [];
  walk(path.join(process.cwd(), "src", "lib"), files);
  let grew = true;
  while (grew) {
    grew = false;
    for (const file of files) {
      const text = fs.readFileSync(file, "utf8");
      for (const fn of exportedFunctions(file, text)) {
        if (wrappers.has(fn.name)) continue;
        const ids = identifiersIn(fn.body);
        if ([...wrappers].some((marker) => ids.has(marker))) {
          wrappers.add(fn.name);
          grew = true;
        }
      }
    }
  }
  return wrappers;
}

function reachesSpend(body: string, wrappers: Set<string>): boolean {
  const ids = identifiersIn(body);
  return [...wrappers].some((marker) => ids.has(marker));
}

function budgetCallIsConditionalOnly(fn: ExportedFn, sf: ts.SourceFile): boolean {
  if (!fn.body.includes("assertWithinAiBudget")) return false;
  let unconditional = false;
  const visit = (node: ts.Node, insideCondition: boolean) => {
    if (
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === "assertWithinAiBudget"
    ) {
      if (!insideCondition) unconditional = true;
    }
    const nextInside =
      insideCondition ||
      ts.isIfStatement(node) ||
      ts.isConditionalExpression(node) ||
      ts.isCaseClause(node);
    ts.forEachChild(node, (child) => visit(child, nextInside));
  };
  visit(fn.node, false);
  return !unconditional;
}

function scanSpendEntries(
  roots: string[],
  wrappers: Set<string>
): string[] {
  const missing: string[] = [];
  const files: string[] = [];
  for (const root of roots) walk(root, files);
  for (const file of files) {
    const text = fs.readFileSync(file, "utf8");
    const rel = path.relative(process.cwd(), file).replace(/\\/g, "/");
    const isRoute = rel.endsWith("/route.ts");
    const isAction = text.includes('"use server"') || text.includes("'use server'");
    if (!isRoute && !isAction) continue;
    const sf = parse(file, text);
    for (const fn of exportedFunctions(file, text)) {
      if (!reachesSpend(fn.body, wrappers)) continue;
      const key = `${rel}:${fn.name}`;
      if (ALLOWLIST[key]) continue;
      if (!fn.body.includes("assertWithinAiBudget") || budgetCallIsConditionalOnly(fn, sf)) {
        missing.push(key);
      }
    }
  }
  return missing;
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
    const wrappers = collectSpendWrappers();
    const missing = scanSpendEntries([path.join(process.cwd(), "src", "app")], wrappers);
    expect(missing).toEqual([]);
  });

  it("would have caught generateNotesFromWhiteboardSessionAction gating only ended sessions", () => {
    const fixture = path.join(
      process.cwd(),
      "src/__tests__/security/fixtures/ungated-generate-notes.ts"
    );
    const text = fs.readFileSync(fixture, "utf8");
    const wrappers = new Set(BASE_SPEND_MARKERS);
    const sf = parse(fixture, text);
    const fn = exportedFunctions(fixture, text).find(
      (entry) => entry.name === "generateNotesFromWhiteboardSessionAction"
    );
    expect(fn).toBeDefined();
    expect(reachesSpend(fn!.body, wrappers)).toBe(true);
    expect(budgetCallIsConditionalOnly(fn!, sf)).toBe(true);
    expect(fn!.body.includes("assertWithinAiBudget")).toBe(true);
  });
});
