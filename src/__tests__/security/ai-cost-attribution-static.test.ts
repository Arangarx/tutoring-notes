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
    "automatic End path; spend happens in triggerNotesGenerationAction and enqueueChunkTranscriptionAction, which are themselves allowlisted automatic paths",
};

const ROUTE_HANDLERS = new Set(["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"]);

type FnInfo = {
  key: string;
  name: string;
  file: string;
  node: ts.Node;
  body: ts.Node;
  exported: boolean;
  useServer: boolean;
};

let cachedProgram: ts.Program | null = null;
const calleeMemo = new Map<string, string[]>();

function walk(dir: string, out: string[]): void {
  if (!fs.existsSync(dir)) return;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "__tests__" || entry.name === "node_modules") continue;
      walk(full, out);
      continue;
    }
    if (entry.name.endsWith(".test.ts") || entry.name.endsWith(".test.tsx")) continue;
    if (entry.name.endsWith(".ts") || entry.name.endsWith(".tsx")) out.push(full);
  }
}

function relPath(file: string): string {
  return path.relative(process.cwd(), file).replace(/\\/g, "/");
}

function isSrcNonTest(file: string): boolean {
  const rel = relPath(file);
  if (!rel.startsWith("src/")) return false;
  if (rel.includes("/__tests__/")) return false;
  if (rel.endsWith(".test.ts") || rel.endsWith(".test.tsx")) return false;
  return true;
}

function srcRootNames(): string[] {
  const configPath = ts.findConfigFile(process.cwd(), ts.sys.fileExists, "tsconfig.json");
  if (!configPath) throw new Error("tsconfig.json not found");
  const config = ts.readConfigFile(configPath, ts.sys.readFile);
  const parsed = ts.parseJsonConfigFileContent(config.config, ts.sys, process.cwd());
  return parsed.fileNames.filter((file) => isSrcNonTest(file));
}

function fixtureRootNames(): string[] {
  const dir = path.join(process.cwd(), "src/__tests__/security/fixtures");
  const out: string[] = [];
  const walkFixtures = (current: string) => {
    if (!fs.existsSync(current)) return;
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) walkFixtures(full);
      else if (entry.name.endsWith(".ts") || entry.name.endsWith(".tsx")) out.push(full);
    }
  };
  walkFixtures(dir);
  return out;
}

function loadProgram(extraFiles: string[] = []): ts.Program {
  if (cachedProgram) return cachedProgram;
  const configPath = ts.findConfigFile(process.cwd(), ts.sys.fileExists, "tsconfig.json");
  if (!configPath) throw new Error("tsconfig.json not found");
  const config = ts.readConfigFile(configPath, ts.sys.readFile);
  const parsed = ts.parseJsonConfigFileContent(config.config, ts.sys, process.cwd());
  const program = ts.createProgram({
    rootNames: [...new Set([...srcRootNames(), ...fixtureRootNames(), ...extraFiles])],
    options: { ...parsed.options, noEmit: true },
  });
  cachedProgram = program;
  return program;
}

function isFunctionLike(
  node: ts.Node
): node is
  | ts.FunctionDeclaration
  | ts.FunctionExpression
  | ts.ArrowFunction
  | ts.MethodDeclaration
  | ts.ConstructorDeclaration
  | ts.GetAccessorDeclaration
  | ts.SetAccessorDeclaration {
  return (
    ts.isFunctionDeclaration(node) ||
    ts.isFunctionExpression(node) ||
    ts.isArrowFunction(node) ||
    ts.isMethodDeclaration(node) ||
    ts.isConstructorDeclaration(node) ||
    ts.isGetAccessorDeclaration(node) ||
    ts.isSetAccessorDeclaration(node)
  );
}

function functionBody(node: ts.Node): ts.Node | null {
  if (
    ts.isFunctionDeclaration(node) ||
    ts.isMethodDeclaration(node) ||
    ts.isConstructorDeclaration(node) ||
    ts.isGetAccessorDeclaration(node) ||
    ts.isSetAccessorDeclaration(node)
  ) {
    return node.body ?? null;
  }
  if (ts.isFunctionExpression(node) || ts.isArrowFunction(node)) return node.body;
  return null;
}

