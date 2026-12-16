/**
 * OAuth connect/callback session guards.
 *
 * A deleted-account refresh used to leave getServerSession as a truthy `{}`
 * (RSC strips `expires` off `{ expires }` and still returns the object).
 * `if (!session)` does not catch that, and calendar callback then wrote a
 * row with adminUserId null. These tests require an email and, except for the
 * legacy env admin, a resolved admin. An empty or sub-less session writes
 * nothing. The env admin (id "admin" and ADMIN_EMAIL) keeps the null-owner write
 * only when no AdminUser row has that email. A row for the email writes nothing
 * and the callback redirects to /login.
 */

import { jest, describe, it, expect, beforeEach, afterEach } from "@jest/globals";
import type { NextRequest } from "next/server";

type DbSpies = {
  deleteMany: jest.Mock;
  create: jest.Mock;
  upsert: jest.Mock;
};

function spies(): DbSpies {
  const stored = (globalThis as { __oauthDbSpies?: DbSpies }).__oauthDbSpies;
  if (!stored) throw new Error("oauth db spies were not installed");
  return stored;
}

/** App Router getServerSession shape when the session callback returned `{ expires }`. */
const EMPTY_SESSION = {};

/** Session callback shape before the RSC `delete body.expires` step. */
const EXPIRES_ONLY_SESSION = { expires: "2099-01-01T00:00:00.000Z" };

function asNextRequest(path: string, cookie?: string): NextRequest {
  const url = new URL(path, "http://localhost:3000");
  const headers = new Headers({ host: "localhost:3000" });
  if (cookie) headers.set("cookie", cookie);
  return {
    nextUrl: url,
    headers,
    url: url.toString(),
  } as unknown as NextRequest;
}

async function connectCookie(provider: "gmail" | "calendar", adminUserId: string) {
  process.env.NEXTAUTH_SECRET = "oauth-guard-test-secret";
  const { beginOAuthConnect } = await import("@/lib/oauth-connect-state");
  const fallback =
    provider === "gmail" ? "/admin/settings/email" : "/admin/settings/integrations";
  const allowed =
    provider === "gmail" ? [fallback] : [fallback, "/admin/schedule"];
  const begun = await beginOAuthConnect({
    provider,
    adminUserId,
    returnTo: fallback,
    allowedReturnTo: allowed,
    fallback,
    secret: process.env.NEXTAUTH_SECRET,
  });
  return {
    pathSuffix: `state=${encodeURIComponent(begun.state)}`,
    cookie: `${begun.cookie.name}=${begun.cookie.value}`,
  };
}

function installOauthMocks(session: unknown, admin: { id: string; email: string } | null = null) {
  process.env.NEXTAUTH_SECRET = "oauth-guard-test-secret";
  const deleteMany = jest.fn(async () => ({ count: 0 }));
  const create = jest.fn(async () => ({ id: "row" }));
  const upsert = jest.fn(async () => ({ id: "row" }));
  (globalThis as { __oauthDbSpies?: DbSpies }).__oauthDbSpies = {
    deleteMany: deleteMany as unknown as jest.Mock,
    create: create as unknown as jest.Mock,
    upsert: upsert as unknown as jest.Mock,
  };

  const connection = { deleteMany, create, upsert };
  const gated =
    session && typeof session === "object" && "user" in session && session.user
      ? {
          ...session,
          user: {
            twoFactorVerified: true,
            isTestAccount: false,
            isImpersonating: false,
            ...(session.user as object),
          },
        }
      : session;
  jest.doMock("next-auth", () => ({
    getServerSession: jest.fn(async () => gated),
  }));
  jest.doMock("@/auth-options", () => ({ authOptions: {} }));
  jest.doMock("@/lib/env", () => ({
    env: {
      GOOGLE_CLIENT_ID: "test-client-id",
      GOOGLE_CLIENT_SECRET: "test-client-secret",
      ADMIN_EMAIL,
      ADMIN_PASSWORD: "replace-me",
    },
  }));
  jest.doMock("@/lib/public-url", () => ({
    getRequestBaseUrlSafe: () => "http://localhost:3000",
  }));
  jest.doMock("@/lib/auth-db", () => ({
    getAdminByEmail: jest.fn(async () =>
      admin
        ? {
            approvalStatus: "APPROVED",
            emailVerifiedAt: new Date("2026-01-01T00:00:00.000Z"),
            ...admin,
          }
        : null
    ),
  }));
  jest.doMock("@/lib/calendar/google-calendar-connect-backfill", () => ({
    syncUpcomingUnsyncedScheduledSessions: jest.fn(async () => undefined),
  }));
  jest.doMock("@/lib/db", () => ({
    db: {
      oAuthCalendarConnection: connection,
      oAuthEmailConnection: connection,
      $transaction: async (fn: (tx: { oAuthCalendarConnection: typeof connection }) => Promise<unknown>) =>
        fn({ oAuthCalendarConnection: connection }),
    },
    withDbRetry: async <T,>(fn: () => Promise<T>) => fn(),
  }));

  jest.spyOn(global, "fetch").mockImplementation(async (input) => {
    const url = String(input);
    if (url.includes("oauth2.googleapis.com/token")) {
      return Response.json({ refresh_token: "rtok", access_token: "atok" });
    }
    if (url.includes("/oauth2/v2/userinfo")) {
      return Response.json({ email: "intruder@example.com" });
    }
    return new Response("unexpected", { status: 500 });
  });
}

