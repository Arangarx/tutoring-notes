import { expect, test } from "@playwright/test";

import { GRACE_SHELL_COPY } from "../../helpers/grace-shell-copy";
import { uploadReplayEvents } from "../wb-replay-harness.helpers";
import {
  cancelErasure,
  readErasureJobOracle,
  readLearnerErasureOracle,
  requestErasureForLearner,
  seedErasureFamilyFixture,
  seedShareErasureFixture,
} from "./erasure.helpers";
const { authStatePath } = require("../../../scripts/pw-stack.cjs");

const ERASURE_ADMIN_STATE = authStatePath("erasure-admin.json");
const TUTOR_STATE = authStatePath("tutor.json");

const GRACE_MS = 7 * 24 * 60 * 60 * 1000;

test.describe("Admin erasure UI — request and cancel", () => {
  test.use({ storageState: ERASURE_ADMIN_STATE });

  test("admin request → grace state (UI + DB oracle)", async ({ page }) => {
    const fixture = await seedErasureFamilyFixture();

    await page.goto("/admin/erasure");
    await expect(page.getByTestId("erasure-submit-btn")).toBeVisible({
      timeout: 15_000,
    });

    await page.getByTestId("erasure-target-input").fill(fixture.learnerProfileId);
    await page
      .getByTestId("erasure-confirm-input")
      .fill(fixture.learnerDisplayName);
    await page.getByTestId("erasure-submit-btn").click();

    const success = page.getByTestId("erasure-success-status");
    await expect(success).toBeVisible({ timeout: 15_000 });
    await expect(success).toContainText(/Job ID:/);

    const successText = await success.textContent();
    const jobIdMatch = successText?.match(/Job ID:\s*([0-9a-f-]{36})/i);
    expect(jobIdMatch).toBeTruthy();
    const jobId = jobIdMatch![1];

    const job = await readErasureJobOracle(jobId);
    expect(job).not.toBeNull();
    expect(job!.status).toBe("requested");
    expect(job!.requestedByPrincipal).toBe(
      `admin:${fixture.erasureAdminUserId}`
    );
    const purgeDelta = job!.purgeEligibleAt.getTime() - Date.now();
    expect(purgeDelta).toBeGreaterThan(GRACE_MS - 60_000);
    expect(purgeDelta).toBeLessThan(GRACE_MS + 60_000);

    const learner = await readLearnerErasureOracle(
      fixture.learnerProfileId,
      fixture.studentId
    );
    expect(learner.tombstonedAt).not.toBeNull();
    expect(learner.credentialDisabled).toBe(true);
    expect(learner.studentErasedAt).toBeNull();
  });

  test("admin cancel → restore (UI + DB oracle)", async ({ page }) => {
    const fixture = await seedErasureFamilyFixture();
    const { jobId } = await requestErasureForLearner({
      adminUserId: fixture.erasureAdminUserId,
      learnerProfileId: fixture.learnerProfileId,
      confirmPhrase: fixture.learnerDisplayName,
    });

    await page.goto("/admin/erasure");
    const row = page.getByTestId(`erasure-job-row-${jobId}`);
    await row.scrollIntoViewIfNeeded();
    await expect(row).toBeVisible({ timeout: 15_000 });
    await expect(page.getByTestId(`erasure-job-status-${jobId}`)).toHaveText(
      /Grace period/
    );

    await page.getByTestId(`erasure-job-cancel-${jobId}`).click();
    const dialog = page.getByTestId(`erasure-cancel-dialog-${jobId}`);
    await expect(dialog).toBeVisible();
    await dialog.getByTestId(`erasure-cancel-dialog-confirm-${jobId}`).click();

    await expect(page.getByTestId(`erasure-job-status-${jobId}`)).toHaveText(
      /Canceled/,
      { timeout: 15_000 }
    );

    const job = await readErasureJobOracle(jobId);
    expect(job).not.toBeNull();
    expect(job!.status).toBe("canceled");
    expect(job!.canceledAt).not.toBeNull();

    const learner = await readLearnerErasureOracle(
      fixture.learnerProfileId,
      fixture.studentId
    );
    expect(learner.tombstonedAt).toBeNull();
    expect(learner.credentialDisabled).toBe(false);
  });
});

test.describe("Tutor content-route erasure guard", () => {
  test.use({ storageState: TUTOR_STATE });

  test("whiteboard replay stays unreachable during grace and loads after cancel", async ({
    page,
  }) => {
    const fixture = await seedShareErasureFixture();
    const path = `/admin/students/${fixture.studentId}/whiteboard/${fixture.sessionId}`;

    const { jobId } = await requestErasureForLearner({
      adminUserId: fixture.erasureAdminUserId,
      learnerProfileId: fixture.learnerProfileId,
      confirmPhrase: fixture.learnerDisplayName,
    });

    await page.goto(path);
    await expectReplayDenied(page, fixture.noteTopics, GRACE_SHELL_COPY);

    await cancelErasure(jobId);

    // Ended sessions redirect into the workspace replay surface. A dev-server
    // refresh can abort the first navigation; the landed URL is the oracle.
    await page.goto(path, { waitUntil: "commit" }).catch((err: unknown) => {
      if (!String(err).includes("ERR_ABORTED")) throw err;
    });
    await expectReplayPresent(page);
  });
});

