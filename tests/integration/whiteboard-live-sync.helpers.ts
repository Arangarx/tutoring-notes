import {
  devices,
  expect,
  webkit,
  type Browser,
  type BrowserContext,
  type Page,
} from "@playwright/test";
import fs from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { PrismaClient } from "@prisma/client";
import bcrypt from "bcryptjs";
import {
  seedTestAdmin,
  seedTestStudent,
  seedTestLearner,
  seedSelfLearner,
  seedOpenWhiteboardSession,
  TEST_LEARNER,
  TEST_SELF_LEARNER,
} from "../visual/helpers";
import {
  seedParentAccountHolder,
  seedParentConsentFixture,
  TEST_PARENT,
} from "./identity/identity.helpers";
import {
  followWireFromTutorAppState,
  studentScrollFromFollowCenter,
  viewportSceneCenterFromScroll,
} from "../../src/lib/whiteboard/viewport-align";
import { MIN_KEY_LEN } from "../../src/lib/whiteboard/encryption-key";
const { authStatePath } = require("../../scripts/pw-stack.cjs");

/** Screen-pixel tolerance for viewport center (owner: 16px). */
export const WB_VIEWPORT_CENTER_PASS_TOLERANCE_PX = 16;

/** Scene-unit tolerance for zoom-invariant center (independent oracle). */
export const WB_ZOOM_INVARIANT_CENTER_TOLERANCE_SCENE = 4;

/** Scene-unit tolerance for live MOVE propagation. */
export const WB_MOVE_PROPAGATION_TOLERANCE_SCENE = 2;

export type WbLiveSyncSession = {
  adminUserId: string;
  studentId: string;
  whiteboardSessionId: string;
  /** Legacy /w/ join token — kept for backward-compat; /w/ now redirects to /join/. */
  joinToken: string;
  /** LearnerProfile id for the claimed student — needed for SessionParticipant insert. */
  learnerProfileId: string;
  /** Full login handle for /api/auth/learner/login (e.g. "pwstudent@pwfamily"). */
  learnerHandle: string;
  /** PIN for /api/auth/learner/login. */
  learnerPin: string;
};

/** H-5 join gate: claimed minors need ConsentRecord + SessionConsentSnapshot. */
async function seedHarnessConsentForJoin(
  prisma: PrismaClient,
  params: {
    learnerProfileId: string;
    adminUserId: string;
    whiteboardSessionId: string;
  }
): Promise<void> {
  const accountHolder = await prisma.learnerProfile.findUnique({
    where: { id: params.learnerProfileId },
    select: { accountHolderId: true },
  });
  if (!accountHolder) {
    throw new Error(`LearnerProfile not found: ${params.learnerProfileId}`);
  }

  const consentRec = await prisma.consentRecord.upsert({
    where: {
      learnerProfileId_adminUserId_version: {
        learnerProfileId: params.learnerProfileId,
        adminUserId: params.adminUserId,
        version: 1,
      },
    },
    create: {
      learnerProfileId: params.learnerProfileId,
      adminUserId: params.adminUserId,
      version: 1,
      allowLiveSession: true,
      allowAudioRecording: true,
      allowWhiteboardRecording: true,
      allowNoteSending: true,
      setByAccountHolderId: accountHolder.accountHolderId,
      captureMethod: "electronic",
    },
    update: {
      allowLiveSession: true,
      allowAudioRecording: true,
      allowWhiteboardRecording: true,
      allowNoteSending: true,
    },
    select: { id: true, version: true },
  });

  await prisma.sessionConsentSnapshot.upsert({
    where: { whiteboardSessionId: params.whiteboardSessionId },
    create: {
      whiteboardSessionId: params.whiteboardSessionId,
      allowLiveSession: true,
      allowAudioRecording: true,
      allowWhiteboardRecording: true,
      allowNoteSending: true,
      consentRecordId: consentRec.id,
      consentRecordVersion: consentRec.version,
    },
    update: {
      allowLiveSession: true,
      allowAudioRecording: true,
      allowWhiteboardRecording: true,
      allowNoteSending: true,
      consentRecordId: consentRec.id,
      consentRecordVersion: consentRec.version,
    },
  });
}

export async function seedWbLiveSyncSession(opts?: {
  /** Create session in PENDING phase (needed for waiting-room tests). Default: ACTIVE. */
  sessionPhase?: "PENDING" | "ACTIVE";
  /** Session mode at creation. Default: LIVE. */
  sessionMode?: "LIVE" | "IN_PERSON";
}): Promise<WbLiveSyncSession> {
  const adminUserId = await seedTestAdmin();
  const { studentId } = await seedTestStudent(adminUserId);

  // Claim the student (link to a LearnerProfile) so the authenticated /join/ path works.
  const { learnerProfileId } = await seedTestLearner(adminUserId, studentId);

  const whiteboardSessionId = await seedOpenWhiteboardSession({
    adminUserId,
    studentId,
    sessionPhase: opts?.sessionPhase ?? "ACTIVE",
    sessionMode: opts?.sessionMode ?? "LIVE",
  });

  const prisma = new PrismaClient();
  let joinToken: string;
  try {
    // Legacy join token (kept for /w/ redirect tests; /w/ now client-redirects to /join/).
    const tokenRow = await prisma.whiteboardJoinToken.create({
      data: {
        whiteboardSessionId,
        token: `pw-wb-live-${whiteboardSessionId.slice(0, 8)}-${Date.now()}`,
        expiresAt: new Date(Date.now() + 60 * 60 * 1000),
      },
      select: { token: true },
    });
    joinToken = tokenRow.token;

    // SessionParticipant row — required for assertIsSessionParticipant in /join/ page.
    await prisma.sessionParticipant.upsert({
      where: {
        whiteboardSessionId_learnerProfileId: {
          whiteboardSessionId,
          learnerProfileId,
        },
      },
      create: { whiteboardSessionId, learnerProfileId },
      update: { leftAt: null },
    });

    await seedHarnessConsentForJoin(prisma, {
      learnerProfileId,
      adminUserId,
      whiteboardSessionId,
    });
  } finally {
    await prisma.$disconnect();
  }

  return {
    adminUserId,
    studentId,
    whiteboardSessionId,
    joinToken,
    learnerProfileId,
    learnerHandle: TEST_LEARNER.handle,
    learnerPin: TEST_LEARNER.pin,
  };
}

/**
 * Seed a PENDING-phase session for waiting-room / Start-gating tests.
 * Shorthand for `seedWbLiveSyncSession({ sessionPhase: 'PENDING' })`.
 */
export async function seedWbPendingLiveSyncSession(opts?: {
  sessionMode?: "LIVE" | "IN_PERSON";
}): Promise<WbLiveSyncSession> {
  return seedWbLiveSyncSession({ sessionPhase: "PENDING", sessionMode: opts?.sessionMode });
}

export async function waitForWbE2eBridge(
  page: Page,
  role: "tutor" | "student",
  timeoutMs = 90_000
): Promise<void> {
  await page.waitForFunction(
    (r) => {
      const w = window as Window & {
        __TN_WB_E2E__?: Record<string, { getElements?: () => unknown }>;
      };
      return Boolean(w.__TN_WB_E2E__?.[r]?.getElements);
    },
    role,
    { timeout: timeoutMs }
  );
}

export async function readSceneElementIds(page: Page, role: "tutor" | "student") {
  return page.evaluate((r) => {
    const bridge = (
      window as Window & {
        __TN_WB_E2E__?: Record<
          string,
          { getElements: () => Array<{ id: string }> }
        >;
      }
    ).__TN_WB_E2E__?.[r];
    if (!bridge?.getElements) return [] as string[];
    return bridge.getElements().map((e) => e.id);
  }, role);
}

/** Element ids stored in the tutor pageDataRef bucket (E2E bridge). */
export async function readPageDataBucketIds(
  page: Page,
  pageId: string
): Promise<string[]> {
  return page.evaluate((id) => {
    const win = window as Window & {
      __WBX_GET_PAGE_DATA_IDS__?: (pageId: string) => string[];
    };
    return win.__WBX_GET_PAGE_DATA_IDS__?.(id) ?? [];
  }, pageId);
}

/**
 * Tutor or student whiteboard peer.
 * Batches B/C/D import this instead of re-declaring a role union.
 */
export type WbSyncRole = "tutor" | "student";

export function peerOf(role: WbSyncRole): WbSyncRole {
  return role === "tutor" ? "student" : "tutor";
}

/** Ids present in `after` that were not in `before` (order follows `after`). */
export function addedIds(before: readonly string[], after: readonly string[]): string[] {
  const prior = new Set(before);
  return after.filter((id) => !prior.has(id));
}

/**
 * One live scene element from `__TN_WB_E2E__.getElements()`.
 * `text` is the Excalidraw text-element string (empty for other types).
 * Geometry is the scene box passed to {@link projectSceneRectToScreen}.
 */
export type SceneElementSummary = {
  id: string;
  type?: string;
  text: string;
  isDeleted: boolean;
  x: number;
  y: number;
  width: number;
  height: number;
  /** Radians. 0 when the live element omits angle (`toCanonical` drops 0). */
  angle: number;
  strokeColor: string;
  strokeWidth: number;
  /**
   * LaTeX source when the live element carries `customData.latex`
   * (a math equation is an image with this field). Empty otherwise.
   */
  latex: string;
  /**
   * Excalidraw stacking key from the live element.
   * Fractional indexes are strings; older scenes may use a number.
   */
  index: string | number | null;
  /** Freedraw point list length. 0 when the element has no `points`. */
  pointCount: number;
};

export type SceneElementQuery = {
  /** Keep elements whose `type` equals this. */
  type?: string;
  /** Drop `isDeleted` elements. Default keeps the bridge list as returned. */
  omitDeleted?: boolean;
};

/** Live scene summary from the E2E bridge. Optional query filters in the page. */
export async function readSceneElementSummary(
  page: Page,
  role: WbSyncRole,
  query?: SceneElementQuery
): Promise<SceneElementSummary[]> {
  return page.evaluate(
    ({ r, filter }) => {
      const bridge = (
        window as Window & {
          __TN_WB_E2E__?: Record<
            string,
            {
              getElements?: () => Array<{
                id: string;
                type?: string;
                text?: string;
                isDeleted?: boolean;
                x?: number;
                y?: number;
                width?: number;
                height?: number;
                angle?: number;
                strokeColor?: string;
                strokeWidth?: number;
                index?: string | number | null;
                points?: readonly unknown[];
                customData?: { latex?: unknown };
              }>;
            }
          >;
        }
      ).__TN_WB_E2E__?.[r];
      const elements = bridge?.getElements?.() ?? [];
      return elements
        .filter((element) => {
          if (filter?.type && element.type !== filter.type) return false;
          if (filter?.omitDeleted && element.isDeleted === true) return false;
          return true;
        })
        .map((element) => ({
          id: element.id,
          type: element.type,
          text: typeof element.text === "string" ? element.text : "",
          isDeleted: element.isDeleted === true,
          x: Number(element.x) || 0,
          y: Number(element.y) || 0,
          width: Number(element.width) || 0,
          height: Number(element.height) || 0,
          angle:
            typeof element.angle === "number" && Number.isFinite(element.angle)
              ? element.angle
              : 0,
          strokeColor: typeof element.strokeColor === "string" ? element.strokeColor : "",
          strokeWidth:
            typeof element.strokeWidth === "number" && Number.isFinite(element.strokeWidth)
              ? element.strokeWidth
              : 0,
          latex:
            typeof element.customData?.latex === "string" ? element.customData.latex : "",
          index:
            typeof element.index === "string" || typeof element.index === "number"
              ? element.index
              : null,
          pointCount: Array.isArray(element.points) ? element.points.length : 0,
        }));
    },
    { r: role, filter: query ?? null }
  );
}

export type PeerElementFieldMatch = {
  [K in keyof SceneElementSummary]-?: {
    field: K;
    equals: SceneElementSummary[K];
  };
}[keyof SceneElementSummary];

/**
 * Wait until the peer's live element matches a predicate or a single field.
 * The predicate runs in Node against {@link readSceneElementSummary}, so
 * batches B/C/D can match any field without a new bridge reader.
 */
