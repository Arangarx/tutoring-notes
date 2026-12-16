import fs from "node:fs";

import { expect, test, type BrowserContext, type Locator, type Page, type TestInfo } from "@playwright/test";

import {
  attachConsoleTranscript,
  formatConsoleTranscript,
  meshLinesFromTranscript,
  meshTail,
  peerConnectionSummary,
  type ConsoleTranscriptLine,
} from "../helpers/av-mesh-diagnostics";
import {
  inboundAudioGrew,
  installPeerConnectionCapture,
  readLiveInboundAudioSignal,
  readPcStates,
  readTransceiverDump,
  selectedLocalCandidateTypes,
} from "../helpers/peer-connection-stats";
import { TAG } from "../test-tags";
import speech from "../fixtures/preview-speech.json";
import {
  generateTotpCode,
  loginTutorWithPassword,
  submitTotpOnVerifyPage,
} from "../integration/identity/tutor-2fa-login.helpers";
import {
  expandStudentSessionDisclosure,
  OPEN_SESSIONS_DISCLOSURE_TESTID,
  rosterListItem,
} from "../integration/student-session-disclosure.helpers";
import {
  canvasMountTestId,
  dragOnRoleCanvas,
  loginLearnerInContext,
  readEncryptionKeyFromHash,
  selectStripTool,
  startSessionAsTutor,
  waitForTutorStudentConnected,
} from "../integration/whiteboard-live-sync.helpers";
import {
  assertGuardedContextsHadNoProductionContact,
  assertNoProductionContact,
  assertNotProduction,
  createPreviewContext,
  readPreviewManifest,
  requirePreviewEnv,
  TUTOR_STORAGE_STATE,
} from "./preview-browser";
import { assertPreviewSpeechFixture } from "./speech-fixture";

/** Per cleanup click, expect, or navigation. The whole `finally` is capped separately. */
const CLEANUP_ACTION_MS = 12_000;
const CLEANUP_BUDGET_MS = 60_000;

/**
 * One real lesson on the Vercel preview: TURN relay, a synced stroke,
 * scripted speech, OpenAI notes, then the same delete control the local
 * specs use (`wb-delete-session` / `wb-delete-confirm-yes`).
 *
 * The scene bridge is off on this deployment (no NEXT_PUBLIC_WB_E2E_SCENE_HOOK),
 * so the stroke is drawn with the shared pencil helpers and checked as ink
 * on the peer's static canvas.
 */
