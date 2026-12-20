/**
 * Fixture: the budget gate is only reached through &&, so it is not unconditional.
 */

import { transcribeChunk } from "@/lib/recording/transcribe-chunk";
import { assertWithinAiBudget } from "@/lib/observability/cost-events";

export async function POST(cond: boolean): Promise<void> {
  cond && (await assertWithinAiBudget("tutor", { surface: "transcribe" }));
  await transcribeChunk({
    buffer: Buffer.from("x"),
    filename: "a.webm",
    mimeType: "audio/webm",
    sessionId: "fixture",
    adminUserId: "tutor",
  });
}
