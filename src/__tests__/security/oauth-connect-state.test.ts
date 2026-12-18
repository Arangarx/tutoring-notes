/**
 * @jest-environment node
 *
 * OAuth connect state. Google's token endpoint is the oracle: a callback
 * with a missing, tampered, expired, or cross-user cookie must not exchange
 * a code. A cookie this session just minted must exchange exactly once.
 */
import { NextRequest } from "next/server";

const mockGetServerSession = jest.fn();
jest.mock("next-auth", () => ({
  getServerSession: (...args: unknown[]) => mockGetServerSession(...args),
}));

const mockGetAdminByEmail = jest.fn();
jest.mock("@/lib/auth-db", () => ({
  getAdminByEmail: (...args: unknown[]) => mockGetAdminByEmail(...args),
}));

jest.mock("@/lib/env", () => ({
  env: {
    GOOGLE_CLIENT_ID: "test-google-client-id",
    GOOGLE_CLIENT_SECRET: "test-google-client-secret",
    GMAIL_CONNECT_ALLOWLIST: "",
    ADMIN_EMAIL: "admin@example.com",
    ADMIN_PASSWORD: "replace-me",
  },
}));

jest.mock("@/lib/public-url", () => ({
  getRequestBaseUrlSafe: () => "http://localhost:3000",
}));

const mockDeleteMany = jest.fn();
const mockCreate = jest.fn();
jest.mock("@/lib/db", () => ({
  db: {
    oAuthEmailConnection: {
      deleteMany: (...args: unknown[]) => mockDeleteMany(...args),
      create: (...args: unknown[]) => mockCreate(...args),
    },
  },
  withDbRetry: <T,>(fn: () => Promise<T>) => fn(),
}));

const mockFetch = jest.fn();
global.fetch = mockFetch as typeof fetch;

const SECRET = "oauth-connect-test-secret-32ch";
const ADMIN_ID = "admin-1";

function sessionFor(adminUserId: string) {
  return {
    user: {
      id: adminUserId,
      email: "tutor@example.com",
      isTestAccount: false,
      isImpersonating: false,
      twoFactorVerified: true,
    },
  };
}

function callbackRequest(state: string, cookie?: string): NextRequest {
  const headers = new Headers({ host: "localhost:3000" });
  if (cookie) headers.set("cookie", cookie);
  return new NextRequest(
    `http://localhost:3000/api/auth/gmail/callback?code=oauth-code-123&state=${encodeURIComponent(state)}`,
    { headers }
  );
}

function tokenEndpointCalls(): unknown[][] {
  return mockFetch.mock.calls.filter((call) =>
    String(call[0]).includes("oauth2.googleapis.com/token")
  );
}

beforeEach(() => {
  jest.clearAllMocks();
  process.env.NEXTAUTH_SECRET = SECRET;
  mockGetServerSession.mockResolvedValue(sessionFor(ADMIN_ID));
  mockGetAdminByEmail.mockResolvedValue({
    id: ADMIN_ID,
    email: "tutor@example.com",
    approvalStatus: "APPROVED",
    emailVerifiedAt: new Date("2026-01-01"),
  });
  mockDeleteMany.mockResolvedValue({ count: 0 });
  mockCreate.mockResolvedValue({ id: "conn-1" });
  mockFetch.mockImplementation(async (input: unknown) => {
    const url = String(input);
    if (url.includes("oauth2.googleapis.com/token")) {
      return Response.json({ refresh_token: "rtok", access_token: "atok" });
    }
    if (url.includes("/oauth2/v2/userinfo")) {
      return Response.json({ email: "tutor@example.com" });
    }
    return new Response("unexpected", { status: 500 });
  });
});

