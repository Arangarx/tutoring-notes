/**
 * @jest-environment node
 *
 * Over the daily AI cap, generateNotesFromWhiteboardSessionAction on a
 * PENDING or ACTIVE session returns the limit message and does not call
 * the model.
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

import { randomBytes } from "node:crypto";
import { db } from "@/lib/db";
import { generateNotesFromWhiteboardSessionAction } from "@/app/admin/students/[id]/whiteboard/actions";
import { uniq } from "../helpers/unique-test-token";
import { gatedTutorSessionUser } from "../helpers/gated-tutor-session";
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
  transcribeAudioMock.mockReset();
  generateSessionNoteMock.mockReset();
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
});

function actAs(tutor: { email: string }) {
  mockGetServerSession.mockResolvedValue({ user: gatedTutorSessionUser(tutor.email) });
}

async function seedLiveSession(phase: "PENDING" | "ACTIVE") {
  const tutor = await db.adminUser.create({
    data: {
      email: `${uniq("ai-live")}@example.com`,
      role: "TUTOR",
      approvalStatus: "APPROVED",
      emailVerifiedAt: new Date("2026-01-01"),
      tutorTimezone: "America/Denver",
    },
  });
  const student = await db.student.create({
    data: { name: "Live child", adminUserId: tutor.id },
  });
  const session = await db.whiteboardSession.create({
    data: {
      adminUserId: tutor.id,
      studentId: student.id,
      sessionPhase: phase,
      sessionMode: "LIVE",
      eventsBlobUrl: `${TEST_BLOB_STORE}/whiteboard-sessions/${student.id}/events.json`,
    },
  });
  await db.sessionRecording.create({
    data: {
      adminUserId: tutor.id,
      studentId: student.id,
      whiteboardSessionId: session.id,
      blobUrl: `${TEST_BLOB_STORE}/sessions/${student.id}/audio.webm`,
      mimeType: "audio/webm",
      sizeBytes: 2048,
      durationSeconds: 60,
      streamId: "tutor:mic",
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
  return { tutor, session };
}

describe("pilot AI cap on live-session notes generation", () => {
  it.each(["PENDING", "ACTIVE"] as const)(
    "over cap on a %s session returns the limit message and does not call the model",
    async (phase) => {
      const { tutor, session } = await seedLiveSession(phase);
      actAs(tutor);

      const result = await generateNotesFromWhiteboardSessionAction(session.id);

      expect(result).toMatchObject({ ok: false, error: PILOT_LIMIT });
      expect(transcribeAudioMock).not.toHaveBeenCalled();
      expect(generateSessionNoteMock).not.toHaveBeenCalled();
    }
  );
});
