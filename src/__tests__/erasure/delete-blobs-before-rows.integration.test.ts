/**
 * @jest-environment node
 *
 * Session delete and student delete must remove the blob objects those rows
 * point at, plus prefix stragglers, before the rows go. The oracle is the
 * harness store listing (`harnessStoreList`), not the delete helper's return
 * value. A second session and a second student are the control group.
 *
 * Red before the purge: session delete returns ok and leaves every key;
 * student delete throws on the consent-snapshot restrict (or deletes the
 * student and leaves the keys).
 */

jest.mock("next/navigation", () => ({
  __esModule: true,
  notFound: jest.fn(() => {
    throw new Error("NEXT_NOT_FOUND");
  }),
  redirect: jest.fn((url: string) => {
    throw new Error(`NEXT_REDIRECT:${url}`);
  }),
}));

jest.mock("next/cache", () => ({
  revalidatePath: jest.fn(),
}));

const mockGetServerSession = jest.fn();

jest.mock("next-auth", () => ({
  getServerSession: (...args: unknown[]) => mockGetServerSession(...args),
}));

jest.mock("@/auth-options", () => ({ authOptions: {} }));

import { db } from "@/lib/db";
import { deleteStudent } from "@/app/admin/students/[id]/actions";
import { deleteWhiteboardSessionAndDataAction } from "@/app/admin/students/[id]/whiteboard/notes-actions";
import {
  harnessBlobUrl,
  harnessFailNextDeletes,
  harnessStoreList,
  harnessStorePut,
  resetHarnessStore,
} from "@/lib/blob-harness";
import { WB_EVENT_LOG_SCHEMA_VERSION } from "@/lib/whiteboard/event-log";
import { uniq } from "../helpers/unique-test-token";

const ORIGIN = "http://localhost:3220";

function mockSessionAsTutor(tutor: { email: string }) {
  mockGetServerSession.mockResolvedValue({ user: { email: tutor.email } });
}

function putBlob(key: string, body: string, contentType = "application/octet-stream"): string {
  harnessStorePut(key, Buffer.from(body), contentType);
  return harnessBlobUrl(ORIGIN, key);
}

function listedKeys(): string[] {
  return harnessStoreList("").map((item) => item.key);
}

async function seedTutor() {
  return db.adminUser.create({
    data: {
      email: `${uniq("tutor")}@example.com`,
      role: "TUTOR",
      approvalStatus: "APPROVED",
    },
  });
}

async function seedStudent(adminUserId: string) {
  return db.student.create({
    data: { name: `Learner ${uniq()}`, adminUserId, parentEmail: `${uniq("parent")}@example.com` },
  });
}

type SeededSession = {
  id: string;
  keys: string[];
  keptKey: string;
};

/**
 * One ended session with every blob class the delete must remove, plus one
 * unreferenced file under the tutor/student prefix that a single-session
 * delete must leave alone.
 */