test.describe("real preview lesson", { tag: [TAG.PREVIEW] }, () => {
  test.afterEach(() => {
    assertGuardedContextsHadNoProductionContact();
  });

  test("tutor and learner complete a relay lesson with notes", async ({ browser }, testInfo) => {
    // Join, 60s of speech, and up to 300s of notes. Vercel crons do not run
    // on Preview; End kicks transcription and notes with after().
    // CLEANUP_BUDGET_MS is the finally's own cap, added so that cap fits
    // inside the test timeout. It is not spare time on top of the lesson.
    test.setTimeout(15 * 60 * 1000 + CLEANUP_BUDGET_MS);
    assertPreviewSpeechFixture();
    const env = requirePreviewEnv();
    const manifest = readPreviewManifest();

    let tutorContext: BrowserContext | undefined;
    let learnerContext: BrowserContext | undefined;
    let tutorPage: Page | undefined;
    let learnerPage: Page | undefined;
    let sessionId: string | undefined;
    let deleted = false;
    let endClicked = false;
    let consoleLines: ConsoleTranscriptLine[] = [];

    try {
      tutorContext = await createPreviewContext(browser, TUTOR_STORAGE_STATE);
      learnerContext = await createPreviewContext(browser);
      await installPeerConnectionCapture(tutorContext, { relayOnly: true });
      await installPeerConnectionCapture(learnerContext, { relayOnly: true });
      tutorPage = await tutorContext.newPage();
      // From the first page, before any navigation, so [wjg]/[wtr]/[wbsid]/[avx] are kept.
      // One collector per page. The mesh tail is derived from this transcript.
      consoleLines = attachConsoleTranscript([{ page: tutorPage, label: "tutor" }]);
      learnerPage = await learnerContext.newPage();
      attachConsoleTranscript([{ page: learnerPage, label: "learner" }], consoleLines);

      await openTutorStudents(tutorPage, env, manifest.totpSecret);
      await tutorPage.goto(`/admin/students/${manifest.studentId}`);
      assertNotProduction(tutorPage);
      // A previous failed lesson leaves a PENDING room. The Session card then
      // shows Resume and hides Start / Open room. Delete those rows first.
      await deleteOpenSessionsBlockingTheSessionCard(tutorPage, manifest.studentId);
      // The Session card holds one control: Start session, or the single
      // in-window appointment's Open room. Upcoming rows live outside the
      // card, and the reason line reuses the open-scheduled-room- prefix.
      const sessionCard = tutorPage.getByTestId("student-session-card");
      await expect(sessionCard).toBeVisible({ timeout: 30_000 });
      const startRoom = sessionCard.getByTestId("start-whiteboard-session-btn");
      const openScheduled = sessionCard.locator(
        "[data-testid^='open-scheduled-room-']:not([data-testid^='open-scheduled-room-reason-'])"
      );
      const startCount = await startRoom.count();
      const openCount = await openScheduled.count();
      const resumeCount = await sessionCard.getByTestId("roster-resume-session").count();
      if (startCount + openCount !== 1) {
        throw new Error(
          `student-session-card has ${startCount} Start session control(s), ${openCount} Open room control(s), and ${resumeCount} Resume control(s). Refusing to guess which appointment opens this lesson.`
        );
      }
      const openRoom = startRoom.or(openScheduled);
      await expect(openRoom).toBeEnabled({ timeout: 30_000 });
      await openRoom.click();
      await tutorPage.waitForURL(/\/whiteboard\/[^/]+\/workspace/, { timeout: 60_000 });
      await expect(tutorPage.getByTestId("wb-waiting-overlay")).toBeVisible({
        timeout: 60_000,
      });

      sessionId = new URL(tutorPage.url()).pathname.match(/\/whiteboard\/([^/]+)\/workspace/)?.[1];
      if (!sessionId) {
        throw new Error("Tutor workspace URL is missing the session id.");
      }
      // Tutor hash is written after first paint (server seeder layout effect,
      // or a browser mint when liveKey is null). Poll until #k= is long enough.
      await readEncryptionKeyFromHash(tutorPage);

      await loginLearnerInContext(learnerContext, manifest.learnerHandle, env.learnerPin);
      // Customer path: no fragment. createWhiteboardSession mints liveKeyEnc
      // whenever TOTP_ENCRYPTION_KEY is set, and this preview already enrolls
      // an authenticator with that same root key. ServerLiveKeySeeder writes
      // #k= before the student key-read effect. A legacy null key fails the
      // learner poll below instead of being papered over with the tutor hash.
      await learnerPage.goto(`/join/${sessionId}`);
      assertNotProduction(learnerPage);
      await readEncryptionKeyFromHash(learnerPage);
      await expect(learnerPage.getByTestId(canvasMountTestId("student"))).toBeVisible({
        timeout: 90_000,
      });

      try {
        await waitForTutorStudentConnected(tutorPage);
      } catch (err) {
        const tutorState = await describeJoinSurface(tutorPage, "tutor");
        const learnerState = await describeJoinSurface(learnerPage, "learner");
        const reason = err instanceof Error ? err.message.split("\n")[0] : "student did not connect";
        throw new Error(`Tutor never saw the learner in the room. ${tutorState}. ${learnerState}. ${reason}`);
      }
      const remoteTile = '[data-testid="av-tiles-panel"] [data-is-local="false"]';
      await expect(tutorPage.locator(remoteTile)).toBeVisible({ timeout: 60_000 });
      await expect(learnerPage.locator(remoteTile)).toBeVisible({ timeout: 60_000 });

      await startSessionAsTutor(tutorPage);
      await unmuteIfOff(tutorPage);
      await unmuteIfOff(learnerPage);
      await expectRelayAudio(tutorPage, learnerPage);

      const before = await readStaticCanvas(learnerPage, "student");
      expect(before.ink, "student static canvas is readable before the stroke").toBeGreaterThanOrEqual(0);
      await drawThickStroke(tutorPage);
      await expect
        .poll(
          async () => {
            const learner = learnerPage;
            if (!learner) return 0;
            const after = await readStaticCanvas(learner, "student");
            if (after.ink < 0 || after.hash === before.hash) return 0;
            return after.ink - before.ink;
          },
          {
            timeout: 30_000,
            message: "student static canvas did not gain ink from the tutor stroke",
          }
        )
        .toBeGreaterThan(500);

      await tutorPage.waitForTimeout(60_000);
      await tutorPage.getByTestId("wb-end-session").click();
      endClicked = true;
      await tutorPage.getByTestId("wb-end-session-confirm-yes").click();

      const note = await readFinishedNote(tutorPage);
      const folded = note.toLowerCase();
      for (const keyword of speech.keywords) {
        expect(folded).toContain(keyword.toLowerCase());
      }
      expect(folded).toContain(speech.canary.toLowerCase());

      await deleteLessonThroughUi(tutorPage, manifest.studentId, sessionId);
      deleted = true;
      await expect(tutorPage.getByTestId("wb-session-review-mode")).toHaveCount(0);
    } catch (err) {
      if (tutorPage || learnerPage) {
        await attachPreviewFailure(testInfo, tutorPage, learnerPage, consoleLines).catch(
          () => undefined
        );
      }
      throw err;
    } finally {
      if (sessionId && !deleted) {
        const confirmed = tutorPage
          ? await cleanupPreviewLesson(tutorPage, sessionId, manifest.studentId, endClicked).catch(() => false)
          : false;
        if (!confirmed) {
          console.log(`[preview] leftover wbsid=${sessionId}`);
        }
      }
      const contactErrors: string[] = [];
      for (const context of [tutorContext, learnerContext]) {
        if (!context) continue;
        try {
          assertNoProductionContact(context);
        } catch (err) {
          contactErrors.push(err instanceof Error ? err.message : String(err));
        }
      }
      await tutorContext?.close();
      await learnerContext?.close();
      if (contactErrors.length > 0) {
        throw new Error(contactErrors.join("\n\n"));
      }
    }
  });
});

