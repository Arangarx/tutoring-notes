import { expect, test, type Page } from "@playwright/test";

import {
  deleteAdminUser,
  expectAdminDashboard,
  expectTutorWorkspaceLanding,
  expectUnauthenticatedAdminRedirect,
  expireJwtRoleRefreshThrottle,
  loginEphemeralAdminWith2fa,
  loginHarnessAdmin,
  resolveRoleRefreshAdminId,
  seedEphemeralAdminForDeletion,
  updateAdminUserRole,
} from "./jwt-role-refresh.helpers";

const EMPTY_STATE = { cookies: [] as [], origins: [] as [] };

test.describe("P2-ID-3 — JWT role-refresh in browser", () => {
  test.use({ storageState: EMPTY_STATE });

  test("ADMIN demoted to TUTOR: refresh corrects session routing to tutor workspace", async ({
    page,
  }) => {
    const adminUserId = await resolveRoleRefreshAdminId();

    try {
      await updateAdminUserRole(adminUserId, "ADMIN");
      await loginHarnessAdmin(page);
      await expectAdminDashboard(page);

      await updateAdminUserRole(adminUserId, "TUTOR");
      await expireJwtRoleRefreshThrottle(page.context());

      await page.goto("/admin", { waitUntil: "commit" }).catch((err: unknown) => {
        if (!String(err).includes("ERR_ABORTED")) throw err;
      });
      await expectTutorWorkspaceLanding(page);
    } finally {
      await updateAdminUserRole(adminUserId, "ADMIN");
    }
  });

  test("account deleted: refresh fail-closed invalidates session (redirect to login)", async ({
    page,
  }) => {
    const ephemeral = await seedEphemeralAdminForDeletion();

    await loginEphemeralAdminWith2fa(page, ephemeral);
    await expectAdminDashboard(page);

    // The dashboard heading is the settled marker. SessionProvider can still
    // be resolving /api/auth/session, and that response rewrites the cookie
    // with a fresh throttle and the old subject. Wait for that response (or
    // for resource timing that says it already finished), then leave the page.
    await waitForAuthSessionSettled(page);
    await page.goto("about:blank");

    await deleteAdminUser(ephemeral.adminUserId);
    await expireJwtRoleRefreshThrottle(page.context());

    await page.goto("/admin", { waitUntil: "commit" }).catch((err: unknown) => {
      if (!String(err).includes("ERR_ABORTED")) throw err;
    });
    await expectUnauthenticatedAdminRedirect(page);

    const sessionBody = await readBrowserSession(page);
    expect(sessionBody).toEqual({});
  });
});

async function waitForAuthSessionSettled(page: Page): Promise<void> {
  const pending = page.waitForResponse(
    (response) => {
      try {
        return new URL(response.url()).pathname === "/api/auth/session";
      } catch {
        return false;
      }
    },
    { timeout: 15_000 },
  );
  // Only the latest /api/auth/session resource counts. An earlier finished
  // request on this document must not settle a later one that is still open.
  const latest = await page.evaluate(() => {
    let latestStart = -1;
    let latestEnd = -1;
    for (const entry of performance.getEntriesByType("resource")) {
      try {
        if (new URL(entry.name).pathname !== "/api/auth/session") continue;
        const timing = entry as PerformanceResourceTiming;
        if (timing.startTime >= latestStart) {
          latestStart = timing.startTime;
          latestEnd = timing.responseEnd;
        }
      } catch {
        // Ignore a resource name that is not a URL.
      }
    }
    return { seen: latestStart >= 0, finished: latestEnd > 0 };
  });
  if (latest.seen && latest.finished) {
    void pending.catch(() => undefined);
    return;
  }
  await pending;
}

async function readBrowserSession(
  page: import("@playwright/test").Page
): Promise<Record<string, unknown>> {
  return page.evaluate(async () => {
    const res = await fetch("/api/auth/session", { cache: "no-store" });
    return res.json();
  });
}
