/**
 * Fixture: the old generateNotesFromWhiteboardSessionAction shape that
 * gated the AI budget only when session.endedAt was set. A live-session
 * call skipped the check. The static guard must flag this file.
 *
 * This is a valid `"use server"` entry so scanSpendEntries can see it.
 */

"use server";

import { generateSessionNote } from "@/lib/ai";
import { assertWithinAiBudget } from "@/lib/observability/cost-events";

export async function generateNotesFromWhiteboardSessionAction(
  whiteboardSessionId: string
): Promise<void> {
  const session = { endedAt: null as Date | null, adminUserId: "tutor" };
  if (session.endedAt) {
    await assertWithinAiBudget(session.adminUserId, { surface: "generate_notes" });
  }
  await generateSessionNote({
    studentName: "fixture",
    sessionText: whiteboardSessionId,
  });
}
