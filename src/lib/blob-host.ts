/**
 * The one Vercel Blob hostname suffix check. Client and server both import
 * this file: `blob-url-guard.ts` is server-only, and the asset-read helper
 * runs in the browser.
 *
 * `URL.hostname` is already lowercased. Callers that pass a raw hostname
 * should lowercase first; this helper lowercases so a mixed-case host still
 * matches.
 */

export function isVercelBlobStorageHostname(hostname: string): boolean {
  return hostname.toLowerCase().endsWith(".blob.vercel-storage.com");
}

export function isVercelBlobHostUrl(url: string): boolean {
  try {
    return isVercelBlobStorageHostname(new URL(url).hostname);
  } catch {
    return false;
  }
}