/** Path and banner test ids only. The URL hash is the encryption key and is not logged. */
async function describeJoinSurface(page: Page, label: string): Promise<string> {
  if (page.isClosed()) return `${label} path=closed visible=none`;
  let path = "unparsed";
  try {
    path = new URL(page.url()).pathname;
  } catch {
    path = "unparsed";
  }
  const ids = [
    "wb-waiting-overlay",
    "wb-sync-pill",
    "wb-student-sync-pill",
    "student-whiteboard-canvas-mount",
    "student-excalidraw-loading-guard",
    "student-board-sync-wait-banner",
    "wb-student-join-unavailable-close",
    "wb-student-key-missing-close",
  ];
  const visible: string[] = [];
  for (const id of ids) {
    const locator = page.getByTestId(id);
    if (!(await locator.isVisible().catch(() => false))) continue;
    if (id === "wb-sync-pill" || id === "wb-student-sync-pill") {
      const text = (await locator.innerText().catch(() => "")).replace(/\s+/g, " ").trim();
      visible.push(`${id}="${text}"`);
    } else {
      visible.push(id);
    }
  }
  return `${label} path=${path} visible=${visible.join(", ") || "none"}`;
}

/**
 * Resume on the Session card means an open room is already in the way.
 * Cancel those rows with the same roster control the cleanup uses, then
 * reload so the card shows Start session or one Open room.
 */
async function deleteOpenSessionsBlockingTheSessionCard(
  page: Page,
  studentId: string,
): Promise<void> {
  const cardResume = page.getByTestId("student-session-card").getByTestId("roster-resume-session");
  if ((await cardResume.count()) === 0) return;
  const disclosure = page.getByTestId(OPEN_SESSIONS_DISCLOSURE_TESTID);
  await expect(disclosure).toBeVisible({ timeout: 15_000 });
  await expandStudentSessionDisclosure(page, OPEN_SESSIONS_DISCLOSURE_TESTID);
  const list = disclosure.locator("xpath=ancestor::*[@data-slot='accordion-item'][1]");
  const links = list.locator('a[data-testid="roster-resume-session"]');
  await expect(links.first()).toBeVisible({ timeout: 15_000 });
  const hrefs = await links.evaluateAll((els) => els.map((el) => el.getAttribute("href") ?? ""));
  const ids = [
    ...new Set(
      hrefs
        .map((href) => href.match(/\/whiteboard\/([^/]+)\/workspace/)?.[1])
        .filter((id): id is string => Boolean(id)),
    ),
  ];
  if (ids.length === 0) {
    throw new Error(
      "Session card shows Resume but the open-sessions list has no session to delete.",
    );
  }
  for (const id of ids) {
    const deleted = await tryOpenSessionsDelete(
      page,
      id,
      studentId,
      Date.now() + CLEANUP_BUDGET_MS,
    );
    if (!deleted) {
      throw new Error(
        `Could not delete open session ${id} that was blocking Start session or Open room.`,
      );
    }
  }
  await page.goto(`/admin/students/${studentId}`);
  assertNotProduction(page);
}

async function openTutorStudents(
  page: Page,
  env: { tutorEmail: string; tutorPassword: string },
  totpSecret: string
): Promise<void> {
  await page.goto("/admin/students");
  assertNotProduction(page);
  const path = () => new URL(page.url()).pathname;
  if (path().startsWith("/login")) {
    assertNotProduction(page);
    await loginTutorWithPassword(page, {
      email: env.tutorEmail,
      password: env.tutorPassword,
    });
  }
  if (path().startsWith("/admin/settings/2fa/verify")) {
    await submitTotpOnVerifyPage(page, generateTotpCode(totpSecret));
    await page.waitForURL((url) => !url.pathname.includes("/2fa/verify"), { timeout: 30_000 });
  }
  if (path().startsWith("/admin/pending-approval") || path().startsWith("/verify-tutor-email")) {
    throw new Error("Tutor session is not ready. Re-run npm run test:preview:bootstrap.");
  }
  await expect(page).toHaveURL(/\/admin\/students/, { timeout: 30_000 });
}

/** The live top-bar mic. The waiting-room control is a second node with the same test id. */
async function unmuteIfOff(page: Page): Promise<void> {
  const toggle = page.locator("header.mynk-wb-topbar").getByTestId("wb-topbar-mic-toggle");
  await expect(toggle).toHaveCount(1);
  await expect(toggle).toBeVisible();
  if (await toggle.evaluate((el) => el.classList.contains("mynk-wb-tb-btn--mic-off"))) {
    await toggle.click();
  }
  await expect(toggle).toHaveClass(/mynk-wb-tb-btn--mic-on/);
  await expect(toggle).not.toHaveClass(/mynk-wb-tb-btn--mic-off/);
}

