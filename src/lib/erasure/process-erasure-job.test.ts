/**
 * @jest-environment node
 *
 * E4 erasure orchestrator — unit/integration tests.
 *
 * Coverage:
 *   Grace gate — future purgeEligibleAt blocks blob delete
 *   Full happy path — completed, blobs deleted, content scrubbed
 *   Business data preserved — WhiteboardSession billing + CostEvent
 *   Idempotent retry — double processErasureJob
 *   Crash resume — partial blobsDeletedJson resumes remainder
 *   Cancel — requested-only
 *   No-PII assertion after completion
 *
 * DB: tutoring_notes_test via jest.global-setup.ts.
 * Blob: mocked — no real Vercel Blob store calls.
 */

import fs from "fs";
import path from "path";

const mockList = jest.fn();
const mockFetchPrivateBlobBytes = jest.fn();
const mockDeleteBlob = jest.fn();

jest.mock("@vercel/blob", () => ({
  list: (...args: unknown[]) => mockList(...args),
}));

jest.mock("@/lib/blob", () => ({
  ...jest.requireActual("@/lib/blob"),
  deleteBlob: (...args: unknown[]) => mockDeleteBlob(...args),
  fetchPrivateBlobBytes: (...args: unknown[]) => mockFetchPrivateBlobBytes(...args),
}));

import { db } from "@/lib/db";
import { uniq } from "../../__tests__/helpers/unique-test-token";
import {
  WB_EVENT_LOG_SCHEMA_VERSION,
  type WBEventLog,
} from "@/lib/whiteboard/event-log";
import {
  cancelErasureJob,
  processErasureJob,
} from "@/lib/erasure/process-erasure-job";

const DELETED_LEARNER_NAME = "[Deleted learner]";


async function createTutor() {
  return db.adminUser.create({
    data: { email: `${uniq("tutor")}@example.com`, role: "TUTOR" },
  });
}

async function createAccountHolder() {
  return db.accountHolder.create({
    data: {
      email: `${uniq("ah")}@example.com`,
      emailVerifiedAt: new Date(),
    },
  });
}

async function createLearnerProfile(accountHolderId: string) {
  return db.learnerProfile.create({
    data: {
      accountHolderId,
      displayName: "Test Learner",
    },
  });
}

async function createStudent(
  adminUserId: string,
  learnerProfileId: string,
  opts?: { name?: string; parentEmail?: string }
) {
  return db.student.create({
    data: {
      name: opts?.name ?? "Alice Student",
      parentEmail: opts?.parentEmail ?? `parent-${uniq()}@example.com`,
      adminUserId,
      learnerProfileId,
    },
  });
}

async function createErasureJob(
  scopeKind: "learner_profile" | "account_holder",
  scopeId: string,
  opts?: { purgeEligibleAt?: Date; status?: "requested" | "blobs_purging" | "db_scrubbing" | "completed" | "canceled" | "failed"; blobsDeletedJson?: string[] }
) {
  const now = new Date();
  return db.erasureJob.create({
    data: {
      scopeKind,
      scopeId,
      status: opts?.status ?? "requested",
      requestedByPrincipal: `admin:${uniq("principal")}`,
      purgeEligibleAt: opts?.purgeEligibleAt ?? new Date(now.getTime() - 60_000),
      blobsDeletedJson: opts?.blobsDeletedJson ?? undefined,
    },
  });
}

type FullFixture = {
  tutor: { id: string };
  ah: { id: string };
  lp: { id: string };
  student: { id: string };
  session: { id: string };
  note: { id: string };
  recordingBlobUrl: string;
  eventsBlobUrl: string;
  snapshotBlobUrl: string;
  chunkBlobUrl: string;
  originalPii: {
    studentName: string;
    parentEmail: string;
    topics: string;
    transcript: string;
    tutorNoteContent: string;
  };
};

