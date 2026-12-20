import { createHash } from "node:crypto";

/**
 * First 12 hex chars of sha256(value). Log lines use this instead of the URL.
 * Never log the raw blob URL or the blob token.
 */
export function blobUrlHash(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 12);
}
