/**
 * Fixture: POST is a wrapped identifier, not a function literal, and spends
 * with no budget gate.
 */

import { transcribeChunk } from "@/lib/recording/transcribe-chunk";

async function handler(): Promise<void> {
  await transcribeChunk({
    buffer: Buffer.from("x"),
    filename: "a.webm",
    mimeType: "audio/webm",
    sessionId: "fixture",
    adminUserId: "tutor",
  });
}

function wrap<T extends (...args: never[]) => unknown>(fn: T): T {
  return fn;
}

export const POST = wrap(handler);
