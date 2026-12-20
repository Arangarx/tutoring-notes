/**
 * Fixture: POST gates, then spends through a destructured dynamic import.
 */

import { assertWithinAiBudget } from "@/lib/observability/cost-events";

export async function POST(): Promise<void> {
  await assertWithinAiBudget("tutor", { surface: "transcribe" });
  const { transcribeChunk } = await import("@/lib/recording/transcribe-chunk");
  await transcribeChunk({
    buffer: Buffer.from("x"),
    filename: "a.webm",
    mimeType: "audio/webm",
    sessionId: "fixture",
    adminUserId: "tutor",
  });
}
