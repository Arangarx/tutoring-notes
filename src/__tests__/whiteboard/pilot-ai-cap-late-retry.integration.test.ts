/**
 * @jest-environment node
 *
 * triggerNotesGenerationAction and kickSessionChunksAction stay ungated
 * immediately after End. More than 15 minutes later they honor the AI cap.
 */

jest.mock("next/navigation", () => {
  const { nextNavigationMock } = require("../helpers/next-navigation-mock");
  return nextNavigationMock({
  __esModule: true,
  redirect: (url: string) => {
    const err = new Error(`NEXT_REDIRECT to ${url}`);
    (err as Error & { digest: string }).digest = `NEXT_REDIRECT;${url}`;
    throw err;
  },
  notFound: () => {
    throw new Error("NEXT_NOT_FOUND");
  },
  });
});

const mockGetServerSession = jest.fn();
jest.mock("next-auth", () => ({
  getServerSession: (...args: unknown[]) => mockGetServerSession(...args),
}));
jest.mock("@/auth-options", () => ({ authOptions: {} }));

const enqueueNotesReduceMock = jest.fn();
jest.mock("@/lib/recording/notes-enqueue", () => {
  const actual = jest.requireActual("@/lib/recording/notes-enqueue");
  return {
    ...actual,
    enqueueNotesReduce: (...args: unknown[]) => enqueueNotesReduceMock(...args),
  };
});

const enqueueChunkTranscribeMock = jest.fn();
jest.mock("@/lib/recording/chunk-transcribe-enqueue", () => ({
  __esModule: true,
  enqueueChunkTranscribe: (...args: unknown[]) => enqueueChunkTranscribeMock(...args),
}));

import { randomBytes } from "node:crypto";
import { db } from "@/lib/db";
import {
  kickSessionChunksAction,
  triggerNotesGenerationAction,
} from "@/app/admin/students/[id]/whiteboard/notes-actions";
import { uniq } from "../helpers/unique-test-token";
import { gatedTutorServerSession } from "../helpers/gated-tutor-session";
import { TEST_BLOB_STORE } from "../helpers/owned-blob-urls";

const PILOT_LIMIT =
  "You've reached today's usage limit for the pilot. You can start a new session tomorrow.";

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
  enqueueNotesReduceMock.mockReset();
  enqueueNotesReduceMock.mockResolvedValue(undefined);
  enqueueChunkTranscribeMock.mockReset();
  enqueueChunkTranscribeMock.mockResolvedValue(undefined);
});

async function seedEnded(endedAt: Date) {
  const tutor = await db.adminUser.create({
    data: {
      email: `${uniq("ai-late")}@example.com`,
      role: "TUTOR",
      approvalStatus: "APPROVED",
      emailVerifiedAt: new Date("2026-01-01"),
      tutorTimezone: "America/Denver",
    },
  });
  mockGetServerSession.mockResolvedValue(gatedTutorServerSession(tutor.email));
  const student = await db.student.create({
    data: { name: "Late child", adminUserId: tutor.id },
  });
  const session = await db.whiteboardSession.create({
    data: {
      adminUserId: tutor.id,
      studentId: student.id,
      sessionPhase: "ACTIVE",
      sessionMode: "LIVE",
      eventsBlobUrl: `${TEST_BLOB_STORE}/whiteboard-sessions/${student.id}/events.json`,
      endedAt,
      durationSeconds: 600,
    },
  });
  await db.costEvent.create({
    data: {
      kind: "WHISPER_TRANSCRIPTION",
      model: "whisper-1",
      estimatedCostUsd: "10.000000",
      adminUserId: tutor.id,
      whiteboardSessionId: session.id,
    },
  });
  await db.transcriptChunk.create({
    data: {
      sessionId: session.id,
      chunkBlobUrl: `${TEST_BLOB_STORE}/sessions/${student.id}/chunk.webm`,
      recordingTimeOffsetMs: 0,
      status: "pending",
      streamId: "tutor:mic",
    },
  });
  return session;
}

describe("late retry of automatic notes paths", () => {
  it("lets the automatic end-of-session trigger and kick run over cap within 15 minutes", async () => {
    const session = await seedEnded(new Date());
    const triggered = await triggerNotesGenerationAction(session.id);
    expect(triggered).toEqual({ ok: true });
    expect(enqueueNotesReduceMock).toHaveBeenCalledWith(session.id);

    const kicked = await kickSessionChunksAction(session.id);
    expect(kicked.kicked).toBeGreaterThanOrEqual(1);
    expect(enqueueChunkTranscribeMock).toHaveBeenCalled();
  });

  it("blocks trigger and kick over cap when the session ended more than 15 minutes ago", async () => {
    const session = await seedEnded(new Date(Date.now() - 16 * 60 * 1000));
    const triggered = await triggerNotesGenerationAction(session.id);
    expect(triggered).toEqual({ ok: false, error: PILOT_LIMIT });
    expect(enqueueNotesReduceMock).not.toHaveBeenCalled();

    const kicked = await kickSessionChunksAction(session.id);
    expect(kicked).toEqual({ kicked: 0, refused: 0 });
    expect(enqueueChunkTranscribeMock).not.toHaveBeenCalled();
  });
});