async function expectRelayAudio(tutorPage: Page, learnerPage: Page): Promise<void> {
  await Promise.all(
    [tutorPage, learnerPage].map((page) =>
      expect
        .poll(async () => (await selectedLocalCandidateTypes(page)).join(","), { timeout: 45_000 })
        .toContain("relay")
    )
  );
  for (const page of [tutorPage, learnerPage]) {
    const types = await selectedLocalCandidateTypes(page);
    if (types.length === 0 || types.some((candidateType) => candidateType !== "relay")) {
      throw new Error(`Selected candidate pair was not relay (${types.join(",") || "none"}).`);
    }
  }
  const [tutorBase, learnerBase] = await Promise.all([
    readLiveInboundAudioSignal(tutorPage),
    readLiveInboundAudioSignal(learnerPage),
  ]);
  await expect
    .poll(
      async () => {
        const [tutorNext, learnerNext] = await Promise.all([
          readLiveInboundAudioSignal(tutorPage),
          readLiveInboundAudioSignal(learnerPage),
        ]);
        return inboundAudioGrew(tutorBase, tutorNext) && inboundAudioGrew(learnerBase, learnerNext);
      },
      { timeout: 20_000 }
    )
    .toBe(true);
}

type PillSnapshot = {
  present: boolean;
  visible?: boolean;
  text?: string;
  className?: string | null;
};

/**
 * Sync connection and roster as the running page already exposes them.
 * The tutor pill follows `deriveSyncPillState` (hidden means the socket is
 * up and the roster is still empty). The learner pill follows
 * `studentConnected` (`Joining…` until `isConnected()`). Collaborator ids
 * come from `__TN_WB_E2E__[role].collaboratorPeerIds` when the scene hook
 * is on; preview deployments leave that hook off.
 */
async function readExposedSyncState(page: Page): Promise<{
  capturedAt: string;
  closed: boolean;
  tutorSyncPill: PillSnapshot;
  studentSyncPill: PillSnapshot;
  waitingOverlayVisible: boolean;
  e2eBridge: {
    installed: boolean;
    tutorCollaboratorPeerIds: string[] | null;
    studentCollaboratorPeerIds: string[] | null;
  };
}> {
  const capturedAt = new Date().toISOString();
  const empty = {
    capturedAt,
    closed: true,
    tutorSyncPill: { present: false },
    studentSyncPill: { present: false },
    waitingOverlayVisible: false,
    e2eBridge: {
      installed: false,
      tutorCollaboratorPeerIds: null,
      studentCollaboratorPeerIds: null,
    },
  };
  if (page.isClosed()) return empty;
  const pill = async (testId: string): Promise<PillSnapshot> => {
    const locator = page.getByTestId(testId);
    if ((await locator.count().catch(() => 0)) === 0) return { present: false };
    const first = locator.first();
    const text = (await first.innerText().catch(() => "")).replace(/\s+/g, " ").trim();
    const className = await first.getAttribute("class").catch(() => null);
    const visible = await first.isVisible().catch(() => false);
    return { present: true, visible, text, className };
  };
  const [tutorSyncPill, studentSyncPill, waitingOverlayVisible, e2eBridge] = await Promise.all([
    pill("wb-sync-pill"),
    pill("wb-student-sync-pill"),
    page.getByTestId("wb-waiting-overlay").isVisible().catch(() => false),
    page
      .evaluate(() => {
        const bridge = (
          window as Window & {
            __TN_WB_E2E__?: Record<string, { collaboratorPeerIds?: () => string[] }>;
          }
        ).__TN_WB_E2E__;
        if (!bridge) {
          return {
            installed: false,
            tutorCollaboratorPeerIds: null,
            studentCollaboratorPeerIds: null,
          };
        }
        const ids = (role: string): string[] | null => {
          const fn = bridge[role]?.collaboratorPeerIds;
          return typeof fn === "function" ? fn() : null;
        };
        return {
          installed: true,
          tutorCollaboratorPeerIds: ids("tutor"),
          studentCollaboratorPeerIds: ids("student"),
        };
      })
      .catch(() => empty.e2eBridge),
  ]);
  return {
    capturedAt,
    closed: false,
    tutorSyncPill,
    studentSyncPill,
    waitingOverlayVisible,
    e2eBridge,
  };
}

/** Sync-client / join-gate lines the app already prints. Not an assertion. */
function syncConsoleSlice(lines: readonly ConsoleTranscriptLine[], page: string) {
  const mine = lines.filter(
    (line) =>
      line.page === page &&
      /\[sync-client\]|\[wbsync\]|\[wjg\]|\[wtr\]|\[avx\]|wbsid=/.test(line.text)
  );
  const pick = (re: RegExp) =>
    mine.filter((line) => re.test(line.text)).map((line) => ({
      at: line.at,
      type: line.type,
      text: line.text,
    }));
  return {
    capturedAt: new Date().toISOString(),
    matched: mine.length,
    connected: pick(/connected sid=/),
    disconnected: pick(/disconnected reason=/),
    connectErrors: pick(/connect_error/),
    firstInRoom: pick(/first-in-room/),
    newUser: pick(/new-user/),
    presence: pick(/kind=presence/),
    wjg: pick(/\[wjg\]/),
    wtr: pick(/\[wtr\]/),
    avx: pick(/\[avx\]/),
  };
}

/**
 * Failure evidence for whichever pages exist. Files are written under the
 * test output dir and attached by path so a list reporter that drops
 * in-memory attachment bodies still leaves them.
 */
