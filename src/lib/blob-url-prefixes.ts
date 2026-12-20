/**
 * Pathname layout for blob ownership. `blob-url-guard.ts` is the security
 * check and re-exports these. Browser upload code imports this file because
 * the guard module is server-only.
 *
 * Trailing slashes are required so `abc` does not match `abcd`.
 */

/** Client uploads for every session of this student: `whiteboard-sessions/<studentId>/`. */
export function clientWhiteboardStudentPrefix(studentId: string): string {
  return `whiteboard-sessions/${studentId}/`;
}

/** Client uploads: `whiteboard-sessions/<studentId>/<sessionId>/`. */
export function clientWhiteboardSessionPrefix(
  studentId: string,
  whiteboardSessionId: string
): string {
  return `whiteboard-sessions/${studentId}/${whiteboardSessionId}/`;
}

/** Server events and concat: `whiteboard-sessions/<adminUserId>/<studentId>/`. */
export function serverWhiteboardSessionPrefix(adminUserId: string, studentId: string): string {
  return `whiteboard-sessions/${adminUserId}/${studentId}/`;
}

/** Audio recordings and transcript chunks: `sessions/<studentId>/`. */
export function studentAudioPrefix(studentId: string): string {
  return `sessions/${studentId}/`;
}

/** One session's audio objects: `sessions/<studentId>/<sessionId>`. */
export function sessionAudioPrefix(studentId: string, whiteboardSessionId: string): string {
  return `sessions/${studentId}/${whiteboardSessionId}`;
}

/** One session's server files: `whiteboard-sessions/<adminUserId>/<studentId>/<sessionId>`. */
export function sessionServerObjectPrefix(
  adminUserId: string,
  studentId: string,
  whiteboardSessionId: string
): string {
  return `whiteboard-sessions/${adminUserId}/${studentId}/${whiteboardSessionId}`;
}

/** Legacy recovery checkpoints: `whiteboard-checkpoints/<sessionId>/`. */
export function checkpointBlobPrefix(whiteboardSessionId: string): string {
  return `whiteboard-checkpoints/${whiteboardSessionId}/`;
}
