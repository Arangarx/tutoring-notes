/**
 * Shared stream core for whiteboard private-blob asset proxies.
 *
 * Callers MUST run auth / session gates before invoking the stream helpers.
 * SSRF guard: callers MUST call `isWbAssetUrlInSessionScope` (wraps
 * `isBlobUrlForSession`) before `streamPrivateWbAsset` — the scope check
 * is not performed inside the stream helper.
 */

import { get } from "@vercel/blob";
import { NextResponse } from "next/server";
import {
  harnessStoreGet,
  isBlobHarnessActive,
  isHarnessBlobUrl,
  pathnameFromHarnessUrl,
} from "@/lib/blob-harness";
import { isBlobUrlForSession } from "@/lib/whiteboard/blob-asset-in-scope";
import { assertOurBlobHost, BlobUrlRejectedError } from "@/lib/blob-url-guard";

export type WbAssetSessionScope = {
  studentId: string;
  whiteboardSessionId: string;
};

export type ParsedWbAssetUrl =
  | { ok: true; publicUrl: string }
  | { ok: false; response: Response };

/** Parse and syntactically validate the `u` query param. */
export function parseWbAssetUrlFromSearchParams(
  searchParams: URLSearchParams
): ParsedWbAssetUrl {
  const u = searchParams.get("u");
  if (!u) {
    return {
      ok: false,
      response: new NextResponse("Missing u query parameter.", { status: 400 }),
    };
  }
  try {
    const publicUrl = decodeURIComponent(u);
    // eslint-disable-next-line no-new -- validate URL shape
    new URL(publicUrl);
    return { ok: true, publicUrl };
  } catch {
    return {
      ok: false,
      response: new NextResponse("Invalid u parameter.", { status: 400 }),
    };
  }
}

/** Path-namespace SSRF guard — must pass before any blob I/O. */
export function isWbAssetUrlInSessionScope(
  publicUrl: string,
  scope: WbAssetSessionScope
): boolean {
  return isBlobUrlForSession(publicUrl, scope);
}

export type StreamPrivateWbAssetOptions = {
  cacheMaxAge: number;
  /** Tutor route only: read from Playwright harness store when active. */
  harnessFallback?: boolean;
  /** Injectable for unit tests. */
  blobGet?: typeof get;
  whiteboardSessionId?: string;
};

const ASSET_CONTENT_TYPES = new Set([
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
  "image/svg+xml",
]);

function assetContentType(stored: string | null | undefined): string {
  const base = (stored ?? "").split(";")[0].trim().toLowerCase();
  if (base === "image/jpg") return "image/jpeg";
  return ASSET_CONTENT_TYPES.has(base) ? base : "application/octet-stream";
}

function assetResponseHeaders(
  contentType: string,
  cacheMaxAge: number,
  whiteboardSessionId?: string
): Record<string, string> {
  const headers: Record<string, string> = {
    "Content-Type": contentType,
    "Cache-Control": `private, max-age=${cacheMaxAge}`,
  };
  if (contentType === "image/svg+xml") {
    headers["Content-Disposition"] = "attachment";
    headers["X-Content-Type-Options"] = "nosniff";
    headers["Content-Security-Policy"] = "sandbox";
    console.log(
      `[bua] action=asset_attachment ct=image/svg+xml wbsid=${whiteboardSessionId ?? "n/a"}`
    );
  }
  return headers;
}

/**
 * Stream a private whiteboard asset after scope validation.
 * Returns 404 when the blob is missing or harness lookup fails.
 */
export async function streamPrivateWbAsset(
  publicUrl: string,
  options: StreamPrivateWbAssetOptions
): Promise<Response> {
  const { cacheMaxAge, harnessFallback = false, blobGet = get, whiteboardSessionId } = options;

  if (harnessFallback && isBlobHarnessActive() && isHarnessBlobUrl(publicUrl)) {
    const key = pathnameFromHarnessUrl(publicUrl);
    const stored = key ? harnessStoreGet(key) : null;
    if (!stored) {
      return new NextResponse("Not found.", { status: 404 });
    }
    const ct = assetContentType(stored.contentType);
    return new NextResponse(new Uint8Array(stored.bytes), {
      status: 200,
      headers: assetResponseHeaders(ct, cacheMaxAge, whiteboardSessionId),
    });
  }

  try {
    assertOurBlobHost(publicUrl, "wb-asset", whiteboardSessionId);
  } catch (err) {
    if (err instanceof BlobUrlRejectedError) {
      console.warn("[bua] action=token_withheld surface=wb-asset");
      return new NextResponse("Not found.", { status: 404 });
    }
    throw err;
  }

  let result: Awaited<ReturnType<typeof get>>;
  try {
    result = await blobGet(publicUrl, { access: "private" });
  } catch {
    return new NextResponse("Not found.", { status: 404 });
  }
  if (!result || result.statusCode !== 200 || !result.stream) {
    return new NextResponse("Not found.", { status: 404 });
  }

  const ct = assetContentType(result.blob.contentType);
  return new NextResponse(result.stream, {
    status: 200,
    headers: assetResponseHeaders(ct, cacheMaxAge, whiteboardSessionId),
  });
}
