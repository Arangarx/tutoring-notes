/**
 * Fixture: a route that calls transcribeChunk with no budget gate.
 * The static guard must flag POST.
 */

import { transcribeChunk } from "@/lib/recording/transcribe-chunk";

export async function POST(): Promise<void> {
  await transcribeChunk({
    buffer: Buffer.from("x"),
    filename: "a.webm",
    mimeType: "audio/webm",
    sessionId: "fixture",
    adminUserId: "tutor",
  });
}
