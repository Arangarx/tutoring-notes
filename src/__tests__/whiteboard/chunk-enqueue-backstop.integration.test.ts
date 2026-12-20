/**
 * @jest-environment node
 *
 * ACTIVE-session chunk enqueue refuses new work once spend reaches 5× the
 * AI cap, logs reason=backstop, and does not touch workers.
 */

jest.mock("next/navigation", () => {
  const { nextNavigationMock } = require("../helpers/next-navigation-mock");
  return nextNavigationMock({
  __esModule: true,
  notFound: () => {
    throw new Error("NEXT_NOT_FOUND");
  },
  redirect: (url: string) => {
    throw new Error(`NEXT_REDIRECT:${url}`);
  },
  });
});

const mockGetServerSession = jest.fn();
jest.mock("next-auth", () => ({
  getServerSession: (...args: unknown[]) => mockGetServerSession(...args),
}));
jest.mock("@/auth-options", () => ({ authOptions: {} }));

const enqueueChunkTranscribeMock = jest.fn();
jest.mock("@/lib/recording/chunk-transcribe-enqueue", () => ({
  __esModule: true,
  enqueueChunkTranscribe: (...args: unknown[]) => enqueueChunkTranscribeMock(...args),
}));

import { randomBytes } from "node:crypto";
import { db } from "@/lib/db";
import { enqueueChunkTranscriptionAction } from "@/app/admin/students/[id]/whiteboard/actions";
import { uniq } from "../helpers/unique-test-token";
import { gatedTutorServerSession } from "../helpers/gated-tutor-session";
import { TEST_BLOB_STORE } from "../helpers/owned-blob-urls";

const prevKey = process.env.TOTP_ENCRYPTION_KEY;
const prevCap = process.env.TUTOR_DAILY_AI_USD_CAP;

beforeAll(() => {
  process.env.TOTP_ENCRYPTION_KEY = randomBytes(32).toString("base64url");
  process.env.TUTOR_DAILY_AI_USD_CAP = "10";
});

afterAll(async () => {
  if (prevKey === undefined) delete process.env.TOTP_ENCRYPTION_KEY;
  else process.env.TOTP_ENCRYPTION_KEY = prevKey;
  if (prevCap === undefined) delete process.env.TUTOR_DAILY_AI_USD_CAP;
  else process.env.TUTOR_DAILY_AI_USD_CAP = prevCap;
  await db.$disconnect();
});

beforeEach(() => {
  enqueueChunkTranscribeMock.mockReset();
  enqueueChunkTranscribeMock.mockResolvedValue(undefined);
});

describe("chunk enqueue AI backstop", () => {
  it("refuses a new chunk enqueue over $50 and does not touch the worker", async () => {
    const tutor = await db.adminUser.create({
      data: {
        email: `${uniq("backstop")}@example.com`,
        role: "TUTOR",
        approvalStatus: "APPROVED",
        emailVerifiedAt: new Date("2026-01-01"),
      },
    });
    mockGetServerSession.mockResolvedValue(gatedTutorServerSession(tutor.email));
    const student = await db.student.create({
      data: { name: "Backstop child", adminUserId: tutor.id },
    });
    const session = await db.whiteboardSession.create({
      data: {
        adminUserId: tutor.id,
        studentId: student.id,
        sessionPhase: "ACTIVE",
        sessionMode: "LIVE",
        eventsBlobUrl: `${TEST_BLOB_STORE}/whiteboard-sessions/${student.id}/events.json`,
      },
    });
    await db.costEvent.create({
      data: {
        kind: "WHISPER_TRANSCRIPTION",
        model: "whisper-1",
        estimatedCostUsd: "50.000000",
        adminUserId: tutor.id,
        whiteboardSessionId: session.id,
      },
    });

    const logs: string[] = [];
    const spy = jest.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
      logs.push(args.map(String).join(" "));
    });
    await enqueueChunkTranscriptionAction(session.id, {
      chunkBlobUrl: `${TEST_BLOB_STORE}/sessions/${student.id}/chunk.webm`,
      recordingTimeOffsetMs: 0,
    });
    spy.mockRestore();

    expect(enqueueChunkTranscribeMock).not.toHaveBeenCalled();
    expect(
      logs.some(
        (line) =>
          line.includes("action=refused") &&
          line.includes("reason=backstop") &&
          line.includes("surface=enqueue")
      )
    ).toBe(true);
  });

  it("still enqueues an ACTIVE-session chunk when spend is between $10 and $50", async () => {
    const tutor = await db.adminUser.create({
      data: {
        email: `${uniq("backstop-ok")}@example.com`,
        role: "TUTOR",
        approvalStatus: "APPROVED",
        emailVerifiedAt: new Date("2026-01-01"),
      },
    });
    mockGetServerSession.mockResolvedValue(gatedTutorServerSession(tutor.email));
    const student = await db.student.create({
      data: { name: "Backstop under child", adminUserId: tutor.id },
    });
    const session = await db.whiteboardSession.create({
      data: {
        adminUserId: tutor.id,
        studentId: student.id,
        sessionPhase: "ACTIVE",
        sessionMode: "LIVE",
        eventsBlobUrl: `${TEST_BLOB_STORE}/whiteboard-sessions/${student.id}/events.json`,
      },
    });
    await db.costEvent.create({
      data: {
        kind: "WHISPER_TRANSCRIPTION",
        model: "whisper-1",
        estimatedCostUsd: "25.000000",
        adminUserId: tutor.id,
        whiteboardSessionId: session.id,
      },
    });

    await enqueueChunkTranscriptionAction(session.id, {
      chunkBlobUrl: `${TEST_BLOB_STORE}/sessions/${student.id}/chunk.webm`,
      recordingTimeOffsetMs: 0,
    });

    expect(enqueueChunkTranscribeMock).toHaveBeenCalled();
  });
});
