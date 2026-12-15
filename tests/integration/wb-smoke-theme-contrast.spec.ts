/**
 * Pilot-release smokebook — color-contrast audit in Light and Dark.
 *
 * Surfaces match docs/handoff/PILOT-RELEASE-SMOKE.md. Theme is chosen
 * from the Theme menu (see wb-theme-menu.ts). axe runs with only the
 * `color-contrast` rule.
 *
 * Pairs that were clean on 2026-12-14 assert zero color-contrast
 * violations. Pairs that were not are a ratchet: axe still runs, and
 * the node count must stay above 0 and at or below the recorded number
 * in docs/BACKLOG.md (Bucket B — both-theme color-contrast gaps).
 * Product CSS is not changed here.
 *
 * Gate: npx playwright test tests/integration/wb-smoke-theme-contrast.spec.ts --project=wb-regression
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import AxeBuilder from "@axe-core/playwright";
import { PrismaClient } from "@prisma/client";
import bcrypt from "bcryptjs";
import { type Page, type TestInfo } from "@playwright/test";

import { test, expect } from "./fixtures";
import { TAG } from "../test-tags";
import { ensureTheme, gotoRetry } from "./wb-theme-menu";
import { signInApprovedTutor } from "./sign-in-approved-tutor";
import {
  expandStudentSessionDisclosure,
  OPEN_SESSIONS_DISCLOSURE_TESTID,
  rosterListItem,
} from "./student-session-disclosure.helpers";
import { loginTutorWithPassword, seedUnenrolled2faTutor, TEST_2FA_ENROLL } from "./identity/tutor-2fa-login.helpers";
import { promoteSessionNoteReady } from "./wb-replay-note.helpers";
import { RESUME_GATE_STALENESS_MS } from "@/lib/whiteboard/resume-gate";
import {
  openTutorAndStudent,
  seedWbLiveSyncSession,
  seedWbPendingLiveSyncSession,
  startSessionAsTutor,
} from "./whiteboard-live-sync.helpers";

const { assertLocalDatabaseUrlForHarness } = require("../../scripts/wb-regression-local-db.cjs");

const THEMES = ["light", "dark"] as const;
type ThemeName = (typeof THEMES)[number];

/** One file per Playwright worker so parallel runs do not clobber each other. */
function reportPath(): string {
  const worker = process.env.TEST_WORKER_INDEX ?? "0";
  return path.join(process.env.TEMP ?? os.tmpdir(), `tn-contrast-report-${worker}.json`);
}

/**
 * color-contrast failures re-measured 2026-12-14. Ratchet: 0 < count <= recorded.
 * See docs/BACKLOG.md — Bucket B, both-theme color-contrast gaps.
 */
const KNOWN_CONTRAST_GAPS: Record<string, number> = {
  "student-detail:light": 1,
  "student-detail:dark": 1,
  "open-session-delete:light": 1,
  "open-session-delete:dark": 1,
  "waiting-tutor:light": 1,
  "waiting-student:light": 2,
  "live-chrome-tutor:light": 2,
  "live-chrome-student:light": 3,
  "delete-review:dark": 1,
  "delete-resume-gate:dark": 1,
  "signup:dark": 8,
  "instructor-schedule:light": 6,
  "instructor-schedule:dark": 6,
};

type ContrastHit = {
  selector: string;
  fgColor: string;
  bgColor: string;
  ratio: number | null;
  text: string;
};

type PairReport = {
  surface: string;
  theme: ThemeName;
  violationCount: number;
  incompleteCount: number;
  violations: ContrastHit[];
  error?: string;
};

const pairs: PairReport[] = [];

function writeReport(): void {
  const file = reportPath();
  let existing: PairReport[] = [];
  try {
    const prev = JSON.parse(fs.readFileSync(file, "utf8")) as { pairs?: PairReport[] };
    if (Array.isArray(prev.pairs)) existing = prev.pairs;
  } catch {
    existing = [];
  }
  const byKey = new Map<string, PairReport>();
  for (const pair of existing) byKey.set(`${pair.surface}:${pair.theme}`, pair);
  for (const pair of pairs) byKey.set(`${pair.surface}:${pair.theme}`, pair);
  const body = {
    generatedAt: new Date().toISOString(),
    worker: process.env.TEST_WORKER_INDEX ?? "0",
    knownGaps: KNOWN_CONTRAST_GAPS,
    pairs: [...byKey.values()],
  };
  fs.writeFileSync(file, JSON.stringify(body, null, 2));
}

