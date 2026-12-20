/**
 * @jest-environment node
 *
 * Single-session delete: events.json that lives under the tutor/student
 * prefix is not found by the session prefix listing. After transient reads
 * hit the cap the file must still be deleted. Oracle is the harness store.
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

jest.mock("next/cache", () => ({
  revalidatePath: jest.fn(),
}));

const mockGetServerSession = jest.fn();

jest.mock("next-auth", () => ({
  getServerSession: (...args: unknown[]) => mockGetServerSession(...args),
}));

jest.mock("@/auth-options", () => ({ authOptions: {} }));

jest.mock("@/lib/blob", () => {
  const actual = jest.requireActual("@/lib/blob") as typeof import("@/lib/blob");
  return {
    ...actual,
    fetchPrivateBlobBytes: jest.fn(async () => {
      throw new Error("HTTP 500");
    }),
  };
});

import { db } from "@/lib/db";
import { deleteWhiteboardSessionAndDataAction } from "@/app/admin/students/[id]/whiteboard/notes-actions";
import {
  harnessBlobUrl,
  harnessStoreList,
  harnessStorePut,
  resetHarnessStore,
} from "@/lib/blob-harness";
import { uniq } from "../helpers/unique-test-token";
import { gatedTutorServerSession } from "../helpers/gated-tutor-session";

const ORIGIN = "http://localhost:3220";

function listedKeys(): string[] {
  return harnessStoreList("").map((item) => item.key);
}

beforeAll(() => {
  process.env.PLAYWRIGHT_TEST = "1";
  process.env.BLOB_HARNESS_LOCAL = "1";
  process.env.NEXTAUTH_URL = ORIGIN;
});

beforeEach(() => {
  mockGetServerSession.mockReset();
  resetHarnessStore();
});

afterAll(async () => {
  await db.$disconnect();
});

describe("session delete events.json after the transient cap", () => {
  it("deletes events.json under the tutor/student prefix and removes the session rows", async () => {
    const tutor = await db.adminUser.create({
      data: {
        email: `${uniq("tutor")}@example.com`,
        role: "TUTOR",
        approvalStatus: "APPROVED",
        emailVerifiedAt: new Date("2026-01-01"),
      },
    });
    const student = await db.student.create({
      data: { name: `Learner ${uniq()}`, adminUserId: tutor.id },
    });
    mockGetServerSession.mockResolvedValue(gatedTutorServerSession(tutor.email));

    const session = await db.whiteboardSession.create({
      data: {
        adminUserId: tutor.id,
        studentId: student.id,
        consentAcknowledged: true,
        eventsBlobUrl: "https://placeholder.example/events.json",
        endedAt: new Date("2026-12-01T00:00:00.000Z"),
      },
    });
    const eventsKey = `whiteboard-sessions/${tutor.id}/${student.id}/${session.id}-events.json`;
    harnessStorePut(eventsKey, Buffer.from("{}"), "application/json");
    const eventsUrl = harnessBlobUrl(ORIGIN, eventsKey);
    await db.whiteboardSession.update({
      where: { id: session.id },
      data: { eventsBlobUrl: eventsUrl },
    });
    await db.sessionConsentSnapshot.create({
      data: {
        whiteboardSessionId: session.id,
        allowLiveSession: true,
        allowAudioRecording: true,
        allowWhiteboardRecording: true,
        allowNoteSending: true,
      },
    });

    const warn = jest.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const result = await deleteWhiteboardSessionAndDataAction(session.id);
      expect(result).toEqual({ ok: true });
      expect(listedKeys()).not.toContain(eventsKey);
      expect(await db.whiteboardSession.findUnique({ where: { id: session.id } })).toBeNull();
      const lines = warn.mock.calls.map((call) => String(call[0]));
      expect(lines.some((line) => line.includes("action=events_permanent"))).toBe(true);
    } finally {
      warn.mockRestore();
    }
  });
});
