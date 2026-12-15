import { expect, test, type Page, type Request } from "@playwright/test";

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

    // The dashboard heading is the settled marker. SessionProvider can still
    // be resolving /api/auth/session, and that response rewrites the cookie
    // with a fresh throttle and the old subject. Listen before login: Resource
    // Timing lists a request only after it finishes, so a finished entry can
    // be older than one that is still open. Leave only after every
    // admin-document session read that started after the baseline has finished.
    await waitForAuthSessionSettled(page, async () => {
      await loginEphemeralAdminWith2fa(page, ephemeral);
      await expectAdminDashboard(page);
    });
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

function isAuthSessionUrl(url: string): boolean {
  try {
    return new URL(url).pathname === "/api/auth/session";
  } catch {
    return false;
  }
}

/**
 * `trigger` performs the login that lands on /admin. Listeners attach first.
 * A request counts only when it starts at or after `baselineMs` and its
 * document is exactly /admin (login and 2FA session reads do not).
 * Settlement is "at least one such read finished, and none are still open."
 */
async function waitForAuthSessionSettled(
  page: Page,
  trigger: () => Promise<void>,
): Promise<void> {
  const baselineMs = Date.now();
  let inflight = 0;
  let completed = 0;
  const tracked = new WeakSet<Request>();

  const accept = (req: Request): boolean => {
    if (!isAuthSessionUrl(req.url())) return false;
    try {
      if (new URL(req.frame().url()).pathname !== "/admin") return false;
    } catch {
      return false;
    }
    // timing().startTime is epoch ms once the browser has it. On the request
    // event it is often -1 or 0, which is not a clock reading. The listener
    // is the baseline: anything observed here started after we armed.
    const started = req.timing().startTime;
    if (started > 1_000_000_000_000 && started < baselineMs) return false;
    return true;
  };

  const onRequest = (req: Request) => {
    if (!accept(req)) return;
    tracked.add(req);
    inflight += 1;
  };
  const onSettled = (req: Request) => {
    if (!tracked.has(req)) return;
    inflight -= 1;
    completed += 1;
  };

  page.on("request", onRequest);
  page.on("requestfinished", onSettled);
  page.on("requestfailed", onSettled);
  try {
    await trigger();
    await expect
      .poll(() => completed > 0 && inflight === 0, { timeout: 15_000 })
      .toBe(true);
  } finally {
    page.off("request", onRequest);
    page.off("requestfinished", onSettled);
    page.off("requestfailed", onSettled);
  }
}

async function readBrowserSession(
  page: import("@playwright/test").Page
): Promise<Record<string, unknown>> {
  return page.evaluate(async () => {
    const res = await fetch("/api/auth/session", { cache: "no-store" });
    return res.json();
  });
}