async function createFullErasureFixture(): Promise<FullFixture> {
  const tutor = await createTutor();
  const ah = await createAccountHolder();
  const lp = await createLearnerProfile(ah.id);
  const student = await createStudent(tutor.id, lp.id, {
    name: "Alice SecretName",
    parentEmail: `secret-parent-${uniq()}@example.com`,
  });

  const store = "https://abc.private.blob.vercel-storage.com";
  const eventsBlobUrl = `${store}/whiteboard-sessions/${tutor.id}/${student.id}/${uniq()}-events.json`;
  const snapshotBlobUrl = `${store}/whiteboard-sessions/${tutor.id}/${student.id}/${uniq()}-snap.png`;
  const recordingBlobUrl = `${store}/sessions/${student.id}/${uniq()}.webm`;
  const chunkBlobUrl = `${store}/sessions/${student.id}/${uniq()}-chunk.webm`;

  const session = await db.whiteboardSession.create({
    data: {
      adminUserId: tutor.id,
      studentId: student.id,
      consentAcknowledged: true,
      eventsBlobUrl,
      snapshotBlobUrl,
      eventsSchemaVersion: 1,
      activeMs: 42_000,
      durationSeconds: 120,
      bothConnectedAt: new Date("2026-01-15T10:00:00Z"),
      activatedAt: new Date("2026-01-15T10:00:00Z"),
      startedAt: new Date("2026-01-15T10:00:00Z"),
    },
  });

  const note = await db.sessionNote.create({
    data: {
      studentId: student.id,
      date: new Date("2026-01-15"),
      topics: "Secret topics about Alice",
      homework: "Secret homework",
      assessment: "Secret assessment",
      nextSteps: "Secret next steps",
      linksJson: '["https://secret.example.com"]',
    },
  });

  await db.sessionRecording.create({
    data: {
      adminUserId: tutor.id,
      studentId: student.id,
      noteId: note.id,
      whiteboardSessionId: session.id,
      blobUrl: recordingBlobUrl,
      mimeType: "audio/webm",
      sizeBytes: 2048,
      transcript: "Secret transcript text about Alice",
    },
  });

  await db.transcriptChunk.create({
    data: {
      sessionId: session.id,
      chunkBlobUrl,
      recordingTimeOffsetMs: 0,
      status: "done",
      transcript: "Secret chunk transcript",
    },
  });

  await db.tutorNote.create({
    data: {
      sessionId: session.id,
      status: "done",
      content: "Secret tutor note about Alice",
    },
  });

  await db.sessionParticipant.create({
    data: {
      whiteboardSessionId: session.id,
      learnerProfileId: lp.id,
    },
  });

  await db.whiteboardJoinToken.create({
    data: {
      whiteboardSessionId: session.id,
      token: uniq("join-token"),
      expiresAt: new Date(Date.now() + 3_600_000),
    },
  });

  await db.whiteboardEventBatch.create({
    data: {
      whiteboardSessionId: session.id,
      batchSeq: 1,
      fromEventIndex: 0,
      toEventIndex: 2,
      eventsJson: [{ t: 0, type: "snapshot", elements: [] }],
      boardDocumentJson: { schemaVersion: 1, activePageId: "p1", pageList: [], pages: {} },
      schemaVersion: WB_EVENT_LOG_SCHEMA_VERSION,
    },
  });

  const shareLink = await db.shareLink.create({
    data: {
      studentId: student.id,
      token: uniq("share"),
    },
  });

  await db.noteView.create({
    data: {
      shareToken: shareLink.token,
      noteId: note.id,
    },
  });

  await db.consentRecord.create({
    data: {
      learnerProfileId: lp.id,
      adminUserId: tutor.id,
      version: 1,
      allowLiveSession: true,
      allowAudioRecording: true,
      allowWhiteboardRecording: true,
      allowNoteSending: true,
      setByAccountHolderId: ah.id,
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

  await db.costEvent.create({
    data: {
      kind: "WHISPER_TRANSCRIPTION",
      model: "whisper-1",
      adminUserId: tutor.id,
      studentId: student.id,
      whiteboardSessionId: session.id,
      audioSeconds: 60,
    },
  });

  return {
    tutor,
    ah,
    lp,
    student,
    session,
    note,
    recordingBlobUrl,
    eventsBlobUrl,
    snapshotBlobUrl,
    chunkBlobUrl,
    originalPii: {
      studentName: "Alice SecretName",
      parentEmail: student.parentEmail!,
      topics: "Secret topics about Alice",
      transcript: "Secret transcript text about Alice",
      tutorNoteContent: "Secret tutor note about Alice",
    },
  };
}

function buildEmptyEventsLog(): WBEventLog {
  return {
    schemaVersion: WB_EVENT_LOG_SCHEMA_VERSION,
    startedAt: new Date().toISOString(),
    durationMs: 1000,
    events: [],
  };
}

function setupBlobMocks(sessionId: string) {
  mockDeleteBlob.mockResolvedValue(undefined);
  mockFetchPrivateBlobBytes.mockResolvedValue({
    buffer: Buffer.from(JSON.stringify(buildEmptyEventsLog()), "utf8"),
    contentType: "application/json",
  });
  mockList.mockImplementation(async (opts: { prefix?: string }) => {
    if (opts.prefix === `whiteboard-checkpoints/${sessionId}/`) {
      return { blobs: [], hasMore: false };
    }
    return { blobs: [], hasMore: false };
  });
}

beforeEach(() => {
  jest.clearAllMocks();
  mockList.mockResolvedValue({ blobs: [], hasMore: false, cursor: undefined });
  mockDeleteBlob.mockResolvedValue(undefined);
});

afterAll(async () => {
  await db.$disconnect();
});

// ---------------------------------------------------------------------------
// Grace gate
// ---------------------------------------------------------------------------

describe("processErasureJob — grace gate", () => {
  it("leaves status requested and calls deleteBlob zero times when purgeEligibleAt is in the future", async () => {
    const fixture = await createFullErasureFixture();
    setupBlobMocks(fixture.session.id);

    const futureEligible = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
    const job = await createErasureJob("learner_profile", fixture.lp.id, {
      purgeEligibleAt: futureEligible,
    });

    const result = await processErasureJob(job.id);

    expect(result.status).toBe("requested");
    expect(mockDeleteBlob).not.toHaveBeenCalled();

    const row = await db.erasureJob.findUnique({ where: { id: job.id } });
    expect(row!.status).toBe("requested");
  });

  it("advances and purges when purgeEligibleAt is in the past", async () => {
    const fixture = await createFullErasureFixture();
    setupBlobMocks(fixture.session.id);

    const job = await createErasureJob("learner_profile", fixture.lp.id, {
      purgeEligibleAt: new Date(Date.now() - 1000),
    });

    const result = await processErasureJob(job.id);

    expect(result.status).toBe("completed");
    expect(mockDeleteBlob).toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// Full happy path + no-PII (Test 1)
// ---------------------------------------------------------------------------

describe("processErasureJob — happy path", () => {
  it("stays in blobs_purging and deletes nothing when events.json cannot be read", async () => {
    const fixture = await createFullErasureFixture();
    setupBlobMocks(fixture.session.id);
    mockFetchPrivateBlobBytes.mockRejectedValue(new Error("HTTP 500"));
    const job = await createErasureJob("learner_profile", fixture.lp.id);

    const result = await processErasureJob(job.id);

    expect(result.status).toBe("blobs_purging");
    const jobRow = await db.erasureJob.findUnique({ where: { id: job.id } });
    const rejected = Array.isArray(jobRow!.rejectedBlobsJson) ? jobRow!.rejectedBlobsJson : [];
    expect(
      rejected.some(
        (item) =>
          item &&
          typeof item === "object" &&
          "reason" in item &&
          (item as { reason: string }).reason === "events_transient_attempts" &&
          (item as { attempts?: number }).attempts === 1
      )
    ).toBe(true);
    expect(mockDeleteBlob).not.toHaveBeenCalled();
    const session = await db.whiteboardSession.findUnique({ where: { id: fixture.session.id } });
    expect(session!.eventsBlobUrl).toBe(fixture.eventsBlobUrl);
  });

  it("completes erasure: blobs deleted, content scrubbed, Student.erasedAt set", async () => {
    const fixture = await createFullErasureFixture();
    setupBlobMocks(fixture.session.id);

    const job = await createErasureJob("learner_profile", fixture.lp.id);

    const result = await processErasureJob(job.id);
    expect(result.status).toBe("completed");

    const expectedUrls = [
      fixture.recordingBlobUrl,
      fixture.eventsBlobUrl,
      fixture.snapshotBlobUrl,
      fixture.chunkBlobUrl,
    ];
    for (const url of expectedUrls) {
      expect(mockDeleteBlob).toHaveBeenCalledWith(url);
    }

    const note = await db.sessionNote.findUnique({ where: { id: fixture.note.id } });
    expect(note).not.toBeNull();
    expect(note!.topics).toBe("");
    expect(note!.homework).toBe("");
    expect(note!.assessment).toBe("");
    expect(note!.nextSteps).toBe("");
    expect(note!.linksJson).toBe("[]");

    expect(await db.sessionRecording.count({ where: { studentId: fixture.student.id } })).toBe(0);
    expect(await db.transcriptChunk.count({ where: { sessionId: fixture.session.id } })).toBe(0);
    expect(await db.tutorNote.count({ where: { sessionId: fixture.session.id } })).toBe(0);
    expect(await db.sessionParticipant.count({ where: { whiteboardSessionId: fixture.session.id } })).toBe(0);
    expect(await db.whiteboardJoinToken.count({ where: { whiteboardSessionId: fixture.session.id } })).toBe(0);
    expect(
      await db.whiteboardEventBatch.count({
        where: { whiteboardSessionId: fixture.session.id },
      })
    ).toBe(0);
    expect(await db.noteView.count({ where: { noteId: fixture.note.id } })).toBe(0);

    const session = await db.whiteboardSession.findUnique({ where: { id: fixture.session.id } });
    expect(session).not.toBeNull();
    expect(session!.eventsBlobUrl).toBe("");
    expect(session!.snapshotBlobUrl).toBeNull();
    expect(session!.activeMs).toBe(42_000);
    expect(session!.durationSeconds).toBe(120);

    const student = await db.student.findUnique({ where: { id: fixture.student.id } });
    expect(student!.name).toBe(DELETED_LEARNER_NAME);
    expect(student!.parentEmail).toBeNull();
    expect(student!.erasedAt).not.toBeNull();

    const lp = await db.learnerProfile.findUnique({ where: { id: fixture.lp.id } });
    expect(lp!.displayName).toBe("Deleted learner");
    expect(
      await db.learnerCredential.count({ where: { learnerProfileId: fixture.lp.id } })
    ).toBe(0);

    const shareLink = await db.shareLink.findFirst({ where: { studentId: fixture.student.id } });
    expect(shareLink!.revokedAt).not.toBeNull();

    const jobRow = await db.erasureJob.findUnique({ where: { id: job.id } });
    expect(jobRow!.status).toBe("completed");
    expect(jobRow!.completedAt).not.toBeNull();
  });

  it("Test 1 — no PII remains in scrubbed fields after completion", async () => {
    const fixture = await createFullErasureFixture();
    setupBlobMocks(fixture.session.id);

    const job = await createErasureJob("learner_profile", fixture.lp.id);
    await processErasureJob(job.id);

    const note = await db.sessionNote.findUnique({ where: { id: fixture.note.id } });
    const fields = [note!.topics, note!.homework, note!.assessment, note!.nextSteps, note!.linksJson];
    for (const field of fields) {
      expect(field).not.toContain("Alice");
      expect(field).not.toContain("Secret");
    }

    const student = await db.student.findUnique({ where: { id: fixture.student.id } });
    expect(student!.name).not.toContain("Alice");
    expect(student!.name).not.toContain("Secret");
    expect(student!.parentEmail).toBeNull();

    const lp = await db.learnerProfile.findUnique({ where: { id: fixture.lp.id } });
    expect(lp!.displayName).toBe("Deleted learner");
  });
});

// ---------------------------------------------------------------------------
// Business data preserved (Test 3)
// ---------------------------------------------------------------------------

describe("processErasureJob — business data preserved", () => {
  it("keeps WhiteboardSession billing columns and CostEvent rows", async () => {
    const fixture = await createFullErasureFixture();
    setupBlobMocks(fixture.session.id);

    const beforeSession = await db.whiteboardSession.findUnique({
      where: { id: fixture.session.id },
    });

    const job = await createErasureJob("learner_profile", fixture.lp.id);
    await processErasureJob(job.id);

    const afterSession = await db.whiteboardSession.findUnique({
      where: { id: fixture.session.id },
    });
    expect(afterSession).not.toBeNull();
    expect(afterSession!.activeMs).toBe(beforeSession!.activeMs);
    expect(afterSession!.durationSeconds).toBe(beforeSession!.durationSeconds);
    expect(afterSession!.startedAt.getTime()).toBe(beforeSession!.startedAt.getTime());
    expect(afterSession!.bothConnectedAt!.getTime()).toBe(
      beforeSession!.bothConnectedAt!.getTime()
    );
    expect(afterSession!.activatedAt!.getTime()).toBe(
      beforeSession!.activatedAt!.getTime()
    );

    const costEvents = await db.costEvent.findMany({
      where: { whiteboardSessionId: fixture.session.id },
    });
    expect(costEvents.length).toBe(1);

    const consentRecords = await db.consentRecord.count({
      where: { learnerProfileId: fixture.lp.id },
    });
    expect(consentRecords).toBe(1);

    const snapshots = await db.sessionConsentSnapshot.count({
      where: { whiteboardSessionId: fixture.session.id },
    });
    expect(snapshots).toBe(1);
  });
});

describe("processErasureJob — a thrown blob delete is not a completed delete", () => {
  it("stays in blobs_purging and does not record the thrown URL as deleted", async () => {
    const fixture = await createFullErasureFixture();
    setupBlobMocks(fixture.session.id);
    mockDeleteBlob.mockImplementation(async (url: string) => {
      if (url === fixture.recordingBlobUrl) {
        throw new Error("blob host rejected");
      }
    });

    const job = await createErasureJob("learner_profile", fixture.lp.id);
    const result = await processErasureJob(job.id);

    expect(result.status).toBe("blobs_purging");
    const row = await db.erasureJob.findUniqueOrThrow({ where: { id: job.id } });
    const recorded = Array.isArray(row.blobsDeletedJson) ? row.blobsDeletedJson : [];
    expect(recorded).not.toContain(fixture.recordingBlobUrl);
    const student = await db.student.findUniqueOrThrow({ where: { id: fixture.student.id } });
    expect(student.erasedAt).toBeNull();
  });
});

describe("processErasureJob — email, claim invite, and event unlink", () => {
  it("drops in-scope email rows, nulls the claim-invite email, unlinks events, and a second run stays clean", async () => {
    const fixture = await createFullErasureFixture();
    setupBlobMocks(fixture.session.id);
    const link = await db.shareLink.findFirstOrThrow({ where: { studentId: fixture.student.id } });
    const otherTutor = await createTutor();
    const otherAh = await createAccountHolder();
    const otherLp = await createLearnerProfile(otherAh.id);
    const otherStudent = await createStudent(otherTutor.id, otherLp.id, {
      name: "Other Child",
      parentEmail: "other-parent@example.com",
    });
    const otherLink = await db.shareLink.create({
      data: { studentId: otherStudent.id, token: uniq("other-share") },
    });
    const ownMail = await db.emailMessage.create({
      data: {
        toEmail: fixture.originalPii.parentEmail,
        subject: "Notes",
        bodyText: fixture.originalPii.studentName,
        linkUrl: `https://app.example/s/${link.token}`,
        adminUserId: fixture.tutor.id,
      },
    });
    const otherMail = await db.emailMessage.create({
      data: {
        toEmail: "other-parent@example.com",
        subject: "Notes",
        bodyText: "Other Child",
        linkUrl: `https://app.example/s/${otherLink.token}`,
        adminUserId: otherTutor.id,
      },
    });
    await db.studentClaimInvite.create({
      data: {
        studentId: fixture.student.id,
        adminUserId: fixture.tutor.id,
        tokenHash: uniq("invite-hash"),
        expiresAt: new Date(Date.now() + 86_400_000),
        intendedEmail: fixture.originalPii.parentEmail,
      },
    });
    const product = await db.productEvent.create({
      data: {
        kind: "SESSION_ENDED",
        adminUserId: fixture.tutor.id,
        studentId: fixture.student.id,
        whiteboardSessionId: fixture.session.id,
      },
    });

    const job = await createErasureJob("learner_profile", fixture.lp.id);
    expect((await processErasureJob(job.id)).status).toBe("completed");

    expect(await db.emailMessage.findUnique({ where: { id: ownMail.id } })).toBeNull();
    expect(await db.emailMessage.findUnique({ where: { id: otherMail.id } })).not.toBeNull();
    const invite = await db.studentClaimInvite.findFirstOrThrow({
      where: { studentId: fixture.student.id },
    });
    expect(invite.intendedEmail).toBeNull();
    const productRow = await db.productEvent.findUniqueOrThrow({ where: { id: product.id } });
    expect(productRow.studentId).toBeNull();
    const cost = await db.costEvent.findFirstOrThrow({
      where: { whiteboardSessionId: fixture.session.id },
    });
    expect(cost.studentId).toBeNull();

    expect((await processErasureJob(job.id)).status).toBe("completed");
    expect(await db.emailMessage.findUnique({ where: { id: ownMail.id } })).toBeNull();
    expect(
      (await db.studentClaimInvite.findFirstOrThrow({ where: { studentId: fixture.student.id } }))
        .intendedEmail
    ).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Idempotent retry (Test 5)
// ---------------------------------------------------------------------------

describe("processErasureJob — idempotent retry", () => {
  it("running twice on the same job completes without error or double-delete side effects", async () => {
    const fixture = await createFullErasureFixture();
    setupBlobMocks(fixture.session.id);

    const job = await createErasureJob("learner_profile", fixture.lp.id);

    const first = await processErasureJob(job.id);
    expect(first.status).toBe("completed");
    const deleteCountAfterFirst = mockDeleteBlob.mock.calls.length;

    const second = await processErasureJob(job.id);
    expect(second.status).toBe("completed");
    expect(mockDeleteBlob.mock.calls.length).toBe(deleteCountAfterFirst);

    const student = await db.student.findUnique({ where: { id: fixture.student.id } });
    expect(student!.erasedAt).not.toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Crash resume (Test 6)
// ---------------------------------------------------------------------------

describe("processErasureJob — crash resume", () => {
  it("resumes blobs_purging from partial blobsDeletedJson and completes", async () => {
    const fixture = await createFullErasureFixture();
    setupBlobMocks(fixture.session.id);

    const job = await createErasureJob("learner_profile", fixture.lp.id, {
      status: "blobs_purging",
      blobsDeletedJson: [fixture.recordingBlobUrl, fixture.eventsBlobUrl],
    });

    const result = await processErasureJob(job.id);
    expect(result.status).toBe("completed");

    expect(mockDeleteBlob).toHaveBeenCalledWith(fixture.snapshotBlobUrl);
    expect(mockDeleteBlob).toHaveBeenCalledWith(fixture.chunkBlobUrl);

    const callCount = (url: string) =>
      mockDeleteBlob.mock.calls.filter((c) => c[0] === url).length;
    // Inventory-1 URLs already in blobsDeletedJson — skipped in blobs_purging resume,
    // then purged once in H-2 second pass (row still present for enumeration).
    expect(callCount(fixture.recordingBlobUrl)).toBe(1);
    expect(callCount(fixture.eventsBlobUrl)).toBe(1);
    // Remaining inventory-1 URLs deleted in blobs_purging resume, then idempotently in H-2.
    expect(callCount(fixture.snapshotBlobUrl)).toBe(2);
    expect(callCount(fixture.chunkBlobUrl)).toBe(2);

    const student = await db.student.findUnique({ where: { id: fixture.student.id } });
    expect(student!.erasedAt).not.toBeNull();
  });
});

describe("processErasureJob — rejected blob URL", () => {
  it("completes erasure, records the reject, and does not delete a foreign-prefix URL", async () => {
    const fixture = await createFullErasureFixture();
    setupBlobMocks(fixture.session.id);
    const hostile =
      "https://abc.private.blob.vercel-storage.com/sessions/other-family/secret.webm";
    await db.sessionRecording.updateMany({
      where: { studentId: fixture.student.id },
      data: { blobUrl: hostile },
    });
    const job = await createErasureJob("learner_profile", fixture.lp.id, {
      status: "blobs_purging",
      blobsDeletedJson: [],
    });
    const warn = jest.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const result = await processErasureJob(job.id);
      expect(result.status).toBe("completed");
      const lines = warn.mock.calls.map((call) => String(call[0]));
      expect(lines.some((line) => line.includes("[bua] action=rejected surface=erasure"))).toBe(true);
      expect(lines.join("\n")).not.toContain(hostile);
      expect(mockDeleteBlob).not.toHaveBeenCalledWith(hostile);
      const row = await db.erasureJob.findUnique({ where: { id: job.id } });
      const deleted = Array.isArray(row!.blobsDeletedJson) ? row!.blobsDeletedJson : [];
      expect(deleted).not.toContain(hostile);
      expect(row!.status).toBe("completed");
      const rejected = Array.isArray(row!.rejectedBlobsJson) ? row!.rejectedBlobsJson : [];
      expect(rejected.length).toBeGreaterThan(0);
      const student = await db.student.findUnique({ where: { id: fixture.student.id } });
      expect(student!.erasedAt).not.toBeNull();
    } finally {
      warn.mockRestore();
    }
  });

  it("still scrubs the database when the second pass rejects a foreign-prefix blob", async () => {
    const fixture = await createFullErasureFixture();
    setupBlobMocks(fixture.session.id);
    const hostile =
      "https://abc.private.blob.vercel-storage.com/sessions/other-family/late.webm";
    const job = await createErasureJob("learner_profile", fixture.lp.id, {
      status: "db_scrubbing",
      blobsDeletedJson: [
        fixture.eventsBlobUrl,
        fixture.snapshotBlobUrl,
        fixture.chunkBlobUrl,
        fixture.recordingBlobUrl,
      ],
    });
    await db.sessionRecording.updateMany({
      where: { studentId: fixture.student.id },
      data: { blobUrl: hostile },
    });
    const result = await processErasureJob(job.id);
    expect(result.status).toBe("completed");
    const row = await db.erasureJob.findUnique({ where: { id: job.id } });
    expect(row!.status).toBe("completed");
    const deleted = Array.isArray(row!.blobsDeletedJson) ? row!.blobsDeletedJson : [];
    expect(deleted).not.toContain(hostile);
    expect(mockDeleteBlob).not.toHaveBeenCalledWith(hostile);
    const rejected = Array.isArray(row!.rejectedBlobsJson) ? row!.rejectedBlobsJson : [];
    expect(rejected.length).toBeGreaterThan(0);
    const student = await db.student.findUnique({ where: { id: fixture.student.id } });
    expect(student!.erasedAt).not.toBeNull();
  });

  it("continues after a permanent events.json parse failure and records a note", async () => {
    const fixture = await createFullErasureFixture();
    setupBlobMocks(fixture.session.id);
    mockFetchPrivateBlobBytes.mockResolvedValue({
      buffer: Buffer.from("not-json", "utf8"),
      contentType: "application/json",
    });
    const job = await createErasureJob("learner_profile", fixture.lp.id);
    const result = await processErasureJob(job.id);
    expect(result.status).toBe("completed");
    const row = await db.erasureJob.findUnique({ where: { id: job.id } });
    const rejected = Array.isArray(row!.rejectedBlobsJson) ? row!.rejectedBlobsJson : [];
    expect(
      rejected.some(
        (item) =>
          item &&
          typeof item === "object" &&
          "reason" in item &&
          (item as { reason: string }).reason === "events_permanent"
      )
    ).toBe(true);
    const student = await db.student.findUnique({ where: { id: fixture.student.id } });
    expect(student!.erasedAt).not.toBeNull();
  });

  it("treats a transient events.json failure as permanent after five job attempts", async () => {
    const fixture = await createFullErasureFixture();
    setupBlobMocks(fixture.session.id);
    mockFetchPrivateBlobBytes.mockRejectedValue(new Error("HTTP 500"));
    const job = await createErasureJob("learner_profile", fixture.lp.id, {
      status: "blobs_purging",
      blobsDeletedJson: [],
    });
    await db.erasureJob.update({
      where: { id: job.id },
      data: {
        rejectedBlobsJson: [
          {
            urlHash: "n/a",
            reason: "events_transient_attempts",
            surface: "events",
            attempts: 4,
          },
        ],
      },
    });
    const result = await processErasureJob(job.id);
    expect(result.status).toBe("completed");
    const row = await db.erasureJob.findUnique({ where: { id: job.id } });
    const rejected = Array.isArray(row!.rejectedBlobsJson) ? row!.rejectedBlobsJson : [];
    expect(
      rejected.some(
        (item) =>
          item &&
          typeof item === "object" &&
          "reason" in item &&
          (item as { reason: string }).reason === "events_transient_capped"
      )
    ).toBe(true);
  });

  it("does not append the same rejected blob twice across the first and second pass", async () => {
    const fixture = await createFullErasureFixture();
    setupBlobMocks(fixture.session.id);
    const hostile =
      "https://abc.private.blob.vercel-storage.com/sessions/other-family/secret.webm";
    await db.sessionRecording.updateMany({
      where: { studentId: fixture.student.id },
      data: { blobUrl: hostile },
    });
    const job = await createErasureJob("learner_profile", fixture.lp.id, {
      status: "blobs_purging",
      blobsDeletedJson: [],
    });
    const first = await processErasureJob(job.id);
    expect(first.status).toBe("completed");
    const row = await db.erasureJob.findUnique({ where: { id: job.id } });
    const rejected = Array.isArray(row!.rejectedBlobsJson) ? row!.rejectedBlobsJson : [];
    const keys = rejected.map((item) => {
      const rec = item as { urlHash?: string; reason?: string; surface?: string; note?: string };
      return `${rec.urlHash}|${rec.reason}|${rec.surface}|${rec.note ?? ""}`;
    });
    expect(new Set(keys).size).toBe(keys.length);
  });

  it("treats HTTP 401 on events.json as transient and stays in blobs_purging", async () => {
    const fixture = await createFullErasureFixture();
    setupBlobMocks(fixture.session.id);
    mockFetchPrivateBlobBytes.mockRejectedValue(new Error("HTTP 401 Unauthorized"));
    const job = await createErasureJob("learner_profile", fixture.lp.id);
    const result = await processErasureJob(job.id);
    expect(result.status).toBe("blobs_purging");
    const session = await db.whiteboardSession.findUnique({ where: { id: fixture.session.id } });
    expect(session!.eventsBlobUrl).toBe(fixture.eventsBlobUrl);
  });
});

// ---------------------------------------------------------------------------
// H-2 second pass ordering (in-flight upload straggler)
// ---------------------------------------------------------------------------

describe("processErasureJob — H-2 straggler purge before DB scrub", () => {
  it("purges in-flight recording blob via H-2 second pass while DB row still exists", async () => {
    const fixture = await createFullErasureFixture();
    setupBlobMocks(fixture.session.id);

    // Simulate blobs_purging completed for inventory-1 but missed an in-flight upload.
    const job = await createErasureJob("learner_profile", fixture.lp.id, {
      status: "db_scrubbing",
      blobsDeletedJson: [
        fixture.eventsBlobUrl,
        fixture.snapshotBlobUrl,
        fixture.chunkBlobUrl,
      ],
    });

    const rowExistedAtH2Delete = new Map<string, boolean>();
    mockDeleteBlob.mockImplementation(async (url: string) => {
      if (url === fixture.recordingBlobUrl) {
        const count = await db.sessionRecording.count({
          where: { studentId: fixture.student.id, blobUrl: url },
        });
        rowExistedAtH2Delete.set(url, count > 0);
      }
    });

    const result = await processErasureJob(job.id);
    expect(result.status).toBe("completed");

    expect(mockDeleteBlob).toHaveBeenCalledWith(fixture.recordingBlobUrl);
    expect(rowExistedAtH2Delete.get(fixture.recordingBlobUrl)).toBe(true);

    expect(
      await db.sessionRecording.count({ where: { studentId: fixture.student.id } })
    ).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// advancePhase TOCTOU abort (BLOCKER D/F)
// ---------------------------------------------------------------------------

describe("processErasureJob — advancePhase TOCTOU abort", () => {
  it("aborts phase advance when job status changes concurrently (does not overwrite cancel)", async () => {
    const fixture = await createFullErasureFixture();
    setupBlobMocks(fixture.session.id);

    const job = await createErasureJob("learner_profile", fixture.lp.id, {
      status: "blobs_purging",
      blobsDeletedJson: [],
    });

    let cancelInjected = false;
    mockDeleteBlob.mockImplementation(async () => {
      if (!cancelInjected) {
        cancelInjected = true;
        await db.erasureJob.update({
          where: { id: job.id },
          data: { status: "canceled", canceledAt: new Date() },
        });
      }
    });

    await expect(processErasureJob(job.id)).rejects.toThrow(
      /phase advance aborted/i
    );

    const row = await db.erasureJob.findUnique({ where: { id: job.id } });
    expect(row!.status).toBe("canceled");
    expect(row!.status).not.toBe("db_scrubbing");
  });
});

// ---------------------------------------------------------------------------
// Cancel
// ---------------------------------------------------------------------------

describe("cancelErasureJob", () => {
  it("cancels a requested job during grace window and restores tombstone + credentials", async () => {
    const fixture = await createFullErasureFixture();
    await db.learnerCredential.create({
      data: {
        learnerProfileId: fixture.lp.id,
        accountHolderId: fixture.ah.id,
        username: `cancel_${uniq()}`,
        secretHash: "not-used",
        disabled: true,
      },
    });
    await db.learnerProfile.update({
      where: { id: fixture.lp.id },
      data: { tombstonedAt: new Date() },
    });

    const futureEligible = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
    const job = await createErasureJob("learner_profile", fixture.lp.id, {
      purgeEligibleAt: futureEligible,
    });

    const result = await cancelErasureJob(job.id);
    expect(result.status).toBe("canceled");

    const row = await db.erasureJob.findUnique({ where: { id: job.id } });
    expect(row!.status).toBe("canceled");
    expect(row!.canceledAt).not.toBeNull();

    const lp = await db.learnerProfile.findUnique({ where: { id: fixture.lp.id } });
    expect(lp!.tombstonedAt).toBeNull();

    const cred = await db.learnerCredential.findFirst({
      where: { learnerProfileId: fixture.lp.id },
    });
    expect(cred!.disabled).toBe(false);
  });

  it("rejects cancel for blobs_purging job", async () => {
    const fixture = await createFullErasureFixture();
    const job = await createErasureJob("learner_profile", fixture.lp.id, {
      status: "blobs_purging",
    });

    await expect(cancelErasureJob(job.id)).rejects.toThrow(/Cannot cancel/);

    const row = await db.erasureJob.findUnique({ where: { id: job.id } });
    expect(row!.status).toBe("blobs_purging");
  });

  it("rejects cancel for completed job", async () => {
    const fixture = await createFullErasureFixture();
    setupBlobMocks(fixture.session.id);

    const job = await createErasureJob("learner_profile", fixture.lp.id);
    await processErasureJob(job.id);

    await expect(cancelErasureJob(job.id)).rejects.toThrow(/Cannot cancel/);

    const row = await db.erasureJob.findUnique({ where: { id: job.id } });
    expect(row!.status).toBe("completed");
  });
});

/**
 * Columns on rows scrubDbContent owns for an erased learner.
 * Personal columns must be cleared by ownership. ConsentRecord stays, and none of
 * its columns are personal (the kept row is the on/off choices and when).
 */
const LEARNER_ROW_COLUMNS: Record<string, { personal: string[]; notPersonal: string[] }> = {
  Student: {
    personal: ["name", "parentEmail"],
    notPersonal: [
      "id",
      "createdAt",
      "adminUserId",
      "organizationId",
      "recordingDefaultEnabled",
      "isTestFixture",
      "learnerProfileId",
      "erasedAt",
      "icsShowFullName",
    ],
  },
  SessionNote: {
    personal: ["topics", "homework", "assessment", "nextSteps", "linksJson"],
    notPersonal: [
      "id",
      "studentId",
      "date",
      "template",
      "status",
      "sentAt",
      "startTime",
      "endTime",
      "aiGenerated",
      "aiPromptVersion",
      "shareRecordingInEmail",
      "createdAt",
      "updatedAt",
    ],
  },
  OrganizationLearner: {
    personal: ["givenName", "familyName", "brief"],
    notPersonal: [
      "id",
      "studentId",
      "organizationId",
      "createdByAdminUserId",
      "createdAt",
      "updatedAt",
    ],
  },
  ScheduledSession: {
    personal: ["subject", "notes", "location"],
    notPersonal: [
      "id",
      "adminUserId",
      "studentId",
      "date",
      "startTime",
      "endTime",
      "startAt",
      "endAt",
      "plannedDurationMinutes",
      "googleEventId",
      "createdAt",
      "updatedAt",
    ],
  },
  ConsentRecord: {
    personal: [],
    notPersonal: [
      "id",
      "learnerProfileId",
      "adminUserId",
      "organizationId",
      "version",
      "allowLiveSession",
      "allowAudioRecording",
      "allowWhiteboardRecording",
      "allowNoteSending",
      "setByAccountHolderId",
      "captureMethod",
      "setAt",
    ],
  },
};

function schemaColumns(modelName: string): string[] {
  const schema = fs.readFileSync(
    path.join(process.cwd(), "prisma", "schema.prisma"),
    "utf8"
  );
  const match = schema.match(new RegExp(`model ${modelName} \\{([\\s\\S]*?)\\n\\}`));
  if (!match) {
    throw new Error(`model ${modelName} not found in schema`);
  }
  const columns: string[] = [];
  for (const raw of match[1].split("\n")) {
    const line = raw.replace(/\/\/.*$/, "").trim();
    if (!line || line.startsWith("@@") || line.startsWith("*") || line.startsWith("/*")) {
      continue;
    }
    if (line.includes("@relation")) continue;
    const field = line.match(/^(\w+)\s+([\w[\]]+)/);
    if (!field) continue;
    const typeName = field[2].replace(/\[\]$/, "");
    const scalar = new Set([
      "String",
      "Int",
      "Boolean",
      "DateTime",
      "Float",
      "Decimal",
      "BigInt",
      "Json",
      "Bytes",
    ]);
    // Relation fields name another model and carry no column attribute.
    // Enum columns are attributes (@default or similar) and stay in the registry.
    if (!scalar.has(typeName) && !line.includes("@")) continue;
    if (field[2].includes("[]")) continue;
    columns.push(field[1]);
  }
  return columns;
}

describe("learner-row column registry", () => {
  it("fails when a column on an erased learner's rows is unclassified", () => {
    for (const [model, classes] of Object.entries(LEARNER_ROW_COLUMNS)) {
      const classified = new Set([...classes.personal, ...classes.notPersonal]);
      const columns = schemaColumns(model);
      const missing = columns.filter((column) => !classified.has(column));
      expect(missing).toEqual([]);
      const extra = [...classified].filter((column) => !columns.includes(column));
      expect(extra).toEqual([]);
    }
  });
});

/**
 * Values the org-learner test observes on the learner who is not erased.
 * Every other personal column gets a sentinel from the registry name so a
 * newly classified column is seeded without a hand-written case.
 */
function personalSeedValue(
  model: string,
  column: string,
  marker: string,
  displayName: string
): string {
  const observed: Record<string, string> = {
    "Student.name": displayName,
    "Student.parentEmail": `${marker}@example.com`,
    "SessionNote.topics": `topics ${marker}`,
    "SessionNote.homework": `homework ${marker}`,
    "SessionNote.assessment": `assessment ${marker}`,
    "SessionNote.nextSteps": `next ${marker}`,
    "OrganizationLearner.givenName": "Jordan",
    "OrganizationLearner.familyName": "Lee",
    "OrganizationLearner.brief": `brief ${marker}`,
    "ScheduledSession.subject": `subject ${marker}`,
    "ScheduledSession.notes": `notes ${marker}`,
    "ScheduledSession.location": `location ${marker}`,
  };
  return observed[`${model}.${column}`] ?? `${model}.${column} ${marker}`;
}

function assignPersonal<T extends Record<string, unknown>>(
  model: string,
  marker: string,
  displayName: string,
  base: T
): T {
  const data: Record<string, unknown> = { ...base };
  for (const column of LEARNER_ROW_COLUMNS[model].personal) {
    data[column] = personalSeedValue(model, column, marker, displayName);
  }
  return data as T;
}

type SeededLearner = {
  lp: { id: string };
  student: { id: string };
  appointment: { id: string };
  consent: { id: string };
  note: { id: string };
};

async function seedLearner(opts: {
  marker: string;
  ownerId: string;
  organizationId: string;
  displayName: string;
}): Promise<SeededLearner> {
  const { marker, ownerId, organizationId, displayName } = opts;
  const ah = await createAccountHolder();
  const lp = await db.learnerProfile.create({
    data: {
      accountHolderId: ah.id,
      displayName,
      isSelfLearner: false,
    },
  });
  const student = await db.student.create({
    data: assignPersonal("Student", marker, displayName, {
      name: displayName,
      adminUserId: null,
      organizationId,
      learnerProfileId: lp.id,
      parentEmail: `${marker}@example.com`,
    }),
  });
  await db.organizationLearner.create({
    data: assignPersonal("OrganizationLearner", marker, displayName, {
      studentId: student.id,
      organizationId,
      givenName: "Jordan",
      familyName: "Lee",
      brief: `brief ${marker}`,
      createdByAdminUserId: ownerId,
    }),
  });
  const appointment = await db.scheduledSession.create({
    data: assignPersonal("ScheduledSession", marker, displayName, {
      adminUserId: ownerId,
      studentId: student.id,
      date: new Date("2026-10-12"),
      startTime: "09:00",
      endTime: "10:00",
      plannedDurationMinutes: 60,
      subject: `subject ${marker}`,
      notes: `notes ${marker}`,
      location: `location ${marker}`,
    }),
  });
  const note = await db.sessionNote.create({
    data: assignPersonal("SessionNote", marker, displayName, {
      studentId: student.id,
      date: new Date("2026-10-12"),
      topics: `topics ${marker}`,
      homework: `homework ${marker}`,
      assessment: `assessment ${marker}`,
      nextSteps: `next ${marker}`,
      linksJson: "[]",
    }),
  });
  const consent = await db.consentRecord.create({
    data: assignPersonal("ConsentRecord", marker, displayName, {
      learnerProfileId: lp.id,
      adminUserId: null,
      organizationId,
      version: 1,
      allowLiveSession: true,
      allowAudioRecording: false,
      allowWhiteboardRecording: true,
      allowNoteSending: false,
      setByAccountHolderId: ah.id,
    }),
  });
  return { lp, student, appointment, consent, note };
}

/** Personal text is gone: null, empty, the empty links list, the deleted-learner name, or the row removed. */
const ROW_CLEARED = Symbol("row-cleared");

function isBlankOrCleared(value: unknown): boolean {
  if (value === ROW_CLEARED || value == null) return true;
  if (typeof value !== "string") return false;
  return value === "" || value === "[]" || value === DELETED_LEARNER_NAME;
}

async function readPersonalColumn(
  model: string,
  column: string,
  seed: SeededLearner
): Promise<unknown> {
  switch (model) {
    case "Student": {
      const row = await db.student.findUnique({ where: { id: seed.student.id } });
      if (!row) return ROW_CLEARED;
      return row[column as keyof typeof row];
    }
    case "SessionNote": {
      const row = await db.sessionNote.findUnique({ where: { id: seed.note.id } });
      if (!row) return ROW_CLEARED;
      return row[column as keyof typeof row];
    }
    case "OrganizationLearner": {
      const row = await db.organizationLearner.findUnique({
        where: { studentId: seed.student.id },
      });
      if (!row) return ROW_CLEARED;
      return row[column as keyof typeof row];
    }
    case "ScheduledSession": {
      const row = await db.scheduledSession.findUnique({ where: { id: seed.appointment.id } });
      if (!row) return ROW_CLEARED;
      return row[column as keyof typeof row];
    }
    case "ConsentRecord": {
      const row = await db.consentRecord.findUnique({ where: { id: seed.consent.id } });
      if (!row) return ROW_CLEARED;
      return row[column as keyof typeof row];
    }
    default:
      throw new Error(`registry model ${model} is not seeded`);
  }
}

describe("processErasureJob — org learner", () => {
  it("deletes the org learner row, blanks that learner's appointment text, keeps consent, and leaves a same-named learner unchanged", async () => {
    const owner = await createTutor();
    const org = await db.organization.create({
      data: {
        name: `Org ${uniq("org")}`,
        createdByOperatorId: "org-operator@example.com",
      },
    });
    const sharedName = "Jordan Lee";
    const erasedMarker = uniq("eraseA");
    const otherMarker = uniq("eraseB");

    const erased = await seedLearner({
      marker: erasedMarker,
      ownerId: owner.id,
      organizationId: org.id,
      displayName: sharedName,
    });
    const other = await seedLearner({
      marker: otherMarker,
      ownerId: owner.id,
      organizationId: org.id,
      displayName: sharedName,
    });
    setupBlobMocks("no-session");

    const job = await createErasureJob("learner_profile", erased.lp.id);
    const result = await processErasureJob(job.id);
    expect(result.status).toBe("completed");

    expect(
      await db.organizationLearner.findUnique({ where: { studentId: erased.student.id } })
    ).toBeNull();

    const erasedAppointment = await db.scheduledSession.findUnique({
      where: { id: erased.appointment.id },
    });
    expect(erasedAppointment!.subject).toBe("");
    expect(erasedAppointment!.notes).toBe("");
    expect(erasedAppointment!.location).toBe("");
    expect(erasedAppointment!.subject).not.toContain(erasedMarker);

    const consent = await db.consentRecord.findUnique({ where: { id: erased.consent.id } });
    expect(consent).not.toBeNull();
    expect(consent!.allowLiveSession).toBe(true);
    expect(consent!.allowAudioRecording).toBe(false);
    expect(consent!.allowWhiteboardRecording).toBe(true);
    expect(consent!.allowNoteSending).toBe(false);
    expect(consent!.learnerProfileId).toBe(erased.lp.id);

    const otherLearner = await db.organizationLearner.findUnique({
      where: { studentId: other.student.id },
    });
    expect(otherLearner).not.toBeNull();
    expect(otherLearner!.givenName).toBe("Jordan");
    expect(otherLearner!.familyName).toBe("Lee");
    expect(otherLearner!.brief).toBe(`brief ${otherMarker}`);

    const otherAppointment = await db.scheduledSession.findUnique({
      where: { id: other.appointment.id },
    });
    expect(otherAppointment!.subject).toBe(`subject ${otherMarker}`);
    expect(otherAppointment!.notes).toBe(`notes ${otherMarker}`);
    expect(otherAppointment!.location).toBe(`location ${otherMarker}`);

    const otherStudent = await db.student.findUnique({ where: { id: other.student.id } });
    expect(otherStudent!.name).toBe(sharedName);
    expect(otherStudent!.parentEmail).toBe(`${otherMarker}@example.com`);
  });

  it("clears every personal column the registry lists for the erased learner", async () => {
    const owner = await createTutor();
    const org = await db.organization.create({
      data: {
        name: `Org ${uniq("org")}`,
        createdByOperatorId: "org-operator@example.com",
      },
    });
    const marker = uniq("skip");
    const displayName = `Name ${marker}`;
    const seeded = await seedLearner({
      marker,
      ownerId: owner.id,
      organizationId: org.id,
      displayName,
    });

    const personalColumns: string[] = [];
    for (const [model, classes] of Object.entries(LEARNER_ROW_COLUMNS)) {
      for (const column of classes.personal) {
        personalColumns.push(`${model}.${column}`);
        const value = await readPersonalColumn(model, column, seeded);
        expect({
          column: `${model}.${column}`,
          seeded: value,
        }).toEqual({
          column: `${model}.${column}`,
          seeded: personalSeedValue(model, column, marker, displayName),
        });
      }
    }
    expect(personalColumns.length).toBeGreaterThan(0);

    setupBlobMocks("no-session");
    const job = await createErasureJob("learner_profile", seeded.lp.id);
    await processErasureJob(job.id);

    for (const [model, classes] of Object.entries(LEARNER_ROW_COLUMNS)) {
      for (const column of classes.personal) {
        const value = await readPersonalColumn(model, column, seeded);
        expect({
          column: `${model}.${column}`,
          cleared: isBlankOrCleared(value),
          value,
        }).toEqual({
          column: `${model}.${column}`,
          cleared: true,
          value,
        });
      }
    }
  });
});
