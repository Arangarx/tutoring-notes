import { expect, test, type Page } from "@playwright/test";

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
import { RELAY_ONLY_INIT_SCRIPT } from "./relay-only-init";
import {
  TUTOR_STORAGE_STATE,
  previewContextOptions,
  readPreviewManifest,
  requirePreviewEnv,
} from "./preview-browser";

/**
 * One real lesson on the Vercel preview: TURN relay, a synced stroke,
 * scripted speech, OpenAI notes, then the same delete control the local
 * specs use (`wb-delete-session` / `wb-delete-confirm-yes`).
 *
 * The scene bridge is off on this deployment (no NEXT_PUBLIC_WB_E2E_SCENE_HOOK),
 * so the stroke is drawn with the shared pencil helpers and checked as pixels
 * on the peer canvas.
 */
test.describe("real preview lesson", { tag: [TAG.PREVIEW] }, () => {
  test("tutor and learner complete a relay lesson with notes", async ({ browser }) => {
    // Config floor is 5 minutes. Join, 60s of speech, and notes need the extra room.
    test.setTimeout(7 * 60 * 1000);
    const env = requirePreviewEnv();
    const manifest = readPreviewManifest();

    const tutorContext = await browser.newContext(previewContextOptions(TUTOR_STORAGE_STATE));
    const learnerContext = await browser.newContext(previewContextOptions());
    await tutorContext.addInitScript({ content: RELAY_ONLY_INIT_SCRIPT });
    await learnerContext.addInitScript({ content: RELAY_ONLY_INIT_SCRIPT });
    const tutorPage = await tutorContext.newPage();
    const learnerPage = await learnerContext.newPage();

    try {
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
      const sessionId = tutorUrl.pathname.match(/\/whiteboard\/([^/]+)\/workspace/)?.[1];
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

      const before = await canvasFingerprint(learnerPage, "student");
      await selectStripTool(tutorPage, "Pencil (P)");
      await dragOnRoleCanvas(
        tutorPage,
        "tutor",
        { xFrac: 0.28, yFrac: 0.35 },
        { xFrac: 0.72, yFrac: 0.68 }
      );
      await expect
        .poll(async () => pixelDelta(before, await canvasFingerprint(learnerPage, "student")), {
          timeout: 30_000,
        })
        .toBeGreaterThan(12);

      await tutorPage.waitForTimeout(60_000);
      await tutorPage.getByTestId("wb-end-session").click();
      await tutorPage.getByTestId("wb-end-session-confirm-yes").click();

      const note = await readFinishedNote(tutorPage);
      const folded = note.toLowerCase();
      for (const keyword of speech.keywords) {
        expect(folded).toContain(keyword.toLowerCase());
      }
      expect(folded).not.toContain(speech.canary.toLowerCase());

      await tutorPage.getByTestId("wb-delete-session").click();
      const confirm = tutorPage.getByTestId("wb-delete-confirm-yes");
      await expect(confirm).toBeVisible();
      await expect(confirm).toBeEnabled();
      await confirm.click();
      await tutorPage.waitForURL(
        (url) => url.pathname.replace(/\/$/, "") === `/admin/students/${manifest.studentId}`,
        { timeout: 60_000 }
      );
      await expect(tutorPage.getByTestId("wb-session-review-mode")).toHaveCount(0);
    } finally {
      await tutorContext.close();
      await learnerContext.close();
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

async function unmuteIfOff(page: Page): Promise<void> {
  const toggle = page.getByTestId("wb-topbar-mic-toggle");
  if (!(await toggle.isVisible().catch(() => false))) return;
  const muted = await toggle.evaluate((el) => el.className.includes("mynk-wb-tb-btn--mic-off"));
  if (muted) await toggle.click();
}

type RelaySnapshot = {
  localCandidateType: string;
  inboundAudioPackets: number;
};

async function readRelaySnapshot(page: Page): Promise<RelaySnapshot | null> {
  return page.evaluate(async () => {
    const peers =
      (window as unknown as { __TN_PREVIEW_RELAY_PEERS__?: RTCPeerConnection[] })
        .__TN_PREVIEW_RELAY_PEERS__ ?? [];
    let best: { localCandidateType: string; inboundAudioPackets: number } | null = null;
    for (const pc of peers) {
      if (pc.connectionState === "closed") continue;
      const stats = await pc.getStats();
      let pair: { localCandidateId?: string } | undefined;
      stats.forEach((report) => {
        const row = report as { type?: string; selectedCandidatePairId?: string };
        if (row.type === "transport" && row.selectedCandidatePairId) {
          pair = stats.get(row.selectedCandidatePairId) as { localCandidateId?: string };
        }
      });
      if (!pair) {
        stats.forEach((report) => {
          const row = report as {
            type?: string;
            selected?: boolean;
            nominated?: boolean;
            state?: string;
            localCandidateId?: string;
          };
          if (
            row.type === "candidate-pair" &&
            (row.selected || row.nominated) &&
            row.state === "succeeded"
          ) {
            pair = row;
          }
        });
      }
      if (!pair?.localCandidateId) continue;
      const local = stats.get(pair.localCandidateId) as { candidateType?: string } | undefined;
      let packets = 0;
      stats.forEach((report) => {
        const row = report as { type?: string; kind?: string; packetsReceived?: number };
        if (row.type === "inbound-rtp" && row.kind === "audio") {
          packets += row.packetsReceived ?? 0;
        }
      });
      const next = {
        localCandidateType: local?.candidateType ?? "",
        inboundAudioPackets: packets,
      };
      if (!best || next.inboundAudioPackets >= best.inboundAudioPackets) best = next;
    }
    return best;
  });
}

async function expectRelayAudio(page: Page): Promise<void> {
  await expect
    .poll(async () => (await readRelaySnapshot(page))?.localCandidateType ?? "", {
      timeout: 45_000,
    })
    .toBe("relay");
  const first = await readRelaySnapshot(page);
  if (!first || first.localCandidateType !== "relay") {
    throw new Error("Selected candidate pair was not relay.");
  }
  const baseline = first.inboundAudioPackets;
  await expect
    .poll(async () => (await readRelaySnapshot(page))?.inboundAudioPackets ?? 0, {
      timeout: 20_000,
    })
    .toBeGreaterThan(baseline);
}

async function canvasFingerprint(page: Page, role: "tutor" | "student"): Promise<number[]> {
  const testId = canvasMountTestId(role);
  return page.evaluate((id) => {
    const canvases = Array.from(
      document.querySelectorAll(`[data-testid="${id}"] canvas`)
    ) as HTMLCanvasElement[];
    const sample = document.createElement("canvas");
    sample.width = 48;
    sample.height = 48;
    const ctx = sample.getContext("2d");
    if (!ctx) return [];
    const out: number[] = [];
    for (const canvas of canvases) {
      ctx.clearRect(0, 0, 48, 48);
      ctx.drawImage(canvas, 0, 0, 48, 48);
      out.push(...ctx.getImageData(0, 0, 48, 48).data);
    }
    return out;
  }, testId);
}

function pixelDelta(before: number[], after: number[]): number {
  const shared = Math.min(before.length, after.length);
  let changed = 0;
  for (let i = 0; i < shared; i += 4) {
    const distance =
      Math.abs((before[i] ?? 0) - (after[i] ?? 0)) +
      Math.abs((before[i + 1] ?? 0) - (after[i + 1] ?? 0)) +
      Math.abs((before[i + 2] ?? 0) - (after[i + 2] ?? 0));
    if (distance > 40) changed += 1;
  }
  return changed;
}

async function readFinishedNote(page: Page): Promise<string> {
  let note = "";
  await expect
    .poll(
      async () => {
        if (await page.getByTestId("tutor-notes-no-speech").isVisible().catch(() => false)) {
          throw new Error("Notes finished with no speech. The capture did not reach the recorder.");
        }
        if (await page.getByTestId("tutor-notes-no-lesson").isVisible().catch(() => false)) {
          throw new Error("Notes finished, and the draft said there was no lesson in the transcript.");
        }
        const parts = await Promise.all(
          ["#wb-note-topics", "#wb-note-assessment", "#wb-note-nextsteps", "#wb-note-links"].map(
            (sel) => page.locator(sel).inputValue().catch(() => "")
          )
        );
        note = parts.join("\n");
        return note.toLowerCase().includes(speech.keywords[0].toLowerCase());
      },
      { timeout: 120_000, intervals: [2_000, 5_000, 5_000] }
    )
    .toBe(true);
  return note;
}
