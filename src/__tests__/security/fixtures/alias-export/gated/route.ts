/**
 * Fixture: POST is an alias export of a local handler that gates before spend.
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

export { handler as POST };
