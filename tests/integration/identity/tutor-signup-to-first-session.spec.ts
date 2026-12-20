import { expect, test } from "@playwright/test";

import { PLAYWRIGHT_HARNESS_EMAIL_OTP } from "@/lib/otp-challenge";
import { TAG } from "../../test-tags";
import { bindKnownClaimToken, ensureParentForClaimWizard } from "./claim-wizard.helpers";
import { claimNewChildAndSavePrivacy } from "./claim-family.helpers";
import { TEST_PARENT } from "./identity.helpers";
import { withPrisma } from "../../helpers/with-prisma";
import { deleteOwnedStudents, waitForHarnessMail } from "./harness.helpers";
import { openTutorApprovals } from "./tutor-approvals.helpers";
import { submitEmailOtpOnSetupPage } from "./tutor-email-2fa-login.helpers";
import { loginTutorWithPassword } from "./tutor-2fa-login.helpers";

const { authStatePath } = require("../../../scripts/pw-stack.cjs");

const PARENT_STATE = authStatePath("parent.json");
const EMPTY_STATE = { cookies: [] as [], origins: [] as [] };
const TUTOR_PASSWORD = "SignupWalk!99";

/**
 * Smokebook item 9, in order. Theme readability stays human-only.
 * The claim-invite URL is not written to the harness mailbox (the row stores
 * only a hash), so after "Invitation sent" the test binds a known token to
 * that invite and the family opens it.
 */
