import { expect, test, type Page } from "@playwright/test";

import { TAG } from "../test-tags";
import {
  generateTotpCode,
  loginTutorWithPassword,
  submitTotpOnVerifyPage,
} from "../integration/identity/tutor-2fa-login.helpers";
import {
  PARENT_STORAGE_STATE,
  PREVIEW_BASE_URL,
  TUTOR_STORAGE_STATE,
  createPreviewContext,
  ensurePreviewAuthDir,
  readSavedTotpSecret,
  rememberTotpSecret,
  requirePreviewEnv,
  writePreviewManifest,
  type PreviewEnv,
} from "./preview-browser";

/**
 * One-time interactive setup against the real preview. Safe to rerun:
 * each step checks the live UI and skips work that is already done.
 * Pauses only for a confirmation email or for Andrew's operator approval.
 */
test.describe("preview account bootstrap", { tag: [TAG.PREVIEW] }, () => {
  test("one-time account bootstrap", async ({ browser }) => {
    test.setTimeout(0);
    ensurePreviewAuthDir();
    const env = requirePreviewEnv();

    const tutorContext = await createPreviewContext(browser, TUTOR_STORAGE_STATE);
    const parentContext = await createPreviewContext(browser, PARENT_STORAGE_STATE);
    const tutorPage = await tutorContext.newPage();
    const parentPage = await parentContext.newPage();

    try {
      const totpSecret = await ensureTutor(tutorPage, env);
      await tutorContext.storageState({ path: TUTOR_STORAGE_STATE });

      await ensureParent(parentPage, env);
      const learner = await ensureLearner(parentPage, env);
      await parentContext.storageState({ path: PARENT_STORAGE_STATE });

      const studentId = await ensureTutorStudentAndClaim(tutorPage, parentPage, env);
      await allowLessonConsent(parentPage, learner.learnerProfileId);
      await parentContext.storageState({ path: PARENT_STORAGE_STATE });
      await tutorContext.storageState({ path: TUTOR_STORAGE_STATE });

      writePreviewManifest({
        learnerHandle: learner.learnerHandle,
        learnerProfileId: learner.learnerProfileId,
        studentId,
        totpSecret,
      });
      console.log(
        "[preview-bootstrap] Saved storage state and manifest under tests/preview/.auth/."
      );
    } finally {
      await tutorContext.close();
      await parentContext.close();
    }
  });
});

async function humanStep(page: Page, message: string): Promise<void> {
  assertStillOnPreview(page);
  console.log(`\n[preview-bootstrap] ${message}\nResume the Playwright inspector when that is done.\n`);
  await page.pause();
}

function pathname(page: Page): string {
  return new URL(page.url()).pathname;
}

/** Refuse to type credentials if a redirect left the preview host. */
function assertStillOnPreview(page: Page): void {
  assertPreviewUrl(page.url());
}

function assertPreviewUrl(raw: string): void {
  if (!raw || raw === "about:blank" || raw.startsWith("/")) return;
  const url = new URL(raw);
  const host = url.hostname;
  if (host === "usemynk.com" || host.endsWith(".usemynk.com")) {
    throw new Error(
      `Stopped: navigation landed on production (${host}${url.pathname}). Refusing to continue.`
    );
  }
}

