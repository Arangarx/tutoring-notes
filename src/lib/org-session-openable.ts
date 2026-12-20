/** Whether this viewer may open the session. Env scope (`null`) opens every row. */
export function whiteboardSessionOpenable(
  viewerAdminUserId: string | null,
  sessionAdminUserId: string
): boolean {
  return viewerAdminUserId == null || sessionAdminUserId === viewerAdminUserId;
}

/** Display name for the tutor who taught a session this viewer cannot open. */
export function tutorTaughtByName(adminUser: {
  displayName: string | null;
  email: string;
}): string {
  return adminUser.displayName?.trim() || adminUser.email;
}
