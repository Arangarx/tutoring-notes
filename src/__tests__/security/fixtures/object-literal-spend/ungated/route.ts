/**
 * Fixture: POST reaches spend through an object-literal method and a
 * property-assigned arrow, with no budget gate.
 */

import { transcribeChunk } from "@/lib/recording/transcribe-chunk";

const helpers = {
  async viaMethod(): Promise<void> {
    await transcribeChunk({
      buffer: Buffer.from("x"),
      filename: "a.webm",
      mimeType: "audio/webm",
      sessionId: "fixture",
      adminUserId: "tutor",
    });
  },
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
  await helpers.viaMethod();
  await helpers.viaArrow();
}