async function ensureTutor(page: Page, env: PreviewEnv): Promise<string> {
  let signedUp = false;
  let secret = readSavedTotpSecret();
  for (let attempt = 0; attempt < 15; attempt++) {
    if (attempt === 0 || !page.url().startsWith(PREVIEW_BASE_URL)) {
      await page.goto("/admin/students");
    }
    assertStillOnPreview(page);
    const path = pathname(page);

    if (path === "/admin/students" || path.startsWith("/admin/students/")) {
      if (!secret) {
        throw new Error(
          "Tutor reached the student list without a saved authenticator secret. Sign out and re-run bootstrap so enrollment can read the manual key."
        );
      }
      return secret;
    }

    if (path.startsWith("/verify-tutor-email")) {
      await humanStep(
        page,
        `Open the tutor confirmation link for ${env.tutorEmail} (this window or any browser). Then resume.`
      );
      await page.goto("/login");
      continue;
    }

    if (path.startsWith("/admin/pending-approval")) {
      await humanStep(
        page,
        `Andrew, on the operator account in a different browser: open ${PREVIEW_BASE_URL}/admin/tutor-approvals and Approve ${env.tutorEmail}. ` +
          "The allowlist only auto-approves an email that is listed before signup. This account already exists, so use Approve. Then resume."
      );
      await page.goto("/login");
      continue;
    }

    if (path.startsWith("/admin/settings/2fa/verify")) {
      if (!secret) {
        throw new Error(
          "Two-factor verify is showing and no authenticator secret is saved. Re-run from a fresh tutor context so setup can enroll."
        );
      }
      await submitTotpOnVerifyPage(page, generateTotpCode(secret));
      await page.waitForURL((url) => !url.pathname.includes("/2fa/verify"), { timeout: 30_000 });
      continue;
    }

    if (path.startsWith("/admin/settings/2fa")) {
      secret = await enrollTotp(page);
      rememberTotpSecret(secret);
      continue;
    }

    if (path.startsWith("/login") || path.startsWith("/signup")) {
      if (!path.startsWith("/login")) await page.goto("/login");
      assertStillOnPreview(page);
      try {
        await loginTutorWithPassword(page, {
          email: env.tutorEmail,
          password: env.tutorPassword,
        });
      } catch {
        const incorrect = await page
          .getByText("Email or password is incorrect")
          .isVisible()
          .catch(() => false);
        if (!incorrect || signedUp) {
          throw new Error(
            "Tutor sign-in failed. Check PREVIEW_TUTOR_EMAIL and PREVIEW_TUTOR_PASSWORD."
          );
        }
        await signupTutor(page, env);
        signedUp = true;
      }
      continue;
    }

    await page.goto("/admin/students");
  }
  throw new Error("Tutor setup did not reach the student list.");
}

async function signupTutor(page: Page, env: PreviewEnv): Promise<void> {
  await page.goto("/signup");
  assertStillOnPreview(page);
  await page.locator("#signup-email").fill(env.tutorEmail);
  await page.locator("#signup-password").fill(env.tutorPassword);
  await page.locator("#signup-password-confirm").fill(env.tutorPassword);
  await page.locator("#signup-displayName").fill("Preview Tutor");
  await page.getByRole("button", { name: "Create account" }).click();
  try {
    await page.waitForURL((url) => !url.pathname.startsWith("/signup"), { timeout: 30_000 });
  } catch {
    const alert = page.getByRole("alert");
    if (await alert.isVisible().catch(() => false)) {
      const message = (await alert.innerText()).replace(/\s+/g, " ").trim();
      throw new Error(`Tutor signup did not finish: ${message}`);
    }
    throw new Error("Tutor signup did not leave the signup page.");
  }
}

async function enrollTotp(page: Page): Promise<string> {
  const chooser = page.getByTestId("tfa-choose-totp");
  if (await chooser.isVisible().catch(() => false)) {
    await chooser.getByRole("button", { name: "Set up with authenticator" }).click();
  }
  const manual = page.getByText("Can't scan? Enter the key manually");
  await expect(manual).toBeVisible({ timeout: 30_000 });
  await manual.click();
  const secret = (await page.locator("details code").innerText()).replace(/\s+/g, "").toUpperCase();
  if (!/^[A-Z2-7]+=*$/.test(secret) || secret.length < 16) {
    throw new Error("Could not read the authenticator manual key on the setup page.");
  }
  rememberTotpSecret(secret);
  await page.getByPlaceholder("000000").fill(generateTotpCode(secret));
  await page.getByRole("button", { name: "Confirm" }).click();
  const dashboard = page.getByRole("button", { name: "Continue to dashboard" });
  await expect(dashboard).toBeVisible({ timeout: 30_000 });
  await dashboard.click();
  await page.waitForURL((url) => !url.pathname.includes("/2fa"), { timeout: 30_000 });
  return secret;
}

