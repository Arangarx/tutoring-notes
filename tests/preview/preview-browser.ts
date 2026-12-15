import fs from "node:fs";
import path from "node:path";

import type { Browser, BrowserContext, BrowserContextOptions, Page } from "@playwright/test";

import {
  LEGACY_PRODUCTION_HOST,
  normalizeRequestHost,
  PRODUCTION_CANONICAL_HOST,
} from "../../src/lib/seo/canonical-host";

/**
 * Fetched from Vercel for feat/org-qol. Do not reconstruct this from the branch slug.
 * `PREVIEW_BASE_URL` overrides the alias when a run targets a different deployment.
 */
const PREVIEW_ALIAS =
  "https://tutoring-notes-git-feat-org-qol-arangarx-5209s-projects.vercel.app";

export const PREVIEW_BASE_URL = process.env.PREVIEW_BASE_URL?.trim() || PREVIEW_ALIAS;

/**
 * Production hosts the preview suite must never contact.
 * Other subdomains (preview.usemynk.com, asset hosts) are not production.
 * The PREVIEW_BASE_URL host is not exempt: a production base throws at load.
 */
export function isProductionHost(host: string): boolean {
  const normalized = normalizeRequestHost(host);
  if (!normalized) return false;
  return (
    normalized === PRODUCTION_CANONICAL_HOST ||
    normalized === `www.${PRODUCTION_CANONICAL_HOST}` ||
    normalized === LEGACY_PRODUCTION_HOST
  );
}

function previewBaseHost(): string {
  let url: URL;
  try {
    url = new URL(PREVIEW_BASE_URL);
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    throw new Error(
      `PREVIEW_BASE_URL is not a valid URL (${PREVIEW_BASE_URL}): ${reason}`
    );
  }
  return normalizeRequestHost(url.host);
}

/**
 * The suite must not boot when the base URL is production. The host list
 * lives only in isProductionHost. An unparsable base throws at load.
 */
function assertPreviewBaseIsNotProduction(): void {
  const host = previewBaseHost();
  if (isProductionHost(host)) {
    throw new Error(
      `PREVIEW_BASE_URL host ${host} is production. Refusing to run the preview suite against it.`
    );
  }
}

assertPreviewBaseIsNotProduction();

export const PREVIEW_AUTH_DIR = path.join(__dirname, ".auth");
export const TUTOR_STORAGE_STATE = path.join(PREVIEW_AUTH_DIR, "tutor.json");
export const PARENT_STORAGE_STATE = path.join(PREVIEW_AUTH_DIR, "parent.json");
export const PREVIEW_MANIFEST = path.join(PREVIEW_AUTH_DIR, "manifest.json");

export type PreviewEnv = {
  tutorEmail: string;
  tutorPassword: string;
  parentEmail: string;
  parentPassword: string;
  learnerName: string;
  learnerUsername: string;
  learnerPin: string;
};

function requiredEnv(missing: string[], name: string, value: string | undefined): string {
  const trimmed = value?.trim() ?? "";
  if (!trimmed) missing.push(name);
  return trimmed;
}

/** Names missing variables only. Values stay in the returned object and are not logged. */
export function requirePreviewEnv(): PreviewEnv {
  const missing: string[] = [];
  const env: PreviewEnv = {
    tutorEmail: requiredEnv(missing, "PREVIEW_TUTOR_EMAIL", process.env.PREVIEW_TUTOR_EMAIL),
    tutorPassword: requiredEnv(missing, "PREVIEW_TUTOR_PASSWORD", process.env.PREVIEW_TUTOR_PASSWORD),
    parentEmail: requiredEnv(missing, "PREVIEW_PARENT_EMAIL", process.env.PREVIEW_PARENT_EMAIL),
    parentPassword: requiredEnv(missing, "PREVIEW_PARENT_PASSWORD", process.env.PREVIEW_PARENT_PASSWORD),
    learnerName: requiredEnv(missing, "PREVIEW_LEARNER_NAME", process.env.PREVIEW_LEARNER_NAME),
    learnerUsername: requiredEnv(missing, "PREVIEW_LEARNER_USERNAME", process.env.PREVIEW_LEARNER_USERNAME),
    learnerPin: requiredEnv(missing, "PREVIEW_LEARNER_PIN", process.env.PREVIEW_LEARNER_PIN),
  };
  if (missing.length > 0) {
    throw new Error(`Set these env vars before the preview run: ${missing.join(", ")}.`);
  }
  return env;
}

/**
 * Optional Deployment Protection bypass. Unset on the current preview
 * (protection is off). When set, both headers are required for the cookie to stick.
 */
export function previewExtraHeaders(): Record<string, string> | undefined {
  const secret = process.env.VERCEL_AUTOMATION_BYPASS_SECRET?.trim();
  if (!secret) return undefined;
  return {
    "x-vercel-protection-bypass": secret,
    "x-vercel-set-bypass-cookie": "true",
  };
}

export function previewContextOptions(
  storageState?: string
): BrowserContextOptions {
  return {
    baseURL: PREVIEW_BASE_URL,
    viewport: { width: 1280, height: 900 },
    permissions: ["microphone"],
    ...(storageState && fs.existsSync(storageState) ? { storageState } : {}),
  };
}

/**
 * Deployment-protection headers only on the preview origin. A global
 * extraHTTPHeaders would also attach them to TURN, blob, and other hosts.
 */
