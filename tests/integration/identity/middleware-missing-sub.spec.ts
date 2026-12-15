/**
 * A deleted-account refresh leaves a signed NextAuth cookie with no `sub`.
 * Middleware must send /admin to /login?callbackUrl=/admin, not 2FA setup.
 *
 * Enrolled in the identity-e2e project by path. tests/test-tags.ts has no auth
 * domain; a whiteboard tag would file this case in the wrong suite.
 */
import { expect, test } from "@playwright/test";

import { signInApprovedTutor } from "../sign-in-approved-tutor";

test.describe("middleware missing subject", () => {
  test("valid session cookie without sub redirects /admin to login, not 2FA setup", async ({
    browser,
  }) => {
    const session = await signInApprovedTutor(
      browser,
      {
        id: "deleted-admin",
        email: "deleted-admin@test.local",
        displayName: "Deleted",
      },
      { omitSub: true },
    );
    const hops: string[] = [];
    session.page.on("response", (response) => {
      const location = response.headers()["location"];
      if (location) hops.push(location);
    });
    session.page.on("framenavigated", (frame) => {
      if (frame === session.page.mainFrame()) hops.push(frame.url());
    });
    try {
      await session.page.goto("/admin", { waitUntil: "commit" }).catch((err: unknown) => {
        if (!String(err).includes("ERR_ABORTED")) throw err;
      });
      await session.page.waitForURL((url) => url.pathname === "/login", { timeout: 15_000 });
      // The setup page sends a subject-less session on to /login, so the final
      // URL is not enough. The redirect chain must never enter 2FA setup.
      expect(hops.join("\n"), "redirect chain").not.toContain("/admin/settings/2fa/setup");
      const url = new URL(session.page.url());
      expect(url.pathname).toBe("/login");
      expect(url.searchParams.get("callbackUrl")).toBe("/admin");
    } finally {
      await session.close();
    }
  });
});