async function ensureParent(page: Page, env: PreviewEnv): Promise<void> {
  let signedUp = false;
  for (let attempt = 0; attempt < 6; attempt++) {
    await page.goto("/account/dashboard");
    assertStillOnPreview(page);
    if (pathname(page).startsWith("/account/dashboard")) return;

    await page.goto("/account/login");
    assertStillOnPreview(page);
    await page.getByLabel("Email", { exact: true }).fill(env.parentEmail);
    await page.getByLabel("Password", { exact: true }).fill(env.parentPassword);
    await page.getByRole("button", { name: "Sign in" }).click();
    const outcome = await parentLoginOutcome(page);
    if (outcome === "dashboard") return;
    if (outcome === "verify") {
      await humanStep(
        page,
        `Open the parent confirmation link for ${env.parentEmail} (this window or any browser). Then resume.`
      );
      continue;
    }
    if (signedUp) {
      throw new Error(
        "Parent sign-in failed after signup. Check PREVIEW_PARENT_EMAIL and PREVIEW_PARENT_PASSWORD."
      );
    }
    await signupParent(page, env);
    signedUp = true;
    await humanStep(
      page,
      `Open the parent confirmation link for ${env.parentEmail} (this window or any browser). Then resume.`
    );
  }
  throw new Error("Parent setup did not reach the account dashboard.");
}

async function parentLoginOutcome(page: Page): Promise<"dashboard" | "verify" | "bad"> {
  const box = { outcome: "" as "dashboard" | "verify" | "bad" | "" };
  await expect
    .poll(
      async () => {
        if (pathname(page).startsWith("/account/dashboard")) box.outcome = "dashboard";
        else if (
          await page
            .getByText("Please verify your email first")
            .isVisible()
            .catch(() => false)
        ) {
          box.outcome = "verify";
        } else if (
          await page
            .getByText("Email or password is incorrect")
            .isVisible()
            .catch(() => false)
        ) {
          box.outcome = "bad";
        }
        return box.outcome;
      },
      { timeout: 20_000 }
    )
    .not.toBe("");
  if (box.outcome === "dashboard" || box.outcome === "verify" || box.outcome === "bad") {
    return box.outcome;
  }
  throw new Error("Parent sign-in did not finish.");
}

async function signupParent(page: Page, env: PreviewEnv): Promise<void> {
  await page.goto("/account/signup");
  assertStillOnPreview(page);
  await page.locator("#ah-signup-name").fill("Preview Parent");
  await page.locator("#ah-signup-email").fill(env.parentEmail);
  const self = page.getByRole("checkbox", { name: /taking the lessons myself/i });
  if (await self.isChecked()) await self.uncheck();
  await page.locator("#ah-signup-password").fill(env.parentPassword);
  await page.locator("#ah-signup-confirm").fill(env.parentPassword);
  await page.getByRole("button", { name: "Create account" }).click();
  // AuthShell renders this title in CardTitle, which is a div, not a heading.
  await expect(page.getByText("Check your email", { exact: true })).toBeVisible({
    timeout: 30_000,
  });
  await expect(page.getByText("We sent you a confirmation link.")).toBeVisible();
}