/** Finite animations must finish. Looping ones never leave "running". */
async function waitForAnimationsToSettle(page: Page): Promise<void> {
  await page.waitForFunction(
    () =>
      document.getAnimations().every((anim) => {
        if (anim.playState !== "running") return true;
        const effect = anim.effect;
        if (effect && "getTiming" in effect) {
          return effect.getTiming().iterations === Infinity;
        }
        return false;
      }),
    undefined,
    { timeout: 5_000 },
  );
}

function textFromHtml(html: string): string {
  return html
    .replace(/<[^>]+>/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 240);
}

async function audit(
  page: Page,
  surface: string,
  theme: ThemeName,
  include?: string,
  options?: { themeAlreadySet?: boolean; ready?: () => Promise<void> }
): Promise<PairReport> {
  if (!options?.themeAlreadySet) await ensureTheme(page, theme);
  if (options?.ready) await options.ready();
  // Resting state. A pointer left on a control paints a hover fill that
  // is not the page a person sees after they move on.
  await page.mouse.move(0, 0);
  await page.evaluate(() => {
    const active = document.activeElement;
    if (active instanceof HTMLElement && active !== document.body) active.blur();
  });
  await waitForAnimationsToSettle(page);
  let builder = new AxeBuilder({ page }).withRules(["color-contrast"]);
  if (include) builder = builder.include(include);
  let report: PairReport;
  try {
    const results = await builder.analyze();
    const violations: ContrastHit[] = [];
    for (const violation of results.violations) {
      for (const node of violation.nodes) {
        const data = node.any.find((check) => check.data && typeof check.data === "object")?.data as
          | { fgColor?: string; bgColor?: string; contrastRatio?: number }
          | undefined;
        const target = Array.isArray(node.target) ? node.target.map(String).join(" ") : String(node.target);
        violations.push({
          selector: target,
          fgColor: data?.fgColor ?? "",
          bgColor: data?.bgColor ?? "",
          ratio: typeof data?.contrastRatio === "number" ? data.contrastRatio : null,
          text: textFromHtml(node.html ?? ""),
        });
      }
    }
    let incompleteCount = 0;
    for (const incomplete of results.incomplete) incompleteCount += incomplete.nodes.length;
    report = {
      surface,
      theme,
      violationCount: violations.length,
      incompleteCount,
      violations,
    };
  } catch (err) {
    report = {
      surface,
      theme,
      violationCount: -1,
      incompleteCount: 0,
      violations: [],
      error: err instanceof Error ? err.message : String(err),
    };
  }
  pairs.push(report);
  writeReport();
  const key = `${surface}:${theme}`;
  const recorded = KNOWN_CONTRAST_GAPS[key];
  // eslint-disable-next-line no-console
  console.log(
    `[contrast] ${key}: ${
      report.error
        ? `ERROR ${report.error}`
        : `${report.violationCount} violation(s), ${report.incompleteCount} incomplete${
            recorded == null ? "" : `, recorded ${recorded}`
          }`
    }`
  );
  expect(report.error, `${key} axe error`).toBeUndefined();
  if (recorded == null) {
    expect(report.violationCount, `${key} color-contrast`).toBe(0);
  } else {
    expect(
      report.violationCount,
      report.violationCount === 0
        ? `${key} gap fixed — remove key and lower to 0`
        : `${key} color-contrast`,
    ).toBeGreaterThan(0);
    expect(
      report.violationCount,
      `${key} regressed past recorded ${recorded}`,
    ).toBeLessThanOrEqual(recorded);
  }
  return report;
}

async function auditBoth(
  page: Page,
  surface: string,
  include?: string,
  ready?: () => Promise<void>
): Promise<void> {
  for (const theme of THEMES) {
    await audit(page, surface, theme, include, { ready });
  }
}

const EMPTY = { cookies: [] as [], origins: [] as [] };