function unwrapFunction(expr: ts.Expression | undefined): ts.Node | null {
  if (!expr) return null;
  if (isFunctionLike(expr)) return expr;
  if (ts.isParenthesizedExpression(expr)) return unwrapFunction(expr.expression);
  if (ts.isCallExpression(expr)) {
    for (const arg of expr.arguments) {
      const inner = unwrapFunction(arg);
      if (inner) return inner;
    }
  }
  return null;
}

function functionFromDeclaration(decl: ts.Declaration): ts.Node | null {
  if (isFunctionLike(decl)) return decl;
  if (ts.isVariableDeclaration(decl) && decl.initializer) {
    return unwrapFunction(decl.initializer);
  }
  return null;
}

function resolveFunctionNode(
  expr: ts.Expression | undefined,
  checker: ts.TypeChecker
): ts.Node | null {
  if (!expr) return null;
  const literal = unwrapFunction(expr);
  if (literal) return literal;
  if (ts.isParenthesizedExpression(expr)) return resolveFunctionNode(expr.expression, checker);
  if (ts.isIdentifier(expr) || ts.isPropertyAccessExpression(expr)) {
    const symbol = resolveCallSymbol(
      checker,
      ts.isPropertyAccessExpression(expr) ? expr.name : expr
    );
    for (const decl of symbol?.declarations ?? []) {
      const fn = functionFromDeclaration(decl);
      if (fn) return fn;
      if (ts.isExportSpecifier(decl) || ts.isImportSpecifier(decl)) {
        const aliased = checker.getAliasedSymbol(checker.getSymbolAtLocation(decl.name) ?? symbol!);
        for (const inner of aliased?.declarations ?? []) {
          const resolved = functionFromDeclaration(inner);
          if (resolved) return resolved;
        }
      }
    }
  }
  if (ts.isCallExpression(expr)) {
    for (const arg of expr.arguments) {
      const inner = resolveFunctionNode(arg, checker);
      if (inner) return inner;
    }
  }
  return null;
}