async function attachPreviewFailure(
  testInfo: TestInfo,
  tutorPage: Page | undefined,
  learnerPage: Page | undefined,
  consoleLines: readonly ConsoleTranscriptLine[]
): Promise<void> {
  const safe = async (read: () => Promise<unknown>): Promise<unknown> => {
    try {
      return await read();
    } catch (err) {
      return err instanceof Error ? err.message : String(err);
    }
  };
  const readPage = (page: Page | undefined, read: (open: Page) => Promise<unknown>) =>
    page ? safe(() => read(page)) : Promise.resolve("absent");
  const capturedAt = new Date().toISOString();
  const tutorSync = await readPage(tutorPage, (page) => readExposedSyncState(page));
  const learnerSync = await readPage(learnerPage, (page) => readExposedSyncState(page));
  const screenshots: { label: string; file: string; capturedAt: string }[] = [];
  const pageEntries = [
    ["tutor", tutorPage],
    ["learner", learnerPage],
  ] as const;
  for (const [label, page] of pageEntries) {
    if (!page || page.isClosed()) continue;
    const shotPath = testInfo.outputPath(`${label}.png`);
    const shotAt = new Date().toISOString();
    const wrote = await page.screenshot({ path: shotPath }).then(() => true).catch(() => false);
    if (!wrote) continue;
    screenshots.push({ label, file: `${label}.png`, capturedAt: shotAt });
  }
  const syncConnection = {
    tutor: tutorSync,
    learner: learnerSync,
    tutorConsole: tutorPage ? syncConsoleSlice(consoleLines, "tutor") : "absent",
    learnerConsole: learnerPage ? syncConsoleSlice(consoleLines, "learner") : "absent",
  };
  const body = {
    capturedAt,
    tutorJoin: tutorPage ? await safe(() => describeJoinSurface(tutorPage, "tutor")) : "absent",
    learnerJoin: learnerPage
      ? await safe(() => describeJoinSurface(learnerPage, "learner"))
      : "absent",
    syncConnection,
    screenshots,
    tutorPcs: await readPage(tutorPage, (page) => readPcStates(page)),
    learnerPcs: await readPage(learnerPage, (page) => readPcStates(page)),
    tutorAudio: await readPage(tutorPage, (page) => readLiveInboundAudioSignal(page)),
    learnerAudio: await readPage(learnerPage, (page) => readLiveInboundAudioSignal(page)),
    tutorCandidates: await readPage(tutorPage, (page) => selectedLocalCandidateTypes(page)),
    learnerCandidates: await readPage(learnerPage, (page) => selectedLocalCandidateTypes(page)),
    tutorTransceivers: await readPage(tutorPage, (page) => readTransceiverDump(page)),
    learnerTransceivers: await readPage(learnerPage, (page) => readTransceiverDump(page)),
    tutorSummary: await readPage(tutorPage, (page) => peerConnectionSummary(page)),
    learnerSummary: await readPage(learnerPage, (page) => peerConnectionSummary(page)),
    meshTail: meshTail(meshLinesFromTranscript(consoleLines)),
  };
  const jsonPath = testInfo.outputPath("preview-failure.json");
  fs.writeFileSync(jsonPath, JSON.stringify(body, null, 2));
  const attachments: { name: string; path: string; contentType: string }[] = [
    { name: "preview-failure.json", path: jsonPath, contentType: "application/json" },
  ];
  for (const [label, page] of pageEntries) {
    if (!page && !consoleLines.some((line) => line.page === label)) continue;
    const logPath = testInfo.outputPath(`${label}-console.log`);
    fs.writeFileSync(logPath, formatConsoleTranscript(consoleLines, label, capturedAt));
    attachments.push({ name: `${label}-console.log`, path: logPath, contentType: "text/plain" });
  }
  for (const shot of screenshots) {
    attachments.push({
      name: `${shot.label}.png`,
      path: testInfo.outputPath(shot.file),
      contentType: "image/png",
    });
  }
  for (const attachment of attachments) {
    await testInfo.attach(attachment.name, {
      path: attachment.path,
      contentType: attachment.contentType,
    });
  }
}

async function drawThickStroke(page: Page): Promise<void> {
  await selectStripTool(page, "Pencil (P)");
  const trigger = page.getByTestId("wb-props-compact-trigger");
  await trigger.click();
  const panel = page.getByTestId("wb-props-panel");
  const thick = panel.getByRole("button", { name: "Thick", exact: true });
  await expect(thick).toBeVisible();
  await thick.click();
  await expect(thick).toHaveAttribute("aria-pressed", "true");
  await trigger.click();
  await dragOnRoleCanvas(
    page,
    "tutor",
    { xFrac: 0.06, yFrac: 0.15 },
    { xFrac: 0.94, yFrac: 0.85 }
  );
}

type StaticCanvasSample = { ink: number; hash: string };

