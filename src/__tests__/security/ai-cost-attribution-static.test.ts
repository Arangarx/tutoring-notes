/**
 * Static guards for AI spend:
 * 1. Every AI-kind logCostEvent call names adminUserId.
 * 2. Every exported server action, route, or spend wrapper that can reach
 *    an OpenAI client or an AI-kind logCostEvent must call
 *    assertWithinAiBudget, unless it is an automatic path listed below.
 *
 * Spend roots are derived from the code with the TypeScript checker, not a
 * hard-coded function-name list. Guard 2 would have caught
 * generateNotesFromWhiteboardSessionAction gating only when the session
 * was already ended: a live-session call skipped the budget check.
 */

import fs from "node:fs";
import path from "node:path";
import ts from "typescript";

const AI_KINDS = [
  "WHISPER_TRANSCRIPTION",
  "GPT_NOTES_GENERATION",
  "GPT_ASSESSMENT_EXTRACTION",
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
  "src/app/admin/students/[id]/whiteboard/actions.ts:finalizeWhiteboardSessionFromBackend":
    "automatic end-of-session path; notes and chunk kick carry their own gates",
};

const ROUTE_HANDLERS = new Set(["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"]);

type FnInfo = {
  key: string;
  name: string;
  file: string;
  node: ts.Node;
  body: ts.Node;
  exported: boolean;
};

function walk(dir: string, out: string[]): void {
  if (!fs.existsSync(dir)) return;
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

function relPath(file: string): string {
  return path.relative(process.cwd(), file).replace(/\\/g, "/");
}

function loadProgram(extraFiles: string[] = []): ts.Program {
  const configPath = ts.findConfigFile(process.cwd(), ts.sys.fileExists, "tsconfig.json");
  if (!configPath) throw new Error("tsconfig.json not found");
  const config = ts.readConfigFile(configPath, ts.sys.readFile);
  const parsed = ts.parseJsonConfigFileContent(config.config, ts.sys, process.cwd());
  const rootNames = [...parsed.fileNames, ...extraFiles];
  return ts.createProgram({ rootNames, options: { ...parsed.options, noEmit: true } });
}

function isFunctionLike(
  node: ts.Node
): node is ts.FunctionDeclaration | ts.FunctionExpression | ts.ArrowFunction | ts.MethodDeclaration {
  return (
    ts.isFunctionDeclaration(node) ||
    ts.isFunctionExpression(node) ||
    ts.isArrowFunction(node) ||
    ts.isMethodDeclaration(node)
  );
}

function functionBody(node: ts.Node): ts.Node | null {
  if (ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node)) return node.body ?? null;
  if (ts.isFunctionExpression(node) || ts.isArrowFunction(node)) return node.body;
  return null;
}

