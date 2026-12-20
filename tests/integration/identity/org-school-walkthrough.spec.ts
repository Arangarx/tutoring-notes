import { expect, test, type Page } from "@playwright/test";

import { TAG } from "../../test-tags";
import { bindKnownClaimToken, ensureParentForClaimWizard } from "./claim-wizard.helpers";
import { claimNewChildAndSavePrivacy } from "./claim-family.helpers";
import { TEST_PARENT } from "./identity.helpers";
import { withPrisma } from "../../helpers/with-prisma";
import { deleteOwnedStudents } from "./harness.helpers";
import {
  createOrgAsOperator,
  invitePath,
  sendStaffInvite,
  uniqueOrgName,
} from "./org-staff.helpers";
import {
  TEST_2FA_TUTOR,
  generateTotpCode,
  seedEnrolled2faTutor,
  submitTotpOnVerifyPage,
} from "./tutor-2fa-login.helpers";

const { authStatePath } = require("../../../scripts/pw-stack.cjs");

const OPERATOR_STATE = authStatePath("tutor.json");
const PARENT_STATE = authStatePath("parent.json");
const EMPTY_STATE = { cookies: [] as [], origins: [] as [] };

/**
 * Smokebook item 10. Theme readability stays human-only.
 * The claim-invite URL is not stored in the harness mailbox, so the family
 * opens a known token bound to the invite the owner just sent.
 * Remove-cancel runs before Open room so the member is not in a live session.
 */
