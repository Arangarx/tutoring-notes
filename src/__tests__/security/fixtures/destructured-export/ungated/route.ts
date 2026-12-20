/**
 * Fixture: POST is exported via destructuring from a handlers object, ungated.
 */

import { transcribeChunk } from "@/lib/recording/transcribe-chunk";

const handlers = {
  async POST(): Promise<void> {
    await transcribeChunk({
      buffer: Buffer.from("x"),
      filename: "a.webm",
      mimeType: "audio/webm",
      sessionId: "fixture",
      adminUserId: "tutor",
    });
  },
};

export const { POST } = handlers;