function collectModuleFunctions(sf: ts.SourceFile): FnInfo[] {
  const file = sf.fileName;
  const out: FnInfo[] = [];

  const push = (name: string, node: ts.Node, exported: boolean) => {
    const body = functionBody(node);
    if (!body) return;
    out.push({
      key: `${relPath(file)}:${name}`,
      name,
      file,
      node,
      body,
      exported,
    });
  };

  const visit = (node: ts.Node) => {
    if (ts.isFunctionDeclaration(node) && node.name) {
      const exported = Boolean(
        node.modifiers?.some(
          (m) => m.kind === ts.SyntaxKind.ExportKeyword || m.kind === ts.SyntaxKind.DefaultKeyword
        )
      );
      push(node.name.text, node, exported);
    }
    if (ts.isVariableStatement(node)) {
      const exported = Boolean(node.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword));
      for (const decl of node.declarationList.declarations) {
        if (!ts.isIdentifier(decl.name) || !decl.initializer) continue;
        if (ts.isFunctionExpression(decl.initializer) || ts.isArrowFunction(decl.initializer)) {
          push(decl.name.text, decl.initializer, exported);
        }
      }
    }
    if (ts.isExportAssignment(node) && !node.isExportEquals) {
      const expr = node.expression;
      if (ts.isFunctionExpression(expr) || ts.isArrowFunction(expr)) {
        push("default", expr, true);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return out;
}

function resolveCallSymbol(checker: ts.TypeChecker, call: ts.CallExpression): ts.Symbol | undefined {
  const expr = call.expression;
  let symbol = checker.getSymbolAtLocation(expr);
  if (!symbol && ts.isPropertyAccessExpression(expr)) {
    symbol = checker.getSymbolAtLocation(expr.name);
  }
  if (symbol && symbol.flags & ts.SymbolFlags.Alias) {
    symbol = checker.getAliasedSymbol(symbol);
  }
  return symbol;
}

function declarationKey(decl: ts.Declaration): string | null {
  const sf = decl.getSourceFile();
  if (ts.isFunctionDeclaration(decl) && decl.name) {
    return `${relPath(sf.fileName)}:${decl.name.text}`;
  }
  if (ts.isMethodDeclaration(decl) && ts.isIdentifier(decl.name)) {
    return `${relPath(sf.fileName)}:${decl.name.text}`;
  }
  if (ts.isFunctionExpression(decl) || ts.isArrowFunction(decl)) {
    const parent = decl.parent;
    if (ts.isVariableDeclaration(parent) && ts.isIdentifier(parent.name)) {
      return `${relPath(sf.fileName)}:${parent.name.text}`;
    }
    if (ts.isExportAssignment(parent)) {
      return `${relPath(sf.fileName)}:default`;
    }
  }
  if (ts.isVariableDeclaration(decl) && ts.isIdentifier(decl.name)) {
    return `${relPath(sf.fileName)}:${decl.name.text}`;
  }
  return `${relPath(sf.fileName)}:${decl.getText(sf).slice(0, 40)}`;
}

function symbolKeys(symbol: ts.Symbol | undefined): string[] {
  if (!symbol?.declarations) return [];
  const keys: string[] = [];
  for (const decl of symbol.declarations) {
    const key = declarationKey(decl);
    if (key) keys.push(key);
  }
  return keys;
}

function containsNewOpenAI(node: ts.Node): boolean {
  let found = false;
  const visit = (child: ts.Node) => {
    if (found) return;
    if (
      ts.isNewExpression(child) &&
      ts.isIdentifier(child.expression) &&
      child.expression.text === "OpenAI"
    ) {
      found = true;
      return;
    }
    ts.forEachChild(child, visit);
  };
  visit(node);
  return found;
}

function logCostEventHasAiKind(call: ts.CallExpression, checker: ts.TypeChecker): boolean {
  const symbol = resolveCallSymbol(checker, call);
  if (symbol?.getName() !== "logCostEvent") return false;
  const arg = call.arguments[0];
  if (!arg) return false;
  const text = arg.getText();
  return AI_KINDS.some((kind) => text.includes(kind));
}

function isSharedOpenAIHelper(fn: FnInfo, checker: ts.TypeChecker): boolean {
  if (!containsNewOpenAI(fn.body)) return false;
  const returnType = checker.getTypeAtLocation(fn.node);
  const sigs = returnType.getCallSignatures();
  for (const sig of sigs) {
    const ret = checker.typeToString(sig.getReturnType());
    if (/\bOpenAI\b/.test(ret)) return true;
  }
  return containsNewOpenAI(fn.body);
}

function collectSpendRoots(program: ts.Program, functions: FnInfo[]): Set<string> {
  const checker = program.getTypeChecker();
  const roots = new Set<string>();
  for (const fn of functions) {
    if (isSharedOpenAIHelper(fn, checker) || containsNewOpenAI(fn.body)) {
      roots.add(fn.key);
    }
    const visit = (node: ts.Node) => {
      if (ts.isCallExpression(node) && logCostEventHasAiKind(node, checker)) {
        roots.add(fn.key);
      }
      ts.forEachChild(node, visit);
    };
    visit(fn.body);
  }
  return roots;
}

function calleesOf(fn: FnInfo, checker: ts.TypeChecker): string[] {
  const keys: string[] = [];
  const visit = (node: ts.Node) => {
    if (ts.isCallExpression(node)) {
      keys.push(...symbolKeys(resolveCallSymbol(checker, node)));
    }
    ts.forEachChild(node, visit);
  };
  visit(fn.body);
  return keys;
}

function closeSpendSet(functions: FnInfo[], roots: Set<string>, checker: ts.TypeChecker): Set<string> {
  const spend = new Set(roots);
  let grew = true;
  while (grew) {
    grew = false;
    for (const fn of functions) {
      if (spend.has(fn.key)) continue;
      if (calleesOf(fn, checker).some((key) => spend.has(key))) {
        spend.add(fn.key);
        grew = true;
      }
    }
  }
  return spend;
}

function hasUseServer(sf: ts.SourceFile): boolean {
  for (const stmt of sf.statements) {
    if (
      ts.isExpressionStatement(stmt) &&
      ts.isStringLiteral(stmt.expression) &&
      stmt.expression.text === "use server"
    ) {
      return true;
    }
  }
  return false;
}

function budgetCallIsConditionalOnly(fn: FnInfo, checker: ts.TypeChecker): boolean {
  let saw = false;
  let unconditional = false;
  const visit = (node: ts.Node, insideCondition: boolean) => {
    if (ts.isCallExpression(node)) {
      const symbol = resolveCallSymbol(checker, node);
      if (symbol?.getName() === "assertWithinAiBudget") {
        saw = true;
        if (!insideCondition) unconditional = true;
      }
    }
    const nextInside =
      insideCondition ||
      ts.isIfStatement(node) ||
      ts.isConditionalExpression(node) ||
      ts.isCaseClause(node);
    ts.forEachChild(node, (child) => visit(child, nextInside));
  };
  visit(fn.node, false);
  return saw && !unconditional;
}

function hasUnconditionalBudgetGate(fn: FnInfo, checker: ts.TypeChecker): boolean {
  let unconditional = false;
  const visit = (node: ts.Node, insideCondition: boolean) => {
    if (ts.isCallExpression(node)) {
      const symbol = resolveCallSymbol(checker, node);
      if (symbol?.getName() === "assertWithinAiBudget" && !insideCondition) {
        unconditional = true;
      }
    }
    const nextInside =
      insideCondition ||
      ts.isIfStatement(node) ||
      ts.isConditionalExpression(node) ||
      ts.isCaseClause(node);
    ts.forEachChild(node, (child) => visit(child, nextInside));
  };
  visit(fn.node, false);
  return unconditional;
}

function reachesSpend(fn: FnInfo, spend: Set<string>, checker: ts.TypeChecker): boolean {
  if (spend.has(fn.key)) return true;
  return calleesOf(fn, checker).some((key) => spend.has(key));
}

function entryIsGated(
  fn: FnInfo,
  functionsByKey: Map<string, FnInfo>,
  spend: Set<string>,
  checker: ts.TypeChecker,
  seen: Set<string>
): boolean {
  if (ALLOWLIST[fn.key]) return true;
  if (hasUnconditionalBudgetGate(fn, checker)) return true;
  if (seen.has(fn.key)) return false;
  seen.add(fn.key);
  const spendCallees = calleesOf(fn, checker)
    .map((key) => functionsByKey.get(key))
    .filter((callee): callee is FnInfo => Boolean(callee) && spend.has(callee!.key));
  if (spendCallees.length === 0) return !spend.has(fn.key);
  return spendCallees.every((callee) =>
    entryIsGated(callee, functionsByKey, spend, checker, seen)
  );
}

/** Scan `"use server"` exports and route handlers under `roots` for ungated spend. */
export function scanSpendEntries(roots: string[]): string[] {
  const extra: string[] = [];
  for (const root of roots) walk(root, extra);
  const program = loadProgram(extra);
  const checker = program.getTypeChecker();
  const functions: FnInfo[] = [];
  for (const sf of program.getSourceFiles()) {
    if (sf.isDeclarationFile) continue;
    const rel = relPath(sf.fileName);
    if (!rel.startsWith("src/") && !extra.some((file) => path.resolve(file) === path.resolve(sf.fileName))) {
      continue;
    }
    functions.push(...collectModuleFunctions(sf));
  }
  const spend = closeSpendSet(functions, collectSpendRoots(program, functions), checker);
  const functionsByKey = new Map(functions.map((fn) => [fn.key, fn]));
  const missing: string[] = [];
  const rootFiles = new Set(extra.map((file) => path.resolve(file)));
  for (const sf of program.getSourceFiles()) {
    if (sf.isDeclarationFile) continue;
    if (!rootFiles.has(path.resolve(sf.fileName))) continue;
    const rel = relPath(sf.fileName);
    const isRoute = path.basename(sf.fileName) === "route.ts";
    const isAction = hasUseServer(sf);
    if (!isRoute && !isAction) continue;
    for (const fn of collectModuleFunctions(sf)) {
      if (!fn.exported) continue;
      if (isRoute && !ROUTE_HANDLERS.has(fn.name) && fn.name !== "default") continue;
      if (!reachesSpend(fn, spend, checker) && !spend.has(fn.key)) continue;
      const key = `${rel}:${fn.name}`;
      if (ALLOWLIST[key]) continue;
      if (
        budgetCallIsConditionalOnly(fn, checker) ||
        !entryIsGated(fn, functionsByKey, spend, checker, new Set())
      ) {
        missing.push(key);
      }
    }
  }
  return missing;
}

export function collectDerivedSpendRootNames(): string[] {
  const program = loadProgram();
  const checker = program.getTypeChecker();
  const functions: FnInfo[] = [];
  for (const sf of program.getSourceFiles()) {
    if (sf.isDeclarationFile) continue;
    if (!relPath(sf.fileName).startsWith("src/")) continue;
    functions.push(...collectModuleFunctions(sf));
  }
  const spend = closeSpendSet(functions, collectSpendRoots(program, functions), checker);
  return [...spend].map((key) => key.split(":")[1]!).sort();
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

describe("AI cost attribution", () => {
  it("includes adminUserId on every AI-kind logCostEvent call", () => {
    const files: string[] = [];
    walk(path.join(process.cwd(), "src"), files);
    const missing: string[] = [];
    for (const file of files) {
      const text = fs.readFileSync(file, "utf8");
      if (!text.includes("logCostEvent(")) continue;
      const rel = relPath(file);
      callBlocks(text).forEach((block, index) => {
        if (!AI_KINDS.some((kind) => block.includes(kind))) return;
        if (!block.includes("adminUserId")) missing.push(`${rel}#${index}`);
      });
    }
    expect(missing).toEqual([]);
  });
});

describe("AI budget gate on spend entry points", () => {
  it("derives spend roots from OpenAI construction and AI-kind logCostEvent, including transcribeChunk, extractChunkMap, and processChunkTranscribeJob", () => {
    const names = collectDerivedSpendRootNames();
    expect(names).toEqual(expect.arrayContaining(["transcribeChunk", "extractChunkMap", "processChunkTranscribeJob"]));
  });

  it("requires assertWithinAiBudget or an allowlisted automatic path", () => {
    const missing = scanSpendEntries([path.join(process.cwd(), "src", "app")]);
    expect(missing).toEqual([]);
  });

  it("would have caught generateNotesFromWhiteboardSessionAction gating only ended sessions", () => {
    const fixtureDir = path.join(process.cwd(), "src/__tests__/security/fixtures");
    const missing = scanSpendEntries([fixtureDir]);
    expect(missing).toEqual(
      expect.arrayContaining([
        "src/__tests__/security/fixtures/ungated-generate-notes.ts:generateNotesFromWhiteboardSessionAction",
      ])
    );
  });
});
