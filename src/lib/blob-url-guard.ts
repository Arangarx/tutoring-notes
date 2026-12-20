import "server-only";

import {
  isBlobHarnessActive,
  isHarnessBlobUrl,
  pathnameFromHarnessUrl,
} from "@/lib/blob-harness";
import { blobUrlHash } from "@/lib/blob-url-hash";
import { isVercelBlobStorageHostname } from "@/lib/blob-host";
import {
  checkpointBlobPrefix,
  clientWhiteboardSessionPrefix,
  clientWhiteboardStudentPrefix,
  serverWhiteboardSessionPrefix,
  studentAudioPrefix,
} from "@/lib/blob-url-prefixes";

export { isVercelBlobHostUrl, isVercelBlobStorageHostname } from "@/lib/blob-host";

export {
  checkpointBlobPrefix,
  clientWhiteboardSessionPrefix,
  clientWhiteboardStudentPrefix,
  serverWhiteboardSessionPrefix,
  studentAudioPrefix,
};

/**
 * The only module that turns BLOB_READ_WRITE_TOKEN into an Authorization header.
 * Host check is anchored to the store id in that token. Ownership is a pathname
 * prefix of the session row's own ids.
 */

const GENERIC_HOST_RE = /^[a-z0-9]+\.(private|public)\.blob\.vercel-storage\.com$/i;
/** Store id may be mixed-case in the token. Callers compare the lowercased form. */
const TOKEN_STORE_RE = /^vercel_blob_rw_([A-Za-z0-9]+)_.+$/;
let warnedUnparsableStoreToken = false;
/** Latch only after a match=true check. A mismatch may log up to 3 times. */
let storeIdMatchLatched = false;
let storeIdMismatchLogs = 0;
const STORE_ID_MISMATCH_LOG_CAP = 3;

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
  | { kind: "student-audio"; studentId: string };

export type BlobGuardLog = {
  surface: string;
  wbsid?: string;
};

function storeIdFromToken(): string | null {
  const token = process.env.BLOB_READ_WRITE_TOKEN ?? "";
  if (!token) return null;
  const match = TOKEN_STORE_RE.exec(token);
  if (match) return match[1].toLowerCase();
  // A set token that does not name a store must not fail silently in production.
  if (process.env.NODE_ENV === "production" && !warnedUnparsableStoreToken) {
    warnedUnparsableStoreToken = true;
    console.warn("[bua] action=token_unparsable");
  }
  return null;
}

/**
 * Latch only on match=true. A mismatch logs at most 3 times. The line is only
 * `match=true|false`. The store id and token are never logged.
 */
function logStoreIdCheck(hostname: string): void {
  if (!isVercelBlobStorageHostname(hostname) || !GENERIC_HOST_RE.test(hostname)) return;
  const storeId = storeIdFromToken();
  const label = hostname.toLowerCase().split(".")[0] ?? "";
  const match = storeId !== null && storeId === label;
  if (match) {
    if (storeIdMatchLatched) return;
    storeIdMatchLatched = true;
    console.warn("[bua] action=store_id_check match=true");
    return;
  }
  if (storeIdMismatchLogs >= STORE_ID_MISMATCH_LOG_CAP) return;
  storeIdMismatchLogs += 1;
  console.warn("[bua] action=store_id_check match=false");
}

function hostMatchesStore(hostname: string): boolean {
  const host = hostname.toLowerCase();
  if (!isVercelBlobStorageHostname(host)) return false;
  const storeId = storeIdFromToken();
  if (storeId) {
    return (
      host === `${storeId}.private.blob.vercel-storage.com` ||
      host === `${storeId}.public.blob.vercel-storage.com`
    );
  }
  // After a confirmed store-id match, a missing or unparsable token fails closed.
  if (storeIdMatchLatched) return false;
  return GENERIC_HOST_RE.test(host);
}