test.describe("Family share-link erasure denial", () => {
  test("share pages hide note content during grace and show it after cancel", async ({
    page,
    browser,
  }) => {
    test.setTimeout(180_000);
    const fixture = await seedShareErasureFixture();
    // The guard rejects the old localhost http stand-in. A harness object on
    // this session's prefix is a real owned blob the public route can return.
    const tutor = await browser.newContext({ storageState: TUTOR_STATE });
    try {
      await uploadReplayEvents({
        request: tutor.request,
        adminUserId: fixture.adminUserId,
        studentId: fixture.studentId,
        whiteboardSessionId: fixture.sessionId,
      });
    } finally {
      await tutor.close();
    }
    const { jobId } = await requestErasureForLearner({
      adminUserId: fixture.erasureAdminUserId,
      learnerProfileId: fixture.learnerProfileId,
      confirmPhrase: fixture.learnerDisplayName,
    });

    const sharePages = [
      `/s/${fixture.shareToken}`,
      `/s/${fixture.shareToken}/all`,
      `/s/${fixture.shareToken}/whiteboard/${fixture.sessionId}`,
    ];

    // Project parent cookie owns this learner. During grace the tombstone
    // sends them to the neutral denial page; the note body must not render.
    for (const sharePath of sharePages) {
      await gotoShare(page, sharePath);
      await expectShareContentHidden(page, fixture.noteTopics);
    }

    const apiPaths = [
      `/api/whiteboard/${fixture.sessionId}/public-events?token=${fixture.shareToken}`,
      `/api/whiteboard/${fixture.sessionId}/public-snapshot?token=${fixture.shareToken}`,
      `/api/audio/${fixture.recordingId}?token=${fixture.shareToken}`,
    ];

    for (const apiPath of apiPaths) {
      const apiResp = await page.request.get(apiPath);
      await expectShareApiDenied(apiResp, apiPath, fixture.noteTopics);
    }

    const anon = await browser.newContext({ storageState: { cookies: [], origins: [] } });
    try {
      const anonPage = await anon.newPage();
      await gotoShare(anonPage, sharePages[0]!);
      await expectShareContentHidden(anonPage, fixture.noteTopics);
      const anonApi = await anon.request.get(apiPaths[0]!);
      await expectShareApiDenied(anonApi, apiPaths[0]!, fixture.noteTopics);
    } finally {
      await anon.close();
    }

    await cancelErasure(jobId);

    await gotoShare(page, sharePages[0]!);
    await expect(page.getByTestId("share-note-body")).toContainText(fixture.noteTopics);

    const restoredApi = await page.request.get(apiPaths[0]!);
    expect(restoredApi.status()).toBe(200);
    const restoredBody = await restoredApi.text();
    expect(restoredBody).not.toContain("Not found.");
  });
});

const REPLAY_CONTENT_IDS = [
  "wb-session-review-mode",
  "wb-replay",
  "wb-replay-in-frame",
  "wb-review-enter-replay",
] as const;

async function gotoShare(page: import("@playwright/test").Page, url: string) {
  // Dev-server compiles the share whiteboard route on first hit and a refresh
  // can abort the navigation. Retry once; the landed page is the oracle.
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      await page.goto(url, { waitUntil: "domcontentloaded", timeout: 90_000 });
      return;
    } catch (err) {
      if (attempt === 1 || !String(err).includes("ERR_ABORTED")) throw err;
    }
  }
}

async function expectReplayDenied(
  page: import("@playwright/test").Page,
  hiddenText: string,
  shellCopy: string
) {
  await expect(page.getByTestId("student-erasure-suspended-shell")).toBeVisible();
  await expect(page.getByText(shellCopy)).toBeVisible();
  await expect(page.getByText(hiddenText)).toHaveCount(0);
  for (const id of REPLAY_CONTENT_IDS) {
    await expect(page.getByTestId(id)).toHaveCount(0);
  }
}

async function expectReplayPresent(page: import("@playwright/test").Page) {
  await expect(page.getByTestId("student-erasure-suspended-shell")).toHaveCount(0);
  await expect(page.getByTestId("wb-session-review-mode")).toBeVisible({
    timeout: 30_000,
  });
}

async function expectShareContentHidden(
  page: import("@playwright/test").Page,
  noteTopics: string
) {
  // Parent tombstone lands on the neutral denial page. A visitor with no
  // parent or learner cookie is sent to account login. A revoked link that
  // reaches the page is the not-found shell. Wait for that surface first.
  const denial = page.getByText("Notes not linked to your account");
  const loginEmail = page.getByLabel("Email");
  const notFound = page.getByRole("heading", { name: "Page not found" });
  await expect(denial.or(loginEmail).or(notFound)).toBeVisible({
    timeout: 30_000,
  });
  await expect(page.getByText(noteTopics)).toHaveCount(0);
  await expect(page.getByTestId("share-note-body")).toHaveCount(0);
  await expect(page.getByTestId("wb-replay")).toHaveCount(0);
  await expect(page.getByTestId("wb-replay-in-frame")).toHaveCount(0);
}

async function expectShareApiDenied(
  apiResp: import("@playwright/test").APIResponse,
  apiPath: string,
  noteTopics: string
) {
  const status = apiResp.status();
  // Tombstone / missing session denies in checkApiShareAccess (403 owner, 401
  // anon) before assertStudentNotErasedApi. When that guard is the one that
  // answers, the body is the 404 JSON. None of these return the note.
  expect([401, 403, 404], apiPath).toContain(status);
  expect(apiResp.headers()["content-type"] ?? "", apiPath).toContain("application/json");
  const body = await apiResp.json();
  if (status === 404) {
    expect(body, apiPath).toEqual({ error: "Not found." });
  } else {
    expect(body, apiPath).toEqual({ error: "Access denied." });
  }
  expect(JSON.stringify(body), apiPath).not.toContain(noteTopics);
}