function hasUseServerDirective(node: ts.Node): boolean {
  const body = functionBody(node);
  if (!body || !ts.isBlock(body)) return false;
  for (const stmt of body.statements) {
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

function collectModuleFunctions(sf: ts.SourceFile, checker: ts.TypeChecker): FnInfo[] {
  const file = sf.fileName;
  const out: FnInfo[] = [];

  const push = (name: string, node: ts.Node, exported: boolean) => {
    const body = functionBody(node);
    if (!body) return;
    const bodyFile = node.getSourceFile().fileName;
    out.push({
      key: `${relPath(file)}:${name}`,
      name,
      file: bodyFile,
      node,
      body,
      exported,
      useServer: hasUseServerDirective(node),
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
    if (
      ts.isMethodDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      !ts.isObjectLiteralExpression(node.parent) &&
      !ts.isClassDeclaration(node.parent)
    ) {
      const exported = Boolean(
        node.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword)
      );
      push(node.name.text, node, exported);
    }
    if (ts.isVariableStatement(node)) {
      const exported = Boolean(node.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword));
      for (const decl of node.declarationList.declarations) {
        if (!ts.isIdentifier(decl.name) || !decl.initializer) continue;
        const fn = resolveFunctionNode(decl.initializer, checker);
        if (fn) push(decl.name.text, fn, exported);
        if (ts.isObjectLiteralExpression(decl.initializer)) {
          for (const prop of decl.initializer.properties) {
            if (ts.isMethodDeclaration(prop) && ts.isIdentifier(prop.name)) {
              push(`${decl.name.text}.${prop.name.text}`, prop, exported);
            }
            if (
              ts.isPropertyAssignment(prop) &&
              ts.isIdentifier(prop.name) &&
              unwrapFunction(prop.initializer)
            ) {
              push(`${decl.name.text}.${prop.name.text}`, unwrapFunction(prop.initializer)!, exported);
            }
          }
        }
      }
    }
    if (ts.isClassDeclaration(node) && node.name) {
      const exported = Boolean(node.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword));
      for (const member of node.members) {
        if (ts.isMethodDeclaration(member) && ts.isIdentifier(member.name)) {
          push(`${node.name.text}.${member.name.text}`, member, exported);
        }
      }
    }
    if (ts.isExportAssignment(node) && !node.isExportEquals) {
      const fn = resolveFunctionNode(node.expression, checker);
      if (fn) push("default", fn, true);
    }
    if (ts.isExportDeclaration(node) && node.exportClause && ts.isNamedExports(node.exportClause)) {
      for (const el of node.exportClause.elements) {
        const exportName = el.name.text;
        const localName = (el.propertyName ?? el.name).text;
        const symbol = checker.getSymbolAtLocation(el.name);
        const resolved =
          symbol && symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol;
        let pushed = false;
        for (const decl of resolved?.declarations ?? []) {
          const fn = functionFromDeclaration(decl);
          if (fn) {
            push(exportName, fn, true);
            pushed = true;
            break;
          }
        }
        if (!pushed) {
          const local = sf.statements
            .flatMap((stmt) =>
              ts.isFunctionDeclaration(stmt) && stmt.name?.text === localName ? [stmt] : []
            )
            .at(0);
          if (local) push(exportName, local, true);
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return out;
}

function resolveCallSymbol(checker: ts.TypeChecker, node: ts.Node): ts.Symbol | undefined {
  let symbol = checker.getSymbolAtLocation(node);
  if (!symbol && ts.isPropertyAccessExpression(node)) {
    symbol = checker.getSymbolAtLocation(node.name);
  }
  const seen = new Set<ts.Symbol>();
  while (symbol && symbol.flags & ts.SymbolFlags.Alias && !seen.has(symbol)) {
    seen.add(symbol);
    symbol = checker.getAliasedSymbol(symbol);
  }
  if (symbol?.declarations?.some((decl) => ts.isBindingElement(decl))) {
    const binding = symbol.declarations.find((decl) => ts.isBindingElement(decl)) as
      | ts.BindingElement
      | undefined;
    if (binding) {
      const exportName = (binding.propertyName && ts.isIdentifier(binding.propertyName)
        ? binding.propertyName.text
        : ts.isIdentifier(binding.name)
          ? binding.name.text
          : undefined);
      const varDecl = binding.parent?.parent;
      if (
        exportName &&
        varDecl &&
        ts.isVariableDeclaration(varDecl) &&
        varDecl.initializer
      ) {
        let init: ts.Expression = varDecl.initializer;
        if (ts.isAwaitExpression(init)) init = init.expression;
        if (
          ts.isCallExpression(init) &&
          init.expression.kind === ts.SyntaxKind.ImportKeyword
        ) {
          const moduleType = checker.getTypeAtLocation(varDecl.initializer);
          const prop = checker.getPropertyOfType(moduleType, exportName);
          if (prop) {
            let resolved = prop;
            const aliasSeen = new Set<ts.Symbol>();
            while (resolved.flags & ts.SymbolFlags.Alias && !aliasSeen.has(resolved)) {
              aliasSeen.add(resolved);
              resolved = checker.getAliasedSymbol(resolved);
            }
            return resolved;
          }
        }
      }
    }
  }
  return symbol;
}

function objectLiteralOwnerName(node: ts.Node): string | null {
  if (!ts.isObjectLiteralExpression(node)) return null;
  const parent = node.parent;
  if (ts.isVariableDeclaration(parent) && ts.isIdentifier(parent.name)) {
    return parent.name.text;
  }
  return null;
}

function declarationKey(decl: ts.Declaration): string | null {
  const sf = decl.getSourceFile();
  if (ts.isFunctionDeclaration(decl) && decl.name) {
    return `${relPath(sf.fileName)}:${decl.name.text}`;
  }
  if (ts.isMethodDeclaration(decl) && ts.isIdentifier(decl.name)) {
    const parent = decl.parent;
    if (ts.isClassDeclaration(parent) && parent.name) {
      return `${relPath(sf.fileName)}:${parent.name.text}.${decl.name.text}`;
    }
    if (ts.isObjectLiteralExpression(parent)) {
      const owner = objectLiteralOwnerName(parent);
      if (owner) return `${relPath(sf.fileName)}:${owner}.${decl.name.text}`;
    }
    return `${relPath(sf.fileName)}:${decl.name.text}`;
  }
  if (isFunctionLike(decl)) {
    const parent = decl.parent;
    if (ts.isVariableDeclaration(parent) && ts.isIdentifier(parent.name)) {
      return `${relPath(sf.fileName)}:${parent.name.text}`;
    }
    if (ts.isPropertyAssignment(parent) && ts.isIdentifier(parent.name)) {
      const owner = objectLiteralOwnerName(parent.parent);
      if (owner) return `${relPath(sf.fileName)}:${owner}.${parent.name.text}`;
    }
    if (ts.isCallExpression(parent)) {
      const grand = parent.parent;
      if (ts.isVariableDeclaration(grand) && ts.isIdentifier(grand.name)) {
        return `${relPath(sf.fileName)}:${grand.name.text}`;
      }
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

function unwrapExpr(expr: ts.Expression): ts.Expression {
  let current = expr;
  while (
    ts.isParenthesizedExpression(current) ||
    ts.isAsExpression(current) ||
    ts.isTypeAssertionExpression(current) ||
    ts.isSatisfiesExpression(current)
  ) {
    current = current.expression;
  }
  return current;
}

function isNewOpenAI(node: ts.Node): boolean {
  const expr = ts.isExpression(node) ? unwrapExpr(node) : node;
  return (
    ts.isNewExpression(expr) &&
    ts.isIdentifier(expr.expression) &&
    expr.expression.text === "OpenAI"
  );
}

function containsNewOpenAI(node: ts.Node): boolean {
  let found = false;
  const visit = (child: ts.Node) => {
    if (found) return;
    if (isNewOpenAI(child)) {
      found = true;
      return;
    }
    ts.forEachChild(child, visit);
  };
  visit(node);
  return found;
}

function moduleOpenAIClients(sf: ts.SourceFile): Set<string> {
  const names = new Set<string>();
  for (const stmt of sf.statements) {
    if (!ts.isVariableStatement(stmt)) continue;
    for (const decl of stmt.declarationList.declarations) {
      if (!ts.isIdentifier(decl.name) || !decl.initializer) continue;
      if (isNewOpenAI(decl.initializer)) names.add(decl.name.text);
    }
  }
  return names;
}

function isOpenAIClientExpr(
  expr: ts.Expression,
  checker: ts.TypeChecker,
  moduleClients: Set<string>
): boolean {
  if (ts.isIdentifier(expr) && moduleClients.has(expr.text)) return true;
  const typeName = checker.typeToString(checker.getTypeAtLocation(expr));
  return /\bOpenAI\b/.test(typeName);
}

function logCostEventHasAiKind(call: ts.CallExpression, checker: ts.TypeChecker): boolean {
  const symbol = resolveCallSymbol(checker, call.expression);
  if (symbol?.getName() !== "logCostEvent") return false;
  const arg = call.arguments[0];
  if (!arg) return false;
  const text = arg.getText();
  return AI_KINDS.some((kind) => text.includes(kind));
}

function collectSpendRoots(program: ts.Program, functions: FnInfo[]): Set<string> {
  const checker = program.getTypeChecker();
  const roots = new Set<string>();
  const clientsByFile = new Map<string, Set<string>>();
  for (const sf of program.getSourceFiles()) {
    clientsByFile.set(sf.fileName, moduleOpenAIClients(sf));
  }
  for (const fn of functions) {
    if (containsNewOpenAI(fn.body)) roots.add(fn.key);
    const moduleClients = clientsByFile.get(fn.file) ?? new Set();
    const visit = (node: ts.Node) => {
      if (ts.isCallExpression(node) && logCostEventHasAiKind(node, checker)) {
        roots.add(fn.key);
      }
      if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
        let current: ts.Expression = node.expression.expression;
        while (ts.isPropertyAccessExpression(current)) current = current.expression;
        if (isOpenAIClientExpr(current, checker, moduleClients)) {
          roots.add(fn.key);
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(fn.body);
  }
  return roots;
}

function keysFromExpr(expr: ts.Expression, checker: ts.TypeChecker): string[] {
  if (ts.isIdentifier(expr) || ts.isPropertyAccessExpression(expr)) {
    return symbolKeys(resolveCallSymbol(checker, ts.isPropertyAccessExpression(expr) ? expr.name : expr));
  }
  return [];
}

function calleesOf(fn: FnInfo, checker: ts.TypeChecker): string[] {
  const cached = calleeMemo.get(fn.key);
  if (cached) return cached;
  const keys: string[] = [];
  const visit = (node: ts.Node) => {
    if (ts.isCallExpression(node)) {
      keys.push(...symbolKeys(resolveCallSymbol(checker, node.expression)));
      for (const arg of node.arguments) {
        keys.push(...keysFromExpr(arg, checker));
      }
    }
    if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      // Resolved at the binding site below.
    }
    if (
      ts.isVariableDeclaration(node) &&
      node.initializer &&
      ts.isAwaitExpression(node.initializer) &&
      ts.isCallExpression(node.initializer.expression) &&
      node.initializer.expression.expression.kind === ts.SyntaxKind.ImportKeyword
    ) {
      if (ts.isObjectBindingPattern(node.name)) {
        for (const el of node.name.elements) {
          if (ts.isIdentifier(el.name)) {
            keys.push(...symbolKeys(resolveCallSymbol(checker, el.name)));
          }
        }
      } else if (ts.isIdentifier(node.name)) {
        keys.push(...symbolKeys(resolveCallSymbol(checker, node.name)));
      }
    }
    if (ts.isIdentifier(node) || ts.isPropertyAccessExpression(node)) {
      const parent = node.parent;
      const isCallee =
        ts.isCallExpression(parent) &&
        (parent.expression === node ||
          (ts.isPropertyAccessExpression(parent.expression) && parent.expression.name === node));
      if (!isCallee) {
        keys.push(
          ...symbolKeys(
            resolveCallSymbol(checker, ts.isPropertyAccessExpression(node) ? node.name : node)
          )
        );
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(fn.body);
  calleeMemo.set(fn.key, keys);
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

function isSpendCall(
  node: ts.CallExpression,
  checker: ts.TypeChecker,
  spend: Set<string>,
  moduleClients: Set<string>
): boolean {
  if (logCostEventHasAiKind(node, checker)) return true;
  if (symbolKeys(resolveCallSymbol(checker, node.expression)).some((key) => spend.has(key))) {
    return true;
  }
  if (ts.isPropertyAccessExpression(node.expression)) {
    let current: ts.Expression = node.expression.expression;
    while (ts.isPropertyAccessExpression(current)) current = current.expression;
    if (isOpenAIClientExpr(current, checker, moduleClients)) return true;
  }
  return false;
}

/** One walker: a gate counts only if it is unconditional and before the first spend. */
function hasUnconditionalBudgetGateBeforeSpend(
  fn: FnInfo,
  checker: ts.TypeChecker,
  spend: Set<string>,
  moduleClients: Set<string>
): boolean {
  let gated = false;
  let sawSpend = false;
  const visit = (node: ts.Node, insideCondition: boolean) => {
    if (sawSpend) return;
    if (ts.isCallExpression(node)) {
      const symbol = resolveCallSymbol(checker, node.expression);
      if (symbol?.getName() === "assertWithinAiBudget" && !insideCondition) {
        gated = true;
      }
      if (isSpendCall(node, checker, spend, moduleClients) || containsNewOpenAI(node)) {
        sawSpend = true;
        return;
      }
    }
    if (isNewOpenAI(node)) {
      sawSpend = true;
      return;
    }
    const nextInside =
      insideCondition ||
      ts.isIfStatement(node) ||
      ts.isConditionalExpression(node) ||
      ts.isCaseClause(node);
    ts.forEachChild(node, (child) => visit(child, nextInside));
  };
  visit(fn.body, false);
  return gated;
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
  clientsByFile: Map<string, Set<string>>,
  seen: Set<string>
): boolean {
  const moduleClients = clientsByFile.get(fn.file) ?? new Set();
  if (hasUnconditionalBudgetGateBeforeSpend(fn, checker, spend, moduleClients)) return true;
  if (seen.has(fn.key)) return false;
  seen.add(fn.key);
  const spendCallees = calleesOf(fn, checker)
    .map((key) => functionsByKey.get(key))
    .filter((callee): callee is FnInfo => Boolean(callee) && spend.has(callee!.key));
  if (spendCallees.length === 0) return !spend.has(fn.key);
  return spendCallees.every((callee) =>
    entryIsGated(callee, functionsByKey, spend, checker, clientsByFile, seen)
  );
}

function collectFunctions(program: ts.Program, extraFiles: string[]): FnInfo[] {
  const extra = new Set(extraFiles.map((file) => path.resolve(file)));
  const checker = program.getTypeChecker();
  const functions: FnInfo[] = [];
  for (const sf of program.getSourceFiles()) {
    if (sf.isDeclarationFile) continue;
    const resolved = path.resolve(sf.fileName);
    if (!isSrcNonTest(sf.fileName) && !extra.has(resolved)) continue;
    functions.push(...collectModuleFunctions(sf, checker));
  }
  return functions;
}

/** Scan `"use server"` exports and route handlers under `roots` for ungated spend. */
export function scanSpendEntries(roots: string[]): string[] {
  calleeMemo.clear();
  const extra: string[] = [];
  for (const root of roots) {
    if (!fs.existsSync(root)) continue;
    const stat = fs.statSync(root);
    if (stat.isDirectory()) {
      const walkAll = (dir: string) => {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
          const full = path.join(dir, entry.name);
          if (entry.isDirectory()) walkAll(full);
          else if (entry.name.endsWith(".ts") || entry.name.endsWith(".tsx")) extra.push(full);
        }
      };
      if (root.replace(/\\/g, "/").includes("/__tests__/")) walkAll(root);
      else walk(root, extra);
    } else {
      extra.push(root);
    }
  }
  const extrasOutsideSrc = extra.filter((file) => !isSrcNonTest(file));
  const program = loadProgram(extrasOutsideSrc);
  const checker = program.getTypeChecker();
  const functions = collectFunctions(program, extra);
  const spend = closeSpendSet(functions, collectSpendRoots(program, functions), checker);
  const functionsByKey = new Map(functions.map((fn) => [fn.key, fn]));
  const missing: string[] = [];
  const rootFiles = new Set(extra.map((file) => path.resolve(file)));
  const clientsByFile = new Map<string, Set<string>>();
  for (const sf of program.getSourceFiles()) {
    clientsByFile.set(sf.fileName, moduleOpenAIClients(sf));
  }
  for (const sf of program.getSourceFiles()) {
    if (sf.isDeclarationFile) continue;
    if (!rootFiles.has(path.resolve(sf.fileName))) continue;
    const rel = relPath(sf.fileName);
    const isRoute = path.basename(sf.fileName) === "route.ts";
    const fileUseServer = hasUseServer(sf);
    for (const fn of collectModuleFunctions(sf, checker)) {
      if (fn.useServer) {
        // Inline "use server" marks a server action even when the function is not exported.
      } else if (!fn.exported) {
        continue;
      }
      if (isRoute && !ROUTE_HANDLERS.has(fn.name) && fn.name !== "default") continue;
      if (!isRoute && !fileUseServer && !fn.useServer) continue;
      if (!reachesSpend(fn, spend, checker) && !spend.has(fn.key)) continue;
      const key = `${rel}:${fn.name}`;
      if (ALLOWLIST[key]) continue;
      if (!entryIsGated(fn, functionsByKey, spend, checker, clientsByFile, new Set())) {
        missing.push(key);
      }
    }
  }
  return missing;
}

export function collectDerivedSpendRootNames(): string[] {
  const program = loadProgram();
  const checker = program.getTypeChecker();
  const functions = collectFunctions(program, []);
  const spend = closeSpendSet(functions, collectSpendRoots(program, functions), checker);
  return [...spend].map((key) => key.split(":")[1]!).sort();
}

export function staleAllowlistEntries(): string[] {
  const program = loadProgram();
  const checker = program.getTypeChecker();
  const functions = collectFunctions(program, []);
  const spend = closeSpendSet(functions, collectSpendRoots(program, functions), checker);
  const byKey = new Map(functions.map((fn) => [fn.key, fn]));
  const stale: string[] = [];
  for (const key of Object.keys(ALLOWLIST)) {
    const fn = byKey.get(key);
    if (!fn) {
      stale.push(`${key} missing`);
      continue;
    }
    if (!reachesSpend(fn, spend, checker) && !spend.has(fn.key)) {
      stale.push(`${key} does not reach spend`);
    }
  }
  return stale;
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
    const started = Date.now();
    const missing = scanSpendEntries([path.join(process.cwd(), "src", "app")]);
    const runtimeMs = Date.now() - started;
    console.log(`static spend guard runtime_ms=${runtimeMs}`);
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

  it("flags a route that calls transcribeChunk directly", () => {
    const missing = scanSpendEntries([
      path.join(process.cwd(), "src/__tests__/security/fixtures/direct-transcribe"),
    ]);
    expect(missing).toEqual(
      expect.arrayContaining(["src/__tests__/security/fixtures/direct-transcribe/route.ts:POST"])
    );
  });

  it("flags a transitive helper chain that reaches spend", () => {
    const missing = scanSpendEntries([
      path.join(process.cwd(), "src/__tests__/security/fixtures/transitive-helper"),
    ]);
    expect(missing).toEqual(
      expect.arrayContaining(["src/__tests__/security/fixtures/transitive-helper/route.ts:POST"])
    );
  });

  it("flags a conditional-only budget gate", () => {
    const missing = scanSpendEntries([
      path.join(process.cwd(), "src/__tests__/security/fixtures/ungated-generate-notes.ts"),
    ]);
    expect(missing).toEqual(
      expect.arrayContaining([
        "src/__tests__/security/fixtures/ungated-generate-notes.ts:generateNotesFromWhiteboardSessionAction",
      ])
    );
  });

  it("flags a budget gate that runs after the spend call", () => {
    const missing = scanSpendEntries([
      path.join(process.cwd(), "src/__tests__/security/fixtures/gate-after-spend"),
    ]);
    expect(missing).toEqual(
      expect.arrayContaining(["src/__tests__/security/fixtures/gate-after-spend/route.ts:POST"])
    );
  });

  it("does not flag a route whose budget gate runs before spend", () => {
    const missing = scanSpendEntries([
      path.join(process.cwd(), "src/__tests__/security/fixtures/properly-gated"),
    ]);
    expect(missing).not.toEqual(
      expect.arrayContaining(["src/__tests__/security/fixtures/properly-gated/route.ts:POST"])
    );
  });

  it("flags a non-exported inline use-server function that spends without a gate", () => {
    const missing = scanSpendEntries([
      path.join(process.cwd(), "src/__tests__/security/fixtures/inline-use-server/ungated.ts"),
    ]);
    expect(missing).toEqual(
      expect.arrayContaining([
        "src/__tests__/security/fixtures/inline-use-server/ungated.ts:leakSpend",
      ])
    );
  });

  it("does not flag a gated non-exported inline use-server function", () => {
    const missing = scanSpendEntries([
      path.join(process.cwd(), "src/__tests__/security/fixtures/inline-use-server/gated.ts"),
    ]);
    expect(missing).not.toEqual(
      expect.arrayContaining([
        "src/__tests__/security/fixtures/inline-use-server/gated.ts:gatedLeakSpend",
      ])
    );
  });

  it("flags a route that spends through a destructured dynamic import", () => {
    const missing = scanSpendEntries([
      path.join(
        process.cwd(),
        "src/__tests__/security/fixtures/destructured-dynamic-import/ungated"
      ),
    ]);
    expect(missing).toEqual(
      expect.arrayContaining([
        "src/__tests__/security/fixtures/destructured-dynamic-import/ungated/route.ts:POST",
      ])
    );
  });

  it("does not flag a gated destructured dynamic import spend", () => {
    const missing = scanSpendEntries([
      path.join(
        process.cwd(),
        "src/__tests__/security/fixtures/destructured-dynamic-import/gated"
      ),
    ]);
    expect(missing).not.toEqual(
      expect.arrayContaining([
        "src/__tests__/security/fixtures/destructured-dynamic-import/gated/route.ts:POST",
      ])
    );
  });

  it("flags a route that spends through object-literal methods and arrows", () => {
    const missing = scanSpendEntries([
      path.join(process.cwd(), "src/__tests__/security/fixtures/object-literal-spend/ungated"),
    ]);
    expect(missing).toEqual(
      expect.arrayContaining([
        "src/__tests__/security/fixtures/object-literal-spend/ungated/route.ts:POST",
      ])
    );
  });

  it("does not flag a gated object-literal spend helper", () => {
    const missing = scanSpendEntries([
      path.join(process.cwd(), "src/__tests__/security/fixtures/object-literal-spend/gated"),
    ]);
    expect(missing).not.toEqual(
      expect.arrayContaining([
        "src/__tests__/security/fixtures/object-literal-spend/gated/route.ts:POST",
      ])
    );
  });

  it("flags POST assigned from wrap(handler) when handler spends ungated", () => {
    const missing = scanSpendEntries([
      path.join(process.cwd(), "src/__tests__/security/fixtures/wrapped-handler/ungated"),
    ]);
    expect(missing).toEqual(
      expect.arrayContaining([
        "src/__tests__/security/fixtures/wrapped-handler/ungated/route.ts:POST",
      ])
    );
  });

  it("does not flag wrap(handler) when the handler gates before spend", () => {
    const missing = scanSpendEntries([
      path.join(process.cwd(), "src/__tests__/security/fixtures/wrapped-handler/gated"),
    ]);
    expect(missing).not.toEqual(
      expect.arrayContaining([
        "src/__tests__/security/fixtures/wrapped-handler/gated/route.ts:POST",
      ])
    );
  });

  it("flags export { handler as POST } when the handler spends ungated", () => {
    const missing = scanSpendEntries([
      path.join(process.cwd(), "src/__tests__/security/fixtures/alias-export/ungated"),
    ]);
    expect(missing).toEqual(
      expect.arrayContaining([
        "src/__tests__/security/fixtures/alias-export/ungated/route.ts:POST",
      ])
    );
  });

  it("does not flag export { handler as POST } when the handler gates before spend", () => {
    const missing = scanSpendEntries([
      path.join(process.cwd(), "src/__tests__/security/fixtures/alias-export/gated"),
    ]);
    expect(missing).not.toEqual(
      expect.arrayContaining([
        "src/__tests__/security/fixtures/alias-export/gated/route.ts:POST",
      ])
    );
  });

  it("flags a route that re-exports an ungated POST handler", () => {
    const missing = scanSpendEntries([
      path.join(process.cwd(), "src/__tests__/security/fixtures/reexport-handler/ungated"),
    ]);
    expect(missing).toEqual(
      expect.arrayContaining([
        "src/__tests__/security/fixtures/reexport-handler/ungated/route.ts:POST",
      ])
    );
  });

  it("does not flag a route that re-exports a gated POST handler", () => {
    const missing = scanSpendEntries([
      path.join(process.cwd(), "src/__tests__/security/fixtures/reexport-handler/gated"),
    ]);
    expect(missing).not.toEqual(
      expect.arrayContaining([
        "src/__tests__/security/fixtures/reexport-handler/gated/route.ts:POST",
      ])
    );
  });

  it("flags a route that passes a spend function as a callback value", () => {
    const missing = scanSpendEntries([
      path.join(process.cwd(), "src/__tests__/security/fixtures/callback-spend/ungated"),
    ]);
    expect(missing).toEqual(
      expect.arrayContaining([
        "src/__tests__/security/fixtures/callback-spend/ungated/route.ts:POST",
      ])
    );
  });

  it("does not flag a gated route that passes a spend function as a callback value", () => {
    const missing = scanSpendEntries([
      path.join(process.cwd(), "src/__tests__/security/fixtures/callback-spend/gated"),
    ]);
    expect(missing).not.toEqual(
      expect.arrayContaining([
        "src/__tests__/security/fixtures/callback-spend/gated/route.ts:POST",
      ])
    );
  });

  it("flags a route whose callee uses a module-level OpenAI client in another file", () => {
    const missing = scanSpendEntries([
      path.join(
        process.cwd(),
        "src/__tests__/security/fixtures/cross-file-module-client/ungated"
      ),
    ]);
    expect(missing).toEqual(
      expect.arrayContaining([
        "src/__tests__/security/fixtures/cross-file-module-client/ungated/route.ts:POST",
      ])
    );
  });

  it("does not flag a gated route whose callee uses a module-level OpenAI client in another file", () => {
    const missing = scanSpendEntries([
      path.join(
        process.cwd(),
        "src/__tests__/security/fixtures/cross-file-module-client/gated"
      ),
    ]);
    expect(missing).not.toEqual(
      expect.arrayContaining([
        "src/__tests__/security/fixtures/cross-file-module-client/gated/route.ts:POST",
      ])
    );
  });

  it("flags a new user-facing wrapper around an allowlisted automatic path", () => {
    const missing = scanSpendEntries([
      path.join(process.cwd(), "src/__tests__/security/fixtures/allowlist-wrapper/ungated.ts"),
    ]);
    expect(missing).toEqual(
      expect.arrayContaining([
        "src/__tests__/security/fixtures/allowlist-wrapper/ungated.ts:userTriggeredEnqueueAction",
      ])
    );
  });

  it("does not flag a gated user-facing wrapper around an allowlisted automatic path", () => {
    const missing = scanSpendEntries([
      path.join(process.cwd(), "src/__tests__/security/fixtures/allowlist-wrapper/gated.ts"),
    ]);
    expect(missing).not.toEqual(
      expect.arrayContaining([
        "src/__tests__/security/fixtures/allowlist-wrapper/gated.ts:userTriggeredEnqueueAction",
      ])
    );
  });

  it("rejects stale allowlist entries that are missing or do not reach spend", () => {
    expect(staleAllowlistEntries()).toEqual([]);
  });
});
