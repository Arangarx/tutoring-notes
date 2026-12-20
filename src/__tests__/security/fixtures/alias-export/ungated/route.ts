/**
 * Fixture: POST is an alias export of a local handler that spends ungated.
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

export { handler as POST };