function expectLoginRedirect(res: Response) {
  expect(res.status).toBeGreaterThanOrEqual(300);
  expect(res.status).toBeLessThan(400);
  expect(new URL(res.headers.get("location") ?? "http://invalid").pathname).toBe("/login");
}

function expectNoDbWrite() {
  const db = spies();
  expect(db.deleteMany).not.toHaveBeenCalled();
  expect(db.create).not.toHaveBeenCalled();
  expect(db.upsert).not.toHaveBeenCalled();
}

beforeEach(() => {
  jest.resetModules();
});

afterEach(() => {
  jest.restoreAllMocks();
  delete (globalThis as { __oauthDbSpies?: DbSpies }).__oauthDbSpies;
});

describe("calendar/gmail session guards — empty session is unauthorized", () => {
  it("calendar connect redirects an empty session to /login", async () => {
    installOauthMocks(EMPTY_SESSION);
    const { GET } = await import("@/app/api/auth/calendar/connect/route");
    const res = await GET(asNextRequest("/api/auth/calendar/connect"));
    expectLoginRedirect(res);
  });

  it("calendar connect redirects an expires-only session to /login", async () => {
    installOauthMocks(EXPIRES_ONLY_SESSION);
    const { GET } = await import("@/app/api/auth/calendar/connect/route");
    const res = await GET(asNextRequest("/api/auth/calendar/connect"));
    expectLoginRedirect(res);
  });

  it("calendar callback does not write when the session has no email", async () => {
    installOauthMocks(EMPTY_SESSION);
    const { GET } = await import("@/app/api/auth/calendar/callback/route");
    const res = await GET(asNextRequest("/api/auth/calendar/callback?code=abc"));
    expectLoginRedirect(res);
    expectNoDbWrite();
  });

  it("calendar callback does not write when the email has no admin row", async () => {
    installOauthMocks({ user: { email: "ghost@example.com" } }, null);
    const { GET } = await import("@/app/api/auth/calendar/callback/route");
    const res = await GET(asNextRequest("/api/auth/calendar/callback?code=abc"));
    expectLoginRedirect(res);
    expectNoDbWrite();
  });

  it("gmail connect redirects an empty session to /login", async () => {
    installOauthMocks(EMPTY_SESSION);
    const { GET } = await import("@/app/api/auth/gmail/connect/route");
    const res = await GET(asNextRequest("/api/auth/gmail/connect"));
    expectLoginRedirect(res);
  });

  it("gmail callback redirects an empty session to /login and does not write", async () => {
    installOauthMocks(EMPTY_SESSION);
    const { GET } = await import("@/app/api/auth/gmail/callback/route");
    const res = await GET(asNextRequest("/api/auth/gmail/callback?code=abc"));
    expectLoginRedirect(res);
    expectNoDbWrite();
  });

  it("gmail callback does not write when the email has no admin row", async () => {
    installOauthMocks({ user: { email: "ghost@example.com" } }, null);
    const { GET } = await import("@/app/api/auth/gmail/callback/route");
    const res = await GET(asNextRequest("/api/auth/gmail/callback?code=abc"));
    expectLoginRedirect(res);
    expectNoDbWrite();
  });
});

