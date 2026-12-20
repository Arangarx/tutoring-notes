/**
 * Fixture: a non-exported function with an inline "use server" directive
 * that spends with no budget gate. The static guard must flag it.
 */

import { transcribeChunk } from "@/lib/recording/transcribe-chunk";

async function leakSpend(): Promise<void> {
  "use server";
  await transcribeChunk({
    buffer: Buffer.from("x"),
    filename: "a.webm",
    mimeType: "audio/webm",
    sessionId: "fixture",
    adminUserId: "tutor",
  });
}

export function bindLeak(): () => Promise<void> {
  return leakSpend;
}
