/**
 * @jest-environment node
 *
 * Over the daily AI cap, user-triggered notes re-generation on an ended
 * session is refused with the pilot limit copy and does not call the model.
 * Under the cap those actions proceed. Automatic end-of-session notes still
 * complete when the tutor is over the cap.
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

const transcribeAudioMock = jest.fn();
jest.mock("@/lib/transcribe", () => {
  const actual = jest.requireActual("@/lib/transcribe");
  return {
    ...actual,
    transcribeAudio: (...args: unknown[]) => transcribeAudioMock(...args),
  };
});

const generateSessionNoteMock = jest.fn();
jest.mock("@/lib/ai", () => {
  const actual = jest.requireActual("@/lib/ai");
  return {
    ...actual,
    generateSessionNote: (...args: unknown[]) => generateSessionNoteMock(...args),
  };
});

const enqueueNotesReduceMock = jest.fn();
jest.mock("@/lib/recording/notes-enqueue", () => {
  const actual = jest.requireActual("@/lib/recording/notes-enqueue");
  return {
    ...actual,
    enqueueNotesReduce: (...args: unknown[]) => enqueueNotesReduceMock(...args),
  };
});

import { randomBytes } from "node:crypto";
import { db } from "@/lib/db";
import { generateNotesFromWhiteboardSessionAction } from "@/app/admin/students/[id]/whiteboard/actions";
import {
  regenerateNotesAction,
  triggerNotesGenerationAction,
} from "@/app/admin/students/[id]/whiteboard/notes-actions";
import { processNotesReduceJob } from "@/lib/recording/notes-worker";
import { uniq } from "../helpers/unique-test-token";
import { gatedTutorSessionUser } from "../helpers/gated-tutor-session";
import { TEST_BLOB_STORE } from "../helpers/owned-blob-urls";

const PILOT_LIMIT =
  "You've reached today's usage limit for the pilot. You can start a new session tomorrow.";

const prevKey = process.env.TOTP_ENCRYPTION_KEY;
const prevCap = process.env.TUTOR_DAILY_AI_USD_CAP;
const originalFetch = global.fetch;

beforeAll(() => {
  process.env.TOTP_ENCRYPTION_KEY = randomBytes(32).toString("base64url");
  process.env.TUTOR_DAILY_AI_USD_CAP = "10";
});

afterAll(async () => {
  if (prevKey === undefined) delete process.env.TOTP_ENCRYPTION_KEY;
  else process.env.TOTP_ENCRYPTION_KEY = prevKey;
  if (prevCap === undefined) delete process.env.TUTOR_DAILY_AI_USD_CAP;
  else process.env.TUTOR_DAILY_AI_USD_CAP = prevCap;
  global.fetch = originalFetch;
  await db.$disconnect();
});

beforeEach(() => {
  transcribeAudioMock.mockReset();
  generateSessionNoteMock.mockReset();
  enqueueNotesReduceMock.mockReset();
  enqueueNotesReduceMock.mockResolvedValue(undefined);
  transcribeAudioMock.mockResolvedValue({
    transcript: "We practiced fractions for twenty minutes.",
    durationSeconds: 60,
  });
  generateSessionNoteMock.mockResolvedValue({
    topics: "Fractions",
    homework: "",
    assessment: "On track",
    plan: "Tenths next",
    links: "",
    promptVersion: "v7",
  });
  global.fetch = jest.fn(async () => new Response(Buffer.from("audio-bytes"), { status: 200 })) as unknown as typeof fetch;
});

afterEach(() => {
  global.fetch = originalFetch;
});

function actAs(tutor: { email: string }) {
  mockGetServerSession.mockResolvedValue({
    user: gatedTutorSessionUser(tutor.email),
  });
}

async function seedTutor() {
  return db.adminUser.create({
    data: {
      email: `${uniq("ai-regen")}@example.com`,
      role: "TUTOR",
      approvalStatus: "APPROVED",
      emailVerifiedAt: new Date("2026-01-01"),
      tutorTimezone: "America/Denver",
    },
  });
}

async function seedEndedSession(adminUserId: string) {
  const student = await db.student.create({
    data: { name: "Regen child", adminUserId },
  });
  const session = await db.whiteboardSession.create({
    data: {
      adminUserId,
      studentId: student.id,
      sessionPhase: "ACTIVE",
      sessionMode: "LIVE",
      eventsBlobUrl: `${TEST_BLOB_STORE}/whiteboard-sessions/${student.id}/events.json`,
      endedAt: new Date(),
      durationSeconds: 600,
    },
  });
  await db.sessionRecording.create({
    data: {
      adminUserId,
      studentId: student.id,
      whiteboardSessionId: session.id,
      blobUrl: `${TEST_BLOB_STORE}/sessions/${student.id}/audio.webm`,
      mimeType: "audio/webm",
      sizeBytes: 2048,
      durationSeconds: 60,
      streamId: "tutor:mic",
    },
  });
  await db.tutorNote.create({
    data: {
      sessionId: session.id,
      status: "done",
      content: "Topics covered: fractions.",
    },
  });
  return { student, session };
}

async function putOverCap(adminUserId: string, whiteboardSessionId: string) {
  await db.costEvent.create({
    data: {
      kind: "WHISPER_TRANSCRIPTION",
      model: "whisper-1",
      estimatedCostUsd: "10.000000",
      adminUserId,
      whiteboardSessionId,
    },
  });
}

describe("pilot AI cap on ended-session notes re-generation", () => {
  it("regenerateNotesAction over cap returns the limit message and does not enqueue the model", async () => {
    const tutor = await seedTutor();
    const { session } = await seedEndedSession(tutor.id);
    actAs(tutor);
    await putOverCap(tutor.id, session.id);

    const result = await regenerateNotesAction(session.id);

    expect(result).toEqual({ ok: false, error: PILOT_LIMIT });
    expect(enqueueNotesReduceMock).not.toHaveBeenCalled();
    const note = await db.tutorNote.findUniqueOrThrow({ where: { sessionId: session.id } });
    expect(note.status).toBe("done");
    expect(note.content).toBe("Topics covered: fractions.");
  });

  it("regenerateNotesAction under cap proceeds and enqueues reduce", async () => {
    const tutor = await seedTutor();
    const { session } = await seedEndedSession(tutor.id);
    actAs(tutor);

    const result = await regenerateNotesAction(session.id);

    expect(result).toEqual({ ok: true });
    expect(enqueueNotesReduceMock).toHaveBeenCalledWith(session.id);
  });

  it("generateNotesFromWhiteboardSessionAction over cap returns the limit message and does not call the model", async () => {
    const tutor = await seedTutor();
    const { session } = await seedEndedSession(tutor.id);
    actAs(tutor);
    await putOverCap(tutor.id, session.id);

    const result = await generateNotesFromWhiteboardSessionAction(session.id);

    expect(result).toMatchObject({ ok: false, error: PILOT_LIMIT });
    expect(transcribeAudioMock).not.toHaveBeenCalled();
    expect(generateSessionNoteMock).not.toHaveBeenCalled();
  });

  it("generateNotesFromWhiteboardSessionAction under cap proceeds to the model", async () => {
    const tutor = await seedTutor();
    const { session } = await seedEndedSession(tutor.id);
    actAs(tutor);

    const result = await generateNotesFromWhiteboardSessionAction(session.id);

    expect(result.ok).toBe(true);
    expect(transcribeAudioMock).toHaveBeenCalled();
    expect(generateSessionNoteMock).toHaveBeenCalled();
  });

  it("automatic end-of-session notes still complete when the tutor is over the cap", async () => {
    const tutor = await seedTutor();
    const { session } = await seedEndedSession(tutor.id);
    actAs(tutor);
    await db.tutorNote.delete({ where: { sessionId: session.id } });
    await putOverCap(tutor.id, session.id);

    const triggered = await triggerNotesGenerationAction(session.id);
    expect(triggered).toEqual({ ok: true });

    const notes = await processNotesReduceJob(session.id);
    expect(notes.outcome).toBe("done");
    const note = await db.tutorNote.findUniqueOrThrow({ where: { sessionId: session.id } });
    expect(note.status).toBe("done");
  });
});