export async function waitForPeerElement(
  page: Page,
  role: WbSyncRole,
  elementId: string,
  match: ((element: SceneElementSummary) => boolean) | PeerElementFieldMatch,
  timeoutMs = 45_000
): Promise<void> {
  const matches = (element: SceneElementSummary): boolean => {
    if (typeof match === "function") return match(element);
    const fieldMatch: PeerElementFieldMatch = match;
    const record = element as unknown as Record<string, unknown>;
    return record[fieldMatch.field] === fieldMatch.equals;
  };
  await expect
    .poll(
      async () => {
        const element = await readSceneElement(page, role, elementId);
        return Boolean(element && matches(element));
      },
      { timeout: timeoutMs }
    )
    .toBe(true);
}

/**
 * Fill Excalidraw's text editor. `commit: false` leaves the wysiwyg open
 * (SMOKE-BUG-3 uncommitted-editor probe). Default commits with Escape.
 */
export async function fillExcalidrawWysiwyg(
  page: Page,
  value: string,
  options?: { commit?: boolean }
): Promise<void> {
  const editor = page.locator("textarea.excalidraw-wysiwyg");
  await expect(editor).toBeVisible({ timeout: 10_000 });
  await editor.fill(value);
  if (options?.commit === false) {
    await expect(editor).toHaveValue(value);
    await expect(editor).toBeVisible();
    return;
  }
  await page.keyboard.press("Escape");
  await expect(editor).toBeHidden({ timeout: 10_000 });
}

/** Fill the text editor and commit with Escape. */
export async function commitWysiwyg(page: Page, value: string): Promise<void> {
  await fillExcalidrawWysiwyg(page, value);
}

/**
 * Poll `read` until it deep-equals `expected`, then require that value to
 * hold for `holdMs`. A late change (debounced onChange leak) resets the
 * window, so the first matching sample is not a pass.
 */
