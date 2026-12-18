/**
 * Prefix strings for board blobs. Shared so erasure inventory does not import
 * `board-purge.ts` (that module pulls the purge runner, `after()`, and the DB).
 *
 * `blob-url-prefixes.ts` on the unmerged guard branch is the layout module.
 * These two helpers stay here until that branch lands.
 */

/**
 * Every board blob a client can upload for this session. Trailing slash required, so session `abc` never
 * matches `abcd…`. The concat audio, the placeholder events blob and the server-assembled log live at
 * `whiteboard-sessions/<adminUserId>/<studentId>/<file>` and so are never under it.
 */
export function boardPurgeSessionPrefix(studentId: string, whiteboardSessionId: string): string {
  return `whiteboard-sessions/${studentId}/${whiteboardSessionId}/`;
}

/** Legacy recovery checkpoints the checkpoint route writes for the session. */
export function boardPurgeCheckpointPrefix(whiteboardSessionId: string): string {
  return `whiteboard-checkpoints/${whiteboardSessionId}/`;
}
