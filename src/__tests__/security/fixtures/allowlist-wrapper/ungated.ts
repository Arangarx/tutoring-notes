/**
 * Fixture: a new user-facing server action that wraps an allowlisted
 * automatic path without its own budget gate. Must fail the guard.
 */

"use server";

import { enqueueChunkTranscriptionAction } from "@/app/admin/students/[id]/whiteboard/actions";

export async function userTriggeredEnqueueAction(
  whiteboardSessionId: string
): Promise<void> {
  await enqueueChunkTranscriptionAction(whiteboardSessionId, {
    chunkBlobUrl: "https://example.invalid/chunk.webm",
    recordingTimeOffsetMs: 0,
  });
}
