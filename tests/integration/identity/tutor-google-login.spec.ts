import { expect, test } from "@playwright/test";

const EMPTY_STATE = { cookies: [] as [], origins: [] as [] };

test.describe("P1-ID-GOOGLE — tutor login Google sign-in UI", () => {
  test.use({ storageState: EMPTY_STATE });

  test("shows Mortensen notice + Sign in with Google when provider configured", async ({
    page,
  }) => {
    await page.goto("/login");
    await page.waitForLoadState("networkidle");

    await expect(
      page.getByText(/Sign-in is securely handled by Mortensen Apps/i)
    ).toBeVisible();
    await expect(
      page.getByRole("button", { name: "Sign in with Google" })
    ).toBeVisible();
  });

  test("Sign in with Google posts to NextAuth and receives the account chooser URL", async ({
    page,
  }) => {
    await page.route("**/accounts.google.com/**", (route) => route.abort());

    await page.goto("/login?callbackUrl=%2Fadmin%2Fstudents");
    await page.waitForLoadState("networkidle");

    const googleButton = page.getByRole("button", { name: "Sign in with Google" });
    await expect(googleButton).toBeVisible();

    // Read the NextAuth JSON from the route handler before the browser
    // follows body.url and the accounts.google.com abort drops the body.
    // `response` keeps Set-Cookie; `body` replaces the decoded text.
    let resolveBody: (value: { url?: string }) => void = () => {};
    let rejectBody: (err: Error) => void = () => {};
    const bodyReady = new Promise<{ url?: string }>((resolve, reject) => {
      resolveBody = resolve;
      rejectBody = reject;
    });
    await page.route("**/api/auth/signin/google", async (route) => {
      if (route.request().method() !== "POST") {
        await route.continue();
        return;
      }
      try {
        const upstream = await route.fetch();
        const text = await upstream.text();
        await route.fulfill({ response: upstream, body: text });
        resolveBody(JSON.parse(text) as { url?: string });
      } catch (err) {
        rejectBody(err instanceof Error ? err : new Error(String(err)));
      }
    });
    await googleButton.click();
    const body = await bodyReady;
    expect(body.url).toBeTruthy();
    const chooser = new URL(body.url!);
    expect(chooser.hostname).toBe("accounts.google.com");
    expect(chooser.searchParams.get("client_id")).toBe(
      "playwright-harness-google-client-id"
    );
    expect(chooser.searchParams.get("redirect_uri")).toContain(
      "/api/auth/callback/google"
    );
    expect(chooser.searchParams.get("scope")?.split(" ") ?? []).toEqual(
      expect.arrayContaining(["openid", "email", "profile"])
    );
    expect(chooser.searchParams.get("prompt")).toBe("select_account");

    const cookies = await page.context().cookies();
    const callback = cookies.find(
      (cookie) =>
        cookie.name === "next-auth.callback-url" ||
        cookie.name.endsWith(".callback-url")
    );
    expect(callback, "next-auth.callback-url cookie").toBeTruthy();
    expect(decodeURIComponent(callback!.value)).toContain("/admin/students");
  });

  test("existing ?error= banners still render", async ({ page }) => {
    await page.goto("/login?error=not_authorized");
    await page.waitForLoadState("networkidle");

    await expect(
      page.getByText(/doesn't have access to Mynk/i)
    ).toBeVisible();
  });
});
