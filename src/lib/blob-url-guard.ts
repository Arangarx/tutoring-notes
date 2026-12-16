import "server-only";

import { createHash } from "node:crypto";

import {
  isBlobHarnessActive,
  isHarnessBlobUrl,
  pathnameFromHarnessUrl,
} from "@/lib/blob-harness";

/**
 * The only module that turns BLOB_READ_WRITE_TOKEN into an Authorization header.
 * Host check is anchored to the store id in that token. Ownership is a pathname
 * prefix of the session row's own ids.
 */

const GENERIC_HOST_RE = /^[a-z0-9]+\.(private|public)\.blob\.vercel-storage\.com$/i;
const TOKEN_STORE_RE = /^vercel_blob_rw_([a-z0-9]+)_.+$/;

export type BlobRejectReason =
  | "scheme"
  | "host"
  | "userinfo"
  | "port"
  | "parse"
  | "traversal"
  | "prefix";

export class BlobUrlRejectedError extends Error {
  readonly reason: BlobRejectReason;

  constructor(reason: BlobRejectReason) {
    super("Blob URL rejected");
    this.name = "BlobUrlRejectedError";
    this.reason = reason;
  }
}

export type BlobOwner =
  | {
      kind: "wb-session";
      adminUserId: string;
      studentId: string;
      whiteboardSessionId: string;
    }
  | { kind: "student-audio"; studentId: string }
  | { kind: "checkpoint"; whiteboardSessionId: string };

export type BlobGuardLog = {
  surface: string;
  wbsid?: string;
};

function storeIdFromToken(): string | null {
  const token = process.env.BLOB_READ_WRITE_TOKEN ?? "";
  const match = TOKEN_STORE_RE.exec(token);
  return match ? match[1] : null;
}

function hostMatchesStore(hostname: string): boolean {
  const host = hostname.toLowerCase();
  const storeId = storeIdFromToken();
  if (storeId) {
    return (
      host === `${storeId}.private.blob.vercel-storage.com` ||
      host === `${storeId}.public.blob.vercel-storage.com`
    );
  }
  return GENERIC_HOST_RE.test(host);
}

function urlHash(url: string): string {
  return createHash("sha256").update(url).digest("hex").slice(0, 8);
}

function logRejected(surface: string, reason: BlobRejectReason, url: string, wbsid?: string): void {
  console.warn(
    `[bua] action=rejected surface=${surface} reason=${reason} wbsid=${wbsid ?? "n/a"} urlHash=${urlHash(url)}`
  );
}

type Classified =
  | { ok: true; path: string }
  | { ok: false; reason: BlobRejectReason };

/** Pathname with the leading slash removed, or a reject reason. No network. */
function classify(url: string): Classified {
  if (isBlobHarnessActive() && isHarnessBlobUrl(url)) {
    const key = pathnameFromHarnessUrl(url);
    if (!key) return { ok: false, reason: "parse" };
    return normalizePath(key);
  }

  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return { ok: false, reason: "parse" };
  }
  if (parsed.protocol !== "https:") return { ok: false, reason: "scheme" };
  if (parsed.username || parsed.password) return { ok: false, reason: "userinfo" };
  if (parsed.port) return { ok: false, reason: "port" };
  if (!hostMatchesStore(parsed.hostname)) return { ok: false, reason: "host" };
  // `new URL` removes dot segments. Keep the path the caller wrote.
  return normalizePath(rawPathname(url));
}