test.describe("pilot smoke both-theme color contrast", {
  tag: [TAG.WB_CHROME, TAG.WB_PRESENCE, TAG.ORG],
}, () => {
  test.afterAll(() => {
    writeReport();
  });

  test("login and signup", async ({ browser }, testInfo: TestInfo) => {
    testInfo.setTimeout(180_000);
    const context = await browser.newContext({ storageState: EMPTY });
    const page = await context.newPage();
    try {
      await gotoRetry(page, "/login");
      // "Welcome back" is also the Suspense shell. Wait for the real form.
      const loginReady = async () => {
        await expect(page.locator("#email")).toBeVisible({ timeout: 30_000 });
      };
      await loginReady();
      await auditBoth(page, "login", undefined, loginReady);

      await gotoRetry(page, "/signup");
      const signupReady = async () => {
        await expect(page.getByRole("button", { name: "Create account" })).toBeVisible({
          timeout: 30_000,
        });
      };
      await signupReady();
      await auditBoth(page, "signup", undefined, signupReady);
    } finally {
      await context.close();
    }
  });

  test("pending approval and two-factor setup", async ({ browser }) => {
    test.setTimeout(180_000);
    const email = `pw-contrast-wait-${Date.now()}@test.local`;
    const password = "ContrastWait!99";
    assertLocalDatabaseUrlForHarness();
    const prisma = new PrismaClient();
    try {
      await prisma.adminUser.create({
        data: {
          email,
          passwordHash: await bcrypt.hash(password, 10),
          displayName: "Contrast Waitlisted",
          role: "TUTOR",
          approvalStatus: "WAITLISTED",
          isTestAccount: false,
          emailVerifiedAt: new Date("2026-01-01"),
        },
      });
    } finally {
      await prisma.$disconnect();
    }

    const pendingCtx = await browser.newContext({ storageState: EMPTY });
    const pendingPage = await pendingCtx.newPage();
    try {
      await loginTutorWithPassword(pendingPage, { email, password });
      await pendingPage.waitForURL(/\/admin\/pending-approval/, { timeout: 30_000 });
      await expect(pendingPage.getByText("Account pending approval")).toBeVisible();
      await auditBoth(pendingPage, "pending-approval");
    } finally {
      await pendingCtx.close();
    }

    await seedUnenrolled2faTutor();
    const tfaCtx = await browser.newContext({ storageState: EMPTY });
    await tfaCtx.clearCookies();
    const tfaPage = await tfaCtx.newPage();
    try {
      await gotoRetry(tfaPage, "/login");
      await expect(tfaPage.locator("#email"), `2FA login url=${tfaPage.url()}`).toBeVisible({
        timeout: 45_000,
      });
      await loginTutorWithPassword(tfaPage, TEST_2FA_ENROLL);
      await tfaPage.waitForURL((url) => url.pathname.startsWith("/admin/settings/2fa/setup"), {
        timeout: 30_000,
      });
      await expect(
        tfaPage.getByRole("heading", { name: "Set up Two-Factor Authentication" })
      ).toBeVisible({ timeout: 30_000 });
      await auditBoth(tfaPage, "two-factor-setup");
    } finally {
      await tfaCtx.close();
    }
  });

  test("waiting rooms and live board chrome", async ({ browser }) => {
    test.setTimeout(300_000);
    const session = await seedWbPendingLiveSyncSession();
    const peers = await openTutorAndStudent(browser, session);
    try {
      await expect(peers.tutorPage.getByTestId("wb-waiting-overlay")).toBeVisible();
      await expect(peers.studentPage.getByTestId("wb-waiting-overlay")).toBeVisible();
      await expect(peers.tutorPage.getByText("Ready to start?")).toBeVisible({ timeout: 30_000 });
      for (const theme of THEMES) {
        await audit(peers.tutorPage, "waiting-tutor", theme, '[data-testid="wb-waiting-overlay"]');
        await audit(
          peers.studentPage,
          "waiting-student",
          theme,
          '[data-testid="wb-waiting-overlay"]'
        );
      }
      await startSessionAsTutor(peers.tutorPage);
      await expect(peers.studentPage.getByTestId("wb-waiting-overlay")).not.toBeVisible({
        timeout: 30_000,
      });
      await expect(peers.tutorPage.getByTestId("mynk-wb-chrome")).toBeVisible();
      await expect(peers.studentPage.getByTestId("mynk-wb-chrome")).toBeVisible();
      for (const theme of THEMES) {
        await audit(peers.tutorPage, "live-chrome-tutor", theme, '[data-testid="mynk-wb-chrome"]');
        await audit(
          peers.studentPage,
          "live-chrome-student",
          theme,
          '[data-testid="mynk-wb-chrome"]'
        );
      }
    } finally {
      await peers.close();
    }
  });

  test("review notes and review delete confirm", async ({ page }) => {
    test.setTimeout(180_000);
    const seeded = await seedWbLiveSyncSession();
    await promoteSessionNoteReady(seeded.whiteboardSessionId);
    assertLocalDatabaseUrlForHarness();
    const prisma = new PrismaClient();
    try {
      await prisma.whiteboardSession.update({
        where: { id: seeded.whiteboardSessionId },
        data: {
          endedAt: new Date(),
          eventsBlobUrl: "http://127.0.0.1:59999/pw-contrast-not-a-blob",
        },
      });
      await prisma.tutorNote.create({
        data: {
          sessionId: seeded.whiteboardSessionId,
          status: "done",
          content: JSON.stringify({
            topics: "Fractions on the number line",
            assessment: "Can place halves",
            nextSteps: "Quarters next",
            links: "",
          }),
          generatedAt: new Date(),
        },
      });
    } finally {
      await prisma.$disconnect();
    }

    await page.goto(
      `/admin/students/${seeded.studentId}/whiteboard/${seeded.whiteboardSessionId}/workspace`,
      { waitUntil: "domcontentloaded" }
    );
    await expect(page.getByTestId("wb-session-review-mode")).toBeVisible({ timeout: 60_000 });
    await expect(page.getByText("Session complete")).toBeVisible({ timeout: 30_000 });
    await expect(page.getByTestId("tutor-notes-section")).toBeVisible({ timeout: 30_000 });
    await auditBoth(page, "review", '[data-testid="wb-session-review-mode"]');

    await page.getByTestId("wb-delete-session").click();
    await expect(page.getByTestId("wb-delete-confirm")).toBeVisible();
    await auditBoth(page, "delete-review", '[data-testid="wb-delete-confirm"]');
    await page.getByTestId("wb-delete-confirm-cancel").click();
  });

  test("resume-gate delete confirm", async ({ page }) => {
    test.setTimeout(180_000);
    const seeded = await seedWbLiveSyncSession();
    assertLocalDatabaseUrlForHarness();
    const prisma = new PrismaClient();
    try {
      await prisma.whiteboardSession.update({
        where: { id: seeded.whiteboardSessionId },
        data: { startedAt: new Date(Date.now() - RESUME_GATE_STALENESS_MS - 60 * 60 * 1000) },
      });
    } finally {
      await prisma.$disconnect();
    }
    await page.goto(
      `/admin/students/${seeded.studentId}/whiteboard/${seeded.whiteboardSessionId}/workspace`,
      { waitUntil: "domcontentloaded" }
    );
    await expect(page.getByTestId("wb-resume-gate")).toBeVisible({ timeout: 30_000 });
    await expect(page.getByTestId("wb-resume-gate-cancel-delete")).toBeEnabled({ timeout: 15_000 });
    await page.getByTestId("wb-resume-gate-cancel-delete").click();
    await expect(page.getByTestId("wb-resume-gate-cancel-delete-confirm")).toBeVisible();
    await auditBoth(
      page,
      "delete-resume-gate",
      '[data-testid="wb-resume-gate-cancel-delete-confirm"]'
    );
    await page.getByTestId("wb-resume-gate-cancel-delete-confirm-cancel").click();
  });

  test("organization page and booking dialog", async ({ browser }) => {
    test.setTimeout(180_000);
    assertLocalDatabaseUrlForHarness();
    const prisma = new PrismaClient();
    const slug = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    let owner: { id: string; email: string; displayName: string | null };
    let orgId: string;
    try {
      owner = await prisma.adminUser.create({
        data: {
          email: `pw-contrast-owner-${slug}@example.com`,
          role: "TUTOR",
          approvalStatus: "APPROVED",
          emailVerifiedAt: new Date("2026-01-01"),
          displayName: "Contrast Owner",
          isTestAccount: false,
        },
        select: { id: true, email: true, displayName: true },
      });
      const org = await prisma.organization.create({
        data: {
          name: `Contrast Org ${slug}`,
          status: "active",
          timezone: "America/Denver",
          createdByOperatorId: "org-operator@example.com",
          members: {
            create: [{ adminUserId: owner.id, roles: ["owner"] }],
          },
        },
        select: { id: true },
      });
      orgId = org.id;
      const ah = await prisma.accountHolder.create({
        data: { email: `pw-contrast-ah-${slug}@example.com`, emailVerifiedAt: new Date() },
      });
      const profile = await prisma.learnerProfile.create({
        data: { accountHolderId: ah.id, displayName: "Casey Lee", isSelfLearner: false },
      });
      const student = await prisma.student.create({
        data: {
          name: "Casey Lee",
          adminUserId: null,
          organizationId: org.id,
          learnerProfileId: profile.id,
          parentEmail: `pw-contrast-parent-${slug}@example.com`,
        },
      });
      await prisma.organizationLearner.create({
        data: {
          studentId: student.id,
          organizationId: org.id,
          givenName: "Casey",
          familyName: "Lee",
          createdByAdminUserId: owner.id,
        },
      });
    } finally {
      await prisma.$disconnect();
    }

    const ownerSession = await signInApprovedTutor(browser, owner!);
    try {
      await ownerSession.page.goto(`/admin/organization/${orgId!}`, {
        waitUntil: "domcontentloaded",
      });
      await expect(ownerSession.page.getByRole("heading", { name: "Appointments" })).toBeVisible({
        timeout: 45_000,
      });
      await auditBoth(ownerSession.page, "org-page");
      // The booking dialog is modal, so the Theme menu is chosen before it opens.
      for (const theme of THEMES) {
        await ensureTheme(ownerSession.page, theme);
        await ownerSession.page.keyboard.press("Escape");
        await ownerSession.page.getByTestId("schedule-new-session").click();
        await expect(
          ownerSession.page.getByRole("heading", { name: "Schedule session" })
        ).toBeVisible();
        await audit(ownerSession.page, "booking-dialog", theme, '[role="dialog"]', {
          themeAlreadySet: true,
        });
        await ownerSession.page.keyboard.press("Escape");
      }
    } finally {
      await ownerSession.close();
    }

  });

  test("student detail", async ({ page }) => {
    test.setTimeout(180_000);
    const seeded = await seedWbLiveSyncSession();
    await page.goto(`/admin/students/${seeded.studentId}`, { waitUntil: "domcontentloaded" });
    await expect(page.getByRole("heading", { name: "Playwright Student" })).toBeVisible({
      timeout: 45_000,
    });
    await auditBoth(page, "student-detail");
  });

  test("open-session delete confirm", async ({ page }) => {
    test.setTimeout(180_000);
    const seeded = await seedWbLiveSyncSession();
    await page.goto(`/admin/students/${seeded.studentId}`, { waitUntil: "domcontentloaded" });
    await expect(page.getByRole("heading", { name: "Playwright Student" })).toBeVisible({
      timeout: 45_000,
    });
    const disclosure = page.getByTestId(OPEN_SESSIONS_DISCLOSURE_TESTID);
    await expect(disclosure).toBeVisible({ timeout: 45_000 });
    for (const theme of THEMES) {
      await ensureTheme(page, theme);
      await expandStudentSessionDisclosure(page, OPEN_SESSIONS_DISCLOSURE_TESTID);
      const item = rosterListItem(page, seeded.whiteboardSessionId);
      await expect(item.getByTestId("roster-resume-session")).toBeVisible({ timeout: 15_000 });
      const confirm = item.getByTestId("roster-cancel-delete-confirm");
      if (!(await confirm.isVisible())) {
        await item.getByTestId("roster-cancel-delete").click();
        await expect(confirm).toBeVisible();
      }
      await audit(page, "open-session-delete", theme, '[data-testid="roster-cancel-delete-confirm"]', {
        themeAlreadySet: true,
      });
      await item.getByTestId("roster-cancel-delete-confirm-cancel").click();
      await expect(confirm).toBeHidden();
    }
  });

  test("instructor schedule", async ({ page }) => {
    test.setTimeout(180_000);
    await page.goto("/admin/schedule", { waitUntil: "domcontentloaded" });
    await expect(page.getByRole("heading", { name: "Schedule", exact: true })).toBeVisible({
      timeout: 45_000,
    });
    await auditBoth(page, "instructor-schedule");
  });
});
