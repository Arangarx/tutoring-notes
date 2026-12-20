/**
 * @jest-environment node
 *
 * Real tutor API gate (not the test double). A waitlisted or unverified
 * tutor session hitting a tutor route gets JSON 403, never a 307 redirect.
 */
jest.mock("next/navigation", () => {
  const { nextNavigationMock } = require("../helpers/next-navigation-mock");
  return nextNavigationMock({
  __esModule: true,
  notFound: jest.fn(() => {
    throw new Error("NEXT_NOT_FOUND");
  }),
  redirect: jest.fn((url: string) => {
    throw new Error(`NEXT_REDIRECT:${url}`);
  }),
  });
});

const mockGetServerSession = jest.fn();
jest.mock("next-auth", () => ({
  getServerSession: (...args: unknown[]) => mockGetServerSession(...args),
}));
jest.mock("@/auth-options", () => ({ authOptions: {} }));

jest.mock("@vercel/blob/client", () => ({
  __esModule: true,
  handleUpload: jest.fn(async ({ onBeforeGenerateToken }: { onBeforeGenerateToken: Function }) => {
    await onBeforeGenerateToken("sessions/x.webm", JSON.stringify({ kind: "audio", studentId: "stu" }), false);
    return { type: "blob.generate-client-token", clientToken: "tok" };
  }),
}));

import { db } from "@/lib/db";
import { gatedTutorSessionUser } from "../helpers/gated-tutor-session";
import { uniq } from "../helpers/unique-test-token";

type RouteHandler = (req: never, ctx: never) => Promise<Response>;

type RouteCase = {
  name: string;
  load: () => Promise<RouteHandler>;
  request: () => Request;
  ctx?: unknown;
};

const SESSION = "sess_gate";
const STUDENT = "stu_gate";
const RECORDING = "rec_gate";

