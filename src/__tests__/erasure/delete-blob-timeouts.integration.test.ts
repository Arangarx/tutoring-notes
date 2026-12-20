/**
 * @jest-environment node
 *
 * When list, events fetch, or delete surfaces the withTimeout error, tutor
 * delete returns the incomplete error and keeps the student and session rows.
 * Fake-timer proof that those hangs hit withTimeout lives in
 * `src/lib/erasure/delete-timeouts.test.ts` (Prisma cannot run under fake clocks).
 *
 * Harness is off so list/fetch/delete go through the real wrappers.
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

const mockList = jest.fn();
const mockDel = jest.fn();

jest.mock("@vercel/blob", () => ({
  list: (...args: unknown[]) => mockList(...args),
  del: (...args: unknown[]) => mockDel(...args),
  head: jest.fn(),
  getDownloadUrl: (url: string) => url,
}));

const mockFetchPrivateBlobBytes = jest.fn();

jest.mock("@/lib/blob", () => {
  const actual = jest.requireActual("@/lib/blob") as typeof import("@/lib/blob");
  return {
    ...actual,
    fetchPrivateBlobBytes: (...args: unknown[]) => mockFetchPrivateBlobBytes(...args),
    deleteBlob: (...args: unknown[]) => mockDel(...args),
  };
});

import { db } from "@/lib/db";
import { deleteStudent } from "@/app/admin/students/[id]/actions";
import { uniq } from "../helpers/unique-test-token";
import { gatedTutorServerSession } from "../helpers/gated-tutor-session";
import { TEST_BLOB_STORE } from "../helpers/owned-blob-urls";

const STORE = TEST_BLOB_STORE;
const INCOMPLETE = "Some data remains. Delete again to finish.";

async function seedTutorStudentSession(eventsBlobUrl: string) {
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
      eventsBlobUrl,
      endedAt: new Date("2026-12-01T00:00:00.000Z"),
    },
  });
  return { tutor, student, session };
}

beforeEach(() => {
  mockGetServerSession.mockReset();
  mockList.mockReset();
  mockDel.mockReset();
  mockFetchPrivateBlobBytes.mockReset();
  mockList.mockResolvedValue({ blobs: [], hasMore: false });
  mockDel.mockResolvedValue(undefined);
  mockFetchPrivateBlobBytes.mockResolvedValue({
    buffer: Buffer.from("{}"),
    contentType: "application/json",
  });
  delete process.env.PLAYWRIGHT_TEST;
  delete process.env.BLOB_HARNESS_LOCAL;
  process.env.BLOB_READ_WRITE_TOKEN = "vercel_blob_rw_abc_notasecret";
});

afterAll(async () => {
  await db.$disconnect();
});

describe("tutor delete blob IO timeouts", () => {
  it("returns the incomplete error and keeps rows when a list page times out", async () => {
    const { student, session } = await seedTutorStudentSession(
      "https://placeholder.example/events.json"
    );
    mockList.mockRejectedValue(new Error("blob list timed out"));

    const result = await deleteStudent(student.id);

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe(INCOMPLETE);
    expect(await db.student.findUnique({ where: { id: student.id } })).not.toBeNull();
    expect(await db.whiteboardSession.findUnique({ where: { id: session.id } })).not.toBeNull();
  });

  it("returns the incomplete error and keeps rows when an events fetch times out", async () => {
    const eventsUrl = `${STORE}/whiteboard-sessions/admin/stu/1730000000000-events.json`;
    const { student, session } = await seedTutorStudentSession(eventsUrl);
    mockFetchPrivateBlobBytes.mockRejectedValue(new Error("blob fetch timed out"));

    const result = await deleteStudent(student.id);

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe(INCOMPLETE);
    expect(await db.student.findUnique({ where: { id: student.id } })).not.toBeNull();
    expect(await db.whiteboardSession.findUnique({ where: { id: session.id } })).not.toBeNull();
  });

  it("returns the incomplete error and keeps rows when a blob delete times out", async () => {
    const { student, session } = await seedTutorStudentSession(
      "https://placeholder.example/events.json"
    );
    const recordingUrl = `${STORE}/sessions/${student.id}/1730000000000-rec.webm`;
    mockList.mockImplementation(async (opts: { prefix?: string }) => {
      if (opts.prefix === `sessions/${student.id}/`) {
        return {
          blobs: [
            {
              url: recordingUrl,
              pathname: `sessions/${student.id}/1730000000000-rec.webm`,
              size: 4,
            },
          ],
          hasMore: false,
        };
      }
      return { blobs: [], hasMore: false };
    });
    mockDel.mockRejectedValue(new Error("blob delete timed out"));

    const result = await deleteStudent(student.id);

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe(INCOMPLETE);
    expect(await db.student.findUnique({ where: { id: student.id } })).not.toBeNull();
    expect(await db.whiteboardSession.findUnique({ where: { id: session.id } })).not.toBeNull();
  });
});