test.describe("new tutor, signup through a first student", { tag: [TAG.WB_PRESENCE] }, () => {
  test.use({ storageState: EMPTY_STATE });

  test("a new tutor signs up, gets approved, finishes email two-factor, and reaches Ready to start?", async ({
    page,
    browser,
  }) => {
    test.setTimeout(240_000);
    page.setDefaultNavigationTimeout(45_000);
    const stamp = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
    const email = `pw-signup-first-${stamp}@test.local`;
    const childName = `Ada ${stamp}`;
    let tutorId = "";

    try {
      await page.goto("/signup");
      await expect(page.getByText("Create your account", { exact: true })).toBeVisible();
      await page.locator("#signup-email").fill(email);
      await page.locator("#signup-password").fill(TUTOR_PASSWORD);
      await page.locator("#signup-password-confirm").fill(TUTOR_PASSWORD);
      await page.locator("#signup-displayName").fill("PW First Tutor");
      await page.getByRole("button", { name: "Create account" }).click();

      await page.waitForURL(/\/verify-tutor-email/, { timeout: 30_000 });
      await expect(page.getByText("Confirm your email", { exact: true })).toBeVisible();
      await expect(page.getByText("We sent a confirmation link to your inbox.")).toBeVisible();

      const verifyUrl = await waitForHarnessMail("tutor-verify", email);
      await page.goto(`${verifyUrl.pathname}${verifyUrl.search}`);
      await page.waitForURL(/\/login\?/, { timeout: 30_000 });

      await loginTutorWithPassword(page, { email, password: TUTOR_PASSWORD });
      await page.waitForURL(/\/admin\/pending-approval/, { timeout: 30_000 });
      await expect(page.getByText("Account pending approval")).toBeVisible();
      await expect(page.getByText(/is pending operator approval/i)).toBeVisible();

      await page.goto("/admin/students");
      await page.waitForURL(/\/admin\/pending-approval/, { timeout: 30_000 });
      await expect(page.getByText("Account pending approval")).toBeVisible();
      await expect(page.getByText("Add a learner")).toHaveCount(0);

      tutorId = await withPrisma(async (prisma) => {
        const tutor = await prisma.adminUser.findUnique({
          where: { email },
          select: { id: true },
        });
        if (!tutor) throw new Error("Signup did not create the tutor.");
        return tutor.id;
      });

      const operator = await browser.newContext({ storageState: authStatePath("tutor.json") });
      const operatorPage = await operator.newPage();
      try {
        await openTutorApprovals(operatorPage);
        const row = operatorPage
          .getByTestId("tutor-approvals-pending")
          .getByTestId(`tutor-approval-row-${tutorId}`);
        await expect(row.getByText(email)).toBeVisible();
        const approve = row.getByTestId("tutor-approve-button");
        const approved = row.getByTestId("tutor-approval-outcome-approved");
        const approvedList = operatorPage.getByTestId("tutor-approvals-approved");
        // Approve is in the SSR HTML, so a pre-hydration click does nothing.
        // A successful approve revalidates the page and can remove the pending
        // row before the in-row "Approved" label is observed.
        await expect(async () => {
          if (await approved.isVisible()) {
            await expect(approved).toHaveText("Approved");
            return;
          }
          if (await approvedList.getByText(email).isVisible()) return;
          await approve.click();
          await expect(async () => {
            if (await approved.isVisible()) return;
            if (await approvedList.getByText(email).isVisible()) return;
            throw new Error("approval not visible yet");
          }).toPass({ timeout: 4_000 });
        }).toPass({ timeout: 20_000 });
      } finally {
        await operator.close();
      }

      await page.context().clearCookies();
      await loginTutorWithPassword(page, { email, password: TUTOR_PASSWORD });
      await page.waitForURL(/\/admin\/settings\/2fa\/setup/, { timeout: 30_000 });
      await expect(
        page.getByRole("heading", { name: "Set up Two-Factor Authentication" })
      ).toBeVisible();
      await expect(page.getByText("Email code")).toBeVisible();
      await page.getByRole("button", { name: "Set up with email" }).click();
      await expect(page.getByText(/We sent a 6-digit code to/)).toBeVisible({ timeout: 15_000 });
      await submitEmailOtpOnSetupPage(page, PLAYWRIGHT_HARNESS_EMAIL_OTP);
      await page.waitForURL((url) => url.pathname === "/admin/students", { timeout: 30_000 });

      const addCard = page.locator("#add-learner-card");
      await expect(addCard.getByText("Add a learner", { exact: true })).toBeVisible();
      await addCard.getByRole("radio", { name: "Child learner" }).check();
      await addCard.locator("#desktop-inviteEmail").fill(TEST_PARENT.email);
      await addCard.locator("#desktop-childIdentifier").fill(childName);
      await addCard.getByRole("button", { name: "Add learner & send invite" }).click();
      await expect(
        page.getByText("Invitation sent. They can approve the connection from their email.")
      ).toBeVisible({ timeout: 30_000 });

      const studentId = await withPrisma(async (prisma) => {
        const student = await prisma.student.findFirst({
          where: { adminUserId: tutorId, name: childName, parentEmail: TEST_PARENT.email },
          select: { id: true },
        });
        if (!student) throw new Error("Add learner did not store the student.");
        return student.id;
      });

      await page.getByRole("link", { name: childName }).click();
      await page.waitForURL(new RegExp(`/admin/students/${studentId}$`), { timeout: 30_000 });
      await expect(page.getByRole("button", { name: "Start session" })).toHaveCount(0);

      await ensureParentForClaimWizard();
      const rawToken = await bindKnownClaimToken(studentId);
      const family = await browser.newContext({ storageState: PARENT_STATE });
      const familyPage = await family.newPage();
      try {
        await claimNewChildAndSavePrivacy(familyPage, rawToken);
      } finally {
        await family.close();
      }

      await page.goto(`/admin/students/${studentId}`);
      await page.getByTestId("start-whiteboard-session-btn").click();
      await expect(page.getByRole("heading", { name: "Ready to start?" })).toBeVisible({
        timeout: 90_000,
      });
    } finally {
      await withPrisma(async (prisma) => {
        if (tutorId) {
          await deleteOwnedStudents(prisma, { adminUserId: tutorId });
          await prisma.adminUser.deleteMany({ where: { id: tutorId } });
        } else {
          await prisma.adminUser.deleteMany({ where: { email } });
        }
      });
    }
  });
});
