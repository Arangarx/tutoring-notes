import fs from "node:fs";
import path from "node:path";

import type { Browser, BrowserContext, BrowserContextOptions } from "@playwright/test";

/**
 * Fetched from Vercel for feat/org-qol. Do not reconstruct this from the branch slug.
 * `PREVIEW_BASE_URL` overrides the alias when a run targets a different deployment.
 */
const PREVIEW_ALIAS =
  "https://tutoring-notes-git-feat-org-qol-arangarx-5209s-projects.vercel.app";

export const PREVIEW_BASE_URL = process.env.PREVIEW_BASE_URL?.trim() || PREVIEW_ALIAS;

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

export async function createPreviewContext(
  browser: Browser,
  storageState?: string
): Promise<BrowserContext> {
  const context = await browser.newContext(previewContextOptions(storageState));
  await installPreviewBypass(context);
  // Never follow a redirect onto production. Abort before any credential is sent.
  await context.route(
    (url) => url.hostname === "usemynk.com" || url.hostname.endsWith(".usemynk.com"),
    (route) => route.abort("blockedbyclient")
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
