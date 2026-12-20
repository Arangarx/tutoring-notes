/**
 * @jest-environment node
 *
 * A tutor at the daily AI cap cannot create or start a new session and cannot
 * generate a text note outside a session. Transcription and notes for a
 * session that already exists still finish. Another tutor is unaffected.
 * Spend tied only to whiteboardSessionId (no adminUserId on the row) counts.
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

jest.mock("@vercel/blob", () => ({
  __esModule: true,
  put: jest.fn(async (blobPath: string) => ({
    url: `https://blob.vercel-storage.com/${blobPath}-cap`,
    pathname: blobPath,
    contentType: "application/json",
    contentDisposition: "",
    downloadUrl: blobPath,
  })),
}));

jest.mock("@/lib/ai", () => {
  const actual = jest.requireActual("@/lib/ai");
  return {
    ...actual,
    generateSessionNote: jest.fn(async () => ({ error: "not configured" })),
  };
});

const scopeMock = jest.fn();
jest.mock("@/lib/student-scope", () => {
  const actual = jest.requireActual("@/lib/student-scope");
  return {
    ...actual,
    requireStudentScope: () => scopeMock(),
    getStudentScope: () => scopeMock(),
    assertOwnsStudent: async () => undefined,
    assertOwnsMutableStudent: async () => undefined,
  };
});

import { randomBytes } from "node:crypto";
import { db } from "@/lib/db";
import {
  createWhiteboardSession,
  openScheduledWhiteboardSession,
  startWhiteboardSession,
} from "@/app/admin/students/[id]/whiteboard/actions";
import {
  generateNoteFromTextAction,
  transcribeAndGenerateAction,
} from "@/app/admin/students/[id]/actions";
import { processNotesReduceJob } from "@/lib/recording/notes-worker";
import { uniq } from "../helpers/unique-test-token";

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

function actAs(tutor: { id: string; email: string }) {
  scopeMock.mockResolvedValue({
    kind: "admin",
    adminId: tutor.id,
    email: tutor.email,
  });
}

async function seedTutor(status: "APPROVED" | "WAITLISTED" = "APPROVED") {
  return db.adminUser.create({
    data: {
      email: `${uniq("ai-cap")}@example.com`,
      role: "TUTOR",
      approvalStatus: status,
      tutorTimezone: "America/Denver",
    },
  });
}

async function seedStudent(adminUserId: string) {
  const ah = await db.accountHolder.create({
    data: {
      email: `${uniq("ai-cap-ah")}@example.com`,
      emailVerifiedAt: new Date(),
    },
  });
  const profile = await db.learnerProfile.create({
    data: {
      accountHolderId: ah.id,
      displayName: "Cap child",
      isSelfLearner: false,
    },
  });
  const student = await db.student.create({
    data: {
      name: "Cap child",
      adminUserId,
      learnerProfileId: profile.id,
    },
  });
  await db.consentRecord.create({
    data: {
      learnerProfileId: profile.id,
      adminUserId,
      version: 1,
      allowLiveSession: true,
      allowAudioRecording: true,
      allowWhiteboardRecording: true,
      allowNoteSending: true,
      setByAccountHolderId: ah.id,
      captureMethod: "electronic",
    },
  });
  return student;
}

async function callCreate(studentId: string): Promise<unknown> {
  try {
    return await createWhiteboardSession(studentId);
  } catch (err) {
    return err;
  }
}

describe("tutor daily AI cap", () => {
  it("blocks a new session and a text note, and still finishes notes for the session already created", async () => {
    const tutor = await seedTutor();
    const other = await seedTutor();
    const student = await seedStudent(tutor.id);
    const otherStudent = await seedStudent(other.id);
    actAs(tutor);

    const created = await callCreate(student.id);
    expect(created).toBeInstanceOf(Error);
    expect((created as Error).message).toMatch(/NEXT_REDIRECT/);

    const session = await db.whiteboardSession.findFirstOrThrow({
      where: { studentId: student.id },
    });

    await db.costEvent.create({
      data: {
        kind: "WHISPER_TRANSCRIPTION",
        model: "whisper-1",
        estimatedCostUsd: "10.000000",
        whiteboardSessionId: session.id,
      },
    });

    const blocked = await callCreate(student.id);
    expect(blocked).toEqual({ ok: false, error: PILOT_LIMIT });
    const sessionCount = await db.whiteboardSession.count({ where: { studentId: student.id } });
    expect(sessionCount).toBe(1);

    const started = await startWhiteboardSession(session.id);
    expect(started).toEqual({ ok: false, error: PILOT_LIMIT });
    const phase = await db.whiteboardSession.findUniqueOrThrow({
      where: { id: session.id },
      select: { sessionPhase: true },
    });
    expect(phase.sessionPhase).toBe("PENDING");

    await db.whiteboardSession.update({
      where: { id: session.id },
      data: { sessionPhase: "ACTIVE" },
    });
    const alreadyLive = await startWhiteboardSession(session.id);
    expect(alreadyLive).toMatchObject({ ok: true });

    const text = await generateNoteFromTextAction(
      student.id,
      "We practiced fractions for twenty minutes today and checked homework."
    );
    expect(text).toEqual({ ok: false, error: PILOT_LIMIT });

    await db.whiteboardSession.update({
      where: { id: session.id },
      data: { endedAt: new Date() },
    });
    const notes = await processNotesReduceJob(session.id);
    expect(notes.outcome).toBe("done");

    actAs(other);
    const otherCreated = await callCreate(otherStudent.id);
    expect(otherCreated).toBeInstanceOf(Error);
    expect((otherCreated as Error).message).toMatch(/NEXT_REDIRECT/);
  });

  it("blocks transcribing a newly uploaded recording and does not create a recording row", async () => {
    const tutor = await seedTutor();
    const student = await seedStudent(tutor.id);
    actAs(tutor);
    await db.costEvent.create({
      data: {
        kind: "GPT_NOTES_GENERATION",
        model: "gpt-4o-mini",
        estimatedCostUsd: "10.000000",
        adminUserId: tutor.id,
      },
    });
    const result = await transcribeAndGenerateAction(student.id, [
      { blobUrl: "https://example.invalid/not-ours.webm", mimeType: "audio/webm" },
    ]);
    expect(result).toMatchObject({ ok: false, error: PILOT_LIMIT });
    expect(await db.sessionRecording.count({ where: { studentId: student.id } })).toBe(0);
  });

  it("does not count spend older than 24 hours or non-AI kinds toward the cap", async () => {
    const tutor = await seedTutor();
    const student = await seedStudent(tutor.id);
    actAs(tutor);
    await db.costEvent.create({
      data: {
        kind: "WHISPER_TRANSCRIPTION",
        model: "whisper-1",
        estimatedCostUsd: "100.000000",
        adminUserId: tutor.id,
        createdAt: new Date(Date.now() - 25 * 60 * 60 * 1000),
      },
    });
    await db.costEvent.create({
      data: {
        kind: "BLOB_EGRESS",
        model: "vercel-blob",
        estimatedCostUsd: "100.000000",
        adminUserId: tutor.id,
        bytesTransferred: 1,
      },
    });
    const created = await callCreate(student.id);
    expect(created).toBeInstanceOf(Error);
    expect((created as Error).message).toMatch(/NEXT_REDIRECT/);
    expect(await db.whiteboardSession.count({ where: { studentId: student.id } })).toBe(1);
  });

  it("openScheduledWhiteboardSession returns the cap error and creates no room", async () => {
    const tutor = await seedTutor();
    const student = await seedStudent(tutor.id);
    actAs(tutor);
    await db.costEvent.create({
      data: {
        kind: "WHISPER_TRANSCRIPTION",
        model: "whisper-1",
        estimatedCostUsd: "10.000000",
        adminUserId: tutor.id,
      },
    });
    const startAt = new Date(Date.now() + 60 * 60 * 1000);
    const sched = await db.scheduledSession.create({
      data: {
        adminUserId: tutor.id,
        studentId: student.id,
        date: startAt,
        startTime: "15:00",
        endTime: "16:00",
        startAt,
        endAt: new Date(startAt.getTime() + 60 * 60 * 1000),
        plannedDurationMinutes: 60,
        subject: "Cap",
      },
    });
    const result = await openScheduledWhiteboardSession(sched.id);
    expect(result).toEqual({ ok: false, error: PILOT_LIMIT });
    expect(await db.whiteboardSession.count({ where: { studentId: student.id } })).toBe(0);
  });
});