/** Full-resolution ink on Excalidraw's static canvas. The interactive layer is in-progress only. */
async function readStaticCanvas(
  page: Page,
  role: "tutor" | "student"
): Promise<StaticCanvasSample> {
  const testId = canvasMountTestId(role);
  return page.evaluate((id) => {
    const root = document.querySelector(`[data-testid="${id}"]`);
    const canvas = root?.querySelector(
      "canvas.excalidraw__canvas.static"
    ) as HTMLCanvasElement | null;
    if (!canvas) return { ink: -1, hash: "" };
    const ctx = canvas.getContext("2d");
    if (!ctx || canvas.width < 2 || canvas.height < 2) return { ink: -1, hash: "" };
    const { data, width, height } = ctx.getImageData(0, 0, canvas.width, canvas.height);
    const corners = [
      0,
      (width - 1) * 4,
      (height - 1) * width * 4,
      ((height - 1) * width + (width - 1)) * 4,
    ];
    let bg = corners[0] ?? 0;
    for (const corner of corners) {
      if ((data[corner + 3] ?? 0) < (data[bg + 3] ?? 0)) bg = corner;
    }
    const bgR = data.at(bg) ?? 0;
    const bgG = data[bg + 1] ?? 0;
    const bgB = data[bg + 2] ?? 0;
    const bgA = data[bg + 3] ?? 0;
    let ink = 0;
    let hash = 2166136261;
    for (let i = 0; i < data.length; i += 4) {
      const r = data.at(i) ?? 0;
      const g = data[i + 1] ?? 0;
      const b = data[i + 2] ?? 0;
      const a = data[i + 3] ?? 0;
      hash ^= r;
      hash = Math.imul(hash, 16777619);
      hash ^= g;
      hash = Math.imul(hash, 16777619);
      hash ^= b;
      hash = Math.imul(hash, 16777619);
      hash ^= a;
      hash = Math.imul(hash, 16777619);
      const distance =
        Math.abs(r - bgR) + Math.abs(g - bgG) + Math.abs(b - bgB) + Math.abs(a - bgA);
      if (distance > 24) ink += 1;
    }
    return { ink, hash: `${width}x${height}:${hash >>> 0}` };
  }, testId);
}

async function readFinishedNote(page: Page): Promise<string> {
  const notes = page.getByTestId("tutor-notes-section");
  let note = "";
  await expect
    .poll(
      async () => {
        const failure = notes.getByRole("alert").filter({
          hasText: /note generation failed|taking longer than expected/i,
        });
        if ((await failure.count()) > 0) {
          const text = (await failure.first().innerText()).replace(/\s+/g, " ").trim();
          throw new Error(`Notes failed before they were ready: ${text}`);
        }
        if ((await page.getByTestId("tutor-notes-no-speech").count()) > 0) {
          throw new Error("Notes finished with no speech. The capture did not reach the recorder.");
        }
        if ((await page.getByTestId("tutor-notes-no-lesson").count()) > 0) {
          throw new Error("Notes finished, and the draft said there was no lesson in the transcript.");
        }
        const parts = await Promise.all(
          ["#wb-note-topics", "#wb-note-assessment", "#wb-note-nextsteps", "#wb-note-links"].map(
            (sel) => page.locator(sel).inputValue({ timeout: 1_000 }).catch(() => "")
          )
        );
        note = parts.join("\n");
        const folded = note.toLowerCase();
        const keywordsPresent = speech.keywords.every((keyword) =>
          folded.includes(keyword.toLowerCase())
        );
        const canaryPresent = folded.includes(speech.canary.toLowerCase());
        const done =
          (await page.getByTestId("wb-delete-session").count()) === 1 &&
          (await page.getByTestId("wb-delete-session").isVisible());
        return keywordsPresent && canaryPresent && done;
      },
      { timeout: 300_000, intervals: [2_000, 5_000, 5_000] }
    )
    .toBe(true);
  return note;
}

function cleanupTimeout(deadline: number): number | null {
  const left = deadline - Date.now();
  if (left < 1_000) return null;
  return Math.min(CLEANUP_ACTION_MS, left);
}

type CleanupBudget =
  | { kind: "deadline"; deadline: number }
  | { kind: "fixed"; action: number; navigation: number };

/** Remaining time for one cleanup step. Fixed budgets do not expire early. */
function budgetMs(budget: CleanupBudget, which: "action" | "navigation"): number | null {
  if (budget.kind === "fixed") return which === "navigation" ? budget.navigation : budget.action;
  return cleanupTimeout(budget.deadline);
}

function isStudentDetail(url: URL, studentId: string): boolean {
  return url.pathname.replace(/\/$/, "") === `/admin/students/${studentId}`;
}

function onThisWorkspace(page: Page, sessionId: string): boolean {
  try {
    return new URL(page.url()).pathname.includes(`/whiteboard/${sessionId}`);
  } catch {
    return false;
  }
}

async function isShown(locator: Locator): Promise<boolean> {
  return locator.isVisible().catch(() => false);
}

/**
 * The student page has settled, this session is not in the open list, and
 * its workspace URL no longer resolves (same 404 the local delete spec asserts).
 */
async function expectSessionAbsentFromOpenSessions(
  page: Page,
  studentId: string,
  sessionId: string,
  timeout: number,
): Promise<void> {
  await expect(page.getByTestId("student-detail-column")).toBeVisible({ timeout });
  const disclosure = page.getByTestId(OPEN_SESSIONS_DISCLOSURE_TESTID);
  if ((await disclosure.count()) > 0) {
    await expandStudentSessionDisclosure(page, OPEN_SESSIONS_DISCLOSURE_TESTID);
    await expect(rosterListItem(page, sessionId)).toHaveCount(0, { timeout });
  }
  const missing = await page.goto(
    `/admin/students/${studentId}/whiteboard/${sessionId}/workspace`,
    { timeout, waitUntil: "domcontentloaded" },
  );
  expect(missing?.status(), "tutor read path no longer resolves the session").toBe(404);
}

