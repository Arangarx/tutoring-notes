import { expect, type Page } from "@playwright/test";
import { PrismaClient } from "@prisma/client";

import { readHarnessMailUrl, type HarnessMailKind } from "@/lib/playwright-harness-mail";
import { TEST_ADMIN } from "../../visual/helpers";

const { assertLocalDatabaseUrlForHarness } = require("../../../scripts/wb-regression-local-db.cjs");

export function uniqueOrgEmail(prefix: string): string {
  return `pw-org-${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}@test.local`;
}

export function uniqueOrgName(): string {
  return `PW Org ${Date.now()} ${Math.random().toString(36).slice(2, 6)}`;
}

/** Snapshots and consent rows block session, student, tutor, and organization deletes. */
export async function deleteOwnedStudents(
  prisma: PrismaClient,
  where: { adminUserId: string } | { organizationId: string }
): Promise<void> {
  const students = await prisma.student.findMany({ where, select: { id: true } });
  const studentIds = students.map((student) => student.id);
  if (studentIds.length === 0) return;
  const sessions = await prisma.whiteboardSession.findMany({
    where: { studentId: { in: studentIds } },
    select: { id: true },
  });
  const sessionIds = sessions.map((session) => session.id);
  if (sessionIds.length > 0) {
    await prisma.sessionConsentSnapshot.deleteMany({
      where: { whiteboardSessionId: { in: sessionIds } },
    });
  }
  if ("adminUserId" in where) {
    await prisma.consentRecord.deleteMany({ where: { adminUserId: where.adminUserId } });
  } else {
    await prisma.consentRecord.deleteMany({ where: { organizationId: where.organizationId } });
  }
  await prisma.student.deleteMany({ where: { id: { in: studentIds } } });
}

export async function withPrisma<T>(run: (prisma: PrismaClient) => Promise<T>): Promise<T> {
  assertLocalDatabaseUrlForHarness();
  const prisma = new PrismaClient();
  try {
    return await run(prisma);
  } finally {
    await prisma.$disconnect();
  }
}

export async function waitForHarnessMail(kind: HarnessMailKind, email: string): Promise<URL> {
  for (let attempt = 0; attempt < 40; attempt++) {
    const raw = readHarnessMailUrl(kind, email);
    if (raw) return new URL(raw);
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`No ${kind} link was written for the invited teacher.`);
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