async function ensureLearner(
  page: Page,
  env: PreviewEnv
): Promise<{ learnerHandle: string; learnerProfileId: string }> {
  await page.goto("/account/dashboard");
  assertStillOnPreview(page);
  const row = page.getByRole("listitem").filter({ hasText: env.learnerName });
  if ((await row.count()) === 0) {
    await page.getByRole("button", { name: "Add learner" }).click();
    await page.locator("#learner-name").fill(env.learnerName);
    await page.getByRole("button", { name: "Create learner" }).click();
    await page.waitForURL(/\/account\/children\/[^/]+$/, { timeout: 30_000 });
  } else {
    await row.getByRole("link", { name: "Manage" }).click();
    await page.waitForURL(/\/account\/children\/[^/]+$/, { timeout: 30_000 });
  }

  const learnerProfileId = pathname(page).split("/").pop() ?? "";
  if (!learnerProfileId) throw new Error("Child page URL has no learner id.");

  const setup = page.getByRole("button", { name: "Set up login" });
  if (await setup.isVisible().catch(() => false)) {
    await setup.click();
    await page.locator("#setup-username").fill(env.learnerUsername);
    await page.locator("#setup-pin").fill(env.learnerPin);
    await page.locator("#setup-pin-confirm").fill(env.learnerPin);
    await page.locator("#child-login form").getByRole("button", { name: "Set up login" }).click();
    // CopyableLearnerHandle renders the handle in <code> inside #child-login.
    // The setup error is AuthFieldError (p[role=alert]) inside that form.
    // A page-wide alert also matches #__next-route-announcer__ and
    // parent-join-gap-callout, which is a strict-mode violation.
    const handle = page.locator("#child-login code").filter({ hasText: "@" });
    const setupError = page.locator("#child-login form p[role='alert']");
    await expect(handle.or(setupError)).toBeVisible({ timeout: 20_000 });
    if (await setupError.isVisible().catch(() => false)) {
      const message = (await setupError.innerText()).replace(/\s+/g, " ").trim();
      if (!/already has a login/i.test(message)) {
        throw new Error(`Learner login setup failed: ${message}`);
      }
      await page.reload();
    }
  }

  let learnerHandle = "";
  const onPage = page.locator("#child-login code").filter({ hasText: "@" });
  if (await onPage.first().isVisible().catch(() => false)) {
    learnerHandle = (await onPage.first().innerText()).trim();
  } else {
    await page.goto("/account/dashboard");
    const listed = page
      .getByRole("listitem")
      .filter({ hasText: env.learnerName })
      .locator("code")
      .filter({ hasText: "@" });
    await expect(listed).toBeVisible({ timeout: 20_000 });
    learnerHandle = (await listed.innerText()).trim();
  }
  if (!learnerHandle.includes("@")) {
    throw new Error("Learner handle was not shown after login setup.");
  }
  return { learnerHandle, learnerProfileId };
}

async function ensureTutorStudentAndClaim(
  tutorPage: Page,
  parentPage: Page,
  env: PreviewEnv
): Promise<string> {
  await tutorPage.goto("/admin/students");
  assertStillOnPreview(tutorPage);
  assertStillOnPreview(parentPage);
  await tutorPage.locator("#student-search").fill(env.learnerName);
  let link = learnerRosterLink(tutorPage, env.learnerName);
  // An empty roster says "No students yet". "No students match" only appears
  // once at least one student exists and the search filters them all out.
  const noMatch = tutorPage.getByText(/No students match/i);
  const noneYet = tutorPage.getByText("No students yet", { exact: true });
  await expect(link.or(noMatch).or(noneYet).first()).toBeVisible({ timeout: 20_000 });
  if ((await link.count()) === 0) {
    const addCard = tutorPage.locator("#add-learner-card");
    await addCard.locator("#desktop-inviteEmail").fill(env.parentEmail);
    await addCard.locator("#desktop-childIdentifier").fill(env.learnerName);
    await addCard.getByRole("button", { name: "Add learner & send invite" }).click();
    await expect(addCard.getByText(/Invitation sent/i)).toBeVisible({ timeout: 30_000 });
    await tutorPage.reload();
    assertStillOnPreview(tutorPage);
    await tutorPage.locator("#student-search").fill(env.learnerName);
    link = learnerRosterLink(tutorPage, env.learnerName);
  }
  await expect(link.first()).toBeVisible({ timeout: 20_000 });
  await link.first().click();
  await tutorPage.waitForURL(
    (url) => /^\/admin\/students\/[^/]+$/.test(url.pathname),
    { timeout: 30_000 }
  );
  const studentId = pathname(tutorPage).split("/").pop() ?? "";
  await tutorPage.getByTestId("student-account-link").click();
  await tutorPage.waitForURL(/\/account$/, { timeout: 30_000 });

  const already = tutorPage.getByText(/already been claimed/i);
  if (!(await already.isVisible().catch(() => false))) {
    const code = tutorPage.locator("code").filter({ hasText: "/claim/" });
    if (!(await code.isVisible().catch(() => false))) {
      const emailInput = tutorPage.getByTestId("claim-invite-email-input");
      if (await emailInput.isVisible().catch(() => false)) {
        await emailInput.fill(env.parentEmail);
      }
      await tutorPage.getByTestId("create-claim-link-btn").click();
    }
    await expect(code.first()).toBeVisible({ timeout: 20_000 });
    const claimUrl = (await code.first().innerText()).trim();
    assertPreviewUrl(claimUrl);
    await parentPage.goto(claimUrl);
    assertStillOnPreview(parentPage);
    await claimExistingLearner(parentPage, env.learnerName);
  }

  return studentId;
}