test.describe("school walkthrough", { tag: [TAG.ORG, TAG.WB_PRESENCE] }, () => {
  test.use({ storageState: OPERATOR_STATE });

  test("owner, instructor, and family walk a first day through Open room", async ({
    page,
    browser,
  }) => {
    test.setTimeout(360_000);
    const stamp = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
    const orgName = uniqueOrgName();
    const given = `Ada${stamp}`;
    const family = `Lane${stamp}`;
    const fullName = `${given} ${family}`;
    let organizationId = "";
    let instructorId = "";

    const instructorContext = await browser.newContext({ storageState: EMPTY_STATE });
    const instructorPage = await instructorContext.newPage();
    page.setDefaultNavigationTimeout(45_000);
    instructorPage.setDefaultNavigationTimeout(45_000);

    try {
      const seeded = await seedEnrolled2faTutor();
      instructorId = seeded.adminUserId;

      await page.goto("/admin/orgs");
      await expect(page.getByText("New organization", { exact: true })).toBeVisible();
      await expect(page.getByText("Organization name", { exact: true })).toBeVisible();
      await expect(page.getByText("Time zone", { exact: true })).toBeVisible();
      await expect(page.getByText("Owner email", { exact: true })).toBeVisible();
      await expect(page.getByTestId("org-timezone")).toHaveValue("America/Denver");

      organizationId = await createOrgAsOperator(page, orgName);
      await expect(page.getByTestId("org-status")).toContainText(/pending/i);
      await page.goto("/admin/orgs");
      await expect(page.getByTestId(`org-operator-link-${organizationId}`)).toContainText("Pending");
      await page.getByTestId(`org-operator-link-${organizationId}`).click();
      await page.getByRole("button", { name: "Activate organization" }).click();
      await expect(page.getByTestId("org-status")).toHaveText("This organization is active.", {
        timeout: 30_000,
      });

      const inviteUrl = await sendStaffInvite(
        page,
        organizationId,
        TEST_2FA_TUTOR.email,
        "Instructor"
      );
      const inviteRow = page
        .getByTestId("org-invites")
        .getByRole("listitem")
        .filter({ hasText: TEST_2FA_TUTOR.email });
      await expect(inviteRow).toContainText("Instructor");

      await expect(page.getByText("Add a learner and send the claim email.")).toBeVisible();
      await page.getByTestId("org-learner-given").fill(given);
      await page.getByTestId("org-learner-family").fill(family);
      await page.getByTestId("org-learner-brief").fill("First week");
      await page.getByTestId("org-learner-email").fill(TEST_PARENT.email);
      await page.getByTestId("org-invite-for-parent").click();
      await page.getByRole("button", { name: "Add learner", exact: true }).click();
      await expect(page.getByTestId("org-learner-records").getByText(fullName)).toBeVisible({
        timeout: 30_000,
      });
      await expect(page.getByTestId("org-learner-records").getByText(TEST_PARENT.email)).toBeVisible();

      await acceptInstructorInvite(instructorPage, inviteUrl);

      await page.goto(`/admin/organization/${organizationId}`);
      await expect(page.getByRole("link", { name: "Organization", exact: true })).toBeVisible();
      await expect(page.getByTestId("org-schedule-week")).toHaveText(/\(America\/Denver\)$/);
      await page.getByRole("button", { name: "New session" }).click();
      await expect(page.getByRole("heading", { name: "Schedule session" })).toBeVisible();
      await expect(page.getByTestId("schedule-instructor")).toContainText("Choose an instructor");
      await expect(page.getByTestId("schedule-instructor-required")).toHaveText(
        "Choose an instructor."
      );
      await expect(page.getByTestId("schedule-save-session")).toBeDisabled();
      await expect(page.getByTestId("schedule-timezone-note")).toHaveText(
        "Times are in America/Denver."
      );

      await page.getByTestId("schedule-instructor").click();
      await page.getByRole("option", { name: "Playwright 2FA Tutor" }).click();
      await expect(page.getByTestId("schedule-save-session")).toBeEnabled();
      await page.locator("#schedule-student").click();
      await page.getByRole("option", { name: fullName, exact: true }).click();
      await page.locator("#schedule-subject").fill("Algebra");
      const when = uniqueDenverSlot();
      await page.locator("#schedule-date").fill(when.date);
      await page.locator("#schedule-start").fill(when.time);
      await page.getByTestId("schedule-save-session").click();
      const createForm = page.getByTestId("schedule-create-form");
      const overlap = page.getByTestId("schedule-overlap-warning");
      await expect(async () => {
        if (await overlap.isVisible()) {
          await createForm.getByRole("button", { name: "Close", exact: true }).click();
        }
        await expect(createForm).toBeHidden({ timeout: 1_000 });
      }).toPass({ timeout: 30_000 });

      const card = page
        .getByTestId(/^org-appointment-[0-9a-f-]{36}$/i)
        .filter({ hasText: fullName });
      await expect(card).toContainText("Instructor:");
      await expect(card).toContainText("Playwright 2FA Tutor");
      await expect(card).toContainText(`Learner: ${fullName}`);
      const appointmentId = ((await card.getAttribute("data-testid")) ?? "").replace(
        "org-appointment-",
        ""
      );
      expect(appointmentId).toMatch(/^[0-9a-f-]{36}$/i);

      await openInstructorSchedule(instructorPage);
      await expect(instructorPage.getByRole("link", { name: "Schedule", exact: true })).toBeVisible();
      await expect(
        instructorPage.getByRole("link", { name: "Organization", exact: true })
      ).toHaveCount(0);
      await instructorPage.getByTestId("schedule-agenda-tab").click();
      await expect(
        instructorPage.getByTestId("schedule-session-name").filter({ hasText: fullName })
      ).toBeVisible({ timeout: 30_000 });
      const openRoom = instructorPage.getByTestId(`open-scheduled-room-${appointmentId}`);
      await expect(openRoom).toBeDisabled();
      await expect(
        instructorPage.getByTestId(`open-scheduled-room-reason-${appointmentId}`)
      ).toHaveText(`${fullName} hasn't connected their Mynk account yet.`);

      await page.goto(`/admin/organization/${organizationId}`);
      await page.getByTestId(`org-remove-${instructorId}`).click();
      const removeDialog = page.getByTestId(`org-remove-${instructorId}-dialog`);
      await expect(removeDialog.getByRole("heading", { name: "Remove this person" })).toBeVisible();
      await page.getByTestId(`org-remove-${instructorId}-cancel`).click();
      await expect(removeDialog).toBeHidden();
      await expect(page.getByTestId("org-members").getByText(TEST_2FA_TUTOR.email)).toBeVisible();

      const studentId = await withPrisma(async (prisma) => {
        const student = await prisma.student.findFirst({
          where: { organizationId, name: fullName, parentEmail: TEST_PARENT.email },
          select: { id: true },
        });
        if (!student) throw new Error("Add learner did not store the organization student.");
        return student.id;
      });
      await ensureParentForClaimWizard();
      const rawToken = await bindKnownClaimToken(studentId);
      const familyContext = await browser.newContext({ storageState: PARENT_STATE });
      const familyPage = await familyContext.newPage();
      familyPage.setDefaultNavigationTimeout(45_000);
      try {
        await claimNewChildAndSavePrivacy(familyPage, rawToken);
      } finally {
        await familyContext.close();
      }

      await instructorPage.goto("/admin/schedule");
      await instructorPage.getByTestId("schedule-agenda-tab").click();
      const openAfter = instructorPage.getByTestId(`open-scheduled-room-${appointmentId}`);
      await expect(openAfter).toBeEnabled({ timeout: 30_000 });
      await expect(
        instructorPage.getByTestId(`open-scheduled-room-reason-${appointmentId}`)
      ).toHaveCount(0);
      await openAfter.click();
      await instructorPage.waitForURL(/\/whiteboard\/.+\/workspace/, { timeout: 60_000 });
      await expect(instructorPage.getByRole("heading", { name: "Ready to start?" })).toBeVisible({
        timeout: 90_000,
      });
    } finally {
      await instructorContext.close().catch(() => undefined);
      await withPrisma(async (prisma) => {
        if (organizationId) {
          await deleteOwnedStudents(prisma, { organizationId });
          await prisma.organization.deleteMany({ where: { id: organizationId } });
        }
      });
    }
  });
});