function rawPathname(input: string): string {
  const scheme = input.indexOf("://");
  const rest = scheme === -1 ? input : input.slice(scheme + 3);
  const pathStart = rest.indexOf("/");
  if (pathStart === -1) return "/";
  const path = rest.slice(pathStart);
  const cut = path.search(/[?#]/);
  return cut === -1 ? path : path.slice(0, cut);
}

function normalizePath(raw: string): Classified {
  if (/%2e/i.test(raw)) return { ok: false, reason: "traversal" };
  let decoded: string;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    return { ok: false, reason: "parse" };
  }
  if (/%2e/i.test(decoded) || decoded.includes("..") || decoded.includes("\\") || decoded.includes("\0")) {
    return { ok: false, reason: "traversal" };
  }
  const segments = decoded.replace(/^\/+/, "").split("/");
  if (segments.length === 0 || segments.some((segment) => segment === "" || segment === "." || segment === "..")) {
    return { ok: false, reason: "traversal" };
  }
  return { ok: true, path: segments.join("/") };
}

function prefixesFor(owner: BlobOwner): string[] {
  switch (owner.kind) {
    case "wb-session":
      return [
        `whiteboard-sessions/${owner.studentId}/${owner.whiteboardSessionId}/`,
        `whiteboard-sessions/${owner.adminUserId}/${owner.studentId}/`,
      ];
    case "student-audio":
      return [`sessions/${owner.studentId}/`];
    case "checkpoint":
      return [`whiteboard-checkpoints/${owner.whiteboardSessionId}/`];
  }
}

/** True when the URL is our store (or the local harness) and nothing else. */
export function isOurBlobHost(url: string): boolean {
  if (isBlobHarnessActive() && isHarnessBlobUrl(url)) return true;
  const classified = classify(url);
  if (!classified.ok && classified.reason !== "prefix" && classified.reason !== "traversal") {
    return false;
  }
  // Host checks already passed when the only failure is the path.
  if (!classified.ok) return true;
  return true;
}

export function assertOwnedBlobUrl(url: string, owner: BlobOwner, log: BlobGuardLog): string {
  const classified = classify(url);
  if (!classified.ok) {
    logRejected(log.surface, classified.reason, url, log.wbsid);
    throw new BlobUrlRejectedError(classified.reason);
  }
  const prefixes = prefixesFor(owner);
  if (!prefixes.some((prefix) => classified.path.startsWith(prefix))) {
    logRejected(log.surface, "prefix", url, log.wbsid);
    throw new BlobUrlRejectedError("prefix");
  }
  return classified.path;
}

export function isOwnedBlobUrl(url: string, owner: BlobOwner): boolean {
  try {
    assertOwnedBlobUrl(url, owner, { surface: "owned-check" });
    return true;
  } catch {
    return false;
  }
}

/**
 * Client-uploaded board files only. Server events live under the admin prefix
 * and must not be readable through the asset proxy.
 */
export function isClientSessionAssetUrl(
  url: string,
  studentId: string,
  whiteboardSessionId: string
): boolean {
  const classified = classify(url);
  if (!classified.ok) return false;
  return classified.path.startsWith(
    `whiteboard-sessions/${studentId}/${whiteboardSessionId}/`
  );
}

/** Mint-time pathname check. Throws Error so the upload route returns 400. */
export function assertAudioMintPathname(pathname: string, studentId: string): void {
  const classified = normalizePath(pathname);
  const prefix = `sessions/${studentId}/`;
  if (!classified.ok || !classified.path.startsWith(prefix)) {
    throw new Error("Audio upload pathname is outside this student's namespace.");
  }
}

type FetchBlobInit = RequestInit & { fetchImpl?: typeof fetch };

/**
 * Attach the blob token only after the host check. A rejected host is not fetched.
 */
export async function fetchBlobWithToken(
  url: string,
  init: FetchBlobInit = {},
  surface = "fetch"
): Promise<Response> {
  const classified = classify(url);
  if (!classified.ok && classified.reason !== "traversal") {
    // Traversal is still our host; the caller must have asserted ownership.
    // A failed host/scheme/userinfo/port/parse must not be contacted.
    if (classified.reason !== "prefix") {
      console.warn(`[bua] action=token_withheld surface=${surface}`);
      throw new BlobUrlRejectedError(classified.reason);
    }
  }
  if (!isOurBlobHost(url)) {
    console.warn(`[bua] action=token_withheld surface=${surface}`);
    throw new BlobUrlRejectedError("host");
  }

  const { fetchImpl = fetch, headers: initHeaders, ...rest } = init;
  const headers: Record<string, string> = {};
  if (initHeaders) {
    new Headers(initHeaders).forEach((value, key) => {
      headers[key] = value;
    });
  }
  const token = process.env.BLOB_READ_WRITE_TOKEN;
  if (token) headers.Authorization = `Bearer ${token}`;
  return fetchImpl(url, { ...rest, headers });
}
