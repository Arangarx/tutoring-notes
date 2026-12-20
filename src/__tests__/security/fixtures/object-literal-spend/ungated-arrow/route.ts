/**
 * Fixture: POST reaches spend only through a property-assigned arrow, with no gate.
 */

import { transcribeChunk } from "@/lib/recording/transcribe-chunk";

const helpers = {
  viaArrow: async (): Promise<void> => {
    await transcribeChunk({
      buffer: Buffer.from("x"),
      filename: "a.webm",
      mimeType: "audio/webm",
      sessionId: "fixture",
      adminUserId: "tutor",
    });
  },
};

export async function POST(): Promise<void> {
  await helpers.viaArrow();
}