describe("gmail callback connect state", () => {
  it("does not call Google's token endpoint when the cookie is missing", async () => {
    const { GET } = await import("@/app/api/auth/gmail/callback/route");
    await GET(callbackRequest("nonce-without-cookie"));
    expect(tokenEndpointCalls()).toHaveLength(0);
  });

  it("does not call Google's token endpoint when the cookie is tampered", async () => {
    const { beginOAuthConnect } = await import("@/lib/oauth-connect-state");
    const begun = await beginOAuthConnect({
      provider: "gmail",
      adminUserId: ADMIN_ID,
      returnTo: "/admin/settings/email",
      allowedReturnTo: ["/admin/settings/email"],
      fallback: "/admin/settings/email",
      secret: SECRET,
    });
    const tampered = `${begun.cookie.name}=${begun.cookie.value.slice(0, -4)}ffff`;
    const { GET } = await import("@/app/api/auth/gmail/callback/route");
    await GET(callbackRequest(begun.state, tampered));
    expect(tokenEndpointCalls()).toHaveLength(0);
  });

  it("does not call Google's token endpoint when the cookie is expired", async () => {
    const { beginOAuthConnect } = await import("@/lib/oauth-connect-state");
    const begun = await beginOAuthConnect({
      provider: "gmail",
      adminUserId: ADMIN_ID,
      returnTo: "/admin/settings/email",
      allowedReturnTo: ["/admin/settings/email"],
      fallback: "/admin/settings/email",
      secret: SECRET,
      nowMs: Date.now() - 11 * 60 * 1000,
    });
    const { GET } = await import("@/app/api/auth/gmail/callback/route");
    await GET(
      callbackRequest(begun.state, `${begun.cookie.name}=${begun.cookie.value}`)
    );
    expect(tokenEndpointCalls()).toHaveLength(0);
  });

  it("does not call Google's token endpoint when the cookie was minted for another user", async () => {
    const { beginOAuthConnect } = await import("@/lib/oauth-connect-state");
    const begun = await beginOAuthConnect({
      provider: "gmail",
      adminUserId: "someone-else",
      returnTo: "/admin/settings/email",
      allowedReturnTo: ["/admin/settings/email"],
      fallback: "/admin/settings/email",
      secret: SECRET,
    });
    const { GET } = await import("@/app/api/auth/gmail/callback/route");
    await GET(
      callbackRequest(begun.state, `${begun.cookie.name}=${begun.cookie.value}`)
    );
    expect(tokenEndpointCalls()).toHaveLength(0);
  });

  it("calls Google's token endpoint once when the cookie matches this session", async () => {
    const { beginOAuthConnect } = await import("@/lib/oauth-connect-state");
    const begun = await beginOAuthConnect({
      provider: "gmail",
      adminUserId: ADMIN_ID,
      returnTo: "/admin/settings/email",
      allowedReturnTo: ["/admin/settings/email"],
      fallback: "/admin/settings/email",
      secret: SECRET,
    });
    const { GET } = await import("@/app/api/auth/gmail/callback/route");
    const res = await GET(
      callbackRequest(begun.state, `${begun.cookie.name}=${begun.cookie.value}`)
    );
    expect(tokenEndpointCalls()).toHaveLength(1);
    expect(res.headers.get("location") ?? "").toContain("/admin/settings/email");
    expect(res.headers.get("set-cookie") ?? "").toMatch(/mynk_oauth_connect=/);
  });

  it("does not call Google's token endpoint when NEXTAUTH_SECRET is missing", async () => {
    delete process.env.NEXTAUTH_SECRET;
    const { GET } = await import("@/app/api/auth/gmail/callback/route");
    const res = await GET(callbackRequest("any-state"));
    expect(tokenEndpointCalls()).toHaveLength(0);
    expect(res.headers.get("location") ?? "").toContain("error=google_oauth_not_configured");
  });
});

function calendarCallbackRequest(state: string, cookie?: string): NextRequest {
  const headers = new Headers({ host: "localhost:3000" });
  if (cookie) headers.set("cookie", cookie);
  return new NextRequest(
    `http://localhost:3000/api/auth/calendar/callback?code=oauth-code-123&state=${encodeURIComponent(state)}`,
    { headers }
  );
}

describe("calendar callback connect state", () => {
  it("does not call Google's token endpoint when the cookie is missing", async () => {
    const { GET } = await import("@/app/api/auth/calendar/callback/route");
    await GET(calendarCallbackRequest("nonce-without-cookie"));
    expect(tokenEndpointCalls()).toHaveLength(0);
  });

  it("does not call Google's token endpoint when the cookie is tampered", async () => {
    const { beginOAuthConnect } = await import("@/lib/oauth-connect-state");
    const begun = await beginOAuthConnect({
      provider: "calendar",
      adminUserId: ADMIN_ID,
      returnTo: "/admin/settings/integrations",
      allowedReturnTo: ["/admin/settings/integrations", "/admin/schedule"],
      fallback: "/admin/settings/integrations",
      secret: SECRET,
    });
    const tampered = `${begun.cookie.name}=${begun.cookie.value.slice(0, -4)}ffff`;
    const { GET } = await import("@/app/api/auth/calendar/callback/route");
    await GET(calendarCallbackRequest(begun.state, tampered));
    expect(tokenEndpointCalls()).toHaveLength(0);
  });

  it("does not call Google's token endpoint when the cookie is expired", async () => {
    const { beginOAuthConnect } = await import("@/lib/oauth-connect-state");
    const begun = await beginOAuthConnect({
      provider: "calendar",
      adminUserId: ADMIN_ID,
      returnTo: "/admin/settings/integrations",
      allowedReturnTo: ["/admin/settings/integrations", "/admin/schedule"],
      fallback: "/admin/settings/integrations",
      secret: SECRET,
      nowMs: Date.now() - 11 * 60 * 1000,
    });
    const { GET } = await import("@/app/api/auth/calendar/callback/route");
    await GET(calendarCallbackRequest(begun.state, `${begun.cookie.name}=${begun.cookie.value}`));
    expect(tokenEndpointCalls()).toHaveLength(0);
  });

  it("does not call Google's token endpoint when the cookie was minted for another user", async () => {
    const { beginOAuthConnect } = await import("@/lib/oauth-connect-state");
    const begun = await beginOAuthConnect({
      provider: "calendar",
      adminUserId: "someone-else",
      returnTo: "/admin/settings/integrations",
      allowedReturnTo: ["/admin/settings/integrations", "/admin/schedule"],
      fallback: "/admin/settings/integrations",
      secret: SECRET,
    });
    const { GET } = await import("@/app/api/auth/calendar/callback/route");
    await GET(calendarCallbackRequest(begun.state, `${begun.cookie.name}=${begun.cookie.value}`));
    expect(tokenEndpointCalls()).toHaveLength(0);
  });

  it("does not call Google's token endpoint when NEXTAUTH_SECRET is missing", async () => {
    delete process.env.NEXTAUTH_SECRET;
    const { GET } = await import("@/app/api/auth/calendar/callback/route");
    const res = await GET(calendarCallbackRequest("any-state"));
    expect(tokenEndpointCalls()).toHaveLength(0);
    expect(res.headers.get("location") ?? "").toContain("error=google_oauth_not_configured");
  });
});