function uniqueDenverSlot(): { date: string; time: string } {
  const dayOffset = 4 + Math.floor(Math.random() * 8);
  const hour = 9 + Math.floor(Math.random() * 7);
  const minute = Math.floor(Math.random() * 12) * 5;
  const instant = new Date(Date.now() + dayOffset * 24 * 60 * 60 * 1000);
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/Denver",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(instant);
  const pick = (type: Intl.DateTimeFormatPartTypes) =>
    parts.find((part) => part.type === type)?.value ?? "";
  return {
    date: `${pick("year")}-${pick("month")}-${pick("day")}`,
    time: `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`,
  };
}

async function acceptInstructorInvite(page: Page, inviteUrl: URL): Promise<void> {
  await page.goto(invitePath(inviteUrl));
  await expect(page.getByTestId("org-invite-role")).toHaveText("Instructor");
  await page.getByTestId("org-invite-sign-in").click();
  await page.waitForURL(/\/login/, { timeout: 30_000 });
  await expect(page.locator("#email")).toBeVisible({ timeout: 30_000 });
  await expect(page.locator("#email")).toHaveValue(TEST_2FA_TUTOR.email, { timeout: 15_000 });
  await page.locator("#password").fill(TEST_2FA_TUTOR.password);
  await page.getByRole("button", { name: /^(sign in|log in)$/i }).click();
  await page.waitForURL(/\/org-invite\//, { timeout: 30_000 });
  await page.getByRole("button", { name: "Accept invitation" }).click();
  await page.waitForURL(/\/org-invite\/accepted/, { timeout: 30_000 });
}

async function openInstructorSchedule(page: Page): Promise<void> {
  await page.goto("/admin/schedule");
  await page.waitForURL(/\/admin\/(schedule|settings\/2fa\/verify)/, { timeout: 30_000 });
  if (!page.url().includes("/schedule")) {
    await submitTotpOnVerifyPage(page, generateTotpCode(TEST_2FA_TUTOR.totpSecret));
    await page.waitForURL(
      (url) => url.pathname === "/admin/students" || url.pathname.startsWith("/admin/schedule"),
      { timeout: 30_000 }
    );
  }
  if (!page.url().includes("/admin/schedule")) {
    await page.goto("/admin/schedule");
  }
  await expect(page.getByTestId("schedule-page")).toBeVisible();
}