export async function expectHeld<T>(
  read: () => Promise<T>,
  expected: T,
  options?: { holdMs?: number; timeoutMs?: number; intervalMs?: number }
): Promise<void> {
  const holdMs = options?.holdMs ?? 3_000;
  const timeoutMs = options?.timeoutMs ?? 15_000;
  const intervalMs = options?.intervalMs ?? 250;
  const deadline = Date.now() + timeoutMs;
  let heldSince: number | null = null;
  let last: T | undefined;
  while (Date.now() < deadline) {
    last = await read();
    if (isDeepStrictEqual(last, expected)) {
      if (heldSince === null) heldSince = Date.now();
      if (Date.now() - heldSince >= holdMs) return;
    } else {
      heldSince = null;
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  if (isDeepStrictEqual(last, expected)) {
    throw new Error(
      `value matched expected but did not hold for ${holdMs}ms within ${timeoutMs}ms`
    );
  }
  throw new Error(
    `held scene oracle actual=${JSON.stringify(last)} expected=${JSON.stringify(expected)}`
  );
}

/**
 * Deliver a stale onChange through the E2 seam (`__WBX_INJECT_HANDLE_CHANGE__`).
 * Shared by the PDF leak specs and image-as-board.
 */
export async function injectStaleHandleChange(
  page: Page,
  elements: unknown
): Promise<void> {
  const ready = await page.evaluate(
    () =>
      typeof (
        window as Window & { __WBX_INJECT_HANDLE_CHANGE__?: unknown }
      ).__WBX_INJECT_HANDLE_CHANGE__ === "function"
  );
  if (!ready) {
    throw new Error("__WBX_INJECT_HANDLE_CHANGE__ seam must be defined");
  }
  await page.evaluate((els) => {
    (
      window as Window & {
        __WBX_INJECT_HANDLE_CHANGE__?: (value: unknown) => void;
      }
    ).__WBX_INJECT_HANDLE_CHANGE__!(els);
  }, elements);
}

/** Wait until the page-switch fingerprint has cleared so a later inject is late. */
export async function waitUntilPageFingerprintClear(
  page: Page,
  pageId: string
): Promise<void> {
  await page.waitForTimeout(500);
  await expect(async () => {
    const active = await page.evaluate((id) => {
      const win = window as Window & {
        __WBX_FINGERPRINT_HAS__?: (pageId: string) => boolean;
      };
      return win.__WBX_FINGERPRINT_HAS__?.(id) ?? false;
    }, pageId);
    expect(active).toBe(false);
  }).toPass({ timeout: 30_000 });
  await page.waitForTimeout(200);
}

/** Active whiteboard page id from the tutor E2E bridge. */
export async function readActiveWhiteboardPageId(page: Page): Promise<string> {
  return page.evaluate(() => {
    const win = window as Window & {
      __WBX_GET_ACTIVE_PAGE_ID__?: () => string;
    };
    return win.__WBX_GET_ACTIVE_PAGE_ID__?.() ?? "";
  });
}

export async function drawTestStrokeOnRole(
  page: Page,
  role: "tutor" | "student",
  strokeId: string,
  x1: number,
  y1: number,
  x2: number,
  y2: number
): Promise<void> {
  await page.evaluate(
    ({ r, id, a, b, c, d }) => {
      const bridge = (
        window as Window & {
          __TN_WB_E2E__?: Record<
            string,
            {
              drawTestStroke: (
                id: string,
                x1: number,
                y1: number,
                x2: number,
                y2: number
              ) => void;
            }
          >;
        }
      ).__TN_WB_E2E__?.[r];
      if (!bridge?.drawTestStroke) {
        throw new Error(`E2E bridge missing drawTestStroke for ${r}`);
      }
      bridge.drawTestStroke(id, a, b, c, d);
    },
    { r: role, id: strokeId, a: x1, b: y1, c: x2, d: y2 }
  );
}

export async function growStrokeOnRole(
  page: Page,
  role: "tutor" | "student",
  strokeId: string,
  width: number,
  version: number
): Promise<void> {
  await page.evaluate(
    ({ r, id, w, v }) => {
      const bridge = (
        window as Window & {
          __TN_WB_E2E__?: Record<
            string,
            { growStroke: (id: string, w: number, v: number) => void }
          >;
        }
      ).__TN_WB_E2E__?.[r];
      if (!bridge?.growStroke) {
        throw new Error(`E2E bridge missing growStroke for ${r}`);
      }
      bridge.growStroke(id, w, v);
    },
    { r: role, id: strokeId, w: width, v: version }
  );
}

export async function placeMarkerAtViewportCenter(
  page: Page,
  role: "tutor" | "student",
  markerId: string
): Promise<void> {
  await page.evaluate(
    ({ r, id }) => {
      const bridge = (
        window as Window & {
          __TN_WB_E2E__?: Record<
            string,
            { placeMarkerAtViewportCenter: (id: string) => void }
          >;
        }
      ).__TN_WB_E2E__?.[r];
      if (!bridge?.placeMarkerAtViewportCenter) {
        throw new Error(`E2E bridge missing placeMarkerAtViewportCenter for ${r}`);
      }
      bridge.placeMarkerAtViewportCenter(id);
    },
    { r: role, id: markerId }
  );
}

export async function moveElementOnRole(
  page: Page,
  role: "tutor" | "student",
  elementId: string,
  deltaX: number,
  deltaY: number
): Promise<void> {
  await page.evaluate(
    ({ r, id, dx, dy }) => {
      const bridge = (
        window as Window & {
          __TN_WB_E2E__?: Record<
            string,
            {
              moveElement: (
                id: string,
                deltaX: number,
                deltaY: number
              ) => void;
            }
          >;
        }
      ).__TN_WB_E2E__?.[r];
      if (!bridge?.moveElement) {
        throw new Error(`E2E bridge missing moveElement for ${r}`);
      }
      bridge.moveElement(id, dx, dy);
    },
    { r: role, id: elementId, dx: deltaX, dy: deltaY }
  );
}

export async function readElementPosition(
  page: Page,
  role: "tutor" | "student",
  elementId: string
): Promise<{ x: number; y: number } | null> {
  return page.evaluate(
    ({ r, id }) => {
      const bridge = (
        window as Window & {
          __TN_WB_E2E__?: Record<
            string,
            {
              elementPosition: (
                id: string
              ) => { x: number; y: number } | null;
            }
          >;
        }
      ).__TN_WB_E2E__?.[r];
      return bridge?.elementPosition ? bridge.elementPosition(id) : null;
    },
    { r: role, id: elementId }
  );
}

export async function readAppStateCenterXY(
  page: Page,
  role: "tutor" | "student"
): Promise<{ x: number; y: number }> {
  return page.evaluate((r) => {
    const bridge = (
      window as Window & {
        __TN_WB_E2E__?: Record<
          string,
          { appStateCenterXY: () => { x: number; y: number } }
        >;
      }
    ).__TN_WB_E2E__?.[r];
    if (!bridge?.appStateCenterXY) {
      throw new Error(`E2E bridge missing appStateCenterXY for ${r}`);
    }
    return bridge.appStateCenterXY();
  }, role);
}

export async function setViewportOnRole(
  page: Page,
  role: "tutor" | "student",
  scrollX: number,
  scrollY: number,
  zoom?: number
): Promise<void> {
  await page.evaluate(
    ({ r, sx, sy, z }) => {
      const bridge = (
        window as Window & {
          __TN_WB_E2E__?: Record<
            string,
            {
              setViewport: (
                scrollX: number,
                scrollY: number,
                zoom?: number
              ) => void;
            }
          >;
        }
      ).__TN_WB_E2E__?.[r];
      if (!bridge?.setViewport) {
        throw new Error(`E2E bridge missing setViewport for ${r}`);
      }
      bridge.setViewport(sx, sy, z);
    },
    { r: role, sx: scrollX, sy: scrollY, z: zoom }
  );
}

export async function waitForElementOnPeer(
  page: Page,
  role: "tutor" | "student",
  elementId: string,
  timeoutMs = 45_000
): Promise<void> {
  await page.waitForFunction(
    ({ r, id }) => {
      const bridge = (
        window as Window & {
          __TN_WB_E2E__?: Record<
            string,
            { getElements: () => Array<{ id: string }> }
          >;
        }
      ).__TN_WB_E2E__?.[r];
      if (!bridge?.getElements) return false;
      return bridge.getElements().some((e) => e.id === id);
    },
    { r: role, id: elementId },
    { timeout: timeoutMs }
  );
}

export async function waitForStrokeWidthAtLeast(
  page: Page,
  role: "tutor" | "student",
  strokeId: string,
  minWidth: number,
  timeoutMs = 12_000
): Promise<void> {
  await page.waitForFunction(
    ({ r, id, minW }) => {
      const bridge = (
        window as Window & {
          __TN_WB_E2E__?: Record<string, { widthOf: (id: string) => number }>;
        }
      ).__TN_WB_E2E__?.[r];
      if (!bridge?.widthOf) return false;
      return bridge.widthOf(id) >= minW - 1;
    },
    { r: role, id: strokeId, minW: minWidth },
    { timeout: timeoutMs }
  );
}

export async function waitForViewportAligned(
  page: Page,
  role: "tutor" | "student",
  expectedScrollX: number,
  expectedScrollY: number,
  toleranceUnits = 8,
  timeoutMs = 12_000
): Promise<void> {
  await page.waitForFunction(
    ({ r, ex, ey, tol }) => {
      const bridge = (
        window as Window & {
          __TN_WB_E2E__?: Record<string, { getAppState: () => Record<string, unknown> }>;
        }
      ).__TN_WB_E2E__?.[r];
      if (!bridge?.getAppState) return false;
      const st = bridge.getAppState();
      const scrollX = Number(st.scrollX) || 0;
      const scrollY = Number(st.scrollY) || 0;
      return (
        Math.abs(scrollX - ex) <= tol && Math.abs(scrollY - ey) <= tol
      );
    },
    {
      r: role,
      ex: expectedScrollX,
      ey: expectedScrollY,
      tol: toleranceUnits,
    },
    { timeout: timeoutMs }
  );
}

export async function waitForSceneElementIdsContaining(
  page: Page,
  role: "tutor" | "student",
  elementId: string,
  timeoutMs = 12_000
): Promise<void> {
  await waitForElementOnPeer(page, role, elementId, timeoutMs);
}

/**
 * Tutor join key from the workspace URL hash (`#k=`).
 *
 * The canvas testid is in the first paint. `useEncryptionKeyInHash` writes
 * `#k=` in a useEffect after that (`encryption-key.ts`); `ServerLiveKeySeeder`
 * only seeds in useLayoutEffect when `liveKey` is non-null. A one-shot read
 * can therefore see an empty fragment. Poll until the hash has a `k` value.
 *
 * Real keys are 32-byte AES-GCM serialized as unpadded base64url (~43 chars).
 * The product floor is `MIN_KEY_LEN` from `encryption-key.ts`. Never
 * returns "" — the poll fails if the hash never gains a key of that length.
 */
export async function readEncryptionKeyFromHash(page: Page): Promise<string> {
  let captured = "";
  await expect
    .poll(
      async () => {
        const found = await page.evaluate(() => {
          const m = window.location.hash.match(/[#&]k=([^&]+)/);
          if (!m?.[1]) return "";
          try {
            return decodeURIComponent(m[1]);
          } catch {
            return "";
          }
        });
        if (found.length < MIN_KEY_LEN) return "";
        captured = found;
        return "ready";
      },
      {
        timeout: 30_000,
        message: `Tutor workspace hash never gained a #k= encryption key of at least ${MIN_KEY_LEN} characters (encryption-key.ts MIN_KEY_LEN)`,
      }
    )
    .toBe("ready");
  if (captured.length < MIN_KEY_LEN) {
    throw new Error(
      `readEncryptionKeyFromHash returned without a #k= value of at least ${MIN_KEY_LEN} characters`
    );
  }
  return captured;
}

export async function waitForTutorStudentConnected(
  tutorPage: Page,
  timeoutMs = 90_000
): Promise<void> {
  // P2 chrome hides the sync pill visually (sr-only) but keeps the label for
  // harness + screen readers ΓÇö match text, not visibility.
  await expect(tutorPage.getByTestId("wb-sync-pill")).toHaveText(
    /student connected/i,
    { timeout: timeoutMs }
  );
}

async function locateStudentFollowCheckbox(page: Page) {
  const layout = await page
    .locator(".mynk-wb-chrome")
    .getAttribute("data-layout");
  const followInOverflow =
    layout === "narrow" ||
    layout === "tablet-portrait" ||
    layout === "phone-landscape";
  if (followInOverflow) {
    const dropdown = page.getByTestId("wb-topbar-overflow-dropdown");
    if (!(await dropdown.isVisible())) {
      await page.getByTestId("wb-student-topbar-overflow").click();
      await expect(dropdown).toBeVisible({ timeout: 5_000 });
    }
  }
  return page.getByRole("checkbox", {
    name: /(?:keep pan.*zoom synced|follow tutor)/i,
  });
}

async function closeStudentOverflowIfOpen(page: Page): Promise<void> {
  const dropdown = page.getByTestId("wb-topbar-overflow-dropdown");
  if (!(await dropdown.isVisible())) return;
  await page.keyboard.press("Escape");
  // WebKit iPhone does not deliver Escape to the menu. Toggle it closed.
  if (await dropdown.isVisible()) {
    await page.getByTestId("wb-student-topbar-overflow").click();
  }
  await expect(dropdown).not.toBeVisible({ timeout: 3_000 });
}

export async function ensureStudentFollowsTutor(page: Page): Promise<void> {
  const checkbox = await locateStudentFollowCheckbox(page);
  await expect(checkbox).toBeVisible({ timeout: 90_000 });
  if (!(await checkbox.isChecked())) {
    await checkbox.check();
  }
  await closeStudentOverflowIfOpen(page);
}

export async function setStudentFollowTutor(
  page: Page,
  enabled: boolean
): Promise<void> {
  const checkbox = await locateStudentFollowCheckbox(page);
  await expect(checkbox).toBeVisible({ timeout: 90_000 });
  const checked = await checkbox.isChecked();
  if (enabled && !checked) await checkbox.check();
  if (!enabled && checked) await checkbox.uncheck();
  await closeStudentOverflowIfOpen(page);
}

export type ViewportSnapshot = {
  scrollX: number;
  scrollY: number;
  zoom: number;
  width: number;
  height: number;
};

export async function readViewportSnapshot(
  page: Page,
  role: "tutor" | "student"
): Promise<ViewportSnapshot> {
  return page.evaluate((r) => {
    const bridge = (
      window as Window & {
        __TN_WB_E2E__?: Record<string, { getAppState: () => Record<string, unknown> }>;
      }
    ).__TN_WB_E2E__?.[r];
    if (!bridge?.getAppState) throw new Error(`missing getAppState for ${r}`);
    const st = bridge.getAppState();
    const zoomObj = st.zoom as { value?: number } | undefined;
    const zoom =
      zoomObj && typeof zoomObj.value === "number" ? zoomObj.value : 1;
    return {
      scrollX: Number(st.scrollX) || 0,
      scrollY: Number(st.scrollY) || 0,
      zoom,
      width: Number(st.width) || 0,
      height: Number(st.height) || 0,
    };
  }, role);
}

/** Count Excalidraw onScrollChange calls. Independent of our snap-back code. */
export async function armScrollChangeCounter(
  page: Page,
  role: "tutor" | "student"
): Promise<void> {
  await page.evaluate((r) => {
    const w = window as Window & {
      __TN_WB_E2E__?: Record<
        string,
        {
          onScrollChange?: (cb: () => void) => () => void;
        }
      >;
      __WB_SCROLL_CHANGES__?: number;
      __WB_SCROLL_OFF__?: () => void;
    };
    w.__WB_SCROLL_OFF__?.();
    w.__WB_SCROLL_CHANGES__ = 0;
    const bridge = w.__TN_WB_E2E__?.[r];
    if (!bridge?.onScrollChange) {
      throw new Error(`E2E bridge missing onScrollChange for ${r}`);
    }
    w.__WB_SCROLL_OFF__ = bridge.onScrollChange(() => {
      w.__WB_SCROLL_CHANGES__ = (w.__WB_SCROLL_CHANGES__ ?? 0) + 1;
    });
  }, role);
}

export async function readScrollChangeCount(page: Page): Promise<number> {
  return page.evaluate(() => {
    const w = window as Window & { __WB_SCROLL_CHANGES__?: number };
    return w.__WB_SCROLL_CHANGES__ ?? 0;
  });
}

export async function resetScrollChangeCount(page: Page): Promise<void> {
  await page.evaluate(() => {
    (window as Window & { __WB_SCROLL_CHANGES__?: number }).__WB_SCROLL_CHANGES__ = 0;
  });
}

/**
 * Where a live element sits in that peer's own viewport.
 * Center offset uses the same screen projection as a scene point
 * (`(scene + scroll) * zoom + offset`). Screen size is scene size × zoom.
 * Callers decide centered / fit; this only reads the peer's scene and app state.
 */
export type ElementViewportPlacement = {
  centerOffsetPx: number;
  screenWidth: number;
  screenHeight: number;
  viewportWidth: number;
  viewportHeight: number;
};

export async function readElementViewportPlacement(
  page: Page,
  role: WbSyncRole,
  elementId: string
): Promise<ElementViewportPlacement> {
  return page.evaluate(
    ({ r, id }) => {
      const bridge = (
        window as Window & {
          __TN_WB_E2E__?: Record<
            string,
            {
              getElements: () => Array<{
                id: string;
                x?: number;
                y?: number;
                width?: number;
                height?: number;
              }>;
              getAppState: () => Record<string, unknown>;
            }
          >;
        }
      ).__TN_WB_E2E__?.[r];
      if (!bridge) throw new Error(`missing bridge for ${r}`);
      const el = bridge.getElements().find((e) => e.id === id);
      if (!el) throw new Error(`element ${id} not on ${r} canvas`);
      const st = bridge.getAppState();
      const zoomObj = st.zoom as { value?: number } | undefined;
      const zoom =
        zoomObj && typeof zoomObj.value === "number" ? zoomObj.value : 1;
      const vw = Number(st.width) || 1;
      const vh = Number(st.height) || 1;
      const scrollX = Number(st.scrollX) || 0;
      const scrollY = Number(st.scrollY) || 0;
      const offsetLeft = Number(st.offsetLeft) || 0;
      const offsetTop = Number(st.offsetTop) || 0;
      const width = Number(el.width) || 0;
      const height = Number(el.height) || 0;
      const ex = (Number(el.x) || 0) + width / 2;
      const ey = (Number(el.y) || 0) + height / 2;
      const screenX = (ex + scrollX) * zoom + offsetLeft;
      const screenY = (ey + scrollY) * zoom + offsetTop;
      const cx = offsetLeft + vw / 2;
      const cy = offsetTop + vh / 2;
      return {
        centerOffsetPx: Math.hypot(screenX - cx, screenY - cy),
        screenWidth: Math.abs(width) * zoom,
        screenHeight: Math.abs(height) * zoom,
        viewportWidth: vw,
        viewportHeight: vh,
      };
    },
    { r: role, id: elementId }
  );
}

/**
 * Distance from element center to viewport center in screen pixels.
 * Uses Excalidraw's sceneCoordsToViewportCoords (offsetLeft/offsetTop included).
 */
export async function markerCenterOffsetFromViewportCenter(
  page: Page,
  role: "tutor" | "student",
  markerId: string
): Promise<number> {
  const placement = await readElementViewportPlacement(page, role, markerId);
  return placement.centerOffsetPx;
}

/**
 * Visible tab label for `tests/fixtures/e2e-two-pages.pdf`.
 * Page numbers are the PDF's own 1-based pages (`e2e-two-pages p.1`).
 */
export function e2eTwoPagePdfBoardTitle(pdfPageNumber: number): string {
  return `e2e-two-pages p.${pdfPageNumber}`;
}

/** Board tab in the tutor or student strip, by its accessible name or 0-based position. */
export function boardTab(
  page: Page,
  side: "tutor" | "student",
  target: string | number
) {
  const strip = page.getByTestId(
    side === "tutor" ? "wb-tutor-page-strip" : "wb-student-page-strip"
  );
  if (typeof target === "number") {
    return strip.getByRole("tab").nth(target);
  }
  return strip.getByRole("tab", { name: target, exact: true });
}

export async function clickBoardPageTab(
  page: Page,
  side: "tutor" | "student",
  pageTitle: string
): Promise<void> {
  // Use evaluate(el.click()) rather than Playwright's coordinate-based .click()
  // because the Next.js dev-tools "N" button sits at bottom-left in dev mode
  // and physically overlaps the "Board 1" tab. Coordinate-based clicks (even
  // with force:true) hit the overlay; el.click() dispatches directly on the
  // target element, bypassing the overlay. The React onClick handler on the
  // page tab fires correctly and the full page-switch + sync pipeline is exercised.
  const tab = boardTab(page, side, pageTitle);
  await tab.evaluate((el) => (el as HTMLButtonElement).click());
}

/** Insert PNG via production `insertImageOnCanvas` + Blob upload (E2E bridge). */
export async function insertPngFixtureOnRole(
  page: Page,
  role: "tutor",
  fixturePath: string,
  session: WbLiveSyncSession
): Promise<string> {
  const base64 = fs.readFileSync(fixturePath).toString("base64");
  const filename = path.basename(fixturePath);
  return page.evaluate(
    async ({ r, b64, name, wbsid, stid }) => {
      const bridge = (
        window as Window & {
          __TN_WB_E2E__?: Record<
            string,
            {
              insertImageFixture: (
                base64: string,
                filename: string,
                whiteboardSessionId: string,
                studentId: string
              ) => Promise<string>;
            }
          >;
        }
      ).__TN_WB_E2E__?.[r];
      if (!bridge?.insertImageFixture) {
        throw new Error(`E2E bridge missing insertImageFixture for ${r}`);
      }
      return bridge.insertImageFixture(b64, name, wbsid, stid);
    },
    {
      r: role,
      b64: base64,
      name: filename,
      wbsid: session.whiteboardSessionId,
      stid: session.studentId,
    }
  );
}

/**
 * Insert a PNG the way Excalidraw's own image tool / paste does: binary in
 * `BinaryFiles`, image element with no `customData.assetUrl` (E2E bridge).
 */
export async function insertNativeImageOnRole(
  page: Page,
  role: "tutor" | "student",
  fixturePath: string
): Promise<string> {
  const base64 = fs.readFileSync(fixturePath).toString("base64");
  return page.evaluate(
    ({ r, b64 }) => {
      const bridge = (
        window as Window & {
          __TN_WB_E2E__?: Record<
            string,
            { insertNativeImageFixture: (base64: string, mime: "image/png") => string }
          >;
        }
      ).__TN_WB_E2E__?.[r];
      if (!bridge?.insertNativeImageFixture) {
        throw new Error(`E2E bridge missing insertNativeImageFixture for ${r}`);
      }
      return bridge.insertNativeImageFixture(b64, "image/png");
    },
    { r: role, b64: base64 }
  );
}

export async function readImageElementState(
  page: Page,
  role: "tutor" | "student",
  elementId: string
): Promise<{
  fileId: string | null;
  isPlaceholder: boolean;
  hasBinary: boolean;
  assetUrl: string | null;
} | null> {
  return page.evaluate(
    ({ r, id }) => {
      const bridge = (
        window as Window & {
          __TN_WB_E2E__?: Record<
            string,
            {
              imageElementState: (id: string) => {
                fileId: string | null;
                isPlaceholder: boolean;
                hasBinary: boolean;
                assetUrl: string | null;
              } | null;
            }
          >;
        }
      ).__TN_WB_E2E__?.[r];
      return bridge?.imageElementState ? bridge.imageElementState(id) : null;
    },
    { r: role, id: elementId }
  );
}

export async function findFirstImageElementId(
  page: Page,
  role: "tutor" | "student"
): Promise<string | null> {
  return page.evaluate((r) => {
    const bridge = (
      window as Window & {
        __TN_WB_E2E__?: Record<
          string,
          { getElements: () => Array<{ id: string; type?: string }> }
        >;
      }
    ).__TN_WB_E2E__?.[r];
    if (!bridge?.getElements) return null;
    const img = bridge.getElements().find((e) => e.type === "image");
    return img?.id ?? null;
  }, role);
}

/** Insert JSXGraph embeddable via production `insertGraphOnCanvas` (E2E bridge). */
export async function insertGraphOnRole(
  page: Page,
  role: "tutor",
  session: WbLiveSyncSession,
  initialExpressions: string[] = ["x^2"]
): Promise<string> {
  return page.evaluate(
    ({ r, wbsid, stid, exprs }) => {
      const bridge = (
        window as Window & {
          __TN_WB_E2E__?: Record<
            string,
            {
              insertGraphFixture: (
                whiteboardSessionId: string,
                studentId: string,
                initialExpressions?: string[]
              ) => string;
            }
          >;
        }
      ).__TN_WB_E2E__?.[r];
      if (!bridge?.insertGraphFixture) {
        throw new Error(`E2E bridge missing insertGraphFixture for ${r}`);
      }
      return bridge.insertGraphFixture(wbsid, stid, exprs);
    },
    {
      r: role,
      wbsid: session.whiteboardSessionId,
      stid: session.studentId,
      exprs: initialExpressions,
    }
  );
}

export async function readGraphElementState(
  page: Page,
  role: "tutor" | "student",
  elementId: string
): Promise<{
  graphStateJson: string | null;
  expressions: string[];
  bbox: [number, number, number, number] | null;
  link: string | null;
} | null> {
  return page.evaluate(
    ({ r, id }) => {
      const bridge = (
        window as Window & {
          __TN_WB_E2E__?: Record<
            string,
            {
              graphElementState: (eid: string) => {
                graphStateJson: string | null;
                expressions: string[];
                bbox: [number, number, number, number] | null;
                link: string | null;
              } | null;
            }
          >;
        }
      ).__TN_WB_E2E__?.[r];
      return bridge?.graphElementState ? bridge.graphElementState(id) : null;
    },
    { r: role, id: elementId }
  );
}

export function expectedAlignedStudentScroll(
  tutor: ViewportSnapshot,
  student: Pick<ViewportSnapshot, "width" | "height">
) {
  const follow = followWireFromTutorAppState({
    scrollX: tutor.scrollX,
    scrollY: tutor.scrollY,
    zoom: { value: tutor.zoom },
    width: tutor.width,
    height: tutor.height,
  });
  if (!follow) {
    return {
      scrollX: tutor.scrollX,
      scrollY: tutor.scrollY,
      zoom: tutor.zoom,
    };
  }
  return studentScrollFromFollowCenter(
    follow,
    student.width,
    student.height
  );
}

export function tutorSceneCenter(tutor: ViewportSnapshot) {
  return viewportSceneCenterFromScroll(
    tutor.scrollX,
    tutor.scrollY,
    tutor.zoom,
    tutor.width,
    tutor.height
  );
}

export function sceneCenterDistance(
  a: { x: number; y: number },
  b: { x: number; y: number }
): number {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

export type ViewportScrollZoom = Pick<
  ViewportSnapshot,
  "scrollX" | "scrollY" | "zoom"
>;

/** Scene-unit distance between two viewport scroll positions (ignores zoom). */
export function viewportScrollDistance(
  a: ViewportScrollZoom,
  b: ViewportScrollZoom
): number {
  return Math.hypot(a.scrollX - b.scrollX, a.scrollY - b.scrollY);
}

export function tutorSnapshotAtScrollZoom(
  base: ViewportSnapshot,
  scrollZoom: ViewportScrollZoom
): ViewportSnapshot {
  return { ...base, ...scrollZoom };
}

/**
 * Apply a rapid sequence of tutor viewport changes (pan + zoom) with minimal
 * inter-step delay to mimic continuous gesture cadence, not stop-then-wait.
 */
export async function driveTutorViewportStream(
  tutorPage: Page,
  steps: ViewportScrollZoom[],
  interStepMs = 8
): Promise<void> {
  for (const step of steps) {
    await setViewportOnRole(
      tutorPage,
      "tutor",
      step.scrollX,
      step.scrollY,
      step.zoom
    );
    if (interStepMs > 0) {
      await tutorPage.waitForTimeout(interStepMs);
    }
  }
}

/** Pan delta per step in `buildPanZoomViewportSteps` (scene units). */
export const PAN_ZOOM_STEP_DELTA = { x: 38, y: 24 } as const;

/** Scene-unit distance of one pan step — used for one-frame lag tolerances. */
export const ONE_PAN_ZOOM_STEP_SCENE_DISTANCE = Math.hypot(
  PAN_ZOOM_STEP_DELTA.x,
  PAN_ZOOM_STEP_DELTA.y
);

/** Build evenly spaced pan+zoom steps from a tutor baseline (for stream tests). */
export function buildPanZoomViewportSteps(
  base: ViewportSnapshot,
  count: number,
  panDeltaPerStep = PAN_ZOOM_STEP_DELTA,
  zoomFactorPerStep = 0.035
): ViewportScrollZoom[] {
  const steps: ViewportScrollZoom[] = [];
  for (let i = 1; i <= count; i++) {
    steps.push({
      scrollX: base.scrollX + i * panDeltaPerStep.x,
      scrollY: base.scrollY + i * panDeltaPerStep.y,
      zoom: base.zoom * (1 + i * zoomFactorPerStep),
    });
  }
  return steps;
}

export type WbViewportSize = { width: number; height: number };

export type ViewportRect = {
  left: number;
  top: number;
  right: number;
  bottom: number;
  width: number;
  height: number;
  viewportWidth: number;
  viewportHeight: number;
};

/**
 * Layout viewport rect for a testid control. Stricter than Playwright
 * `toBeVisible()` — off-screen elements with overflow:visible still pass
 * toBeVisible but fail here.
 */
export async function readControlViewportRect(
  page: Page,
  testId: string
): Promise<ViewportRect> {
  const locator = page.getByTestId(testId);
  await expect(locator).toBeVisible();
  return locator.evaluate((el) => {
    const r = el.getBoundingClientRect();
    return {
      left: r.left,
      top: r.top,
      right: r.right,
      bottom: r.bottom,
      width: r.width,
      height: r.height,
      viewportWidth: window.innerWidth,
      viewportHeight: window.innerHeight,
    };
  });
}

/**
 * Control must be fully inside the layout viewport (tappable without scroll).
 * Use for top-bar chrome — catches horizontal clip regressions on phone.
 */
export async function assertControlFullyInViewport(
  page: Page,
  testId: string,
  opts?: { timeoutMs?: number }
): Promise<void> {
  const locator = page.getByTestId(testId);
  await expect(locator).toBeVisible({ timeout: opts?.timeoutMs ?? 30_000 });
  const rect = await readControlViewportRect(page, testId);
  expect(rect.width, `${testId} width`).toBeGreaterThan(0);
  expect(rect.height, `${testId} height`).toBeGreaterThan(0);
  expect(rect.left, `${testId} left edge`).toBeGreaterThanOrEqual(0);
  expect(rect.top, `${testId} top edge`).toBeGreaterThanOrEqual(0);
  expect(rect.right, `${testId} right edge`).toBeLessThanOrEqual(
    rect.viewportWidth
  );
  expect(rect.bottom, `${testId} bottom edge`).toBeLessThanOrEqual(
    rect.viewportHeight
  );
}

/** Student narrow layout: pill + ⋯ + Exit on-screen; inline toolbar toggle hidden. */
export async function assertStudentPortraitTopBarControls(
  page: Page
): Promise<void> {
  await expect(page.locator(".mynk-wb-chrome")).toHaveAttribute(
    "data-layout",
    "narrow",
    { timeout: 10_000 }
  );
  await assertControlFullyInViewport(page, "wb-student-sync-pill");
  await assertControlFullyInViewport(page, "wb-student-topbar-overflow");
  await assertControlFullyInViewport(page, "wb-student-exit");
  await expect(page.getByTestId("wb-student-toolbar-toggle")).not.toBeVisible();
}

/**
 * Click the tutor's "Start session" button in the waiting-room overlay and wait
 * for the overlay to dismiss (phase transitions PENDING → ACTIVE).
 *
 * Prerequisite: the tutor page must already have the canvas mounted and the
 * overlay visible. For LIVE mode the button is only enabled once the student
 * is sync-present AND WebRTC-reachable (bothPartiesInRoom). Wait for it to
 * become enabled before clicking.
 */
export async function startSessionAsTutor(
  tutorPage: Page,
  timeoutMs = 90_000
): Promise<void> {
  const startBtn = tutorPage.getByTestId("wb-start-session");
  await expect(startBtn).toBeEnabled({ timeout: timeoutMs });
  await startBtn.click();
  // Overlay dismisses when phaseActive flips to true client-side.
  await expect(tutorPage.getByTestId("wb-waiting-overlay")).not.toBeVisible({
    timeout: 30_000,
  });
}

/**
 * Authenticate the learner in a browser context via /api/auth/learner/login.
 *
 * The context.request shares cookies with pages in the same context, so the
 * mynk_learner_session HttpOnly cookie is available to subsequent page.goto()
 * calls without any extra work.
 */
export async function loginLearnerInContext(
  context: import("@playwright/test").BrowserContext,
  learnerHandle: string,
  learnerPin: string
): Promise<void> {
  const resp = await context.request.post("/api/auth/learner/login", {
    data: { username: learnerHandle, pin: learnerPin },
    headers: { "Content-Type": "application/json" },
  });
  if (!resp.ok()) {
    const body = await resp.text().catch(() => "<no body>");
    throw new Error(
      `Learner login failed (${resp.status()}): ${body}\n` +
        "Ensure LEARNER_SESSION_HMAC_SECRET is set in the test environment."
    );
  }
}

/**
 * Authenticate an AccountHolder in a browser context via /api/auth/account-holder/login.
 *
 * The context.request shares cookies with pages in the same context, so the
 * mynk_ah_session HttpOnly cookie is available to subsequent page.goto() calls.
 *
 * [WB-JOIN-ADULT-LEARNER]
 */
export async function loginAccountHolderInContext(
  context: import("@playwright/test").BrowserContext,
  email: string,
  password: string
): Promise<void> {
  const resp = await context.request.post("/api/auth/account-holder/login", {
    data: { email, password },
    headers: { "Content-Type": "application/json" },
  });
  if (!resp.ok()) {
    const body = await resp.text().catch(() => "<no body>");
    throw new Error(
      `AccountHolder login failed (${resp.status()}): ${body}\n` +
        `email=${email} — ensure AH_SESSION_HMAC_SECRET is set and the account exists.`
    );
  }
}

/** Password for TEST_LEARNER.parentEmail. The share wall requires this entitled session. */
const TEST_LEARNER_PARENT_AH_PASSWORD = "PlaywrightParentAh!456";

/**
 * Sign the Playwright parent (account holder) into this context.
 * With the notes auth wall on, `/s/<token>` opens only for that owner.
 */
export async function loginOwningParentForShare(
  context: BrowserContext
): Promise<void> {
  const prisma = new PrismaClient();
  try {
    const passwordHash = await bcrypt.hash(TEST_LEARNER_PARENT_AH_PASSWORD, 10);
    await prisma.accountHolder.update({
      where: { email: TEST_LEARNER.parentEmail },
      data: { passwordHash, emailVerifiedAt: new Date("2026-01-01") },
    });
  } finally {
    await prisma.$disconnect();
  }
  await loginAccountHolderInContext(
    context,
    TEST_LEARNER.parentEmail,
    TEST_LEARNER_PARENT_AH_PASSWORD
  );
}

export type SelfLearnerWbSession = {
  adminUserId: string;
  studentId: string;
  whiteboardSessionId: string;
  learnerProfileId: string;
  accountHolderId: string;
  /** AH email for /api/auth/account-holder/login */
  ahEmail: string;
  /** AH password for /api/auth/account-holder/login */
  ahPassword: string;
};

/**
 * Seed a whiteboard session for an adult self-learner.
 *
 * Creates:
 *   - Admin + student (via existing seedTestAdmin/seedTestStudent)
 *   - AccountHolder with isSelfLearner=true LearnerProfile (via seedSelfLearner)
 *   - Open whiteboard session
 *   - SessionParticipant row for the self-learner profile
 *
 * [WB-JOIN-ADULT-LEARNER]
 */
export async function seedSelfLearnerWbSession(opts?: {
  sessionPhase?: "PENDING" | "ACTIVE";
}): Promise<SelfLearnerWbSession> {
  const adminUserId = await seedTestAdmin();
  const { studentId } = await seedTestStudent(adminUserId);
  const { learnerProfileId, accountHolderId } = await seedSelfLearner(studentId);

  const whiteboardSessionId = await seedOpenWhiteboardSession({
    adminUserId,
    studentId,
    sessionPhase: opts?.sessionPhase ?? "ACTIVE",
  });

  const { PrismaClient } = await import("@prisma/client");
  const prisma = new PrismaClient();
  try {
    await prisma.sessionParticipant.upsert({
      where: {
        whiteboardSessionId_learnerProfileId: { whiteboardSessionId, learnerProfileId },
      },
      create: { whiteboardSessionId, learnerProfileId },
      update: { leftAt: null },
    });
    // `/join` runs the one entry rule for every principal, a self-learner included, so the learner needs the
    // privacy record a real self-learner has (all switches on) or the page refuses them (consent wave C5).
    await seedHarnessConsentForJoin(prisma, { learnerProfileId, adminUserId, whiteboardSessionId });
  } finally {
    await prisma.$disconnect();
  }

  return {
    adminUserId,
    studentId,
    whiteboardSessionId,
    learnerProfileId,
    accountHolderId,
    ahEmail: TEST_SELF_LEARNER.email,
    ahPassword: TEST_SELF_LEARNER.password,
  };
}

/**
 * PENDING session whose child learner is owned by a password account holder.
 * The parent joins as that child (mynk_ah_session only): SessionParticipant
 * plus a consent snapshot, which /join/[sessionId] requires for a minor.
 */
export async function seedParentJoinPendingSession(): Promise<{
  adminUserId: string;
  studentId: string;
  whiteboardSessionId: string;
  learnerProfileId: string;
  accountHolderId: string;
  ahEmail: string;
  ahPassword: string;
}> {
  const adminUserId = await seedTestAdmin();
  const accountHolderId = await seedParentAccountHolder();
  const fixture = await seedParentConsentFixture({
    adminUserId,
    accountHolderId,
  });
  const whiteboardSessionId = await seedOpenWhiteboardSession({
    adminUserId,
    studentId: fixture.studentId,
    sessionPhase: "PENDING",
  });

  const prisma = new PrismaClient();
  try {
    await prisma.sessionParticipant.create({
      data: {
        whiteboardSessionId,
        learnerProfileId: fixture.learnerProfileId,
      },
    });
    await seedHarnessConsentForJoin(prisma, {
      learnerProfileId: fixture.learnerProfileId,
      adminUserId,
      whiteboardSessionId,
    });
  } finally {
    await prisma.$disconnect();
  }

  return {
    adminUserId,
    studentId: fixture.studentId,
    whiteboardSessionId,
    learnerProfileId: fixture.learnerProfileId,
    accountHolderId,
    ahEmail: TEST_PARENT.email,
    ahPassword: TEST_PARENT.password,
  };
}

/** Open tutor + student relay session (shared harness entry). */
export async function openTutorAndStudent(
  browser: import("@playwright/test").Browser,
  session: WbLiveSyncSession,
  options?: {
    ensureFollow?: boolean;
    studentViewport?: WbViewportSize;
    /**
     * Emulate a touch-primary student device (pointer:coarse). Needed when a
     * test exercises touch-only chrome (e.g. the top-bar overflow `⋯`, which is
     * `display:none` on desktop/non-touch layouts — see useWbLayoutMode
     * `isTouchPrimaryDevice`). `isMobile` additionally drives the mobile
     * visual-viewport so width/height-based layout breakpoints match a real
     * phone. Both default off — existing callers are unaffected.
     */
    studentHasTouch?: boolean;
    studentIsMobile?: boolean;
    /**
     * Launch the student in WebKit with the iPhone 13 device profile.
     * The tutor stays on the caller’s Chromium browser. WebKit has no
     * fake microphone; the student A/V picker must stay inert.
     */
    studentBrowser?: "chromium" | "webkit";
    /**
     * Playwright `devices` profile key for the student (e.g. "Pixel 7").
     * Supplies user agent, viewport, DPR, isMobile and hasTouch together;
     * overrides `studentViewport` / `studentHasTouch` / `studentIsMobile`.
     * With `studentBrowser: "webkit"` it replaces the "iPhone 13" default.
     * Default unset: callers are unaffected.
     */
    studentDevice?: string;
    /**
     * When true (default false): after both parties connect in a PENDING session,
     * click the tutor's "Start session" button and wait for the overlay to dismiss.
     * Set to true for tests that need an ACTIVE session but seed a PENDING one.
     * Not needed for ACTIVE sessions (seedWbLiveSyncSession default).
     */
    autoStart?: boolean;
    /**
     * Runs after each context exists and before either page navigates.
     * Grants and init scripts have to land before the mesh builds.
     */
    prepareContext?: (ctx: BrowserContext) => Promise<void>;
    /**
     * When true (default), wait until the tutor sync pill says the student
     * is connected. Set false when the test must observe the pre-connect
     * waiting room itself. Existing callers omit it and still wait.
     */
    waitForConnected?: boolean;
  }
) {
  const ensureFollow = options?.ensureFollow !== false;
  const waitForConnected = options?.waitForConnected !== false;
  const studentViewport = options?.studentViewport ?? {
    width: 1280,
    height: 640,
  };

  const tutorContext = await browser.newContext({
    storageState: authStatePath("tutor.json"),
    viewport: { width: 1280, height: 1200 },
  });
  if (options?.prepareContext) await options.prepareContext(tutorContext);

  // Load the pre-created learner session storage state (set by integration-setup /
  // auth.setup.ts). This avoids calling /api/auth/learner/login per-test, which
  // would exhaust the middleware's 30 req/min API rate limit when many tests run
  // sequentially from the same IP (127.0.0.1 in local dev / CI).
  //
  // Falls back to a fresh loginLearnerInContext() call when the stored state file
  // is absent (e.g. first run before integration-setup completes) — loginLearner
  // is still available for tests that need it with non-standard learner identities.
  //
  // Playwright runs from the repo root (process.cwd() = workspace root), so the
  // path is stable regardless of which spec file calls this helper.
  const learnerAuthFile = path.join(process.cwd(), authStatePath("learner.json"));
  const learnerStorageState = fs.existsSync(learnerAuthFile)
    ? learnerAuthFile
    : undefined;

  const requestedDevice = options?.studentDevice;
  if (requestedDevice && !devices[requestedDevice]) {
    throw new Error(`openTutorAndStudent: unknown studentDevice "${requestedDevice}"`);
  }
  const studentDeviceProfile = requestedDevice ? devices[requestedDevice] : undefined;

  let webkitBrowser: Browser | null = null;
  const studentContext =
    options?.studentBrowser === "webkit"
      ? await (async () => {
          webkitBrowser = await webkit.launch();
          const iphone = studentDeviceProfile ?? devices["iPhone 13"];
          return webkitBrowser.newContext({
            ...iphone,
            // Project use.permissions grants microphone. WebKit rejects that
            // grant ("Unknown permission: microphone") and has no fake mic.
            permissions: [],
            ...(learnerStorageState ? { storageState: learnerStorageState } : {}),
          });
        })()
      : await browser.newContext({
          viewport: studentViewport,
          ...(options?.studentHasTouch ? { hasTouch: true } : {}),
          ...(options?.studentIsMobile ? { isMobile: true } : {}),
          ...(studentDeviceProfile ?? {}),
          ...(learnerStorageState ? { storageState: learnerStorageState } : {}),
        });
  if (options?.prepareContext) await options.prepareContext(studentContext);

  // If no pre-created learner state is available, fall back to a fresh login.
  if (!learnerStorageState) {
    await loginLearnerInContext(
      studentContext,
      session.learnerHandle,
      session.learnerPin
    );
  }

  const tutorPage = await tutorContext.newPage();
  await tutorPage.goto(
    `/admin/students/${session.studentId}/whiteboard/${session.whiteboardSessionId}/workspace`,
    { waitUntil: "domcontentloaded" }
  );
  await expect(tutorPage.getByTestId("tutor-whiteboard-canvas-mount")).toBeVisible({
    timeout: 90_000,
  });
  await waitForWbE2eBridge(tutorPage, "tutor");

  // Read the encryption key from the tutor's URL fragment and navigate the
  // student to the authenticated /join/[sessionId]#k=<key> path (workstream 1).
  const encryptionKey = await readEncryptionKeyFromHash(tutorPage);
  const studentPage = await studentContext.newPage();
  await studentPage.goto(
    `/join/${session.whiteboardSessionId}#k=${encryptionKey}`,
    { waitUntil: "domcontentloaded" }
  );
  await expect(studentPage.getByTestId("student-whiteboard-canvas-mount")).toBeVisible({
    timeout: 90_000,
  });
  await waitForWbE2eBridge(studentPage, "student");

  if (ensureFollow) {
    await ensureStudentFollowsTutor(studentPage);
  }
  if (waitForConnected) {
    await waitForTutorStudentConnected(tutorPage);
  }

  if (options?.autoStart) {
    await startSessionAsTutor(tutorPage);
    // Student overlay also dismisses when the join-timer poll reports ACTIVE.
    await expect(studentPage.getByTestId("wb-waiting-overlay")).not.toBeVisible({
      timeout: 30_000,
    });
  }

  return {
    tutorContext,
    studentContext,
    tutorPage,
    studentPage,
    async close() {
      await tutorContext.close();
      await studentContext.close();
      await webkitBrowser?.close();
    },
  };
}

/** Type an expression into the GraphEmbeddable UI (not the E2E fixture shortcut). */
export async function addGraphExpressionViaUI(
  page: Page,
  expression: string
): Promise<void> {
  const host = page.getByTestId("wb-graph-embed-host").first();
  await expect(host).toBeVisible({ timeout: 30_000 });
  await host.scrollIntoViewIfNeeded();
  const phoneLauncher = page.getByTestId("wb-graph-phone-expr-launcher");
  if (await phoneLauncher.isVisible()) {
    const tray = page.getByTestId("wb-graph-expr-tray");
    if (!(await tray.isVisible())) await phoneLauncher.click();
  } else {
    const panel = page.getByTestId("wb-graph-expr-panel");
    if (!(await panel.isVisible())) {
      await host.getByTestId("wb-graph-expr-toggle").click();
    }
  }
  const input = page.getByTestId("wb-graph-expr-new");
  await input.click();
  await input.fill(expression);
  await input.press("Enter");
  await expect(input).toHaveValue("", { timeout: 5_000 });
}

export async function countGraphCurvePaths(page: Page): Promise<number> {
  return page.locator(".wb-graph-board-host .jxgbox svg path").count();
}

/** Relational layout oracle — child vertically centered in parent (equal top/bottom inset). */
export async function assertEqualVerticalInsetInParent(
  page: Page,
  childTestId: string,
  parentTestId: string,
  tolerancePx = 4
): Promise<void> {
  const child = page.getByTestId(childTestId);
  const parent = page.getByTestId(parentTestId);
  await expect(child).toBeVisible();
  const childBox = await child.boundingBox();
  const parentBox = await parent.boundingBox();
  expect(childBox, `${childTestId} bounding box`).not.toBeNull();
  expect(parentBox, `${parentTestId} bounding box`).not.toBeNull();
  const topInset = childBox!.y - parentBox!.y;
  const bottomInset =
    parentBox!.y + parentBox!.height - (childBox!.y + childBox!.height);
  expect(
    Math.abs(topInset - bottomInset),
    `${childTestId} equal vertical inset in ${parentTestId}`
  ).toBeLessThanOrEqual(tolerancePx);
}

export type VisualViewportControlPlacement = {
  present: boolean;
  inViewport: boolean;
  hitOk: boolean;
  unscaled: boolean;
};

/**
 * One bounds oracle for chrome controls: inside the visual viewport, unscaled,
 * and the element under the pointer. Callers add surface-specific checks
 * (toolbar clearance, which graph) on top of this.
 */
export async function readControlInVisualViewport(
  page: Page,
  testId: string
): Promise<VisualViewportControlPlacement> {
  return page.evaluate((id) => {
    const el = document.querySelector(`[data-testid="${id}"]`);
    if (!(el instanceof HTMLElement)) {
      return {
        present: false,
        inViewport: false,
        hitOk: false,
        unscaled: false,
      };
    }
    const rect = el.getBoundingClientRect();
    const vv = window.visualViewport;
    const viewLeft = vv ? vv.offsetLeft : 0;
    const viewTop = vv ? vv.offsetTop : 0;
    const viewRight = viewLeft + (vv ? vv.width : window.innerWidth);
    const viewBottom = viewTop + (vv ? vv.height : window.innerHeight);
    const slack = 2;
    const present = rect.width > 8 && rect.height > 8;
    const inViewport =
      present &&
      rect.left >= viewLeft - slack &&
      rect.top >= viewTop - slack &&
      rect.right <= viewRight + slack &&
      rect.bottom <= viewBottom + slack;
    const hit = document.elementFromPoint(
      rect.left + rect.width / 2,
      rect.top + rect.height / 2
    );
    const scale = el.offsetHeight > 0 ? rect.height / el.offsetHeight : 0;
    return {
      present,
      inViewport,
      hitOk: !!hit && (hit === el || el.contains(hit)),
      unscaled: scale > 0.9 && scale < 1.1,
    };
  }, testId);
}

/** Left edges of overflow dropdown menu rows — consistent left alignment oracle. */
export async function readOverflowMenuItemLeftEdges(
  page: Page
): Promise<number[]> {
  const items = page.locator(
    '[data-testid="wb-topbar-overflow-dropdown"] .mynk-wb-menu-item'
  );
  const count = await items.count();
  const edges: number[] = [];
  for (let i = 0; i < count; i++) {
    const box = await items.nth(i).boundingBox();
    if (box) edges.push(box.x);
  }
  return edges;
}

export async function waitForGraphExpressions(
  page: Page,
  role: "tutor" | "student",
  graphId: string,
  expressions: string[],
  timeoutMs = 30_000
): Promise<void> {
  await page.waitForFunction(
    ({ r, id, expected }) => {
      const bridge = (
        window as Window & {
          __TN_WB_E2E__?: Record<
            string,
            {
              graphElementState: (eid: string) => {
                expressions: string[];
              } | null;
            }
          >;
        }
      ).__TN_WB_E2E__?.[r];
      const st = bridge?.graphElementState?.(id);
      if (!st) return false;
      return expected.every((expr) => st.expressions.includes(expr));
    },
    { r: role, id: graphId, expected: expressions },
    { timeout: timeoutMs }
  );
}

/**
 * What the browser would deliver a click at (x, y) to.
 * True when the topmost element is inside the graph embed (the canvas is not covering it).
 */
export async function pointerReachesGraphHost(
  page: Page,
  x: number,
  y: number
): Promise<boolean> {
  return page.evaluate(
    ([px, py]) =>
      !!document
        .elementFromPoint(px, py)
        ?.closest('[data-testid="wb-graph-embed-host"]'),
    [x, y] as const
  );
}

export type MountedGraphInk = {
  points: { id: string; x: number; y: number }[];
  strokes: { id: string; pts: [number, number][] }[];
  /** In-progress draw curves. Not persisted and not synced. */
  previews: { id: string; pts: [number, number][] }[];
  bbox: [number, number, number, number] | null;
  functionGraphCount: number;
  /** Plotted y= curves. pts are the library's dataX/dataY samples. */
  functionGraphs: { id: string; pts: [number, number][] }[];
};

/**
 * Read the mounted JSXGraph board in user coordinates.
 * Point coords come from the library's X()/Y(); stroke coords from the curve's data arrays.
 */
/** Reads the first mounted graph, or the graph with `graphId` when several are mounted. */
export async function readMountedGraphInk(
  page: Page,
  graphId?: string
): Promise<MountedGraphInk> {
  return page.evaluate((onlyGraphId) => {
    const empty = {
      points: [] as { id: string; x: number; y: number }[],
      strokes: [] as { id: string; pts: [number, number][] }[],
      previews: [] as { id: string; pts: [number, number][] }[],
      bbox: null as [number, number, number, number] | null,
      functionGraphCount: 0,
      functionGraphs: [] as { id: string; pts: [number, number][] }[],
    };
    const JXG = (
      window as unknown as {
        JXG?: {
          boards: Record<
            string,
            {
              containerObj?: Element | null;
              objects: Record<
                string,
                {
                  elType?: string;
                  wbInk?: string;
                  wbInkId?: string;
                  id?: string;
                  visProp?: { curvetype?: string };
                  X?: () => number;
                  Y?: () => number;
                  dataX?: number[];
                  dataY?: number[];
                  points?: Array<{ usrCoords?: number[] }>;
                }
              >;
              getBoundingBox: () => [number, number, number, number];
            }
          >;
        };
      }
    ).JXG;
    // JSXGraph keys JXG.boards by its own id, which is not the DOM id.
    const host = document.querySelector(
      onlyGraphId
        ? `[data-graph-id="${onlyGraphId}"] .wb-graph-board-host`
        : '[data-testid="wb-graph-embed-host"] .wb-graph-board-host'
    );
    if (!JXG || !host) return empty;
    const board = Object.values(JXG.boards).find(
      (candidate) =>
        candidate.containerObj === host ||
        (candidate.containerObj != null && host.contains(candidate.containerObj))
    );
    if (!board) return empty;
    const points: { id: string; x: number; y: number }[] = [];
    const strokes: { id: string; pts: [number, number][] }[] = [];
    const previews: { id: string; pts: [number, number][] }[] = [];
    let functionGraphCount = 0;
    const functionGraphs: { id: string; pts: [number, number][] }[] = [];
    const readCurvePts = (obj: {
      dataX?: number[];
      dataY?: number[];
      points?: Array<{ usrCoords?: number[] }>;
    }): [number, number][] => {
      if (
        Array.isArray(obj.dataX) &&
        Array.isArray(obj.dataY) &&
        obj.dataX.length === obj.dataY.length
      ) {
        return obj.dataX.map((x, i) => [x, obj.dataY![i]] as [number, number]);
      }
      if (Array.isArray(obj.points)) {
        return obj.points
          .filter((c) => Array.isArray(c.usrCoords) && c.usrCoords.length >= 3)
          .map((c) => [c.usrCoords![1], c.usrCoords![2]] as [number, number]);
      }
      return [];
    };
    for (const obj of Object.values(board.objects)) {
      if (obj.visProp?.curvetype === "functiongraph") {
        functionGraphCount += 1;
        functionGraphs.push({
          id: String(obj.id ?? functionGraphs.length),
          pts: readCurvePts(obj),
        });
      }
      if (obj.wbInk === "point" && typeof obj.X === "function" && typeof obj.Y === "function") {
        points.push({
          id: String(obj.wbInkId ?? obj.id ?? ""),
          x: obj.X(),
          y: obj.Y(),
        });
      }
      if (obj.wbInk === "stroke" || obj.wbInk === "preview") {
        const rec = {
          id: String(obj.wbInkId ?? obj.id ?? ""),
          pts: readCurvePts(obj),
        };
        if (obj.wbInk === "preview") previews.push(rec);
        else strokes.push(rec);
      }
    }
    points.sort((a, b) => a.id.localeCompare(b.id));
    strokes.sort((a, b) => a.id.localeCompare(b.id));
    previews.sort((a, b) => a.id.localeCompare(b.id));
    let bbox: [number, number, number, number] | null = null;
    try {
      bbox = board.getBoundingBox();
    } catch {
      bbox = null;
    }
    return { points, strokes, previews, bbox, functionGraphCount, functionGraphs };
  }, graphId);
}

export type VisibleSceneRect = {
  x: number;
  y: number;
  width: number;
  height: number;
  appWidth: number;
  appHeight: number;
  visibleWidth: number;
  visibleHeight: number;
};

/**
 * Item-3 oracle. Plain edges: top bar bottom, expanded strip's right,
 * permanent bottom toolbar's top (or a phone-landscape left rail's right),
 * canvas right, then ∩ visualViewport.
 * Mapped through the page's real Excalidraw transform.
 */
export async function readVisibleScene(
  page: Page,
  role: "tutor" | "student"
): Promise<VisibleSceneRect> {
  return page.evaluate((r) => {
    // Inlined: this callback runs in the browser and cannot call canvasMountTestId.
    const mountId = r === "tutor" ? "tutor-whiteboard-canvas-mount" : "student-whiteboard-canvas-mount";
    const mount = document.querySelector(`[data-testid='${mountId}']`);
    if (!mount) throw new Error(`missing canvas mount for ${r}`);
    const container = mount.getBoundingClientRect();
    if (!(container.width > 0 && container.height > 0)) {
      throw new Error(`canvas mount has no box for ${r}`);
    }
    let left = container.left;
    let top = container.top;
    let right = container.right;
    let bottom = container.bottom;
    const topbar = document.querySelector("header.mynk-wb-topbar")?.getBoundingClientRect();
    if (topbar && topbar.height > 0) top = Math.max(top, topbar.bottom);
    const strip = document.querySelector("nav.mynk-wb-strip");
    const stripExpanded = !!strip && !strip.classList.contains("mynk-wb-strip--collapsed");
    if (stripExpanded) {
      const stripBox = strip.getBoundingClientRect();
      if (stripBox.width > 0 && stripBox.height > 0) left = Math.max(left, stripBox.right);
    }
    const bottomBar = document.querySelector("nav.mynk-wb-bottom-toolbar")?.getBoundingClientRect();
    if (bottomBar && bottomBar.width > 0 && bottomBar.height > 0) {
      const midX = (container.left + container.right) / 2;
      const leftRail = bottomBar.height > bottomBar.width && bottomBar.right <= midX;
      if (leftRail) left = Math.max(left, bottomBar.right);
      else bottom = Math.min(bottom, bottomBar.top);
    }
    const vv = window.visualViewport;
    if (vv && vv.width > 0 && vv.height > 0) {
      left = Math.max(left, vv.offsetLeft);
      top = Math.max(top, vv.offsetTop);
      right = Math.min(right, vv.offsetLeft + vv.width);
      bottom = Math.min(bottom, vv.offsetTop + vv.height);
    }
    if (!(right > left && bottom > top)) throw new Error("visible rect is empty");
    const visible = { left, top, right, bottom };
    const bridge = (
      window as Window & {
        __TN_WB_E2E__?: Record<string, { getAppState: () => Record<string, unknown> }>;
      }
    ).__TN_WB_E2E__?.[r];
    if (!bridge?.getAppState) throw new Error(`missing getAppState for ${r}`);
    const st = bridge.getAppState();
    const zoomObj = st.zoom as { value?: number } | undefined;
    const zoom = zoomObj && typeof zoomObj.value === "number" && zoomObj.value > 0 ? zoomObj.value : 1;
    const scrollX = Number(st.scrollX) || 0;
    const scrollY = Number(st.scrollY) || 0;
    const offsetLeft = Number(st.offsetLeft) || 0;
    const offsetTop = Number(st.offsetTop) || 0;
    const toScene = (clientX: number, clientY: number) => ({
      x: (clientX - offsetLeft) / zoom - scrollX,
      y: (clientY - offsetTop) / zoom - scrollY,
    });
    const tl = toScene(visible.left, visible.top);
    const br = toScene(visible.right, visible.bottom);
    return {
      x: Math.min(tl.x, br.x),
      y: Math.min(tl.y, br.y),
      width: Math.abs(br.x - tl.x),
      height: Math.abs(br.y - tl.y),
      appWidth: Number(st.width) || 0,
      appHeight: Number(st.height) || 0,
      visibleWidth: visible.right - visible.left,
      visibleHeight: visible.bottom - visible.top,
    };
  }, role);
}

/** Project a scene rectangle through the viewer's real transform to screen CSS px. */
export async function projectSceneRectToScreen(
  page: Page,
  role: "tutor" | "student",
  scene: { x: number; y: number; width: number; height: number }
): Promise<{ x: number; y: number; width: number; height: number }> {
  return page.evaluate(
    ({ r, scene: rect }) => {
      const bridge = (
        window as Window & {
          __TN_WB_E2E__?: Record<string, { getAppState: () => Record<string, unknown> }>;
        }
      ).__TN_WB_E2E__?.[r];
      if (!bridge?.getAppState) throw new Error(`missing getAppState for ${r}`);
      const st = bridge.getAppState();
      const zoomObj = st.zoom as { value?: number } | undefined;
      const zoom = zoomObj && typeof zoomObj.value === "number" && zoomObj.value > 0 ? zoomObj.value : 1;
      const scrollX = Number(st.scrollX) || 0;
      const scrollY = Number(st.scrollY) || 0;
      const offsetLeft = Number(st.offsetLeft) || 0;
      const offsetTop = Number(st.offsetTop) || 0;
      const toClient = (sceneX: number, sceneY: number) => ({
        x: (sceneX + scrollX) * zoom + offsetLeft,
        y: (sceneY + scrollY) * zoom + offsetTop,
      });
      const tl = toClient(rect.x, rect.y);
      const br = toClient(rect.x + rect.width, rect.y + rect.height);
      return {
        x: Math.min(tl.x, br.x),
        y: Math.min(tl.y, br.y),
        width: Math.abs(br.x - tl.x),
        height: Math.abs(br.y - tl.y),
      };
    },
    { r: role, scene }
  );
}

/** Screen-pixel center of a scene box. Uses {@link projectSceneRectToScreen}. */
export async function projectSceneRectCenterToScreen(
  page: Page,
  role: WbSyncRole,
  scene: { x: number; y: number; width: number; height: number }
): Promise<{ x: number; y: number }> {
  const screen = await projectSceneRectToScreen(page, role, scene);
  return {
    x: screen.x + screen.width / 2,
    y: screen.y + screen.height / 2,
  };
}

export async function readElementVersion(
  page: Page,
  role: "tutor" | "student",
  elementId: string
): Promise<number> {
  return page.evaluate(
    ({ r, id }) => {
      const bridge = (
        window as Window & {
          __TN_WB_E2E__?: Record<string, { versionOf?: (eid: string) => number }>;
        }
      ).__TN_WB_E2E__?.[r];
      return bridge?.versionOf?.(id) ?? -1;
    },
    { r: role, id: elementId }
  );
}

/** Canvas mount testid for a live whiteboard peer. */
export function canvasMountTestId(role: WbSyncRole): string {
  return role === "tutor"
    ? "tutor-whiteboard-canvas-mount"
    : "student-whiteboard-canvas-mount";
}

/** Page for a role on an open tutor+student pair. */
export function pageForRole(
  peers: { tutorPage: Page; studentPage: Page },
  role: WbSyncRole
): Page {
  return role === "tutor" ? peers.tutorPage : peers.studentPage;
}

/** Geometric tools in the shapes pulldown. Labels match `WB_SHAPE_TOOLS`. */
export type WbShapeToolName = "rectangle" | "ellipse" | "diamond" | "arrow" | "line";

const SHAPE_MENU_LABEL: Record<WbShapeToolName, string> = {
  rectangle: "Rectangle (R)",
  ellipse: "Ellipse (O)",
  diamond: "Diamond (D)",
  arrow: "Arrow (A)",
  line: "Line (L)",
};

/**
 * Open the shapes pulldown and choose `tool`.
 * The chevron is the split-button control (`Open shape picker`); the menuitem
 * calls the same `selectTool` the toolbar uses.
 */
export async function selectShapeTool(page: Page, tool: WbShapeToolName): Promise<void> {
  await page.locator(".mynk-wb-shapes-menu .mynk-wb-pulldown-chevron").click();
  const menu = page.locator(".mynk-wb-shapes-dropdown");
  await expect(menu).toBeVisible({ timeout: 5_000 });
  await menu.getByRole("menuitem", { name: SHAPE_MENU_LABEL[tool], exact: true }).click();
  await expect(menu).toBeHidden({ timeout: 5_000 });
  await expect(page.getByRole("button", { name: "Shapes", exact: true })).toHaveAttribute(
    "aria-pressed",
    "true"
  );
}

export type CanvasDragFrac = { xFrac: number; yFrac: number };

/**
 * Pointer-drag on the role's Excalidraw canvas. Fractions are of that canvas box.
 * `release: false` leaves the button down so a caller can read an ephemeral
 * overlay (laser trail) before pointer-up.
 */
export async function dragOnRoleCanvas(
  page: Page,
  role: WbSyncRole,
  from: CanvasDragFrac,
  to: CanvasDragFrac,
  options?: { release?: boolean }
): Promise<void> {
  const canvas = page.locator(`[data-testid="${canvasMountTestId(role)}"] canvas`).first();
  await canvas.waitFor({ state: "visible", timeout: 30_000 });
  const box = await canvas.boundingBox();
  if (!box) throw new Error(`${role} excalidraw canvas has no bounding box`);
  const x0 = box.x + box.width * from.xFrac;
  const y0 = box.y + box.height * from.yFrac;
  const x1 = box.x + box.width * to.xFrac;
  const y1 = box.y + box.height * to.yFrac;
  await page.mouse.move(x0, y0);
  await page.mouse.down();
  await page.mouse.move(x1, y1, { steps: 12 });
  if (options?.release !== false) {
    await page.mouse.up();
  }
}

/**
 * Select a shapes-menu tool and drag a box on that peer's canvas.
 * Line and arrow get Escape afterwards so a multi-point editor commits.
 */
export async function drawShapeWithTool(
  page: Page,
  role: WbSyncRole,
  tool: WbShapeToolName,
  from: CanvasDragFrac,
  to: CanvasDragFrac
): Promise<void> {
  await selectShapeTool(page, tool);
  await dragOnRoleCanvas(page, role, from, to);
  if (tool === "line" || tool === "arrow") {
    await page.keyboard.press("Escape");
  }
}

/** Left-rail tool buttons. "Pointer wand (K)" is the laser tool. */
export type WbStripToolLabel =
  | "Select (V)"
  | "Eraser (E)"
  | "Pencil (P)"
  | "Text (T)"
  | "Pointer wand (K)";

/** Press a left-rail tool button and wait until it is the active tool. */
export async function selectStripTool(page: Page, label: WbStripToolLabel): Promise<void> {
  const button = page.getByRole("button", { name: label, exact: true });
  await button.click();
  await expect(button).toHaveAttribute("aria-pressed", "true");
}

/**
 * One painted laser-trail path inside the role's canvas mount.
 * Excalidraw draws collaborator lasers as SVG `<path>` nodes under `.SVGLayer`.
 * `fillAttr` is the attribute Excalidraw set (`pointer.laserColor`);
 * `computedFill` is the color the browser actually paints.
 */
export type LaserTrailPaint = {
  fillAttr: string;
  computedFill: string;
  /** Computed CSS opacity of the path itself (not ancestors). */
  opacity: number;
  /** Alpha of the computed fill, times fill-opacity. 1 when the fill is opaque. */
  fillAlpha: number;
  /** First non-none CSS filter on the path or an ancestor, else "none". */
  ancestorFilter: string;
};

type LaserTrailStageRead = {
  before: LaserTrailPaint[];
  poisoned: LaserTrailPaint[];
  restored: LaserTrailPaint[];
};

/**
 * One page turn over the laser-trail paths. `poisonFill` null only reads.
 * A fill rewrites every path, reads, then restores the attribute before the
 * turn ends so the trail renderer cannot repaint between samples.
 * The `.SVGLayer svg path` query lives only here.
 */
async function inspectLaserTrails(
  page: Page,
  role: WbSyncRole,
  poisonFill: string | null
): Promise<LaserTrailStageRead> {
  const mountId = canvasMountTestId(role);
  return page.evaluate(
    ({ id, poison }) => {
      const mount = document.querySelector(`[data-testid="${id}"]`);
      const paths = Array.from(mount?.querySelectorAll(".SVGLayer svg path") ?? []).filter(
        (node) => (node.getAttribute("d") ?? "").trim().length > 0
      );
      const filterOf = (start: Element | null): string => {
        let node = start;
        while (node) {
          const filter = window.getComputedStyle(node).filter;
          if (filter && filter !== "none") return filter;
          node = node.parentElement;
        }
        return "none";
      };
      const fillAlphaOf = (fill: string, fillOpacity: string): number => {
        const rgba = /rgba\(\s*[\d.]+\s*,\s*[\d.]+\s*,\s*[\d.]+\s*,\s*([\d.]+)\s*\)/i.exec(fill);
        const channel = rgba ? Number(rgba[1]) : 1;
        const opacity = Number(fillOpacity);
        const extra = Number.isFinite(opacity) ? opacity : 1;
        return (Number.isFinite(channel) ? channel : 1) * extra;
      };
      const read = (): Array<{
        fillAttr: string;
        computedFill: string;
        opacity: number;
        fillAlpha: number;
        ancestorFilter: string;
      }> =>
        paths.map((node) => {
          const style = window.getComputedStyle(node);
          const opacity = Number(style.opacity);
          return {
            fillAttr: node.getAttribute("fill") ?? "",
            computedFill: style.fill ?? "",
            opacity: Number.isFinite(opacity) ? opacity : 1,
            fillAlpha: fillAlphaOf(style.fill ?? "", style.fillOpacity),
            ancestorFilter: filterOf(node),
          };
        });
      const before = read();
      if (poison == null) return { before, poisoned: before, restored: before };
      const originals = paths.map((node) => node.getAttribute("fill"));
      for (const node of paths) node.setAttribute("fill", poison);
      const poisoned = read();
      paths.forEach((node, index) => {
        const original = originals[index];
        if (original == null) node.removeAttribute("fill");
        else node.setAttribute("fill", original);
      });
      return { before, poisoned, restored: read() };
    },
    { id: mountId, poison: poisonFill }
  );
}

/** Non-empty laser-trail paths currently painted on `role`'s board. */
export async function readLaserTrailPaints(
  page: Page,
  role: WbSyncRole
): Promise<LaserTrailPaint[]> {
  const stages = await inspectLaserTrails(page, role, null);
  return stages.before;
}

/**
 * Show a trail-color oracle can fail, then put the fill attribute back.
 * Same path query as {@link readLaserTrailPaints}, one page turn.
 */
export async function poisonAndRestoreLaserTrail(
  page: Page,
  role: WbSyncRole,
  poisonFill: string
): Promise<LaserTrailStageRead> {
  return inspectLaserTrails(page, role, poisonFill);
}

/**
 * Select the laser tool, drag, and run `whileDown` before pointer-up.
 * The trail is ephemeral and decays after the button is released, so the
 * peer oracle has to run while the drag is still held.
 */
export async function dragLaserWhileHeld(
  page: Page,
  role: WbSyncRole,
  from: CanvasDragFrac,
  to: CanvasDragFrac,
  whileDown: () => Promise<void>
): Promise<void> {
  await selectStripTool(page, "Pointer wand (K)");
  await dragOnRoleCanvas(page, role, from, to, { release: false });
  try {
    await whileDown();
  } finally {
    await page.mouse.up();
  }
}

/** Top-bar undo/redo. Tutor and student chrome use different testids. */
export function undoRedoButton(page: Page, role: WbSyncRole, which: "undo" | "redo") {
  const testId =
    role === "tutor"
      ? which === "undo"
        ? "wb-undo"
        : "wb-redo"
      : which === "undo"
        ? "wb-student-undo"
        : "wb-student-redo";
  return page.getByTestId(testId);
}

/**
 * Drag a marquee across a scene box in this peer's own viewport.
 * `pad` is screen pixels from the box edge: positive expands outward
 * (selection), negative insets inward. Omit `pad` for the eraser stroke:
 * each axis insets by min(6, 8% of that side), a zero-size box is treated
 * as 1px, and the box center must sit inside the canvas.
 */
export async function dragPointerAcrossSceneBox(
  page: Page,
  role: WbSyncRole,
  scene: { x: number; y: number; width: number; height: number },
  options?: {
    pad?: number | { x: number; y: number };
    steps?: number;
  }
): Promise<void> {
  const explicitPad = options?.pad;
  const eraserDefaults = explicitPad === undefined;
  const screen = await projectSceneRectToScreen(page, role, {
    x: scene.x,
    y: scene.y,
    width: eraserDefaults && scene.width === 0 ? 1 : scene.width,
    height: eraserDefaults && scene.height === 0 ? 1 : scene.height,
  });
  let padX: number;
  let padY: number;
  if (eraserDefaults) {
    padX = -Math.min(6, Math.max(0, screen.width * 0.08));
    padY = -Math.min(6, Math.max(0, screen.height * 0.08));
  } else if (typeof explicitPad === "number") {
    padX = explicitPad;
    padY = explicitPad;
  } else {
    padX = explicitPad.x;
    padY = explicitPad.y;
  }
  if (eraserDefaults) {
    const mount = page.locator(`[data-testid="${canvasMountTestId(role)}"]`);
    const box = await mount.boundingBox();
    if (!box) throw new Error(`${role} canvas mount has no bounding box`);
    const centerX = screen.x + screen.width / 2;
    const centerY = screen.y + screen.height / 2;
    if (
      centerX < box.x ||
      centerY < box.y ||
      centerX > box.x + box.width ||
      centerY > box.y + box.height
    ) {
      throw new Error(
        `scene box center (${centerX.toFixed(1)}, ${centerY.toFixed(1)}) is outside the ${role} canvas`
      );
    }
  }
  const x0 = screen.x - padX;
  const y0 = screen.y - padY;
  const x1 = screen.x + screen.width + padX;
  const y1 = screen.y + screen.height + padY;
  await page.mouse.move(x0, y0);
  await page.mouse.down();
  await page.mouse.move(x1, y1, { steps: options?.steps ?? (eraserDefaults ? 18 : 8) });
  await page.mouse.up();
}

/**
 * Poll until `role` gains a non-deleted element that was not in `beforeIds`
 * and that `accept` returns true for. The accepted element is the oracle.
 */
export async function waitForAddedElement(
  page: Page,
  role: WbSyncRole,
  beforeIds: readonly string[],
  accept: (element: SceneElementSummary) => boolean,
  timeoutMs = 20_000
): Promise<SceneElementSummary> {
  let found: SceneElementSummary | undefined;
  await expect
    .poll(
      async () => {
        const summary = await readSceneElementSummary(page, role, { omitDeleted: true });
        const prior = new Set(beforeIds);
        found = summary.find((element) => !prior.has(element.id) && accept(element));
        return Boolean(found);
      },
      { timeout: timeoutMs }
    )
    .toBe(true);
  if (!found) throw new Error(`${role} scene did not gain an accepted element`);
  return found;
}

/** One live element by id, or undefined when the bridge does not have it. */
export async function readSceneElement(
  page: Page,
  role: WbSyncRole,
  elementId: string
): Promise<SceneElementSummary | undefined> {
  const summary = await readSceneElementSummary(page, role);
  return summary.find((element) => element.id === elementId);
}

/**
 * Poll until the peer's live element agrees with the author's.
 * `same` returns true, or a short reason that becomes the poll message.
 * The compared values are re-read from each peer — nothing is hardcoded.
 */
export async function expectPeerReflectsAuthor(
  authorPage: Page,
  author: WbSyncRole,
  peerPage: Page,
  peer: WbSyncRole,
  elementId: string,
  same: (authorEl: SceneElementSummary, peerEl: SceneElementSummary) => true | string,
  timeoutMs = 20_000
): Promise<{ author: SceneElementSummary; peer: SceneElementSummary }> {
  let authorEl: SceneElementSummary | undefined;
  let peerEl: SceneElementSummary | undefined;
  await expect
    .poll(
      async () => {
        authorEl = await readSceneElement(authorPage, author, elementId);
        peerEl = await readSceneElement(peerPage, peer, elementId);
        if (!authorEl || !peerEl) {
          return `missing author=${Boolean(authorEl)} peer=${Boolean(peerEl)}`;
        }
        const result = same(authorEl, peerEl);
        return result === true ? "match" : result;
      },
      { timeout: timeoutMs }
    )
    .toBe("match");
  if (!authorEl || !peerEl) throw new Error(`element ${elementId} missing after match`);
  return { author: authorEl, peer: peerEl };
}

/**
 * `__WBX_FORCE_LIVE_SCENE__` fires onChange and can broadcast to the peer
 * (`captureUpdate: "NEVER"` only skips undo history). It must not be used
 * for red-proofs while sync is live, so there is no `forceLiveScene` helper.
 * The e2e leak spec calls the seam inline as a bug repro.
 */

/**
 * Select tool, then marquee the element's box.
 * A hollow rectangle's center is not a hit target (only the stroke is),
 * so a center click does not select it. The marquee starts 14px outside the
 * box (outward pad) so it encloses the stroke's hit slop.
 */
export async function selectSceneElement(
  page: Page,
  role: WbSyncRole,
  element: Pick<SceneElementSummary, "id" | "x" | "y" | "width" | "height">
): Promise<void> {
  await selectStripTool(page, "Select (V)");
  await dragPointerAcrossSceneBox(
    page,
    role,
    { x: element.x, y: element.y, width: element.width, height: element.height },
    { pad: 14, steps: 8 }
  );
  await page.waitForFunction(
    ({ r, id }) => {
      const bridge = (
        window as Window & {
          __TN_WB_E2E__?: Record<
            string,
            { getAppState?: () => { selectedElementIds?: Record<string, boolean> } }
          >;
        }
      ).__TN_WB_E2E__?.[r];
      const selected = bridge?.getAppState?.().selectedElementIds as
        | Record<string, boolean>
        | undefined;
      return selected?.[id] === true;
    },
    { r: role, id: element.id },
    { timeout: 10_000 }
  );
}

/**
 * Scene point of an Excalidraw 0.18.1 mouse transform handle for an
 * unrotated box. SE center is 4/zoom outside the bottom-right corner.
 * Rotation center is the top midpoint, 20/zoom above the top edge.
 * (handle size 8, spacing 2, rectangle margin 2, rotation gap 16.)
 */
function transformHandleScenePoint(
  element: { x: number; y: number; width: number; height: number },
  zoom: number,
  handle: "se" | "rotation"
): { x: number; y: number } {
  const z = zoom > 0 ? zoom : 1;
  if (handle === "se") {
    const outside = 4 / z;
    return {
      x: element.x + element.width + outside,
      y: element.y + element.height + outside,
    };
  }
  return {
    x: element.x + element.width / 2,
    y: element.y - 20 / z,
  };
}

/**
 * Drag a selected element's resize or rotation handle.
 * The element must already be selected ({@link selectSceneElement}) so
 * Excalidraw hit-tests the handle. The drag is a real pointer gesture:
 * Excalidraw onChange broadcasts it. This does not call the force seam.
 */
export async function dragSceneTransformHandle(
  page: Page,
  role: WbSyncRole,
  element: Pick<SceneElementSummary, "x" | "y" | "width" | "height">,
  handle: "se" | "rotation",
  screenDelta: { x: number; y: number }
): Promise<void> {
  const zoom = (await readViewportSnapshot(page, role)).zoom;
  const scenePoint = transformHandleScenePoint(element, zoom, handle);
  const screen = await projectSceneRectToScreen(page, role, {
    x: scenePoint.x,
    y: scenePoint.y,
    width: 0,
    height: 0,
  });
  const mount = page.locator(`[data-testid="${canvasMountTestId(role)}"]`);
  const box = await mount.boundingBox();
  if (!box) throw new Error(`${role} canvas mount has no bounding box`);
  if (
    screen.x < box.x ||
    screen.y < box.y ||
    screen.x > box.x + box.width ||
    screen.y > box.y + box.height
  ) {
    throw new Error(
      `${handle} handle (${screen.x.toFixed(1)}, ${screen.y.toFixed(1)}) is outside the ${role} canvas`
    );
  }
  await page.mouse.move(screen.x, screen.y);
  await page.mouse.down();
  await page.mouse.move(screen.x + screenDelta.x, screen.y + screenDelta.y, { steps: 14 });
  await page.mouse.up();
}

/**
 * Restyle the selected element through Excalidraw's own properties island
 * (`strokeWidth-extraBold`, then a stroke-color swatch).
 *
 * Zen mode translates `.selected-shape-actions` off-screen, so the click is
 * dispatched on the control itself. That control runs `changeProperty`, which
 * updates the live element and fires onChange → the app broadcast. It is not
 * `__WBX_FORCE_LIVE_SCENE__`. The compact Mynk stroke panel only writes
 * `currentItemStroke*` and does not restyle a selection, so it is not used here.
 */
export async function restyleSelectedElement(
  page: Page,
  role: WbSyncRole,
  element: SceneElementSummary
): Promise<void> {
  await selectSceneElement(page, role, element);
  const width = page.getByTestId("strokeWidth-extraBold");
  await expect(width).toBeAttached({ timeout: 10_000 });
  await width.evaluate((el) => (el as HTMLElement).click());
  const trigger = page.locator(".selected-shape-actions button.color-picker__button").first();
  if ((await trigger.count()) === 0) return;
  await trigger.evaluate((el) => (el as HTMLElement).click());
  const swatch = page.locator(".color-picker-content button").nth(4);
  try {
    await swatch.waitFor({ state: "attached", timeout: 3_000 });
  } catch {
    return;
  }
  await swatch.evaluate((el) => (el as HTMLElement).click());
}

/** Product z-order control. Dispatches Excalidraw's bring/send shortcut. */
export async function clickZOrderAction(
  page: Page,
  action: "Bring to front" | "Send to back"
): Promise<void> {
  const popover = page.getByTestId("wb-more-popover");
  if (!(await popover.isVisible())) {
    await page.getByRole("button", { name: /More.*z-order/ }).click();
    await expect(popover).toBeVisible({ timeout: 5_000 });
  }
  // Accessible name includes the shortcut kbd ("Bring to front Ctrl+Shift+]").
  await popover.getByRole("button", { name: new RegExp(`^${action}\\b`) }).click();
}

/**
 * Rendered board tabs. Labels are the user-visible page list (`Board N`).
 * One DOM read so a tab that disappears mid-sync cannot stall the locator.
 */
export async function readBoardStrip(
  page: Page,
  side: WbSyncRole
): Promise<{ labels: string[]; selectedLabel: string | null }> {
  const testId = side === "tutor" ? "wb-tutor-page-strip" : "wb-student-page-strip";
  return page.getByTestId(testId).evaluate((strip) => {
    const tabs = [...strip.querySelectorAll<HTMLElement>('[role="tab"]')];
    const labels = tabs.map((tab) => tab.getAttribute("aria-label") ?? "");
    const selected = tabs.find((tab) => tab.getAttribute("aria-selected") === "true");
    return {
      labels,
      selectedLabel: selected ? (selected.getAttribute("aria-label") ?? "") : null,
    };
  });
}

/** Tutor "Add board" control. Student strip has no add button. */
export async function addTutorBoard(page: Page): Promise<void> {
  await page
    .getByTestId("wb-tutor-page-strip")
    .getByRole("button", { name: "Add board", exact: true })
    .click();
}

/**
 * Confirm-delete the tutor tab at `index` (0-based).
 * The student strip is read-only and has no delete control.
 */
export async function deleteTutorBoardAt(page: Page, index: number): Promise<void> {
  const strip = page.getByTestId("wb-tutor-page-strip");
  await strip.locator(".mynk-wb-board-tab-wrap").nth(index).hover();
  await page.getByTestId(`wb-board-delete-${index}`).click();
  const confirm = page.getByTestId(`wb-board-delete-confirm-${index}`);
  await expect(confirm).toBeVisible({ timeout: 5_000 });
  await confirm.click();
}

/** Block mid-session registerWhiteboardSessionAudioSegmentAction (WS-N4 orphan oracle). */
export function installMidSessionRegisterBlock(
  context: BrowserContext,
  opts: { block: boolean },
) {
  return context.route("**/admin/students/**", async (route, request) => {
    if (request.method() !== "POST" || !request.headers()["next-action"]) {
      await route.continue();
      return;
    }
    const body = request.postData() ?? "";
    const looksLikeMidSessionRegister =
      body.includes("blobUrl") &&
      body.includes("mimeType") &&
      body.includes("sizeBytes") &&
      !body.includes("extraSegments");
    if (opts.block && looksLikeMidSessionRegister) {
      await route.fulfill({
        status: 200,
        contentType: "text/x-component",
        body: `0:{"ok":false,"error":"e2e blocked mid-session register (WS-N4)"}\n`,
      });
      return;
    }
    await route.continue();
  });
}
