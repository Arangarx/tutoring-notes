/**
 * Fixture: a user-facing wrapper around an allowlisted automatic path that
 * gates the budget before calling it.
 */

"use server";

import { enqueueChunkTranscriptionAction } from "@/app/admin/students/[id]/whiteboard/actions";
import { assertWithinAiBudget } from "@/lib/observability/cost-events";

export async function userTriggeredEnqueueAction(
  whiteboardSessionId: string
): Promise<void> {
  await assertWithinAiBudget("tutor", { surface: "transcribe" });
  await enqueueChunkTranscriptionAction(whiteboardSessionId, {
    chunkBlobUrl: "https://example.invalid/chunk.webm",
    recordingTimeOffsetMs: 0,
  });
}
