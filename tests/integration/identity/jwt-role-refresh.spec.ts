import { expect, test } from "@playwright/test";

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

    // Drain SessionProvider, then leave the page, before deleting the
    // account. An in-flight /api/auth/session response can rewrite the
    // cookie with a fresh throttle and the old subject.
    await page.waitForLoadState("networkidle");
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

async function readBrowserSession(
  page: import("@playwright/test").Page
): Promise<Record<string, unknown>> {
  return page.evaluate(async () => {
    const res = await fetch("/api/auth/session", { cache: "no-store" });
    return res.json();
  });
}
