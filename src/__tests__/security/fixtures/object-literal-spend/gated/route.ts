/**
 * Fixture: POST gates, then reaches spend through object-literal helpers.
 */

import { transcribeChunk } from "@/lib/recording/transcribe-chunk";
import { assertWithinAiBudget } from "@/lib/observability/cost-events";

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
  await assertWithinAiBudget("tutor", { surface: "transcribe" });
  await helpers.viaMethod();
  await helpers.viaArrow();
}
