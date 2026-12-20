/**
 * Fixture: the budget gate sits in a try whose catch swallows the failure.
 */

import { transcribeChunk } from "@/lib/recording/transcribe-chunk";
import { assertWithinAiBudget } from "@/lib/observability/cost-events";

export async function POST(): Promise<void> {
  try {
    await assertWithinAiBudget("tutor", { surface: "transcribe" });
  } catch {
    // swallowed
  }
  await transcribeChunk({
    buffer: Buffer.from("x"),
    filename: "a.webm",
    mimeType: "audio/webm",
    sessionId: "fixture",
    adminUserId: "tutor",
  });
}
