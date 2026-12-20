/**
 * Fixture: anonymous default export spends with no budget gate.
 */

import { transcribeChunk } from "@/lib/recording/transcribe-chunk";

export default async function (): Promise<void> {
  await transcribeChunk({
    buffer: Buffer.from("x"),
    filename: "a.webm",
    mimeType: "audio/webm",
    sessionId: "fixture",
    adminUserId: "tutor",
  });
}