const ADMIN_EMAIL = "admin@example.com";
const ADMIN_ROW = { id: "admin-1", email: "tutor@example.com" };
const TUTOR_SESSION = { user: { id: "admin-1", email: "tutor@example.com" } };
const ENV_ADMIN_SESSION = { user: { id: "admin", email: ADMIN_EMAIL } };
/** Same email as ADMIN_EMAIL, but no subject — deleted-account shape. */
const SUBLESS_ADMIN_EMAIL_SESSION = { user: { email: ADMIN_EMAIL } };
/** Email matches a real AdminUser; the session subject is someone else. */
const ID_MISMATCH_SESSION = { user: { id: "other-session", email: ADMIN_ROW.email } };
/** Env-admin email that also has a DB row. The null-owner write must not win. */
const ENV_ADMIN_ROW = { id: "real-row", email: ADMIN_EMAIL };

function expectGoogleAuthorizeRedirect(res: Response) {
  expect(res.status).toBeGreaterThanOrEqual(300);
  expect(res.status).toBeLessThan(400);
  const location = new URL(res.headers.get("location") ?? "http://invalid");
  expect(location.hostname).toBe("accounts.google.com");
  expect(location.pathname).toBe("/o/oauth2/v2/auth");
}

function expectConnectedRedirect(res: Response, connected: string) {
  expect(res.status).toBeGreaterThanOrEqual(300);
  expect(res.status).toBeLessThan(400);
  const location = new URL(res.headers.get("location") ?? "http://invalid");
  expect(location.pathname).not.toBe("/login");
  expect(location.searchParams.get("connected")).toBe(connected);
}

describe("calendar/gmail session guards — positive controls", () => {
  it("calendar connect sends a resolved admin to Google", async () => {
    installOauthMocks(TUTOR_SESSION, ADMIN_ROW);
    const { GET } = await import("@/app/api/auth/calendar/connect/route");
    const res = await GET(asNextRequest("/api/auth/calendar/connect"));
    expectGoogleAuthorizeRedirect(res);
    expectNoDbWrite();
  });

  it("gmail connect sends a resolved admin to Google", async () => {
    installOauthMocks(TUTOR_SESSION, ADMIN_ROW);
    const { GET } = await import("@/app/api/auth/gmail/connect/route");
    const res = await GET(asNextRequest("/api/auth/gmail/connect"));
    expectGoogleAuthorizeRedirect(res);
    expectNoDbWrite();
  });

  it("calendar callback upserts the connection for the resolved admin", async () => {
    installOauthMocks(TUTOR_SESSION, ADMIN_ROW);
    const minted = await connectCookie("calendar", "admin-1");
    const { GET } = await import("@/app/api/auth/calendar/callback/route");
    const res = await GET(
      asNextRequest(`/api/auth/calendar/callback?code=abc&${minted.pathSuffix}`, minted.cookie)
    );
    expectConnectedRedirect(res, "google_calendar");
    expect(spies().upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { provider_adminUserId: { provider: "google", adminUserId: "admin-1" } },
        create: expect.objectContaining({ adminUserId: "admin-1", provider: "google" }),
      }),
    );
  });

  it("gmail callback creates the connection for the resolved admin", async () => {
    installOauthMocks(TUTOR_SESSION, ADMIN_ROW);
    const minted = await connectCookie("gmail", "admin-1");
    const { GET } = await import("@/app/api/auth/gmail/callback/route");
    const res = await GET(
      asNextRequest(`/api/auth/gmail/callback?code=abc&${minted.pathSuffix}`, minted.cookie)
    );
    expectConnectedRedirect(res, "gmail");
    expect(spies().deleteMany).toHaveBeenCalledWith({
      where: { provider: "gmail", adminUserId: "admin-1" },
    });
    expect(spies().create).toHaveBeenCalledWith({
      data: expect.objectContaining({ adminUserId: "admin-1", provider: "gmail" }),
    });
  });
});