async function confirmDeleteAndAssertGone(
  page: Page,
  studentId: string,
  sessionId: string,
  budget: CleanupBudget,
  deleteButton: Locator,
  confirmButton: Locator,
): Promise<boolean> {
  const enableTimeout = budgetMs(budget, "action");
  if (enableTimeout == null) return false;
  await expect(deleteButton).toBeEnabled({ timeout: enableTimeout });
  const clickTimeout = budgetMs(budget, "action");
  if (clickTimeout == null) return false;
  await deleteButton.click({ timeout: clickTimeout });
  const yesTimeout = budgetMs(budget, "action");
  if (yesTimeout == null) return false;
  await expect(confirmButton).toBeVisible({ timeout: yesTimeout });
  const confirmTimeout = budgetMs(budget, "action");
  if (confirmTimeout == null) return false;
  await confirmButton.click({ timeout: confirmTimeout });
  const navTimeout = budgetMs(budget, "navigation");
  if (navTimeout == null) return false;
  await page.waitForURL((url) => isStudentDetail(url, studentId), { timeout: navTimeout });
  const assertTimeout = budgetMs(budget, "action");
  if (assertTimeout == null) return false;
  await expectSessionAbsentFromOpenSessions(page, studentId, sessionId, assertTimeout);
  return true;
}

async function confirmReviewDelete(
  page: Page,
  studentId: string,
  sessionId: string,
  actionTimeout: number,
  navigationTimeout: number,
): Promise<void> {
  const deleted = await confirmDeleteAndAssertGone(
    page,
    studentId,
    sessionId,
    { kind: "fixed", action: actionTimeout, navigation: navigationTimeout },
    page.getByTestId("wb-delete-session"),
    page.getByTestId("wb-delete-confirm-yes"),
  );
  if (!deleted) throw new Error("cleanup budget expired before the review delete finished");
}

async function deleteLessonThroughUi(
  page: Page,
  studentId: string,
  sessionId: string,
): Promise<void> {
  await confirmReviewDelete(page, studentId, sessionId, 15_000, 60_000);
}

async function endSessionIfLive(page: Page, sessionId: string, deadline: number): Promise<void> {
  if (page.isClosed()) return;
  if (await isShown(page.getByTestId("wb-session-review-mode"))) return;
  if (await isShown(page.getByTestId("wb-resume-gate"))) return;
  if (!onThisWorkspace(page, sessionId)) return;
  const end = page.getByTestId("wb-end-session");
  const timeout = cleanupTimeout(deadline);
  if (timeout == null) return;
  const shown = await end.waitFor({ state: "visible", timeout }).then(() => true).catch(() => false);
  if (!shown) return;
  const clickTimeout = cleanupTimeout(deadline);
  if (clickTimeout == null) return;
  await end.click({ timeout: clickTimeout });
  const yes = page.getByTestId("wb-end-session-confirm-yes");
  const yesTimeout = cleanupTimeout(deadline);
  if (yesTimeout == null) return;
  await expect(yes).toBeVisible({ timeout: yesTimeout });
  await yes.click({ timeout: cleanupTimeout(deadline) ?? yesTimeout });
}

async function tryReviewDelete(
  page: Page,
  sessionId: string,
  studentId: string,
  deadline: number,
): Promise<boolean> {
  const del = page.getByTestId("wb-delete-session");
  if (!(await isShown(del))) {
    if (!onThisWorkspace(page, sessionId)) return false;
    const timeout = cleanupTimeout(deadline);
    if (timeout == null) return false;
    const shown = await del.waitFor({ state: "visible", timeout }).then(() => true).catch(() => false);
    if (!shown) return false;
  }
  const budget: CleanupBudget = { kind: "deadline", deadline };
  if (budgetMs(budget, "action") == null) return false;
  return confirmDeleteAndAssertGone(
    page,
    studentId,
    sessionId,
    budget,
    page.getByTestId("wb-delete-session"),
    page.getByTestId("wb-delete-confirm-yes"),
  );
}

/** Open-sessions "Cancel and delete" — selectors from wb-end-from-roster / wb-delete-session. */
async function tryOpenSessionsDelete(
  page: Page,
  sessionId: string,
  studentId: string,
  deadline: number,
): Promise<boolean> {
  const budget: CleanupBudget = { kind: "deadline", deadline };
  const timeout = budgetMs(budget, "action");
  if (timeout == null || page.isClosed()) return false;
  if (!isStudentDetail(new URL(page.url()), studentId)) {
    await page.goto(`/admin/students/${studentId}`, { timeout, waitUntil: "domcontentloaded" });
  }
  const disclosure = page.getByTestId(OPEN_SESSIONS_DISCLOSURE_TESTID);
  const listTimeout = budgetMs(budget, "action");
  if (listTimeout == null) return false;
  const listed = await disclosure
    .waitFor({ state: "visible", timeout: listTimeout })
    .then(() => true)
    .catch(() => false);
  if (!listed) return false;
  await expandStudentSessionDisclosure(page, OPEN_SESSIONS_DISCLOSURE_TESTID);
  const item = rosterListItem(page, sessionId);
  const deleteBtn = item.getByTestId("roster-cancel-delete");
  const rowTimeout = budgetMs(budget, "action");
  if (rowTimeout == null) return false;
  const rowShown = await deleteBtn
    .waitFor({ state: "visible", timeout: rowTimeout })
    .then(() => true)
    .catch(() => false);
  if (!rowShown) return false;
  return confirmDeleteAndAssertGone(
    page,
    studentId,
    sessionId,
    budget,
    deleteBtn,
    item.getByTestId("roster-cancel-delete-confirm-yes"),
  );
}

