/**
 * Fixture: the budget gate runs after spend reached through a function reference.
 */

import { transcribeChunk } from "@/lib/recording/transcribe-chunk";
import { assertWithinAiBudget } from "@/lib/observability/cost-events";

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
  await assertWithinAiBudget("tutor", { surface: "transcribe" });
}
