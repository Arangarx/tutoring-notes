import { expect, test, type BrowserContext, type Page } from "@playwright/test";

import {
  installPeerConnectionCapture,
  readLiveInboundAudioSignal,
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
  canvasMountTestId,
  dragOnRoleCanvas,
  loginLearnerInContext,
  selectStripTool,
  startSessionAsTutor,
  waitForTutorStudentConnected,
} from "../integration/whiteboard-live-sync.helpers";
import { TUTOR_STORAGE_STATE, createPreviewContext, readPreviewManifest, requirePreviewEnv } from "./preview-browser";
import { assertPreviewSpeechFixture } from "./speech-fixture";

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
  test("tutor and learner complete a relay lesson with notes", async ({ browser }) => {
    // Join, 60s of speech, and up to 300s of notes. Vercel crons do not run
    // on Preview; End kicks transcription and notes with after().
    test.setTimeout(15 * 60 * 1000);
    assertPreviewSpeechFixture();
    const env = requirePreviewEnv();
    const manifest = readPreviewManifest();

    let tutorContext: BrowserContext | undefined;
    let learnerContext: BrowserContext | undefined;
    let tutorPage: Page | undefined;
    let sessionId: string | undefined;
    let deleted = false;

    try {
      tutorContext = await createPreviewContext(browser, TUTOR_STORAGE_STATE);
      learnerContext = await createPreviewContext(browser);
      await installPeerConnectionCapture(tutorContext, { relayOnly: true });
      await installPeerConnectionCapture(learnerContext, { relayOnly: true });
      tutorPage = await tutorContext.newPage();
      const learnerPage = await learnerContext.newPage();

      await openTutorStudents(tutorPage, env, manifest.totpSecret);
      await tutorPage.goto(`/admin/students/${manifest.studentId}`);
      const openRoom = tutorPage.getByTestId("start-whiteboard-session-btn");
      await expect(openRoom).toBeEnabled({ timeout: 30_000 });
      await openRoom.click();
      await tutorPage.waitForURL(/\/whiteboard\/[^/]+\/workspace/, { timeout: 60_000 });
      await expect(tutorPage.getByTestId("wb-waiting-overlay")).toBeVisible({
        timeout: 60_000,
      });

      const tutorUrl = new URL(tutorPage.url());
      sessionId = tutorUrl.pathname.match(/\/whiteboard\/([^/]+)\/workspace/)?.[1];
      if (!sessionId || !tutorUrl.hash.includes("k=")) {
        throw new Error("Tutor workspace URL is missing the session id or encryption key.");
      }

      await loginLearnerInContext(learnerContext, manifest.learnerHandle, env.learnerPin);
      await learnerPage.goto(`/join/${sessionId}${tutorUrl.hash}`);
      await expect(learnerPage.getByTestId(canvasMountTestId("student"))).toBeVisible({
        timeout: 90_000,
      });

      await waitForTutorStudentConnected(tutorPage);
      const remoteTile = '[data-testid="av-tiles-panel"] [data-is-local="false"]';
      await expect(tutorPage.locator(remoteTile)).toBeVisible({ timeout: 60_000 });
      await expect(learnerPage.locator(remoteTile)).toBeVisible({ timeout: 60_000 });

      await startSessionAsTutor(tutorPage);
      await unmuteIfOff(tutorPage);
      await unmuteIfOff(learnerPage);
      await expectRelayAudio(tutorPage);
      await expectRelayAudio(learnerPage);

      const before = await readStaticCanvas(learnerPage, "student");
      expect(before.ink, "student static canvas is readable before the stroke").toBeGreaterThanOrEqual(0);
      await drawThickStroke(tutorPage);
      await expect
        .poll(
          async () => {
            const after = await readStaticCanvas(learnerPage, "student");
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
      await tutorPage.getByTestId("wb-end-session-confirm-yes").click();

      const note = await readFinishedNote(tutorPage);
      const folded = note.toLowerCase();
      for (const keyword of speech.keywords) {
        expect(folded).toContain(keyword.toLowerCase());
      }
      expect(folded).toContain(speech.canary.toLowerCase());

      await deleteLessonThroughUi(tutorPage, manifest.studentId);
      deleted = true;
      await expect(tutorPage.getByTestId("wb-session-review-mode")).toHaveCount(0);
    } finally {
      if (sessionId && !deleted && tutorPage) {
        try {
          await deleteLessonThroughUi(tutorPage, manifest.studentId);
        } catch {
          console.log(`[preview] leftover wbsid=${sessionId}`);
        }
      }
      await tutorContext?.close();
      await learnerContext?.close();
    }
  });
});

async function openTutorStudents(
  page: Page,
  env: { tutorEmail: string; tutorPassword: string },
  totpSecret: string
): Promise<void> {
  await page.goto("/admin/students");
  const path = () => new URL(page.url()).pathname;
  if (path().startsWith("/login")) {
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

async function expectRelayAudio(page: Page): Promise<void> {
  await expect
    .poll(async () => (await selectedLocalCandidateTypes(page)).join(","), { timeout: 45_000 })
    .toContain("relay");
  const types = await selectedLocalCandidateTypes(page);
  if (types.length === 0 || types.some((candidateType) => candidateType !== "relay")) {
    throw new Error(`Selected candidate pair was not relay (${types.join(",") || "none"}).`);
  }
  const first = await readLiveInboundAudioSignal(page);
  await expect
    .poll(
      async () => {
        const next = await readLiveInboundAudioSignal(page);
        const packetsUp = next.packetsReceived > first.packetsReceived;
        const audible = next.totalAudioEnergy > first.totalAudioEnergy || next.audioLevel > 0;
        return packetsUp && audible;
      },
      { timeout: 20_000 }
    )
    .toBe(true);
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

async function deleteLessonThroughUi(page: Page, studentId: string): Promise<void> {
  await page.getByTestId("wb-delete-session").click();
  const confirm = page.getByTestId("wb-delete-confirm-yes");
  await expect(confirm).toBeVisible();
  await expect(confirm).toBeEnabled();
  await confirm.click();
  await page.waitForURL(
    (url) => url.pathname.replace(/\/$/, "") === `/admin/students/${studentId}`,
    { timeout: 60_000 }
  );
}
