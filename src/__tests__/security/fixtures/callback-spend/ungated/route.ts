/**
 * Fixture: POST passes a spend function as a value (map / setTimeout) with no gate.
 */

import { transcribeChunk } from "@/lib/recording/transcribe-chunk";

async function spendFn(): Promise<void> {
  await transcribeChunk({
    buffer: Buffer.from("x"),
    filename: "a.webm",
    mimeType: "audio/webm",
    sessionId: "fixture",
    adminUserId: "tutor",
  });
}

export async function POST(): Promise<void> {
  await Promise.all([1].map(spendFn));
  setTimeout(spendFn, 0);
}
