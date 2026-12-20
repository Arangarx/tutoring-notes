/**
 * Fixture: POST reaches spend only through a helper chain, with no gate.
 */

import { transcribeChunk } from "@/lib/recording/transcribe-chunk";

async function inner(): Promise<void> {
  await transcribeChunk({
    buffer: Buffer.from("x"),
    filename: "a.webm",
    mimeType: "audio/webm",
    sessionId: "fixture",
    adminUserId: "tutor",
  });
}

async function outer(): Promise<void> {
  await inner();
}

export const POST = wrap(async function POST(): Promise<void> {
  await outer();
});

function wrap<T extends (...args: never[]) => unknown>(fn: T): T {
  return fn;
}
