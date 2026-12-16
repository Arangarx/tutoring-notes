/**
 * Validate that a Vercel Blob URL belongs to a specific whiteboard session.
 * Asset proxies accept only the client upload prefix. Server-written events
 * live under the admin prefix and are not served here.
 */

import { isClientSessionAssetUrl } from "@/lib/blob-url-guard";

export function isBlobUrlForSession(
  publicUrl: string,
  expect: { studentId: string; whiteboardSessionId: string }
): boolean {
  return isClientSessionAssetUrl(
    publicUrl,
    expect.studentId,
    expect.whiteboardSessionId
  );
}
