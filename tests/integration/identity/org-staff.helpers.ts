import { expect, type Page } from "@playwright/test";

import { TEST_ADMIN } from "../../visual/helpers";
import { waitForHarnessMail } from "./harness.helpers";

export function uniqueOrgEmail(prefix: string): string {
  return `pw-org-${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}@test.local`;
}

export function uniqueOrgName(): string {
  return `PW Org ${Date.now()} ${Math.random().toString(36).slice(2, 6)}`;
}

export async function createOrgAsOperator(page: Page, name: string): Promise<string> {
  await page.goto("/admin/orgs");
  await page.locator("#org-name").fill(name);
  await page.locator("#org-owner-email").fill(TEST_ADMIN.email);
  await page.getByRole("button", { name: "Create organization" }).click();
  await page.waitForURL(/\/admin\/orgs\/[0-9a-f-]{36}$/i, { timeout: 30_000 });
  await expect(page.getByRole("heading", { name, exact: true })).toBeVisible();
  await expect(page.getByTestId("org-invite-limit")).toHaveText(
    "Staff can send 25 invitations a day."
  );
  return new URL(page.url()).pathname.split("/").pop() ?? "";
}

export async function sendStaffInvite(
  page: Page,
  organizationId: string,
  email: string,
  roleLabel: "Instructor" | "Scheduler"
): Promise<URL> {
  await page.goto(`/admin/organization/${organizationId}`);
  await expect(page.getByTestId("org-invite-form")).toBeVisible();
  const form = page.getByTestId("org-invite-form");
  await form.locator("#org-invite-email").fill(email);
  if (roleLabel === "Scheduler") {
    await form.getByRole("checkbox", { name: "Scheduler" }).click();
    await form.getByRole("checkbox", { name: "Instructor" }).click();
  }
  await page.getByRole("button", { name: "Send invitation" }).click();
  await expect(page.getByTestId("org-invites").getByText(email)).toBeVisible({
    timeout: 30_000,
  });
  return waitForHarnessMail("org-invite", email);
}

export function invitePath(url: URL): string {
  return `${url.pathname}${url.search}`;
}
