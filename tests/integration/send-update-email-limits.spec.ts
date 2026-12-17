/**
 * Saving a parent email is its own step. Update email accepts only stored
 * contacts, refuses a waitlisted tutor, and stops at the daily cap.
 */

import { expect, test } from "./fixtures";
import { PrismaClient } from "@prisma/client";
import { TAG } from "../test-tags";
import { seedTestAdmin } from "../visual/helpers";

const { authStatePath } = require("../../scripts/pw-stack.cjs");

const UPDATE_CAP_MESSAGE = "You've reached today's limit for update emails. Try again tomorrow.";

test.describe("update email limits", { tag: [TAG.SEC] }, () => {
  test("saves a parent email, then refuses an unknown recipient, the daily cap, and a waitlisted tutor", async ({
    browser,
  }) => {
    test.setTimeout(120_000);
    const adminUserId = await seedTestAdmin();
    const suffix = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
    const savedEmail = `saved-${suffix}@example.com`;
    const stranger = `stranger-${suffix}@example.com`;
    const prisma = new PrismaClient();
    const scopeKey = `update-email:${adminUserId}`;
    try {
      await prisma.adminUser.update({
        where: { id: adminUserId },
        data: { approvalStatus: "APPROVED" },
      });
      await prisma.authThrottle.deleteMany({ where: { scopeKey } });
      const student = await prisma.student.create({
        data: {
          name: `Mail child ${suffix}`,
          adminUserId,
          parentEmail: `original-${suffix}@example.com`,
        },
      });

      const context = await browser.newContext({
        storageState: authStatePath("tutor.json"),
        viewport: { width: 1280, height: 900 },
      });
      try {
        const page = await context.newPage();
        await page.goto(`/admin/students/${student.id}/notes`, { waitUntil: "domcontentloaded" });
        const reminder = page.getByTestId("email-reminder-button");
        await expect(reminder).toBeVisible();
        await expect(async () => {
          await reminder.click();
          await expect(page.getByTestId("save-parent-email-input")).toBeVisible({ timeout: 2_000 });
        }).toPass({ timeout: 20_000 });
        await page.getByTestId("save-parent-email-input").fill(savedEmail);
        await page.getByTestId("save-parent-email-submit").click();
        await expect
          .poll(async () => {
            const row = await prisma.student.findUnique({
              where: { id: student.id },
              select: { parentEmail: true },
            });
            return row?.parentEmail ?? null;
          })
          .toBe(savedEmail);

        const dialog = page.getByTestId("email-reminder-dialog");
        await page.locator("#toEmail").fill(stranger);
        await page.getByRole("button", { name: "Send" }).click();
        await expect(dialog.getByText(/isn't a saved contact/)).toBeVisible();
        expect(
          await prisma.emailMessage.count({
            where: { adminUserId, toEmail: stranger },
          })
        ).toBe(0);

        await page.locator("#toEmail").fill(savedEmail);
        await page.getByRole("button", { name: "Send" }).click();
        await expect(dialog.getByText(/Message saved to outbox|Sent to /)).toBeVisible();
        const sentOnce = await prisma.emailMessage.count({ where: { adminUserId, toEmail: savedEmail } });
        expect(sentOnce).toBe(1);

        await prisma.authThrottle.upsert({
          where: { scopeKey },
          create: {
            scopeKey,
            kind: "update-email",
            requestCount: 20,
            windowResetAt: new Date(Date.now() + 60 * 60 * 1000),
          },
          update: {
            requestCount: 20,
            windowResetAt: new Date(Date.now() + 60 * 60 * 1000),
          },
        });
        await page.getByRole("button", { name: "Send" }).click();
        await expect(dialog.getByText(UPDATE_CAP_MESSAGE)).toBeVisible();
        expect(await prisma.emailMessage.count({ where: { adminUserId, toEmail: savedEmail } })).toBe(1);

        await prisma.adminUser.update({
          where: { id: adminUserId },
          data: { approvalStatus: "WAITLISTED" },
        });
        await prisma.authThrottle.deleteMany({ where: { scopeKey } });
        await page.getByRole("button", { name: "Send" }).click();
        await expect(dialog.getByText(/not yet approved/)).toBeVisible();
      } finally {
        await context.close();
      }
    } finally {
      await prisma.adminUser.update({
        where: { id: adminUserId },
        data: { approvalStatus: "APPROVED" },
      });
      await prisma.authThrottle.deleteMany({ where: { scopeKey } });
      await prisma.$disconnect();
    }
  });
});