describe("calendar/gmail session guards — env admin null-owner", () => {
  it("calendar callback writes a null-owner row for the env admin", async () => {
    installOauthMocks(ENV_ADMIN_SESSION, null);
    const minted = await connectCookie("calendar", "admin");
    const { GET } = await import("@/app/api/auth/calendar/callback/route");
    const res = await GET(
      asNextRequest(`/api/auth/calendar/callback?code=abc&${minted.pathSuffix}`, minted.cookie)
    );
    expectConnectedRedirect(res, "google_calendar");
    expect(spies().upsert).not.toHaveBeenCalled();
    expect(spies().deleteMany).toHaveBeenCalledWith({
      where: { provider: "google", adminUserId: null },
    });
    expect(spies().create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        provider: "google",
        adminUserId: null,
        refreshToken: "rtok",
      }),
    });
  });

  it("gmail callback writes a null-owner row for the env admin", async () => {
    installOauthMocks(ENV_ADMIN_SESSION, null);
    const minted = await connectCookie("gmail", "admin");
    const { GET } = await import("@/app/api/auth/gmail/callback/route");
    const res = await GET(
      asNextRequest(`/api/auth/gmail/callback?code=abc&${minted.pathSuffix}`, minted.cookie)
    );
    expectConnectedRedirect(res, "gmail");
    expect(spies().deleteMany).toHaveBeenCalledWith({
      where: { provider: "gmail", adminUserId: null },
    });
    expect(spies().create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        provider: "gmail",
        adminUserId: null,
        refreshToken: "rtok",
      }),
    });
  });

  it("calendar callback does not write for a sub-less session even when the email is ADMIN_EMAIL", async () => {
    installOauthMocks(SUBLESS_ADMIN_EMAIL_SESSION, null);
    const { GET } = await import("@/app/api/auth/calendar/callback/route");
    const res = await GET(asNextRequest("/api/auth/calendar/callback?code=abc"));
    expectLoginRedirect(res);
    expectNoDbWrite();
  });

  it("gmail callback does not write for a sub-less session even when the email is ADMIN_EMAIL", async () => {
    installOauthMocks(SUBLESS_ADMIN_EMAIL_SESSION, null);
    const { GET } = await import("@/app/api/auth/gmail/callback/route");
    const res = await GET(asNextRequest("/api/auth/gmail/callback?code=abc"));
    expectLoginRedirect(res);
    expectNoDbWrite();
  });

  it("calendar callback does not write when id is admin but the email is not ADMIN_EMAIL", async () => {
    installOauthMocks({ user: { id: "admin", email: "other@example.com" } }, null);
    const { GET } = await import("@/app/api/auth/calendar/callback/route");
    const res = await GET(asNextRequest("/api/auth/calendar/callback?code=abc"));
    expectLoginRedirect(res);
    expectNoDbWrite();
  });

  it("gmail callback does not write when id is admin but the email is not ADMIN_EMAIL", async () => {
    installOauthMocks({ user: { id: "admin", email: "other@example.com" } }, null);
    const { GET } = await import("@/app/api/auth/gmail/callback/route");
    const res = await GET(asNextRequest("/api/auth/gmail/callback?code=abc"));
    expectLoginRedirect(res);
    expectNoDbWrite();
  });

  it("calendar callback does not write when the email matches an AdminUser but the session id does not", async () => {
    installOauthMocks(ID_MISMATCH_SESSION, ADMIN_ROW);
    const minted = await connectCookie("calendar", "other-session");
    const { GET } = await import("@/app/api/auth/calendar/callback/route");
    const res = await GET(
      asNextRequest(`/api/auth/calendar/callback?code=abc&${minted.pathSuffix}`, minted.cookie)
    );
    expectLoginRedirect(res);
    expectNoDbWrite();
  });

  it("gmail callback does not write when the email matches an AdminUser but the session id does not", async () => {
    installOauthMocks(ID_MISMATCH_SESSION, ADMIN_ROW);
    const minted = await connectCookie("gmail", "other-session");
    const { GET } = await import("@/app/api/auth/gmail/callback/route");
    const res = await GET(
      asNextRequest(`/api/auth/gmail/callback?code=abc&${minted.pathSuffix}`, minted.cookie)
    );
    expectLoginRedirect(res);
    expectNoDbWrite();
  });

  it("calendar callback does not write when the env admin email also has an AdminUser row", async () => {
    installOauthMocks(ENV_ADMIN_SESSION, ENV_ADMIN_ROW);
    const minted = await connectCookie("calendar", "admin");
    const { GET } = await import("@/app/api/auth/calendar/callback/route");
    const res = await GET(
      asNextRequest(`/api/auth/calendar/callback?code=abc&${minted.pathSuffix}`, minted.cookie)
    );
    expectLoginRedirect(res);
    expectNoDbWrite();
  });

  it("gmail callback does not write when the env admin email also has an AdminUser row", async () => {
    installOauthMocks(ENV_ADMIN_SESSION, ENV_ADMIN_ROW);
    const minted = await connectCookie("gmail", "admin");
    const { GET } = await import("@/app/api/auth/gmail/callback/route");
    const res = await GET(
      asNextRequest(`/api/auth/gmail/callback?code=abc&${minted.pathSuffix}`, minted.cookie)
    );
    expectLoginRedirect(res);
    expectNoDbWrite();
  });
});