export async function installPreviewBypass(context: BrowserContext): Promise<void> {
  const headers = previewExtraHeaders();
  if (!headers) return;
  const origin = new URL(PREVIEW_BASE_URL).origin;
  await context.route(
    (url) => url.origin === origin,
    async (route) => {
      await route.continue({
        headers: {
          ...route.request().headers(),
          ...headers,
        },
      });
    }
  );
}

export type ProductionContactHit = {
  method: string;
  resourceType: string;
  host: string;
};

const hitsByContext = new WeakMap<BrowserContext, ProductionContactHit[]>();
const guardedContexts: BrowserContext[] = [];

function recordProductionContact(context: BrowserContext, hit: ProductionContactHit): void {
  const hits = hitsByContext.get(context);
  if (hits) hits.push(hit);
  else hitsByContext.set(context, [hit]);
}

function formatProductionContact(hits: readonly ProductionContactHit[]): string {
  const lines = hits.map((hit) => `${hit.method} ${hit.resourceType} ${hit.host}`);
  return `Preview context contacted production (${hits.length} blocked request${
    hits.length === 1 ? "" : "s"
  }):\n${lines.join("\n")}`;
}

/** Throws listing every production request this guarded context aborted. */
export function assertNoProductionContact(context: BrowserContext): void {
  const hits = hitsByContext.get(context) ?? [];
  if (hits.length === 0) return;
  throw new Error(formatProductionContact(hits));
}

/**
 * afterEach for every preview spec. Contexts stay recorded after close
 * so a hit still fails the test once the browser is gone.
 */
export function assertGuardedContextsHadNoProductionContact(): void {
  const contexts = guardedContexts.splice(0, guardedContexts.length);
  const messages: string[] = [];
  for (const context of contexts) {
    try {
      assertNoProductionContact(context);
    } catch (err) {
      messages.push(err instanceof Error ? err.message : String(err));
    }
  }
  if (messages.length > 0) {
    throw new Error(messages.join("\n\n"));
  }
}

/**
 * Refuse a production URL, a chrome-error page (aborted production
 * navigation), and any recorded production request on a page's context.
 * about:blank and relative URLs are not a host landing; a Page still
 * has its contact list checked.
 */
export function assertNotProduction(urlOrPage: string | Page): void {
  const raw = typeof urlOrPage === "string" ? urlOrPage : urlOrPage.url();
  const context = typeof urlOrPage === "string" ? null : urlOrPage.context();

  if (raw.startsWith("chrome-error:")) {
    const hits = context ? (hitsByContext.get(context) ?? []) : [];
    const listed = hits.length > 0 ? `\n${formatProductionContact(hits)}` : "";
    throw new Error(
      `Stopped: navigation landed on a chrome-error URL. A blocked redirect to production lands there.${listed}`
    );
  }

  if (raw && raw !== "about:blank" && !raw.startsWith("/")) {
    let url: URL;
    try {
      url = new URL(raw);
    } catch {
      throw new Error("Stopped: could not parse the navigation URL. Refusing to continue.");
    }
    if (isProductionHost(url.hostname)) {
      throw new Error(
        `Stopped: navigation landed on production (${url.hostname}${url.pathname}). Refusing to continue.`
      );
    }
  }

  if (context) assertNoProductionContact(context);
}

export async function createPreviewContext(
  browser: Browser,
  storageState?: string
): Promise<BrowserContext> {
  const context = await browser.newContext(previewContextOptions(storageState));
  guardedContexts.push(context);
  hitsByContext.set(context, []);
  await installPreviewBypass(context);
  // Never follow a redirect onto production. Abort before any credential is sent.
  await context.route(
    (url) => isProductionHost(url.hostname),
    async (route) => {
      const request = route.request();
      let host = "unparsed";
      try {
        host = new URL(request.url()).hostname;
      } catch {
        host = "unparsed";
      }
      recordProductionContact(context, {
        method: request.method(),
        resourceType: request.resourceType(),
        host,
      });
      await route.abort("blockedbyclient");
    }
  );
  return context;
}

export type PreviewManifest = {
  learnerHandle: string;
  learnerProfileId: string;
  studentId: string;
  totpSecret: string;
};

export function readPreviewManifest(): PreviewManifest {
  const parsed = readManifestFile();
  if (!parsed?.learnerHandle || !parsed.studentId || !parsed.totpSecret || !parsed.learnerProfileId) {
    throw new Error(
      "tests/preview/.auth/manifest.json is missing or incomplete. Run npm run test:preview:bootstrap first."
    );
  }
  return parsed as PreviewManifest;
}

/** Empty when bootstrap has not enrolled an authenticator yet. */
export function readSavedTotpSecret(): string {
  return readManifestFile()?.totpSecret?.trim() ?? "";
}

export function rememberTotpSecret(totpSecret: string): void {
  const current = readManifestFile() ?? {};
  writePreviewManifest({
    learnerHandle: current.learnerHandle ?? "",
    learnerProfileId: current.learnerProfileId ?? "",
    studentId: current.studentId ?? "",
    totpSecret,
  });
}

function readManifestFile(): Partial<PreviewManifest> | null {
  if (!fs.existsSync(PREVIEW_MANIFEST)) return null;
  return JSON.parse(fs.readFileSync(PREVIEW_MANIFEST, "utf8")) as Partial<PreviewManifest>;
}

export function ensurePreviewAuthDir(): void {
  fs.mkdirSync(PREVIEW_AUTH_DIR, { recursive: true });
}

export function writePreviewManifest(manifest: PreviewManifest): void {
  ensurePreviewAuthDir();
  fs.writeFileSync(PREVIEW_MANIFEST, JSON.stringify(manifest, null, 2), "utf8");
}
