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

    await deleteAdminUser(ephemeral.adminUserId);
    await expireJwtRoleRefreshThrottle(page.context());

    await page.goto("/admin", { waitUntil: "commit" }).catch((err: unknown) => {
      if (!String(err).includes("ERR_ABORTED")) throw err;
    });
    await expectUnauthenticatedAdminRedirect(page);

    // The admin page's getServerSession sees the cleared token in memory and
    // redirects, but NextAuth's RSC response cannot persist that cookie
    // (setCookie is a no-op). A parallel /api/auth/session can then refresh
    // `_roleCheckedAt` and keep the subject. Re-arm once so the read below is
    // the post-refresh session the browser actually gets.
    let sessionBody = await readBrowserSession(page);
    if (sessionBody.user?.id) {
      await expireJwtRoleRefreshThrottle(page.context());
      sessionBody = await readBrowserSession(page);
    }
    expect(sessionBody.user?.id).toBeFalsy();
  });
});

async function readBrowserSession(
  page: import("@playwright/test").Page
): Promise<{ user?: { id?: string } }> {
  return page.evaluate(async () => {
    const res = await fetch("/api/auth/session", { cache: "no-store" });
    return res.json();
  });
}