/** Resume-gate Cancel and delete. The roster specs do not export this control. */
async function tryResumeGateDelete(
  page: Page,
  sessionId: string,
  studentId: string,
  deadline: number,
  navigate: boolean,
): Promise<boolean> {
  if (page.isClosed()) return false;
  const budget: CleanupBudget = { kind: "deadline", deadline };
  const gate = page.getByTestId("wb-resume-gate");
  if (!(await isShown(gate))) {
    if (!navigate) return false;
    const timeout = budgetMs(budget, "action");
    if (timeout == null) return false;
    await page.goto(`/admin/students/${studentId}/whiteboard/${sessionId}/workspace`, {
      timeout,
      waitUntil: "domcontentloaded",
    });
    const gateTimeout = budgetMs(budget, "action");
    if (gateTimeout == null) return false;
    const shown = await gate
      .waitFor({ state: "visible", timeout: gateTimeout })
      .then(() => true)
      .catch(() => false);
    if (!shown) return false;
  }
  return confirmDeleteAndAssertGone(
    page,
    studentId,
    sessionId,
    budget,
    page.getByTestId("wb-resume-gate-cancel-delete"),
    page.getByTestId("wb-resume-gate-cancel-delete-confirm-yes"),
  );
}

/** Waiting-room "Cancel session" — the control on screen when connect never happens. */
async function tryWaitingRoomCancel(
  page: Page,
  sessionId: string,
  studentId: string,
  deadline: number,
): Promise<boolean> {
  if (page.isClosed()) return false;
  const cancel = page.getByTestId("wb-waiting-cancel");
  if (!(await isShown(cancel))) return false;
  const budget: CleanupBudget = { kind: "deadline", deadline };
  const clickTimeout = budgetMs(budget, "action");
  if (clickTimeout == null) return false;
  await cancel.click({ timeout: clickTimeout });
  const confirm = page.getByTestId("wb-waiting-cancel-confirm");
  const yesTimeout = budgetMs(budget, "action");
  if (yesTimeout == null) return false;
  await expect(confirm).toBeVisible({ timeout: yesTimeout });
  const confirmTimeout = budgetMs(budget, "action");
  if (confirmTimeout == null) return false;
  await confirm.click({ timeout: confirmTimeout });
  const navTimeout = budgetMs(budget, "navigation");
  if (navTimeout == null) return false;
  await page.waitForURL((url) => isStudentDetail(url, studentId), { timeout: navTimeout });
  const assertTimeout = budgetMs(budget, "action");
  if (assertTimeout == null) return false;
  await expectSessionAbsentFromOpenSessions(page, studentId, sessionId, assertTimeout);
  return true;
}

async function cleanupPreviewLessonSteps(
  page: Page,
  sessionId: string,
  studentId: string,
  deadline: number,
  endClicked: boolean,
): Promise<boolean> {
  try {
    if (await tryWaitingRoomCancel(page, sessionId, studentId, deadline)) return true;
  } catch {
    // Waiting-room cancel did not finish. The other deletes still apply.
  }
  try {
    if (await tryResumeGateDelete(page, sessionId, studentId, deadline, false)) return true;
  } catch {
    // Not on the resume gate. End and the other deletes still apply.
  }
  if (endClicked) {
    try {
      await endSessionIfLive(page, sessionId, deadline);
    } catch {
      // End is best-effort. The open-sessions row still applies while the session is live.
    }
    try {
      if (await tryReviewDelete(page, sessionId, studentId, deadline)) return true;
    } catch {
      // Notes-finished delete did not confirm. Fall through.
    }
  }
  try {
    if (await tryOpenSessionsDelete(page, sessionId, studentId, deadline)) return true;
  } catch {
    // Row missing or the confirm did not finish.
  }
  if (await isShown(page.getByTestId("wb-session-review-mode"))) return false;
  try {
    return await tryResumeGateDelete(page, sessionId, studentId, deadline, true);
  } catch {
    return false;
  }
}

async function cleanupPreviewLesson(
  page: Page,
  sessionId: string,
  studentId: string,
  endClicked: boolean,
): Promise<boolean> {
  if (page.isClosed()) return false;
  page.setDefaultTimeout(CLEANUP_ACTION_MS);
  page.setDefaultNavigationTimeout(CLEANUP_ACTION_MS);
  const deadline = Date.now() + CLEANUP_BUDGET_MS;
  let confirmed = false;
  let budgetTimer: ReturnType<typeof setTimeout> | undefined;
  const work = cleanupPreviewLessonSteps(page, sessionId, studentId, deadline, endClicked)
    .then((ok) => {
      confirmed = ok;
    })
    .catch(() => {
      confirmed = false;
    });
  await Promise.race([
    work,
    new Promise<void>((resolve) => {
      budgetTimer = setTimeout(resolve, CLEANUP_BUDGET_MS);
    }),
  ]);
  if (budgetTimer) clearTimeout(budgetTimer);
  return confirmed;
}
