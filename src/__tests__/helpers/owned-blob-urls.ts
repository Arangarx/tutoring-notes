/**
 * One store host and owned-URL builders for tests that seed blob columns.
 * Production ownership checks live in `blob-url-guard`; these strings only
 * have to sit on that store under the matching prefix.
 */

export const TEST_BLOB_STORE = "https://abc.private.blob.vercel-storage.com";

export function ownedEventsUrl(adminUserId: string, studentId: string, name: string): string {
  return `${TEST_BLOB_STORE}/whiteboard-sessions/${adminUserId}/${studentId}/${name}`;
}

export function ownedAudioUrl(studentId: string, name: string): string {
  return `${TEST_BLOB_STORE}/sessions/${studentId}/${name}`;
}

export function ownedSnapshotUrl(studentId: string, sessionId: string, name: string): string {
  return `${TEST_BLOB_STORE}/whiteboard-sessions/${studentId}/${sessionId}/${name}`;
}
