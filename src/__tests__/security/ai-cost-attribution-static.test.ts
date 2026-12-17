/**
 * Every AI-kind logCostEvent call in production source names adminUserId
 * in that call, so a Whisper or extract row is attributable to a tutor.
 */

import fs from "node:fs";
import path from "node:path";

const AI_KINDS = [
  "WHISPER_TRANSCRIPTION",
  "GPT_NOTES_GENERATION",
  "GPT_ASSESSMENT_EXTRACTION",
];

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
