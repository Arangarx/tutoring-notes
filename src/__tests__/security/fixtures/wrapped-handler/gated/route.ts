/**
 * Fixture: POST is a wrapped identifier that gates before spend.
 */

import { transcribeChunk } from "@/lib/recording/transcribe-chunk";
import { assertWithinAiBudget } from "@/lib/observability/cost-events";

async function handler(): Promise<void> {
  await assertWithinAiBudget("tutor", { surface: "transcribe" });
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
