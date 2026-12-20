/**
 * Fixture: a non-exported inline "use server" function that gates before spend.
 */

import { transcribeChunk } from "@/lib/recording/transcribe-chunk";
import { assertWithinAiBudget } from "@/lib/observability/cost-events";

async function gatedLeakSpend(): Promise<void> {
  "use server";
  await assertWithinAiBudget("tutor", { surface: "transcribe" });
  await transcribeChunk({
    buffer: Buffer.from("x"),
    filename: "a.webm",
    mimeType: "audio/webm",
    sessionId: "fixture",
    adminUserId: "tutor",
  });
}

export function bindGatedLeak(): () => Promise<void> {
  return gatedLeakSpend;
}
