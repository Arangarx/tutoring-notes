/**
 * Fixture: the old generateNotesFromWhiteboardSessionAction shape that
 * gated the AI budget only when session.endedAt was set. A live-session
 * call skipped the check. The static guard must flag this file.
 */

export async function generateNotesFromWhiteboardSessionAction(
  whiteboardSessionId: string
): Promise<void> {
  const session = { endedAt: null as Date | null, adminUserId: "tutor" };
  if (session.endedAt) {
    await assertWithinAiBudget(session.adminUserId);
  }
  await generateSessionNote(whiteboardSessionId);
}

async function assertWithinAiBudget(_adminUserId: string): Promise<void> {}
async function generateSessionNote(_id: string): Promise<void> {}