const ROUTES: RouteCase[] = [
  {
    name: "active-ping",
    load: async () => (await import("@/app/api/whiteboard/[sessionId]/active-ping/route")).POST,
    request: () =>
      new Request(`http://localhost/api/whiteboard/${SESSION}/active-ping`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ active: true }),
      }),
    ctx: { params: Promise.resolve({ sessionId: SESSION }) },
  },
  {
    name: "checkpoint",
    load: async () => (await import("@/app/api/whiteboard/[sessionId]/checkpoint/route")).POST,
    request: () =>
      new Request(`http://localhost/api/whiteboard/${SESSION}/checkpoint`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          batchSeq: 1,
          fromEventIndex: 0,
          toEventIndex: 1,
          eventsJson: "[]",
          boardDocumentJson: { pages: [] },
          schemaVersion: 1,
        }),
      }),
    ctx: { params: Promise.resolve({ sessionId: SESSION }) },
  },
  {
    name: "concat-audio",
    load: async () => (await import("@/app/api/whiteboard/[sessionId]/concat-audio/route")).GET,
    request: () => new Request(`http://localhost/api/whiteboard/${SESSION}/concat-audio`),
    ctx: { params: Promise.resolve({ sessionId: SESSION }) },
  },
  {
    name: "events",
    load: async () => (await import("@/app/api/whiteboard/[sessionId]/events/route")).GET,
    request: () => new Request(`http://localhost/api/whiteboard/${SESSION}/events`),
    ctx: { params: Promise.resolve({ sessionId: SESSION }) },
  },
  {
    name: "math/render",
    load: async () => (await import("@/app/api/whiteboard/[sessionId]/math/render/route")).POST,
    request: () =>
      new Request(`http://localhost/api/whiteboard/${SESSION}/math/render`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ latex: "x" }),
      }),
    ctx: { params: Promise.resolve({ sessionId: SESSION }) },
  },
  {
    name: "session-ended",
    load: async () => (await import("@/app/api/whiteboard/[sessionId]/session-ended/route")).GET,
    request: () => new Request(`http://localhost/api/whiteboard/${SESSION}/session-ended`),
    ctx: { params: Promise.resolve({ sessionId: SESSION }) },
  },
  {
    name: "snapshot",
    load: async () => (await import("@/app/api/whiteboard/[sessionId]/snapshot/route")).GET,
    request: () => new Request(`http://localhost/api/whiteboard/${SESSION}/snapshot`),
    ctx: { params: Promise.resolve({ sessionId: SESSION }) },
  },
  {
    name: "timer-anchor",
    load: async () => (await import("@/app/api/whiteboard/[sessionId]/timer-anchor/route")).GET,
    request: () => new Request(`http://localhost/api/whiteboard/${SESSION}/timer-anchor`),
    ctx: { params: Promise.resolve({ sessionId: SESSION }) },
  },
  {
    name: "tutor-asset",
    load: async () => (await import("@/app/api/whiteboard/[sessionId]/tutor-asset/route")).GET,
    request: () =>
      new Request(
        `http://localhost/api/whiteboard/${SESSION}/tutor-asset?url=${encodeURIComponent("https://example.blob.vercel-storage.com/a.png")}`
      ),
    ctx: { params: Promise.resolve({ sessionId: SESSION }) },
  },
  {
    name: "claim-invites",
    load: async () => (await import("@/app/api/students/[studentId]/claim-invites/route")).POST,
    request: () =>
      new Request(`http://localhost/api/students/${STUDENT}/claim-invites`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ email: "parent@example.com" }),
      }),
    ctx: { params: Promise.resolve({ studentId: STUDENT }) },
  },
  {
    name: "audio/admin",
    load: async () => (await import("@/app/api/audio/admin/[recordingId]/route")).GET,
    request: () => new Request(`http://localhost/api/audio/admin/${RECORDING}`),
    ctx: { params: Promise.resolve({ recordingId: RECORDING }) },
  },
  {
    name: "upload/blob audio",
    load: async () => (await import("@/app/api/upload/blob/route")).POST,
    request: () =>
      new Request("http://localhost/api/upload/blob", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          type: "blob.generate-client-token",
          payload: {
            pathname: "sessions/x.webm",
            clientPayload: JSON.stringify({ kind: "audio", studentId: STUDENT }),
            multipart: false,
          },
        }),
      }),
  },
  {
    name: "upload/blob whiteboard-events",
    load: async () => (await import("@/app/api/upload/blob/route")).POST,
    request: () =>
      new Request("http://localhost/api/upload/blob", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          type: "blob.generate-client-token",
          payload: {
            pathname: `whiteboard-sessions/${STUDENT}/${SESSION}/events.json`,
            clientPayload: JSON.stringify({
              kind: "whiteboard-events",
              whiteboardSessionId: SESSION,
            }),
            multipart: false,
          },
        }),
      }),
  },
];

async function seedTutor(opts: { approvalStatus: "APPROVED" | "WAITLISTED"; verified: boolean }) {
  return db.adminUser.create({
    data: {
      email: `${uniq("gate")}@example.com`,
      role: "TUTOR",
      approvalStatus: opts.approvalStatus,
      emailVerifiedAt: opts.verified ? new Date("2026-01-01") : null,
      displayName: "Gate Tutor",
      isTestAccount: false,
    },
  });
}

function mockTutor(email: string, id: string) {
  mockGetServerSession.mockResolvedValue({
    user: gatedTutorSessionUser(email, { id, name: email }),
    expires: new Date(Date.now() + 60_000).toISOString(),
  });
}

beforeEach(() => {
  mockGetServerSession.mockReset();
  jest.spyOn(console, "info").mockImplementation(() => {});
  jest.spyOn(console, "log").mockImplementation(() => {});
  jest.spyOn(console, "warn").mockImplementation(() => {});
  jest.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe("real tutor API gate", () => {
  jest.setTimeout(60_000);
  it.each([
    { label: "waitlisted", approvalStatus: "WAITLISTED" as const, verified: true },
    { label: "unverified", approvalStatus: "APPROVED" as const, verified: false },
  ])("$label tutor gets JSON 403 on every tutor route", async (who) => {
    const tutor = await seedTutor(who);
    mockTutor(tutor.email, tutor.id);

    for (const route of ROUTES) {
      const handler = await route.load();
      const response = await handler(route.request() as never, route.ctx as never);
      expect({ route: route.name, status: response.status }).toEqual({
        route: route.name,
        status: 403,
      });
      expect(response.status).not.toBe(307);
      const body = (await response.json()) as { error?: string };
      expect(body.error).toBe("forbidden");
    }
  });
});