function logRejected(surface: string, reason: BlobRejectReason, url: string, wbsid?: string): void {
  console.warn(
    `[bua] action=rejected surface=${surface} reason=${reason} wbsid=${wbsid ?? "n/a"} urlHash=${blobUrlHash(url)}`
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
  logStoreIdCheck(parsed.hostname);
  if (parsed.protocol !== "https:") return { ok: false, reason: "scheme" };
  if (parsed.username || parsed.password) return { ok: false, reason: "userinfo" };
  if (parsed.port) return { ok: false, reason: "port" };
  if (!hostMatchesStore(parsed.hostname)) return { ok: false, reason: "host" };
  // Tab, CR, LF and `\` survive in the raw string and disappear inside `new URL` / fetch.
  if (hasBypassChar(url)) return { ok: false, reason: "traversal" };
  const raw = rawPathname(url);
  const normalized = normalizePath(raw);
  if (!normalized.ok) return normalized;
  // `?/path` and `\/path` make the raw slice differ from the path fetch will use.
  if (raw !== parsed.pathname) return { ok: false, reason: "parse" };
  return normalized;
}

/** ASCII controls, space, or backslash. Encoded `%20` is not a raw space. */
function hasBypassChar(input: string): boolean {
  for (let i = 0; i < input.length; i++) {
    const code = input.charCodeAt(i);
    if (code <= 0x20 || code === 0x7f || input[i] === "\\") return true;
  }
  return false;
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
  // `%2e` is a dot. `%2f` is a slash. `%25` is a second encoding of either.
  if (/%2e/i.test(raw) || /%25/i.test(raw) || /%2f/i.test(raw)) {
    return { ok: false, reason: "traversal" };
  }
  let decoded: string;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    return { ok: false, reason: "parse" };
  }
  // `%09` decodes to a tab. A `..` substring inside one segment (`a..b.webm`) is a filename.
  if (/%2e/i.test(decoded) || hasBypassChar(decoded)) {
    return { ok: false, reason: "traversal" };
  }
  // One leading slash only. `//sessions/...` must stay a rejected empty segment.
  const stripped = decoded.startsWith("/") ? decoded.slice(1) : decoded;
  const segments = stripped.split("/");
  if (segments.length === 0 || segments.some((segment) => segment === "" || segment === "." || segment === "..")) {
    return { ok: false, reason: "traversal" };
  }
  return { ok: true, path: segments.join("/") };
}

function prefixesFor(owner: BlobOwner): string[] {
  switch (owner.kind) {
    case "wb-session":
      return [
        clientWhiteboardSessionPrefix(owner.studentId, owner.whiteboardSessionId),
        serverWhiteboardSessionPrefix(owner.adminUserId, owner.studentId),
      ];
    case "student-audio":
      return [studentAudioPrefix(owner.studentId)];
  }
}

/** Owner object for a whiteboard session row. One shape for every wb-session check. */
export function wbSessionOwner(session: {
  id: string;
  adminUserId: string;
  studentId: string;
}): BlobOwner {
  return {
    kind: "wb-session",
    adminUserId: session.adminUserId,
    studentId: session.studentId,
    whiteboardSessionId: session.id,
  };
}

/** Owner object for a student's audio and transcript chunks. */
export function studentAudioOwner(studentId: string): BlobOwner {
  return { kind: "student-audio", studentId };
}

/**
 * True when the URL is a well-formed URL on our store (or the local harness).
 * A traversal, control character, or other classify failure is not our host.
 */
export function isOurBlobHost(url: string): boolean {
  if (isBlobHarnessActive() && isHarnessBlobUrl(url)) return true;
  return classify(url).ok;
}

/**
 * One host check. Throws BlobUrlRejectedError with the real classify reason
 * and logs `[bua] action=rejected` once. Returns the classified pathname.
 */
export function assertOurBlobHost(url: string, surface: string, wbsid?: string): string {
  const classified = classify(url);
  if (!classified.ok) {
    logRejected(surface, classified.reason, url, wbsid);
    throw new BlobUrlRejectedError(classified.reason);
  }
  return classified.path;
}

/**
 * List-derived URLs skip the full path classifier so a literal `%25` filename
 * cannot loop forever. Host must still be ours, and the pathname must sit
 * under one of the allowed prefixes.
 */
export function listedBlobAllowed(
  url: string,
  pathname: string,
  allowedPrefixes: readonly string[]
): boolean {
  if (isBlobHarnessActive() && isHarnessBlobUrl(url)) {
    const key = pathnameFromHarnessUrl(url) ?? pathname;
    return allowedPrefixes.some((prefix) => key.startsWith(prefix));
  }
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (parsed.protocol !== "https:") return false;
  if (parsed.username || parsed.password || parsed.port) return false;
  if (!hostMatchesStore(parsed.hostname)) return false;
  const path = pathname.startsWith("/") ? pathname.slice(1) : pathname;
  const urlPath = parsed.pathname.startsWith("/") ? parsed.pathname.slice(1) : parsed.pathname;
  return allowedPrefixes.some((prefix) => path.startsWith(prefix) && urlPath.startsWith(prefix));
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
    clientWhiteboardSessionPrefix(studentId, whiteboardSessionId)
  );
}

/** Mint-time pathname check. Throws Error so the upload route returns 400. */
export function assertAudioMintPathname(pathname: string, studentId: string): void {
  const classified = normalizePath(pathname);
  const prefix = studentAudioPrefix(studentId);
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
  try {
    assertOurBlobHost(url, surface);
  } catch (err) {
    console.warn(`[bua] action=token_withheld surface=${surface}`);
    throw err;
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
  // Do not follow a redirect. The token must not be sent to the next host.
  return fetchImpl(url, { ...rest, headers, redirect: "error" });
}