async function claimExistingLearner(page: Page, learnerName: string): Promise<void> {
  const interstitial = page.getByTestId("claim-interstitial");
  if (await interstitial.isVisible().catch(() => false)) {
    const existing = page.getByRole("radio", { name: learnerName });
    await expect(existing).toBeVisible({ timeout: 15_000 });
    await existing.check();
    await page.getByRole("button", { name: "Connect learner" }).click();
  }
  await page.waitForURL(/\/claim\/[^/]+\/setup|\/account\/dashboard/, { timeout: 30_000 });
  if (!pathname(page).includes("/setup")) return;

  const displaySaved = page.getByTestId("display-name-saved");
  if (!(await displaySaved.isVisible().catch(() => false))) {
    const saveName = page.getByRole("button", { name: "Save display name" });
    if (await saveName.isVisible().catch(() => false)) {
      await saveName.click();
      await expect(displaySaved).toBeVisible({ timeout: 15_000 });
    }
  }

  const saveConsent = page.getByTestId("consent-save-btn");
  if (await saveConsent.isVisible().catch(() => false)) {
    await setConsentSwitches(page);
    await saveConsent.click();
    await expect(page.getByTestId("consent-saved-indicator").first()).toBeVisible({
      timeout: 20_000,
    });
  }
}

async function allowLessonConsent(page: Page, learnerProfileId: string): Promise<void> {
  await page.goto(`/account/children/${learnerProfileId}/consent`);
  assertStillOnPreview(page);
  const online = page.getByRole("switch", { name: "Allow online sessions" });
  if (!(await online.isVisible().catch(() => false))) {
    await page.getByRole("button", { name: /Preview Tutor/i }).click();
  }
  await expect(online).toBeVisible({ timeout: 20_000 });
  const changed = await setConsentSwitches(page);
  if (changed) {
    await page.getByTestId("parent-consent-save-btn").click();
    await expect(page.getByTestId("parent-consent-saved-alert")).toBeVisible({
      timeout: 20_000,
    });
  }
}

/** Online sessions, plus audio, board, and notes — notes are not drafted when notes are off. */
async function setConsentSwitches(page: Page): Promise<boolean> {
  const names = [
    "Allow online sessions",
    "Allow session audio recording",
    "Allow whiteboard recording",
    "Allow session notes",
  ];
  let changed = false;
  for (const name of names) {
    const sw = page.getByRole("switch", { name, exact: true });
    await expect(sw).toBeVisible({ timeout: 15_000 });
    const on = (await sw.getAttribute("aria-checked")) === "true";
    if (!on) {
      await sw.click();
      changed = true;
    }
  }
  return changed;
}

function learnerRosterLink(page: Page, learnerName: string) {
  return page.getByRole("link", { name: learnerName });
}
