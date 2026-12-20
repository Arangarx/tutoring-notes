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
import { deleteWhiteboardSessionRows } from "@/lib/erasure/blob-purge";
import { StudentDeleteRefused } from "@/lib/erasure/session-delete-guard";
import { WB_EVENT_LOG_SCHEMA_VERSION } from "@/lib/whiteboard/event-log";
import { uniq } from "../helpers/unique-test-token";
import { gatedTutorServerSession } from "../helpers/gated-tutor-session";
import { armFault, armHold, disarmHold, holdPointState, releaseHold } from "@/lib/test-seams";

const ORIGIN = "http://localhost:3220";

function mockSessionAsTutor(tutor: { email: string }) {
  mockGetServerSession.mockResolvedValue(gatedTutorServerSession(tutor.email));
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
      emailVerifiedAt: new Date("2026-01-01"),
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
  unattributableKey: string;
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
  const concatKey = `whiteboard-sessions/${tutorId}/${studentId}/${session.id}-concat.webm`;
  const concatUrl = putBlob(concatKey, "concat", "audio/webm");
  const recordingKey = `sessions/${studentId}/${session.id}.webm`;
  const recordingUrl = putBlob(recordingKey, "audio", "audio/webm");
  const chunkKey = `sessions/${studentId}/${session.id}-part.webm`;
  const chunkUrl = putBlob(chunkKey, "chunk", "audio/webm");
  const checkpointKey = `whiteboard-checkpoints/${session.id}/ckpt.json`;
  putBlob(checkpointKey, "{}", "application/json");
  const stragglerKey = `${sessionPrefix}/straggler.bin`;
  putBlob(stragglerKey, "orphan");
  // No session id in the path: a single-session delete cannot tell this from a sibling's file.
  const keptKey = `sessions/${studentId}/unreferenced-audio.webm`;
  putBlob(keptKey, "keep", "audio/webm");
  const unattributableKey = `whiteboard-sessions/${tutorId}/${studentId}/${uniq("events")}.json`;
  putBlob(unattributableKey, "{}", "application/json");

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
    unattributableKey,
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
  it("deletes an ACTIVE session the tutor cancelled and removes its blobs", async () => {
    const tutor = await seedTutor();
    const student = await seedStudent(tutor.id);
    mockSessionAsTutor(tutor);
    const open = await seedEndedSession(tutor.id, student.id);
    const startedAt = new Date("2026-03-04T15:04:00.000Z");
    await db.whiteboardSession.update({
      where: { id: open.id },
      data: { endedAt: null, sessionPhase: "ACTIVE", activatedAt: startedAt, startedAt },
    });

    const result = await deleteWhiteboardSessionAndDataAction(open.id);

    expect(result).toEqual({ ok: true });
    expect(await db.whiteboardSession.findUnique({ where: { id: open.id } })).toBeNull();
    const keys = listedKeys();
    for (const key of open.keys) {
      expect(keys).not.toContain(key);
    }
  });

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
    expect(keys).toContain(target.unattributableKey);
    for (const key of [...sibling.keys, sibling.keptKey, sibling.unattributableKey, ...stranger.keys, stranger.keptKey, stranger.unattributableKey]) {
      expect(keys).toContain(key);
    }
    expect(await db.whiteboardSession.findUnique({ where: { id: target.id } })).toBeNull();
    expect(await db.sessionRecording.count({ where: { whiteboardSessionId: target.id } })).toBe(0);
    expect(await db.transcriptChunk.count({ where: { sessionId: target.id } })).toBe(0);
    const stub = await db.sessionConsentSnapshot.findFirst({
      where: { tombstonedSessionId: target.id },
    });
    expect(stub).not.toBeNull();
    expect(stub!.whiteboardSessionId).toBeNull();
    expect(stub!.allowLiveSession).toBe(true);
    expect(stub!.tombstonedAt).not.toBeNull();
    expect(stub!.sessionStartedAt).not.toBeNull();
    expect(stub).not.toHaveProperty("tombstonedStudentId");
    expect(JSON.stringify(stub)).not.toContain(student.id);
    expect(JSON.stringify(stub)).not.toContain(tutor.id);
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
    const keptKey = `sessions/${student.id}/other.webm`;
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
    for (const key of [...own.keys, own.keptKey, own.unattributableKey]) {
      expect(keys).not.toContain(key);
    }
    for (const key of [...theirs.keys, theirs.keptKey, theirs.unattributableKey]) {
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
    const startedAt = new Date("2026-03-04T15:04:00.000Z");
    await db.whiteboardSession.update({
      where: { id: open.id },
      data: { endedAt: null, sessionPhase: "ACTIVE", activatedAt: startedAt, startedAt },
    });

    let thrown: string | null = null;
    let result: Awaited<ReturnType<typeof deleteStudent>> | undefined;
    try {
      result = await deleteStudent(student.id);
    } catch (err) {
      thrown = err instanceof Error ? err.message : String(err);
    }

    expect(thrown).toBeNull();
    expect(result).toBeDefined();
    expect(result!.ok).toBe(false);
    if (!result || result.ok) return;
    expect(result.error).toContain("Mar 4, 2026");
    expect(result.error).toContain("3:04");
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
    for (const key of [...own.keys, own.keptKey, own.unattributableKey]) {
      expect(keys).not.toContain(key);
    }
    expect(await db.student.findUnique({ where: { id: student.id } })).toBeNull();
  });

  it("keeps a consent stub after the student and session rows are gone", async () => {
    const tutor = await seedTutor();
    const student = await seedStudent(tutor.id);
    mockSessionAsTutor(tutor);
    const own = await seedEndedSession(tutor.id, student.id);
    const snapshot = await db.sessionConsentSnapshot.findFirstOrThrow({
      where: { whiteboardSessionId: own.id },
    });

    const result = await deleteStudent(student.id);

    expect(result).toEqual({ ok: true });
    const stub = await db.sessionConsentSnapshot.findUnique({ where: { id: snapshot.id } });
    expect(stub).not.toBeNull();
    expect(stub!.allowLiveSession).toBe(true);
    expect(stub!.allowAudioRecording).toBe(true);
    expect(stub!.allowWhiteboardRecording).toBe(true);
    expect(stub!.allowNoteSending).toBe(true);
    expect(await db.whiteboardSession.findUnique({ where: { id: own.id } })).toBeNull();
  });

  it("deletes a student whose only room never started", async () => {
    const tutor = await seedTutor();
    const student = await seedStudent(tutor.id);
    mockSessionAsTutor(tutor);
    const pending = await db.whiteboardSession.create({
      data: {
        adminUserId: tutor.id,
        studentId: student.id,
        consentAcknowledged: true,
        eventsBlobUrl: "https://placeholder.example/events.json",
        sessionPhase: "PENDING",
        endedAt: null,
        activatedAt: null,
        startedAt: new Date("2026-04-02T15:00:00.000Z"),
      },
    });

    const result = await deleteStudent(student.id);

    expect(result).toEqual({ ok: true });
    expect(await db.student.findUnique({ where: { id: student.id } })).toBeNull();
    expect(await db.whiteboardSession.findUnique({ where: { id: pending.id } })).toBeNull();
  });

  it("names the running session that blocks student delete", async () => {
    const tutor = await seedTutor();
    const student = await seedStudent(tutor.id);
    mockSessionAsTutor(tutor);
    const startedAt = new Date("2026-03-04T15:04:00.000Z");
    await db.whiteboardSession.create({
      data: {
        adminUserId: tutor.id,
        studentId: student.id,
        consentAcknowledged: true,
        eventsBlobUrl: "https://placeholder.example/events.json",
        sessionPhase: "ACTIVE",
        endedAt: null,
        activatedAt: startedAt,
        startedAt,
      },
    });

    const result = await deleteStudent(student.id);

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toContain("Mar 4, 2026");
    expect(result.error).toContain("3:04");
    expect(result.error).not.toBe("End the session first.");
    expect(await db.student.findUnique({ where: { id: student.id } })).not.toBeNull();
  });

  it("deletes two sessions that share one note", async () => {
    const tutor = await seedTutor();
    const student = await seedStudent(tutor.id);
    mockSessionAsTutor(tutor);
    const note = await db.sessionNote.create({
      data: {
        studentId: student.id,
        date: new Date("2026-12-01"),
        topics: "shared note",
        homework: "",
        nextSteps: "",
        status: "READY",
      },
    });
    const first = await seedEndedSession(tutor.id, student.id);
    const second = await seedEndedSession(tutor.id, student.id);
    await db.whiteboardSession.update({ where: { id: first.id }, data: { noteId: note.id } });
    await db.whiteboardSession.update({ where: { id: second.id }, data: { noteId: note.id } });

    const result = await deleteStudent(student.id);

    expect(result).toEqual({ ok: true });
    expect(await db.sessionNote.findUnique({ where: { id: note.id } })).toBeNull();
    expect(await db.whiteboardSession.findUnique({ where: { id: first.id } })).toBeNull();
    expect(await db.whiteboardSession.findUnique({ where: { id: second.id } })).toBeNull();
  });

  it("deletes a student who has sixty ended sessions and keeps one consent stub per session", async () => {
    const tutor = await seedTutor();
    const student = await seedStudent(tutor.id);
    mockSessionAsTutor(tutor);
    const ids: string[] = [];
    for (let i = 0; i < 60; i += 1) {
      const session = await db.whiteboardSession.create({
        data: {
          adminUserId: tutor.id,
          studentId: student.id,
          consentAcknowledged: true,
          eventsBlobUrl: "https://placeholder.example/events.json",
          endedAt: new Date("2026-12-01T00:00:00.000Z"),
        },
      });
      await db.sessionConsentSnapshot.create({
        data: {
          whiteboardSessionId: session.id,
          allowLiveSession: true,
          allowAudioRecording: false,
          allowWhiteboardRecording: false,
          allowNoteSending: false,
        },
      });
      ids.push(session.id);
    }

    const result = await deleteStudent(student.id);

    expect(result).toEqual({ ok: true });
    expect(await db.whiteboardSession.count({ where: { id: { in: ids } } })).toBe(0);
    expect(await db.sessionConsentSnapshot.count({ where: { tombstonedSessionId: { in: ids } } })).toBe(60);
  });

  it("deletes a file that appears under an enumerated prefix after the first listing", async () => {
    // Seed plus the park wait needs more than the default 5s.
    const tutor = await seedTutor();
    const student = await seedStudent(tutor.id);
    mockSessionAsTutor(tutor);
    const own = await seedEndedSession(tutor.id, student.id);
    armHold({ name: "row-delete:before-tx", sessionId: student.id });
    const pending = deleteStudent(student.id);
    const started = Date.now();
    while (holdPointState("row-delete:before-tx", student.id).parked < 1) {
      if (Date.now() - started > 5000) throw new Error("delete did not park before the row transaction");
      await new Promise((resolve) => setImmediate(resolve));
    }
    const lateKey = `whiteboard-sessions/${student.id}/${own.id}/late.bin`;
    putBlob(lateKey, "late");
    releaseHold("row-delete:before-tx", student.id);
    const result = await pending;

    expect(result).toEqual({ ok: true });
    expect(listedKeys()).not.toContain(lateKey);
  }, 20_000);

  it("keeps the student when the row transaction fails after the blobs are gone", async () => {
    const tutor = await seedTutor();
    const student = await seedStudent(tutor.id);
    mockSessionAsTutor(tutor);
    const own = await seedEndedSession(tutor.id, student.id);
    armFault({ name: "row-delete:in-tx", sessionId: student.id, times: 1 });

    const result = await deleteStudent(student.id);

    expect(result).toEqual({ ok: false, error: "Could not delete this student. Try again." });
    expect(await db.student.findUnique({ where: { id: student.id } })).not.toBeNull();
    expect(await db.whiteboardSession.findUnique({ where: { id: own.id } })).not.toBeNull();
    for (const key of own.keys) {
      expect(listedKeys()).not.toContain(key);
    }
  });

  it("refuses when a session is created after blobs were listed", async () => {
    const tutor = await seedTutor();
    const student = await seedStudent(tutor.id);
    mockSessionAsTutor(tutor);
    await seedEndedSession(tutor.id, student.id);
    armHold({ name: "row-delete:before-tx", sessionId: student.id });
    const pending = deleteStudent(student.id);
    const started = Date.now();
    while (holdPointState("row-delete:before-tx", student.id).parked < 1) {
      if (Date.now() - started > 5000) throw new Error("delete did not park before the row transaction");
      await new Promise((resolve) => setImmediate(resolve));
    }
    const extra = await db.whiteboardSession.create({
      data: {
        adminUserId: tutor.id,
        studentId: student.id,
        consentAcknowledged: true,
        eventsBlobUrl: "https://placeholder.example/events.json",
        endedAt: new Date("2026-12-02T00:00:00.000Z"),
      },
    });
    releaseHold("row-delete:before-tx", student.id);
    const result = await pending;

    expect(result).toEqual({ ok: false, error: "Some data remains. Delete again to finish." });
    expect(await db.student.findUnique({ where: { id: student.id } })).not.toBeNull();
    expect(await db.whiteboardSession.findUnique({ where: { id: extra.id } })).not.toBeNull();
  }, 20_000);

  it("scrubs the share email for a token that contains an underscore and leaves the lookalike", async () => {
    const tutor = await seedTutor();
    const student = await seedStudent(tutor.id);
    const other = await seedStudent(tutor.id);
    mockSessionAsTutor(tutor);
    const token = `ab_cd${uniq("tok")}`;
    const lookalike = token.replace("_", "X");
    await db.shareLink.create({ data: { studentId: student.id, token } });
    await db.shareLink.create({ data: { studentId: other.id, token: lookalike } });
    const ownMail = await db.emailMessage.create({
      data: {
        toEmail: "parent@example.com",
        subject: "Update",
        bodyText: "notes",
        linkUrl: `https://app.example/s/${token}`,
        adminUserId: tutor.id,
      },
    });
    const decoy = await db.emailMessage.create({
      data: {
        toEmail: "other@example.com",
        subject: "Update",
        bodyText: "other",
        linkUrl: `https://app.example/s/${lookalike}`,
        adminUserId: tutor.id,
      },
    });

    const result = await deleteStudent(student.id);

    expect(result).toEqual({ ok: true });
    expect(await db.emailMessage.findUnique({ where: { id: ownMail.id } })).toBeNull();
    expect(await db.emailMessage.findUnique({ where: { id: decoy.id } })).not.toBeNull();
  });

  it("refuses student delete when a never-started room becomes ACTIVE before the row transaction", async () => {
    const tutor = await seedTutor();
    const student = await seedStudent(tutor.id);
    mockSessionAsTutor(tutor);
    const pending = await db.whiteboardSession.create({
      data: {
        adminUserId: tutor.id,
        studentId: student.id,
        consentAcknowledged: true,
        eventsBlobUrl: "https://placeholder.example/events.json",
        sessionPhase: "PENDING",
        endedAt: null,
        activatedAt: null,
        startedAt: new Date("2026-04-02T15:00:00.000Z"),
      },
    });
    armHold({ name: "row-delete:before-tx", sessionId: student.id });
    const deleting = deleteStudent(student.id);
    const started = Date.now();
    while (holdPointState("row-delete:before-tx", student.id).parked < 1) {
      if (Date.now() - started > 5000) throw new Error("delete did not park before the row transaction");
      await new Promise((resolve) => setImmediate(resolve));
    }
    await db.whiteboardSession.update({
      where: { id: pending.id },
      data: {
        sessionPhase: "ACTIVE",
        activatedAt: new Date("2026-04-02T15:01:00.000Z"),
      },
    });
    releaseHold("row-delete:before-tx", student.id);
    const result = await deleting;

    expect(result.ok).toBe(false);
    expect(await db.student.findUnique({ where: { id: student.id } })).not.toBeNull();
    expect(await db.whiteboardSession.findUnique({ where: { id: pending.id } })).not.toBeNull();
  }, 20_000);

  it("leaves another student's blob in the store when events.json points at it", async () => {
    const tutor = await seedTutor();
    const student = await seedStudent(tutor.id);
    const other = await seedStudent(tutor.id);
    mockSessionAsTutor(tutor);
    const own = await seedEndedSession(tutor.id, student.id);
    const foreignKey = `sessions/${other.id}/hostile.webm`;
    const foreignUrl = putBlob(foreignKey, "foreign", "audio/webm");
    const eventsKey = `whiteboard-sessions/${student.id}/${own.id}/events.json`;
    const hostileEvents = JSON.stringify({
      schemaVersion: WB_EVENT_LOG_SCHEMA_VERSION,
      startedAt: "2026-12-01T00:00:00.000Z",
      durationMs: 1000,
      events: [
        {
          t: 0,
          type: "add",
          element: {
            id: "img-hostile",
            type: "image",
            x: 0,
            y: 0,
            width: 8,
            height: 8,
            assetUrl: foreignUrl,
          },
        },
      ],
    });
    putBlob(eventsKey, hostileEvents, "application/json");

    const result = await deleteStudent(student.id);

    expect(result).toEqual({ ok: true });
    expect(listedKeys()).toContain(foreignKey);
    expect(await db.student.findUnique({ where: { id: other.id } })).not.toBeNull();
  });

  it("leaves session B's recording when session A's events.json assetUrl points at it", async () => {
    const tutor = await seedTutor();
    const student = await seedStudent(tutor.id);
    mockSessionAsTutor(tutor);
    const sessionA = await seedEndedSession(tutor.id, student.id);
    const sessionB = await seedEndedSession(tutor.id, student.id);
    const bAssetKey = `sessions/${student.id}/${sessionB.id}.webm`;
    const bAssetUrl = harnessBlobUrl(ORIGIN, bAssetKey);
    const eventsKey = `whiteboard-sessions/${student.id}/${sessionA.id}/events.json`;
    putBlob(
      eventsKey,
      JSON.stringify({
        schemaVersion: WB_EVENT_LOG_SCHEMA_VERSION,
        startedAt: "2026-12-01T00:00:00.000Z",
        durationMs: 1000,
        events: [
          {
            t: 0,
            type: "add",
            element: {
              id: "img-b",
              type: "image",
              x: 0,
              y: 0,
              width: 8,
              height: 8,
              assetUrl: bAssetUrl,
            },
          },
        ],
      }),
      "application/json"
    );

    const result = await deleteWhiteboardSessionAndDataAction(sessionA.id);

    expect(result).toEqual({ ok: true });
    expect(listedKeys()).toContain(bAssetKey);
    expect(await db.whiteboardSession.findUnique({ where: { id: sessionB.id } })).not.toBeNull();
  });

  it("refuses student delete and keeps rows when a rejected URL is our Blob host with a store-id mismatch", async () => {
    const tutor = await seedTutor();
    const student = await seedStudent(tutor.id);
    mockSessionAsTutor(tutor);
    const own = await seedEndedSession(tutor.id, student.id);
    const previousToken = process.env.BLOB_READ_WRITE_TOKEN;
    const previousHarness = process.env.BLOB_HARNESS_LOCAL;
    process.env.BLOB_READ_WRITE_TOKEN = "vercel_blob_rw_aaaa_notasecret";
    const mismatch =
      "https://bbbb.private.blob.vercel-storage.com/sessions/" + student.id + "/x.webm";
    await db.sessionRecording.updateMany({
      where: { whiteboardSessionId: own.id },
      data: { blobUrl: mismatch },
    });
    try {
      const result = await deleteStudent(student.id);
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error).toBe(
        "Some files couldn't be removed. Nothing was deleted; contact support."
      );
      expect(await db.student.findUnique({ where: { id: student.id } })).not.toBeNull();
      expect(await db.whiteboardSession.findUnique({ where: { id: own.id } })).not.toBeNull();
      const keys = listedKeys();
      for (const key of [...own.keys, own.keptKey, own.unattributableKey]) {
        expect(keys).toContain(key);
      }
    } finally {
      if (previousToken === undefined) delete process.env.BLOB_READ_WRITE_TOKEN;
      else process.env.BLOB_READ_WRITE_TOKEN = previousToken;
      if (previousHarness === undefined) delete process.env.BLOB_HARNESS_LOCAL;
      else process.env.BLOB_HARNESS_LOCAL = previousHarness;
    }
  });

  it("deletes normally when events.json embeds an asset on a foreign Vercel Blob host", async () => {
    const tutor = await seedTutor();
    const student = await seedStudent(tutor.id);
    mockSessionAsTutor(tutor);
    const own = await seedEndedSession(tutor.id, student.id);
    const previousToken = process.env.BLOB_READ_WRITE_TOKEN;
    process.env.BLOB_READ_WRITE_TOKEN = "vercel_blob_rw_aaaa_notasecret";
    const eventsKey = `whiteboard-sessions/${student.id}/${own.id}/events.json`;
    const foreignAsset =
      "https://bbbb.private.blob.vercel-storage.com/whiteboard-sessions/" +
      student.id +
      "/" +
      own.id +
      "/foreign.png";
    putBlob(
      eventsKey,
      JSON.stringify({
        schemaVersion: WB_EVENT_LOG_SCHEMA_VERSION,
        startedAt: "2026-12-01T00:00:00.000Z",
        durationMs: 1000,
        events: [
          {
            t: 0,
            type: "add",
            element: {
              id: "img-foreign-host",
              type: "image",
              x: 0,
              y: 0,
              width: 8,
              height: 8,
              assetUrl: foreignAsset,
            },
          },
        ],
      }),
      "application/json"
    );
    try {
      const result = await deleteStudent(student.id);
      expect(result).toEqual({ ok: true });
      expect(await db.student.findUnique({ where: { id: student.id } })).toBeNull();
      expect(await db.whiteboardSession.findUnique({ where: { id: own.id } })).toBeNull();
    } finally {
      if (previousToken === undefined) delete process.env.BLOB_READ_WRITE_TOKEN;
      else process.env.BLOB_READ_WRITE_TOKEN = previousToken;
    }
  });

  it("does not refuse student delete for a prefix reject or a non-Vercel host", async () => {
    const tutor = await seedTutor();
    const student = await seedStudent(tutor.id);
    mockSessionAsTutor(tutor);
    const own = await seedEndedSession(tutor.id, student.id);
    await db.sessionRecording.updateMany({
      where: { whiteboardSessionId: own.id },
      data: { blobUrl: "https://evil.example/sessions/other/x.webm" },
    });

    const result = await deleteStudent(student.id);

    expect(result).toEqual({ ok: true });
    expect(await db.student.findUnique({ where: { id: student.id } })).toBeNull();
  });

  it("names the running session when requireIdle delete finds it active", async () => {
    const tutor = await seedTutor();
    const student = await seedStudent(tutor.id);
    const startedAt = new Date("2026-03-04T15:04:00.000Z");
    const session = await db.whiteboardSession.create({
      data: {
        adminUserId: tutor.id,
        studentId: student.id,
        consentAcknowledged: true,
        eventsBlobUrl: "https://placeholder.example/events.json",
        sessionPhase: "ACTIVE",
        activatedAt: startedAt,
        startedAt,
      },
    });

    await expect(
      db.$transaction((tx) =>
        deleteWhiteboardSessionRows(tx, [{ id: session.id, noteId: null }], { requireIdle: true })
      )
    ).rejects.toMatchObject({
      name: "StudentDeleteRefused",
      userError: "End the session from Mar 4, 2026, 3:04 PM UTC first.",
    });
    expect(await db.whiteboardSession.findUnique({ where: { id: session.id } })).not.toBeNull();
  });

  it("holds the session row lock before a concurrent session update can proceed", async () => {
    const tutor = await seedTutor();
    const student = await seedStudent(tutor.id);
    mockSessionAsTutor(tutor);
    const own = await seedEndedSession(tutor.id, student.id);
    armHold({ name: "row-delete:tx:after_session_lock", sessionId: own.id });
    const deleting = deleteStudent(student.id);
    const started = Date.now();
    while (holdPointState("row-delete:tx:after_session_lock", own.id).parked < 1) {
      if (Date.now() - started > 5000) throw new Error("delete did not park after the session lock");
      await new Promise((resolve) => setImmediate(resolve));
    }
    let settled: "pending" | "updated" | "missing" = "pending";
    const concurrent = db.whiteboardSession
      .update({
        where: { id: own.id },
        data: { durationSeconds: 9 },
      })
      .then(() => {
        settled = "updated";
      })
      .catch(() => {
        settled = "missing";
      });
    await new Promise((resolve) => setImmediate(resolve));
    expect(settled).toBe("pending");
    releaseHold("row-delete:tx:after_session_lock", own.id);
    const result = await deleting;
    await concurrent;
    expect(result).toEqual({ ok: true });
    expect(settled).toBe("missing");
    expect(holdPointState("row-delete:tx:after_session_lock", own.id).autoReleased).toBe(0);
  }, 20_000);

  it("deletes a real-shaped owned events key that has no session id", async () => {
    const tutor = await seedTutor();
    const student = await seedStudent(tutor.id);
    mockSessionAsTutor(tutor);
    const session = await db.whiteboardSession.create({
      data: {
        adminUserId: tutor.id,
        studentId: student.id,
        consentAcknowledged: true,
        eventsBlobUrl: "https://placeholder.example/events.json",
        endedAt: new Date("2026-12-01T00:00:00.000Z"),
      },
    });
    // Writer shape from create-session-core.ts: Date.now()-events.json, no session id.
    const eventsKey = `whiteboard-sessions/${tutor.id}/${student.id}/1730000000000-events.json`;
    const eventsUrl = putBlob(eventsKey, "{}", "application/json");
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

    const result = await deleteWhiteboardSessionAndDataAction(session.id);

    expect(result).toEqual({ ok: true });
    expect(listedKeys()).not.toContain(eventsKey);
    expect(await db.whiteboardSession.findUnique({ where: { id: session.id } })).toBeNull();
  });

  it("does not delete a sibling session concat key stored on this session's row", async () => {
    const tutor = await seedTutor();
    const student = await seedStudent(tutor.id);
    mockSessionAsTutor(tutor);
    const own = await seedEndedSession(tutor.id, student.id);
    const sibling = await seedEndedSession(tutor.id, student.id);
    const siblingConcatKey = `whiteboard-sessions/${tutor.id}/${student.id}/${sibling.id}-concat.webm`;
    const siblingConcatUrl = harnessBlobUrl(ORIGIN, siblingConcatKey);
    await db.whiteboardSession.update({
      where: { id: own.id },
      data: { concatBlobUrl: siblingConcatUrl },
    });

    const result = await deleteWhiteboardSessionAndDataAction(own.id);

    expect(result).toEqual({ ok: true });
    expect(listedKeys()).toContain(siblingConcatKey);
    expect(await db.whiteboardSession.findUnique({ where: { id: sibling.id } })).not.toBeNull();
  });

  it("two concurrent row deletes of the same student with reversed lock order both finish", async () => {
    const tutor = await seedTutor();
    const student = await seedStudent(tutor.id);
    const first = await seedEndedSession(tutor.id, student.id);
    const second = await seedEndedSession(tutor.id, student.id);
    const pair = [
      { id: first.id, noteId: null },
      { id: second.id, noteId: null },
    ];
    const low = first.id < second.id ? first.id : second.id;
    const high = first.id < second.id ? second.id : first.id;
    armHold({ name: "row-delete:tx:between_session_locks", sessionId: low });
    armHold({ name: "row-delete:tx:between_session_locks", sessionId: high });

    const deleting = Promise.allSettled([
      db.$transaction((tx) => deleteWhiteboardSessionRows(tx, pair), { timeout: 15_000 }),
      db.$transaction((tx) => deleteWhiteboardSessionRows(tx, [...pair].reverse()), { timeout: 15_000 }),
    ]);

    const started = Date.now();
    const bothAccountedFor = async (): Promise<boolean> => {
      const lowParked = holdPointState("row-delete:tx:between_session_locks", low).parked;
      const highParked = holdPointState("row-delete:tx:between_session_locks", high).parked;
      if (lowParked >= 1 && highParked >= 1) return true;
      if (lowParked < 1 && highParked < 1) return false;
      const waiting = await db.$queryRaw<Array<{ n: bigint }>>`
        SELECT COUNT(*)::bigint AS n
        FROM pg_stat_activity
        WHERE datname = current_database()
          AND pid <> pg_backend_pid()
          AND wait_event_type = 'Lock'
      `;
      return Number(waiting[0]?.n ?? 0) >= 1;
    };
    while (!(await bothAccountedFor())) {
      if (Date.now() - started > 5000) {
        throw new Error("deletes did not both park or block on a lock");
      }
      await new Promise((resolve) => setImmediate(resolve));
    }

    // Sorted lock order: both want the lower id first, so only that id parks
    // and the other transaction waits on the row lock.
    // Reversed input without the sort parks both ids and then deadlocks.
    expect(holdPointState("row-delete:tx:between_session_locks", low).parked).toBe(1);
    expect(holdPointState("row-delete:tx:between_session_locks", high).parked).toBe(0);

    releaseHold("row-delete:tx:between_session_locks", low);
    releaseHold("row-delete:tx:between_session_locks", high);
    disarmHold("row-delete:tx:between_session_locks", low);
    disarmHold("row-delete:tx:between_session_locks", high);
    const results = await deleting;

    const rejected = results.filter((item) => item.status === "rejected");
    expect(rejected).toEqual([]);
    expect(holdPointState("row-delete:tx:between_session_locks", low).autoReleased).toBe(0);
    expect(await db.whiteboardSession.findUnique({ where: { id: first.id } })).toBeNull();
    expect(await db.whiteboardSession.findUnique({ where: { id: second.id } })).toBeNull();
  }, 20_000);

  it("says the session is gone when requireIdle delete finds no row", async () => {
    const tutor = await seedTutor();
    const student = await seedStudent(tutor.id);
    const session = await db.whiteboardSession.create({
      data: {
        adminUserId: tutor.id,
        studentId: student.id,
        consentAcknowledged: true,
        eventsBlobUrl: "https://placeholder.example/events.json",
        endedAt: new Date("2026-12-01T00:00:00.000Z"),
      },
    });
    await db.whiteboardSession.delete({ where: { id: session.id } });

    await expect(
      db.$transaction((tx) =>
        deleteWhiteboardSessionRows(tx, [{ id: session.id, noteId: null }], { requireIdle: true })
      )
    ).rejects.toMatchObject({
      name: "StudentDeleteRefused",
      userError: "That session is no longer there. Refresh and try again.",
    });
  });
});