async function seedEndedSession(
  tutorId: string,
  studentId: string
): Promise<SeededSession> {
  const session = await db.whiteboardSession.create({
    data: {
      adminUserId: tutorId,
      studentId,
      consentAcknowledged: true,
      eventsBlobUrl: "https://placeholder.example/events.json",
      snapshotBlobUrl: null,
      endedAt: new Date("2026-12-01T00:00:00.000Z"),
    },
  });

  const sessionPrefix = `whiteboard-sessions/${studentId}/${session.id}`;
  const assetKey = `${sessionPrefix}/asset.png`;
  const assetUrl = putBlob(assetKey, "asset-bytes", "image/png");
  const eventsBody = JSON.stringify({
    schemaVersion: WB_EVENT_LOG_SCHEMA_VERSION,
    startedAt: "2026-12-01T00:00:00.000Z",
    durationMs: 1000,
    events: [
      {
        t: 0,
        type: "add",
        element: { id: "img-1", type: "image", x: 0, y: 0, width: 8, height: 8, assetUrl },
      },
    ],
  });
  const eventsKey = `${sessionPrefix}/events.json`;
  const eventsUrl = putBlob(eventsKey, eventsBody, "application/json");
  const snapshotKey = `${sessionPrefix}/snap.png`;
  const snapshotUrl = putBlob(snapshotKey, "png", "image/png");
  const concatKey = `whiteboard-sessions/${tutorId}/${studentId}/concat-${session.id}.webm`;
  const concatUrl = putBlob(concatKey, "concat", "audio/webm");
  const recordingKey = `recordings/${studentId}/${session.id}.webm`;
  const recordingUrl = putBlob(recordingKey, "audio", "audio/webm");
  const chunkKey = `chunks/${session.id}/part.webm`;
  const chunkUrl = putBlob(chunkKey, "chunk", "audio/webm");
  const checkpointKey = `whiteboard-checkpoints/${session.id}/ckpt.json`;
  putBlob(checkpointKey, "{}", "application/json");
  const stragglerKey = `${sessionPrefix}/straggler.bin`;
  putBlob(stragglerKey, "orphan");
  const keptKey = `whiteboard-sessions/${tutorId}/${studentId}/old-events-${session.id}.json`;
  putBlob(keptKey, "{}", "application/json");

  await db.whiteboardSession.update({
    where: { id: session.id },
    data: { eventsBlobUrl: eventsUrl, snapshotBlobUrl: snapshotUrl, concatBlobUrl: concatUrl },
  });
  await db.sessionRecording.create({
    data: {
      adminUserId: tutorId,
      studentId,
      whiteboardSessionId: session.id,
      blobUrl: recordingUrl,
      mimeType: "audio/webm",
      sizeBytes: 5,
      durationSeconds: 2,
    },
  });
  await db.transcriptChunk.create({
    data: {
      sessionId: session.id,
      chunkBlobUrl: chunkUrl,
      recordingTimeOffsetMs: 0,
      status: "done",
      transcript: "spoken line",
    },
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

  return {
    id: session.id,
    keys: [assetKey, eventsKey, snapshotKey, concatKey, recordingKey, chunkKey, checkpointKey, stragglerKey],
    keptKey,
  };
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

describe("deleteWhiteboardSessionAndDataAction blob purge", () => {
  it("removes that session's blobs and rows and leaves the other session's store listing", async () => {
    const tutor = await seedTutor();
    const student = await seedStudent(tutor.id);
    const otherStudent = await seedStudent(tutor.id);
    mockSessionAsTutor(tutor);
    const target = await seedEndedSession(tutor.id, student.id);
    const sibling = await seedEndedSession(tutor.id, student.id);
    const stranger = await seedEndedSession(tutor.id, otherStudent.id);

    const result = await deleteWhiteboardSessionAndDataAction(target.id);

    expect(result).toEqual({ ok: true });
    const keys = listedKeys();
    for (const key of target.keys) {
      expect(keys).not.toContain(key);
    }
    expect(keys).toContain(target.keptKey);
    for (const key of [...sibling.keys, sibling.keptKey, ...stranger.keys, stranger.keptKey]) {
      expect(keys).toContain(key);
    }
    expect(await db.whiteboardSession.findUnique({ where: { id: target.id } })).toBeNull();
    expect(await db.sessionRecording.count({ where: { whiteboardSessionId: target.id } })).toBe(0);
    expect(await db.transcriptChunk.count({ where: { sessionId: target.id } })).toBe(0);
    expect(await db.sessionConsentSnapshot.count({ where: { whiteboardSessionId: target.id } })).toBe(0);
    expect(await db.whiteboardSession.findUnique({ where: { id: sibling.id } })).not.toBeNull();
    expect(await db.whiteboardSession.findUnique({ where: { id: stranger.id } })).not.toBeNull();
  });

  it("deletes the session when the only URL is a placeholder that was never stored", async () => {
    const tutor = await seedTutor();
    const student = await seedStudent(tutor.id);
    mockSessionAsTutor(tutor);
    const session = await db.whiteboardSession.create({
      data: {
        adminUserId: tutor.id,
        studentId: student.id,
        consentAcknowledged: true,
        eventsBlobUrl: "https://pw.local/placeholder-whiteboard-events.json",
        endedAt: new Date("2026-12-01T00:00:00.000Z"),
      },
    });
    const keptKey = `recordings/${student.id}/other.webm`;
    putBlob(keptKey, "keep");

    const result = await deleteWhiteboardSessionAndDataAction(session.id);

    expect(result).toEqual({ ok: true });
    expect(await db.whiteboardSession.findUnique({ where: { id: session.id } })).toBeNull();
    expect(listedKeys()).toContain(keptKey);
  });

  it("keeps the rows when a blob delete fails, then a retry leaves no targeted keys", async () => {
    const tutor = await seedTutor();
    const student = await seedStudent(tutor.id);
    mockSessionAsTutor(tutor);
    const target = await seedEndedSession(tutor.id, student.id);
    harnessFailNextDeletes(1);

    const failed = await deleteWhiteboardSessionAndDataAction(target.id);

    expect(failed.ok).toBe(false);
    expect(await db.whiteboardSession.findUnique({ where: { id: target.id } })).not.toBeNull();
    expect(await db.sessionConsentSnapshot.count({ where: { whiteboardSessionId: target.id } })).toBe(1);

    harnessFailNextDeletes(0);
    const retried = await deleteWhiteboardSessionAndDataAction(target.id);

    expect(retried).toEqual({ ok: true });
    const keys = listedKeys();
    for (const key of target.keys) {
      expect(keys).not.toContain(key);
    }
    expect(keys).toContain(target.keptKey);
    expect(await db.whiteboardSession.findUnique({ where: { id: target.id } })).toBeNull();
  });
});

describe("deleteStudent blob purge and email scrub", () => {
  it("removes the student's blobs, email rows, and student row, and reports the thrown error when delete throws", async () => {
    const tutor = await seedTutor();
    const student = await seedStudent(tutor.id);
    const other = await seedStudent(tutor.id);
    mockSessionAsTutor(tutor);
    const own = await seedEndedSession(tutor.id, student.id);
    const theirs = await seedEndedSession(tutor.id, other.id);
    const token = uniq("share");
    const otherToken = uniq("share");
    await db.shareLink.create({ data: { studentId: student.id, token } });
    await db.shareLink.create({ data: { studentId: other.id, token: otherToken } });
    const ownMail = await db.emailMessage.create({
      data: {
        toEmail: "parent@example.com",
        subject: "Update",
        bodyText: "see the notes",
        linkUrl: `https://app.example/s/${token}`,
        adminUserId: tutor.id,
      },
    });
    const otherMail = await db.emailMessage.create({
      data: {
        toEmail: "other@example.com",
        subject: "Update",
        bodyText: "other child",
        linkUrl: `https://app.example/s/${otherToken}`,
        adminUserId: tutor.id,
      },
    });

    let thrown: string | null = null;
    let result: Awaited<ReturnType<typeof deleteStudent>> | undefined;
    try {
      result = await deleteStudent(student.id);
    } catch (err) {
      thrown = err instanceof Error ? err.message : String(err);
    }

    expect(thrown).toBeNull();
    expect(result).toEqual({ ok: true });
    const keys = listedKeys();
    for (const key of [...own.keys, own.keptKey]) {
      expect(keys).not.toContain(key);
    }
    for (const key of [...theirs.keys, theirs.keptKey]) {
      expect(keys).toContain(key);
    }
    expect(await db.student.findUnique({ where: { id: student.id } })).toBeNull();
    expect(await db.emailMessage.findUnique({ where: { id: ownMail.id } })).toBeNull();
    expect(await db.emailMessage.findUnique({ where: { id: otherMail.id } })).not.toBeNull();
    expect(await db.student.findUnique({ where: { id: other.id } })).not.toBeNull();
  });

  it("refuses while a session has not ended and leaves the blobs in the store", async () => {
    const tutor = await seedTutor();
    const student = await seedStudent(tutor.id);
    mockSessionAsTutor(tutor);
    const open = await seedEndedSession(tutor.id, student.id);
    await db.whiteboardSession.update({ where: { id: open.id }, data: { endedAt: null } });

    let thrown: string | null = null;
    let result: Awaited<ReturnType<typeof deleteStudent>> | undefined;
    try {
      result = await deleteStudent(student.id);
    } catch (err) {
      thrown = err instanceof Error ? err.message : String(err);
    }

    expect(thrown).toBeNull();
    expect(result).toEqual({ ok: false, error: "End the session first." });
    expect(await db.student.findUnique({ where: { id: student.id } })).not.toBeNull();
    for (const key of open.keys) {
      expect(listedKeys()).toContain(key);
    }
  });

  it("keeps the student when a blob delete fails, then a retry removes the keys", async () => {
    const tutor = await seedTutor();
    const student = await seedStudent(tutor.id);
    mockSessionAsTutor(tutor);
    const own = await seedEndedSession(tutor.id, student.id);
    harnessFailNextDeletes(1);

    let thrown: string | null = null;
    let failed: Awaited<ReturnType<typeof deleteStudent>> | undefined;
    try {
      failed = await deleteStudent(student.id);
    } catch (err) {
      thrown = err instanceof Error ? err.message : String(err);
    }

    expect(thrown).toBeNull();
    expect(failed?.ok).toBe(false);
    expect(await db.student.findUnique({ where: { id: student.id } })).not.toBeNull();

    harnessFailNextDeletes(0);
    const retried = await deleteStudent(student.id);
    expect(retried).toEqual({ ok: true });
    const keys = listedKeys();
    for (const key of [...own.keys, own.keptKey]) {
      expect(keys).not.toContain(key);
    }
    expect(await db.student.findUnique({ where: { id: student.id } })).toBeNull();
  });
});
