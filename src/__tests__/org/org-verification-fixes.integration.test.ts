/**
 * @jest-environment node
 *
 * Verification follow-ups for tutor org-session access.
 * Oracles: HTTP status, DB rows (endedAt, roles, recordings), independent of
 * the access helper's mode string.
 */
jest.mock("next/navigation", () => ({
  __esModule: true,
  notFound: jest.fn(() => {
    throw new Error("NEXT_NOT_FOUND");
  }),
  redirect: jest.fn((url: string) => {
    throw new Error(`NEXT_REDIRECT:${url}`);
  }),
  useRouter: () => ({
    push: jest.fn(),
    replace: jest.fn(),
    refresh: jest.fn(),
    prefetch: jest.fn(),
  }),
}));

jest.mock("next/cache", () => ({
  __esModule: true,
  revalidatePath: jest.fn(),
}));

const mockGetServerSession = jest.fn();
jest.mock("next-auth", () => ({
  getServerSession: (...args: unknown[]) => mockGetServerSession(...args),
}));
jest.mock("@/auth-options", () => ({ authOptions: {} }));

jest.mock("@vercel/blob", () => ({
  __esModule: true,
  put: jest.fn(async (path: string) => ({
    url: `https://abc.private.blob.vercel-storage.com/${path}`,
  })),
  list: jest.fn(async () => ({ blobs: [], hasMore: false })),
}));
jest.mock("@/lib/blob", () => ({
  __esModule: true,
  deleteBlob: jest.fn(async () => {}),
}));
jest.mock("@/lib/recording/chunk-transcribe-enqueue", () => ({
  __esModule: true,
  enqueueChunkTranscribe: jest.fn(async () => undefined),
}));

const streamBlobMock = jest.fn();
jest.mock("@/lib/audio/proxy-stream", () => ({
  __esModule: true,
  streamBlobWithRangeSupport: (...args: unknown[]) => streamBlobMock(...args),
}));

import { NextResponse } from "next/server";
import { db } from "@/lib/db";
import { resolveOrgSessionAccess } from "@/lib/org-session-access";
import {
  acceptOrgInvite,
  createOrgInvite,
  removeOrgMember,
  setOrgMemberRoles,
} from "@/lib/org-scope";
import { assertOwnsWhiteboardSession, assertTutorMayMintStudentAudio } from "@/lib/whiteboard-scope";
import { touchOrgForceEndIfDue } from "@/lib/org-force-end-touch";
import {
  endWhiteboardSession,
  finalizeWhiteboardSessionFromBackend,
  issueJoinToken,
  registerWhiteboardSessionAudioSegmentAction,
  startWhiteboardSession,
} from "@/app/admin/students/[id]/whiteboard/actions";
import { deleteWhiteboardSessionAndDataAction } from "@/app/admin/students/[id]/whiteboard/notes-actions";
import { POST as checkpointPost } from "@/app/api/whiteboard/[sessionId]/checkpoint/route";
import { GET as timerAnchorGet } from "@/app/api/whiteboard/[sessionId]/timer-anchor/route";
import { POST as mathRenderPost } from "@/app/api/whiteboard/[sessionId]/math/render/route";
import { GET as adminAudioGet } from "@/app/api/audio/admin/[recordingId]/route";
import { GET as concatAudioGet } from "@/app/api/whiteboard/[sessionId]/concat-audio/route";
import { GET as eventsGet } from "@/app/api/whiteboard/[sessionId]/events/route";
import { GET as snapshotGet } from "@/app/api/whiteboard/[sessionId]/snapshot/route";
import { startSessionTx } from "@/lib/whiteboard/start-session-tx";
import { gatedTutorSessionUser } from "../helpers/gated-tutor-session";
import { uniq } from "../helpers/unique-test-token";
import {
  armHold,
  disarmHold,
  holdPointState,
  releaseHold,
} from "@/lib/test-seams";

const MINUTE_MS = 60 * 1000;
const BLOB_STORE = "https://abc.private.blob.vercel-storage.com";

function ownedEventsUrl(adminUserId: string, studentId: string, name: string): string {
  return `${BLOB_STORE}/whiteboard-sessions/${adminUserId}/${studentId}/${name}`;
}

function ownedAudioUrl(studentId: string, name: string): string {
  return `${BLOB_STORE}/sessions/${studentId}/${name}`;
}

function ownedSnapshotUrl(studentId: string, sessionId: string, name: string): string {
  return `${BLOB_STORE}/whiteboard-sessions/${studentId}/${sessionId}/${name}`;
}

function mockSession(email: string, id: string) {
  mockGetServerSession.mockResolvedValue({
    user: gatedTutorSessionUser(email, { id, name: email }),
    expires: new Date(Date.now() + 60_000).toISOString(),
  });
}

beforeEach(() => {
  mockGetServerSession.mockReset();
  streamBlobMock.mockReset();
  streamBlobMock.mockResolvedValue(new NextResponse("audio", { status: 200 }));
  jest.spyOn(console, "info").mockImplementation(() => {});
  jest.spyOn(console, "log").mockImplementation(() => {});
  jest.spyOn(console, "warn").mockImplementation(() => {});
  jest.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  jest.restoreAllMocks();
});

async function seedAdmin(
  label: string,
  opts?: { approvalStatus?: "APPROVED" | "WAITLISTED"; isTestAccount?: boolean }
) {
  return db.adminUser.create({
    data: {
      email: `${uniq(label)}@example.com`,
      role: "TUTOR",
      approvalStatus: opts?.approvalStatus ?? "APPROVED",
      emailVerifiedAt: new Date("2026-01-01"),
      displayName: label,
      isTestAccount: opts?.isTestAccount ?? false,
    },
  });
}

async function seedOrg(status: "active" | "pending" | "suspended" = "active") {
  const owner = await seedAdmin("owner");
  const org = await db.organization.create({
    data: {
      name: `Org ${uniq("org")}`,
      status,
      timezone: "America/Denver",
      statusChangedAt: new Date(),
      createdByOperatorId: "org-operator@example.com",
      members: { create: [{ adminUserId: owner.id, roles: ["owner"] }] },
    },
  });
  return { org, owner };
}

async function seedInstructor(
  organizationId: string,
  opts?: {
    removedAt?: Date | null;
    roles?: Array<"owner" | "admin" | "scheduler" | "instructor">;
    approvalStatus?: "APPROVED" | "WAITLISTED";
    isTestAccount?: boolean;
    displayName?: string;
  }
) {
  const admin = await seedAdmin(opts?.displayName ?? "instructor", {
    approvalStatus: opts?.approvalStatus,
    isTestAccount: opts?.isTestAccount,
  });
  await db.organizationMember.create({
    data: {
      organizationId,
      adminUserId: admin.id,
      roles: opts?.roles ?? ["instructor"],
      removedAt: opts?.removedAt ?? null,
    },
  });
  return admin;
}

async function seedOrgLearner(organizationId: string, createdByAdminUserId: string) {
  const ah = await db.accountHolder.create({
    data: { email: `${uniq("ah")}@example.com`, emailVerifiedAt: new Date() },
  });
  const profile = await db.learnerProfile.create({
    data: { accountHolderId: ah.id, displayName: "Mary Ann Lee", isSelfLearner: false },
  });
  const student = await db.student.create({
    data: {
      name: "Mary Ann Lee",
      adminUserId: null,
      organizationId,
      learnerProfileId: profile.id,
      parentEmail: `${uniq("parent")}@example.com`,
    },
  });
  await db.organizationLearner.create({
    data: {
      studentId: student.id,
      organizationId,
      givenName: "Mary Ann",
      familyName: "Lee",
      createdByAdminUserId,
    },
  });
  const consent = await db.consentRecord.create({
    data: {
      learnerProfileId: profile.id,
      adminUserId: null,
      organizationId,
      version: 1,
      allowLiveSession: true,
      allowAudioRecording: true,
      allowWhiteboardRecording: true,
      allowNoteSending: true,
      setByAccountHolderId: ah.id,
      captureMethod: "electronic",
    },
  });
  return { student, profile, consent };
}

async function seedSession(input: {
  adminUserId: string;
  studentId: string;
  endedAt?: Date | null;
  phase?: "PENDING" | "ACTIVE";
  consent?: { id: string; version: number };
}) {
  const session = await db.whiteboardSession.create({
    data: {
      adminUserId: input.adminUserId,
      studentId: input.studentId,
      consentAcknowledged: true,
      eventsBlobUrl: ownedEventsUrl(input.adminUserId, input.studentId, "events.json"),
      sessionPhase: input.phase ?? "ACTIVE",
      endedAt: input.endedAt ?? null,
      activatedAt: input.phase === "PENDING" ? null : new Date(),
    },
  });
  if (input.consent) {
    await db.sessionConsentSnapshot.create({
      data: {
        whiteboardSessionId: session.id,
        allowLiveSession: true,
        allowAudioRecording: true,
        allowWhiteboardRecording: true,
        allowNoteSending: true,
        consentRecordId: input.consent.id,
        consentRecordVersion: input.consent.version,
      },
    });
  }
  return session;
}

function pastDeadlineRemovedAt(now = Date.now()): Date {
  return new Date(now - 3 * 60 * MINUTE_MS);
}

async function waitForHoldParked(
  sessionId: string,
  name: "end:tx:before_update" | "end:late:after_read" = "end:tx:before_update"
): Promise<void> {
  const deadline = Date.now() + 2_000;
  while (Date.now() < deadline) {
    if (holdPointState(name, sessionId).parked >= 1) return;
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  throw new Error(`${name} did not park`);
}

async function ungrantedLockCount(): Promise<number> {
  const rows = await db.$queryRaw<Array<{ n: bigint }>>`
    SELECT count(*)::bigint AS n FROM pg_locks WHERE NOT granted
  `;
  return Number(rows[0]?.n ?? 0);
}

async function waitForBlockedRowLock(baseline: number): Promise<void> {
  const deadline = Date.now() + 2_000;
  while (Date.now() < deadline) {
    if ((await ungrantedLockCount()) > baseline) return;
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  throw new Error("End did not block on the session row lock");
}

async function postCheckpoint(sessionId: string) {
  return checkpointPost(
    new Request(`http://localhost/api/whiteboard/${sessionId}/checkpoint`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        batchSeq: 1,
        fromEventIndex: 0,
        toEventIndex: 1,
        eventsJson: JSON.stringify([{ t: 10, type: "add", id: "late-1" }]),
        boardDocumentJson: { pages: [{ id: "p1", elements: ["late-1"] }] },
        schemaVersion: 1,
      }),
    }),
    { params: Promise.resolve({ sessionId }) }
  );
}

describe("MF-1 force-end stamp on continue", () => {
  it("stamps a due unended session so checkpoint and End succeed for the removed tutor", async () => {
    const { org, owner } = await seedOrg("active");
    const removedAt = pastDeadlineRemovedAt();
    const instructor = await seedInstructor(org.id, { removedAt });
    const { student, consent } = await seedOrgLearner(org.id, owner.id);
    const session = await seedSession({
      adminUserId: instructor.id,
      studentId: student.id,
      consent,
    });
    mockSession(instructor.email, instructor.id);

    const checkpoint = await postCheckpoint(session.id);
    expect(checkpoint.status).toBe(200);
    const ended = await endWhiteboardSession(
      session.id,
      ownedEventsUrl(instructor.id, student.id, "mf1-end-events.json")
    );
    expect(ended.endedAt).toBeTruthy();
    const row = await db.whiteboardSession.findUniqueOrThrow({ where: { id: session.id } });
    expect(row.endedAt).not.toBeNull();
  });
});

describe("SF-1 timer-anchor stamps only after the session tutor is authorized", () => {
  it("another logged-in tutor calling timer-anchor on a due session gets 404 and endedAt stays null", async () => {
    const { org, owner } = await seedOrg("active");
    const instructor = await seedInstructor(org.id, { removedAt: pastDeadlineRemovedAt() });
    const other = await seedInstructor(org.id);
    const { student } = await seedOrgLearner(org.id, owner.id);
    const session = await seedSession({ adminUserId: instructor.id, studentId: student.id });
    mockSession(other.email, other.id);

    await expect(
      timerAnchorGet(new Request(`http://localhost/api/whiteboard/${session.id}/timer-anchor`), {
        params: Promise.resolve({ sessionId: session.id }),
      })
    ).rejects.toThrow("NEXT_NOT_FOUND");

    const row = await db.whiteboardSession.findUniqueOrThrow({ where: { id: session.id } });
    expect(row.endedAt).toBeNull();

    mockSession(instructor.email, instructor.id);
    const own = await timerAnchorGet(
      new Request(`http://localhost/api/whiteboard/${session.id}/timer-anchor`),
      { params: Promise.resolve({ sessionId: session.id }) }
    );
    expect(own.status).toBe(200);
  });
});

describe("SF-2 role drop blocked while an ACTIVE org session is open", () => {
  it("refuses demoting an instructor to scheduler-only while they have an ACTIVE org session", async () => {
    const { org, owner } = await seedOrg("active");
    const instructor = await seedInstructor(org.id, { displayName: "Ira Instructor" });
    const { student } = await seedOrgLearner(org.id, owner.id);
    await seedSession({ adminUserId: instructor.id, studentId: student.id });
    mockSession(owner.email, owner.id);

    await expect(setOrgMemberRoles(org.id, instructor.id, ["scheduler"])).rejects.toMatchObject({
      code: "session_in_progress",
    });
    const member = await db.organizationMember.findUniqueOrThrow({
      where: { organizationId_adminUserId: { organizationId: org.id, adminUserId: instructor.id } },
    });
    expect(member.roles).toEqual(["instructor"]);
  });

  it("allows the same demotion when that instructor has no ACTIVE org session", async () => {
    const { org, owner } = await seedOrg("active");
    const instructor = await seedInstructor(org.id, { displayName: "Ira Instructor" });
    mockSession(owner.email, owner.id);

    await setOrgMemberRoles(org.id, instructor.id, ["scheduler"]);
    const member = await db.organizationMember.findUniqueOrThrow({
      where: { organizationId_adminUserId: { organizationId: org.id, adminUserId: instructor.id } },
    });
    expect(member.roles).toEqual(["scheduler"]);
  });
});

describe("SF-4 admin audio proxy uses org-session access", () => {
  it("a removed tutor gets 404 for an org recording and still plays a private recording", async () => {
    const { org, owner } = await seedOrg("active");
    const instructor = await seedInstructor(org.id, { removedAt: new Date() });
    const { student } = await seedOrgLearner(org.id, owner.id);
    const orgSession = await seedSession({
      adminUserId: instructor.id,
      studentId: student.id,
      endedAt: new Date("2026-06-01T00:00:00.000Z"),
    });
    const orgRecording = await db.sessionRecording.create({
      data: {
        adminUserId: instructor.id,
        studentId: student.id,
        whiteboardSessionId: orgSession.id,
        blobUrl: ownedAudioUrl(student.id, "org-rec.webm"),
        mimeType: "audio/webm",
        sizeBytes: 100,
        orderIndex: 0,
      },
    });
    const privateStudent = await db.student.create({
      data: { name: "Private Learner", adminUserId: instructor.id },
    });
    const privateSession = await seedSession({
      adminUserId: instructor.id,
      studentId: privateStudent.id,
      endedAt: new Date(),
    });
    const privateRecording = await db.sessionRecording.create({
      data: {
        adminUserId: instructor.id,
        studentId: privateStudent.id,
        whiteboardSessionId: privateSession.id,
        blobUrl: ownedAudioUrl(privateStudent.id, "private-rec.webm"),
        mimeType: "audio/webm",
        sizeBytes: 100,
        orderIndex: 0,
      },
    });
    mockSession(instructor.email, instructor.id);

    const orgRes = await adminAudioGet(new Request(`http://localhost/api/audio/admin/${orgRecording.id}`), {
      params: Promise.resolve({ recordingId: orgRecording.id }),
    });
    expect(orgRes.status).toBe(404);

    const privateRes = await adminAudioGet(
      new Request(`http://localhost/api/audio/admin/${privateRecording.id}`),
      { params: Promise.resolve({ recordingId: privateRecording.id }) }
    );
    expect(privateRes.status).toBe(200);
  });
});

describe("SF-5 tutor End before removal keeps the 15-minute upload window", () => {
  it("upload at T+10 min succeeds and at T+15 min fails after End then removal", async () => {
    const { org, owner } = await seedOrg("active");
    const instructor = await seedInstructor(org.id);
    const { student } = await seedOrgLearner(org.id, owner.id);
    const endedAt = new Date("2026-06-01T12:00:00.000Z");
    const removedAt = new Date(endedAt.getTime() + 5 * MINUTE_MS);
    await db.organizationMember.update({
      where: { organizationId_adminUserId: { organizationId: org.id, adminUserId: instructor.id } },
      data: { removedAt },
    });
    const session = await seedSession({
      adminUserId: instructor.id,
      studentId: student.id,
      endedAt,
    });

    const openAt = new Date(endedAt.getTime() + 10 * MINUTE_MS);
    const closedAt = new Date(endedAt.getTime() + 15 * 60 * 1000);
    const open = await resolveOrgSessionAccess({
      callerAdminUserId: instructor.id,
      sessionAdminUserId: instructor.id,
      organizationId: org.id,
      endedAt,
      intent: "continue",
      now: openAt,
    });
    expect(open).toEqual({ ok: true, mode: "continue" });
    const closed = await resolveOrgSessionAccess({
      callerAdminUserId: instructor.id,
      sessionAdminUserId: instructor.id,
      organizationId: org.id,
      endedAt,
      intent: "continue",
      now: closedAt,
    });
    expect(closed).toEqual({ ok: false, reason: "denied" });
    const windowOpenAt = new Date(endedAt.getTime() + 15 * 60 * 1000 - 1);
    const windowClosedAt = new Date(endedAt.getTime() + 15 * 60 * 1000);
    expect(
      await resolveOrgSessionAccess({
        callerAdminUserId: instructor.id,
        sessionAdminUserId: instructor.id,
        organizationId: org.id,
        endedAt,
        intent: "continue",
        now: windowOpenAt,
      })
    ).toEqual({ ok: true, mode: "continue" });
    expect(
      await resolveOrgSessionAccess({
        callerAdminUserId: instructor.id,
        sessionAdminUserId: instructor.id,
        organizationId: org.id,
        endedAt,
        intent: "continue",
        now: windowClosedAt,
      })
    ).toEqual({ ok: false, reason: "denied" });

    mockSession(instructor.email, instructor.id);
    await db.whiteboardSession.update({
      where: { id: session.id },
      data: { endedAt: new Date(Date.now() - 10 * MINUTE_MS) },
    });
    await db.organizationMember.update({
      where: { organizationId_adminUserId: { organizationId: org.id, adminUserId: instructor.id } },
      data: { removedAt: new Date(Date.now() - 5 * MINUTE_MS) },
    });
    const blobUrl = ownedAudioUrl(student.id, `${uniq("sf5")}.webm`);
    const late = await registerWhiteboardSessionAudioSegmentAction(session.id, {
      blobUrl,
      mimeType: "audio/webm",
      sizeBytes: 1200,
      streamId: "tutor-mic",
    });
    expect(late.ok).toBe(true);
    expect(
      await db.sessionRecording.findFirst({ where: { whiteboardSessionId: session.id, blobUrl } })
    ).not.toBeNull();

    await db.whiteboardSession.update({
      where: { id: session.id },
      data: { endedAt: new Date(Date.now() - 15 * 60 * 1000) },
    });
    const tooLate = await registerWhiteboardSessionAudioSegmentAction(session.id, {
      blobUrl: ownedAudioUrl(student.id, `${uniq("sf5-late")}.webm`),
      mimeType: "audio/webm",
      sizeBytes: 1200,
      streamId: "tutor-mic",
    });
    expect(tooLate.ok).toBe(false);
  });
});

describe("SF-6 live math render and PENDING cleanup", () => {
  it("a removed tutor can render math on the live board they are finishing", async () => {
    const { org, owner } = await seedOrg("active");
    const instructor = await seedInstructor(org.id, { removedAt: new Date() });
    const { student } = await seedOrgLearner(org.id, owner.id);
    const session = await seedSession({ adminUserId: instructor.id, studentId: student.id });
    mockSession(instructor.email, instructor.id);

    const res = await mathRenderPost(
      new Request(`http://localhost/api/whiteboard/${session.id}/math/render`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ latex: "x^2" }),
      }),
      { params: Promise.resolve({ sessionId: session.id }) }
    );
    expect(res.status).toBe(200);
  });

  it("a removed tutor can End or cancel their own PENDING session and cannot Start or mint a join token", async () => {
    const { org, owner } = await seedOrg("active");
    const instructor = await seedInstructor(org.id, { removedAt: new Date() });
    const { student } = await seedOrgLearner(org.id, owner.id);
    const pendingEnd = await seedSession({
      adminUserId: instructor.id,
      studentId: student.id,
      phase: "PENDING",
    });
    const pendingCancel = await seedSession({
      adminUserId: instructor.id,
      studentId: student.id,
      phase: "PENDING",
    });
    mockSession(instructor.email, instructor.id);

    const ended = await endWhiteboardSession(
      pendingEnd.id,
      ownedEventsUrl(instructor.id, student.id, "pending-end-events.json")
    );
    expect(ended.endedAt).toBeTruthy();

    const cancelled = await deleteWhiteboardSessionAndDataAction(pendingCancel.id);
    expect(cancelled.ok).toBe(true);
    expect(await db.whiteboardSession.findUnique({ where: { id: pendingCancel.id } })).toBeNull();

    const stillPending = await seedSession({
      adminUserId: instructor.id,
      studentId: student.id,
      phase: "PENDING",
    });
    await expect(startWhiteboardSession(stillPending.id)).rejects.toThrow("NEXT_NOT_FOUND");
    await expect(issueJoinToken(stillPending.id)).rejects.toThrow("NEXT_NOT_FOUND");
  });
});

describe("SF-8 already-ACTIVE Start is an idempotent no-op", () => {
  it("does not refuse Start on an already-ACTIVE session when the org is inactive", async () => {
    const { org, owner } = await seedOrg("active");
    const instructor = await seedInstructor(org.id);
    const { student, profile } = await seedOrgLearner(org.id, owner.id);
    const session = await seedSession({ adminUserId: instructor.id, studentId: student.id });
    await db.organization.update({
      where: { id: org.id },
      data: { status: "suspended", statusChangedAt: new Date() },
    });

    const outcome = await db.$transaction((tx) =>
      startSessionTx(tx, {
        whiteboardSessionId: session.id,
        adminUserId: instructor.id,
        source: {
          studentId: student.id,
          adminUserId: instructor.id,
          student: {
            adminUserId: null,
            organizationId: org.id,
            learnerProfileId: profile.id,
            learnerProfile: { isSelfLearner: false },
          },
        },
        requestedMode: "LIVE",
        pendingUpdate: {
          where: {
            id: session.id,
            adminUserId: instructor.id,
            sessionPhase: "PENDING",
            endedAt: null,
          },
          data: { sessionPhase: "ACTIVE" },
        },
      })
    );
    expect(outcome.count).toBe(0);
    expect(outcome.noopReason).toBe("not_pending");
    const row = await db.whiteboardSession.findUniqueOrThrow({ where: { id: session.id } });
    expect(row.sessionPhase).toBe("ACTIVE");
    expect(row.endedAt).toBeNull();
  });
});

describe("SF-9 continuation boundaries and negatives", () => {
  it("continues at deadline minus 1 ms and stamps at the deadline instant", async () => {
    const { org } = await seedOrg("active");
    // 06:00 America/Denver on 2026-01-15 is 13:00Z (MST, UTC-7). Hour end is 14:00Z.
    const removedAt = new Date("2026-01-15T13:00:00.000Z");
    const instructor = await seedInstructor(org.id, { removedAt });
    const before = await resolveOrgSessionAccess({
      callerAdminUserId: instructor.id,
      sessionAdminUserId: instructor.id,
      organizationId: org.id,
      endedAt: null,
      sessionPhase: "ACTIVE",
      intent: "continue",
      now: new Date("2026-01-15T13:59:59.999Z"),
    });
    expect(before).toEqual({ ok: true, mode: "continue" });
    const at = await resolveOrgSessionAccess({
      callerAdminUserId: instructor.id,
      sessionAdminUserId: instructor.id,
      organizationId: org.id,
      endedAt: null,
      sessionPhase: "ACTIVE",
      intent: "continue",
      now: new Date("2026-01-15T14:00:00.000Z"),
    });
    expect(at).toEqual({ ok: false, reason: "denied" });
  });

  it("upload window is open at 15:00 minus 1 ms and closed at exactly 15:00", async () => {
    const { org } = await seedOrg("active");
    const endedAt = new Date("2026-06-01T12:00:00.000Z");
    const instructor = await seedInstructor(org.id, { removedAt: endedAt });
    const open = await resolveOrgSessionAccess({
      callerAdminUserId: instructor.id,
      sessionAdminUserId: instructor.id,
      organizationId: org.id,
      endedAt,
      intent: "continue",
      now: new Date("2026-06-01T12:14:59.999Z"),
    });
    expect(open).toEqual({ ok: true, mode: "continue" });
    const closed = await resolveOrgSessionAccess({
      callerAdminUserId: instructor.id,
      sessionAdminUserId: instructor.id,
      organizationId: org.id,
      endedAt,
      intent: "continue",
      now: new Date("2026-06-01T12:15:00.000Z"),
    });
    expect(closed).toEqual({ ok: false, reason: "denied" });
  });

  it("a WAITLISTED or test-account removed tutor gets no continuation", async () => {
    const { org, owner } = await seedOrg("active");
    const waitlisted = await seedInstructor(org.id, {
      removedAt: new Date(),
      approvalStatus: "WAITLISTED",
    });
    const tester = await seedInstructor(org.id, { removedAt: new Date(), isTestAccount: true });
    const { student } = await seedOrgLearner(org.id, owner.id);
    const waitSession = await seedSession({ adminUserId: waitlisted.id, studentId: student.id });
    const testSession = await seedSession({ adminUserId: tester.id, studentId: student.id });

    mockSession(waitlisted.email, waitlisted.id);
    await expect(
      assertOwnsWhiteboardSession(waitSession.id, { intent: "continue", surface: "checkpoint" })
    ).rejects.toThrow("NEXT_REDIRECT:/admin/pending-approval");

    mockSession(tester.email, tester.id);
    await expect(
      assertOwnsWhiteboardSession(testSession.id, { intent: "continue", surface: "checkpoint" })
    ).rejects.toThrow("NEXT_NOT_FOUND");
  });

  it("a caller who is not the session tutor gets no continuation", async () => {
    const { org, owner } = await seedOrg("active");
    const instructor = await seedInstructor(org.id, { removedAt: new Date() });
    const other = await seedInstructor(org.id);
    const { student } = await seedOrgLearner(org.id, owner.id);
    const session = await seedSession({ adminUserId: instructor.id, studentId: student.id });
    mockSession(other.email, other.id);
    await expect(
      assertOwnsWhiteboardSession(session.id, { intent: "continue", surface: "checkpoint" })
    ).rejects.toThrow("NEXT_NOT_FOUND");
  });

  it("a scheduler-only member who taught a live session gets no continuation", async () => {
    const { org, owner } = await seedOrg("active");
    const scheduler = await seedInstructor(org.id, { roles: ["scheduler"] });
    const { student } = await seedOrgLearner(org.id, owner.id);
    const session = await seedSession({ adminUserId: scheduler.id, studentId: student.id });
    mockSession(scheduler.email, scheduler.id);
    await expect(
      assertOwnsWhiteboardSession(session.id, { intent: "continue", surface: "checkpoint" })
    ).rejects.toThrow("NEXT_NOT_FOUND");
  });
});

describe("MF-1 finalize retry after a removed tutor's own End", () => {
  it("finalize twice after that End is ok, and the second call is idempotent", async () => {
    const { org, owner } = await seedOrg("active");
    const instructor = await seedInstructor(org.id, { removedAt: new Date() });
    const { student, consent } = await seedOrgLearner(org.id, owner.id);
    const session = await seedSession({
      adminUserId: instructor.id,
      studentId: student.id,
      consent,
    });
    mockSession(instructor.email, instructor.id);

    const ended = await endWhiteboardSession(
      session.id,
      ownedEventsUrl(instructor.id, student.id, "mf1-own-end-events.json")
    );
    expect(ended.endedAt).toBeTruthy();

    const first = await finalizeWhiteboardSessionFromBackend(session.id, {
      finalEventsBlobUrl: ownedEventsUrl(instructor.id, student.id, "mf1-own-end-events.json"),
    });
    const second = await finalizeWhiteboardSessionFromBackend(session.id, {
      finalEventsBlobUrl: ownedEventsUrl(instructor.id, student.id, "mf1-own-end-events.json"),
    });
    expect(first.ok).toBe(true);
    expect(second).toEqual({ ok: true, idempotent: true });
  });

  it("End after the force-end deadline keeps the snapshot URL and freezes 10 billed minutes", async () => {
    const { org, owner } = await seedOrg("active");
    const removed = await seedInstructor(org.id, { removedAt: pastDeadlineRemovedAt() });
    const { student: removedStudent, consent: removedConsent } = await seedOrgLearner(org.id, owner.id);
    const activatedAt = new Date(Date.now() - 7 * MINUTE_MS);
    const late = await seedSession({
      adminUserId: removed.id,
      studentId: removedStudent.id,
      consent: removedConsent,
    });
    await db.whiteboardSession.update({
      where: { id: late.id },
      data: {
        startedAt: activatedAt,
        activatedAt,
        lastActiveAt: activatedAt,
        sessionMode: "LIVE",
        bothConnectedAt: null,
        activeMs: 0,
      },
    });

    mockSession(removed.email, removed.id);
    await endWhiteboardSession(late.id, ownedEventsUrl(removed.id, removedStudent.id, "late-end-events.json"), {
      snapshotBlobUrl: ownedSnapshotUrl(removedStudent.id, late.id, "late-end-snapshot.png"),
    });
    const lateRow = await db.whiteboardSession.findUniqueOrThrow({ where: { id: late.id } });
    expect(lateRow.endedAt).not.toBeNull();
    expect(lateRow.snapshotBlobUrl).toBe(ownedSnapshotUrl(removedStudent.id, late.id, "late-end-snapshot.png"));
    // LIVE solo bills activatedAt → endedAt. 7 minutes ceil, round up to 5 → 10.
    expect(lateRow.billedDurationMin).toBe(10);
  });
});

describe("MF-2 replay reads are closed under continuation", () => {
  it("a removed tutor inside the window gets not-found on GET concat-audio, events, and snapshot, and checkpoint still saves", async () => {
    const { env } = await import("@/lib/env");
    (env as { BLOB_READ_WRITE_TOKEN?: string }).BLOB_READ_WRITE_TOKEN = "test-blob-token";

    const { org, owner } = await seedOrg("active");
    const instructor = await seedInstructor(org.id, { removedAt: new Date() });
    const { student, consent } = await seedOrgLearner(org.id, owner.id);
    const session = await seedSession({
      adminUserId: instructor.id,
      studentId: student.id,
      consent,
    });
    await db.whiteboardSession.update({
      where: { id: session.id },
      data: {
        concatBlobUrl: ownedEventsUrl(instructor.id, student.id, "concat.webm"),
        snapshotBlobUrl: ownedSnapshotUrl(student.id, session.id, "snapshot.png"),
      },
    });
    mockSession(instructor.email, instructor.id);

    await expect(
      concatAudioGet(new Request(`http://localhost/api/whiteboard/${session.id}/concat-audio`), {
        params: Promise.resolve({ sessionId: session.id }),
      })
    ).rejects.toThrow("NEXT_NOT_FOUND");
    await expect(
      eventsGet(new Request(`http://localhost/api/whiteboard/${session.id}/events`), {
        params: Promise.resolve({ sessionId: session.id }),
      })
    ).rejects.toThrow("NEXT_NOT_FOUND");
    await expect(
      snapshotGet(new Request(`http://localhost/api/whiteboard/${session.id}/snapshot`), {
        params: Promise.resolve({ sessionId: session.id }),
      })
    ).rejects.toThrow("NEXT_NOT_FOUND");

    const checkpoint = await postCheckpoint(session.id);
    expect(checkpoint.status).toBe(200);
  });
});

describe("SF-1 PENDING continuation is limited to finish surfaces", () => {
  it("a removed tutor cannot mint blobs or audio for a PENDING session, and can still End it", async () => {
    const { org, owner } = await seedOrg("active");
    const instructor = await seedInstructor(org.id, { removedAt: new Date() });
    const { student } = await seedOrgLearner(org.id, owner.id);
    const pending = await seedSession({
      adminUserId: instructor.id,
      studentId: student.id,
      phase: "PENDING",
    });
    mockSession(instructor.email, instructor.id);

    await expect(
      assertOwnsWhiteboardSession(pending.id, { intent: "continue", surface: "blob-mint" })
    ).rejects.toThrow("NEXT_NOT_FOUND");
    await expect(assertTutorMayMintStudentAudio(student.id)).rejects.toThrow("NEXT_NOT_FOUND");

    const ended = await endWhiteboardSession(
      pending.id,
      ownedEventsUrl(instructor.id, student.id, "pending-sf1-end.json")
    );
    expect(ended.endedAt).toBeTruthy();
  });
});

describe("SF-2 role drop blocked for PENDING and recently ended sessions", () => {
  it("refuses demotion while a PENDING org session is open", async () => {
    const { org, owner } = await seedOrg("active");
    const instructor = await seedInstructor(org.id, { displayName: "Ira Instructor" });
    const { student } = await seedOrgLearner(org.id, owner.id);
    await seedSession({
      adminUserId: instructor.id,
      studentId: student.id,
      phase: "PENDING",
    });
    mockSession(owner.email, owner.id);

    await expect(setOrgMemberRoles(org.id, instructor.id, ["scheduler"])).rejects.toMatchObject({
      code: "session_in_progress",
    });
    const member = await db.organizationMember.findUniqueOrThrow({
      where: { organizationId_adminUserId: { organizationId: org.id, adminUserId: instructor.id } },
    });
    expect(member.roles).toEqual(["instructor"]);
  });

  it("refuses demotion when an org session ended within the last 15 minutes", async () => {
    const { org, owner } = await seedOrg("active");
    const instructor = await seedInstructor(org.id, { displayName: "Ira Instructor" });
    const { student } = await seedOrgLearner(org.id, owner.id);
    await seedSession({
      adminUserId: instructor.id,
      studentId: student.id,
      endedAt: new Date(Date.now() - 10 * 60 * 1000),
    });
    mockSession(owner.email, owner.id);

    await expect(setOrgMemberRoles(org.id, instructor.id, ["scheduler"])).rejects.toMatchObject({
      code: "session_in_progress",
    });
  });

  it("allows demotion when the last org session ended more than 15 minutes ago", async () => {
    const { org, owner } = await seedOrg("active");
    const instructor = await seedInstructor(org.id, { displayName: "Ira Instructor" });
    const { student } = await seedOrgLearner(org.id, owner.id);
    await seedSession({
      adminUserId: instructor.id,
      studentId: student.id,
      endedAt: new Date(Date.now() - 15 * 60 * 1000 - 1),
    });
    mockSession(owner.email, owner.id);

    await setOrgMemberRoles(org.id, instructor.id, ["scheduler"]);
    const member = await db.organizationMember.findUniqueOrThrow({
      where: { organizationId_adminUserId: { organizationId: org.id, adminUserId: instructor.id } },
    });
    expect(member.roles).toEqual(["scheduler"]);
  });

  it("invite re-accept is refused while a PENDING org session is open and does not consume the invite", async () => {
    const { org, owner } = await seedOrg("active");
    const instructor = await seedInstructor(org.id);
    const { student } = await seedOrgLearner(org.id, owner.id);
    const pending = await seedSession({
      adminUserId: instructor.id,
      studentId: student.id,
      phase: "PENDING",
    });
    mockSession(owner.email, owner.id);
    await removeOrgMember(org.id, instructor.id, "finish");
    const invite = await createOrgInvite(org.id, instructor.email, ["scheduler"]);
    mockSession(instructor.email, instructor.id);
    await expect(acceptOrgInvite(invite.rawToken)).rejects.toMatchObject({
      code: "session_in_progress",
      detail: pending.id,
    });

    const member = await db.organizationMember.findUniqueOrThrow({
      where: { organizationId_adminUserId: { organizationId: org.id, adminUserId: instructor.id } },
    });
    expect(member.removedAt).not.toBeNull();
    expect(member.roles).toEqual(["instructor"]);
    const inviteRow = await db.organizationInvite.findUniqueOrThrow({
      where: { id: invite.inviteId },
    });
    expect(inviteRow.acceptedAt).toBeNull();
  });

  it("the same invite can be accepted after the blocking session ends", async () => {
    const { org, owner } = await seedOrg("active");
    const instructor = await seedInstructor(org.id);
    const { student } = await seedOrgLearner(org.id, owner.id);
    const pending = await seedSession({
      adminUserId: instructor.id,
      studentId: student.id,
      phase: "PENDING",
    });
    mockSession(owner.email, owner.id);
    await removeOrgMember(org.id, instructor.id, "finish");
    const invite = await createOrgInvite(org.id, instructor.email, ["scheduler"]);
    mockSession(instructor.email, instructor.id);
    await expect(acceptOrgInvite(invite.rawToken)).rejects.toMatchObject({
      code: "session_in_progress",
    });

    await db.whiteboardSession.update({
      where: { id: pending.id },
      data: { endedAt: new Date(Date.now() - 15 * 60 * 1000 - 1) },
    });
    const accepted = await acceptOrgInvite(invite.rawToken);
    expect(accepted.ok).toBe(true);
    const member = await db.organizationMember.findUniqueOrThrow({
      where: { organizationId_adminUserId: { organizationId: org.id, adminUserId: instructor.id } },
    });
    expect(member.removedAt).toBeNull();
    expect(member.roles).toEqual(["scheduler"]);
    const inviteRow = await db.organizationInvite.findUniqueOrThrow({
      where: { id: invite.inviteId },
    });
    expect(inviteRow.acceptedAt).not.toBeNull();
  });
});

async function captureRedirectUrl(run: () => Promise<unknown>): Promise<string> {
  try {
    await run();
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (message.startsWith("NEXT_REDIRECT:")) return message.slice("NEXT_REDIRECT:".length);
    throw err;
  }
  throw new Error("expected a redirect");
}

describe("SF-3 role-change error names the member without putting email in the URL", () => {
  it("setStaffRolesAction redirects without an email or @ in the URL", async () => {
    const { org, owner } = await seedOrg("active");
    const instructor = await seedInstructor(org.id, { displayName: "Ira Instructor" });
    const { student } = await seedOrgLearner(org.id, owner.id);
    await seedSession({ adminUserId: instructor.id, studentId: student.id });
    mockSession(owner.email, owner.id);

    const { setStaffRolesAction } = await import("@/app/admin/organization/actions");
    const form = new FormData();
    form.set("organizationId", org.id);
    form.set("adminUserId", instructor.id);
    form.append("roles", "scheduler");
    const redirectUrl = await captureRedirectUrl(() => setStaffRolesAction(form));
    const decoded = decodeURIComponent(redirectUrl);
    expect(decoded.includes("@")).toBe(false);
    expect(decoded.includes(instructor.email)).toBe(false);
    expect(decoded.includes(owner.email)).toBe(false);
    const parsed = new URL(redirectUrl, "http://localhost");
    expect(parsed.searchParams.get("error")).toBe("session_in_progress");
    expect(parsed.searchParams.get("who")).toBe(instructor.id);
    expect(parsed.searchParams.get("who")?.includes("@")).toBe(false);
  });
});

describe("S9 invite refusal copy does not print query text", () => {
  it("a crafted session query is not rendered on the invite page", async () => {
    const { org, owner } = await seedOrg("active");
    const instructor = await seedInstructor(org.id);
    mockSession(owner.email, owner.id);
    await removeOrgMember(org.id, instructor.id, "finish");
    const invite = await createOrgInvite(org.id, instructor.email, ["scheduler"]);
    mockSession(instructor.email, instructor.id);

    const crafted = "crafted-session-query-text";
    const { default: OrgInvitePage } = await import("@/app/org-invite/[token]/page");
    const { renderToStaticMarkup } = await import("react-dom/server");
    const element = await OrgInvitePage({
      params: Promise.resolve({ token: invite.rawToken }),
      searchParams: Promise.resolve({
        error: "invite_session_in_progress",
        session: crafted,
      }),
    });
    const html = renderToStaticMarkup(element);
    expect(html).not.toContain(crafted);
    const errorMatch = html.match(/data-testid="org-invite-accept-error">([^<]+)/);
    expect(errorMatch?.[1]).toBe(
      "You can accept this invitation 15 minutes after that session ends."
    );
  });
});

describe("S10 invite accept redirect during a blocking session", () => {
  it("acceptOrgInviteAction redirects without email and the invite page shows the refusal sentence", async () => {
    const { org, owner } = await seedOrg("active");
    const instructor = await seedInstructor(org.id);
    const { student } = await seedOrgLearner(org.id, owner.id);
    await seedSession({
      adminUserId: instructor.id,
      studentId: student.id,
      phase: "PENDING",
    });
    mockSession(owner.email, owner.id);
    await removeOrgMember(org.id, instructor.id, "finish");
    const invite = await createOrgInvite(org.id, instructor.email, ["scheduler"]);
    mockSession(instructor.email, instructor.id);

    const { acceptOrgInviteAction } = await import("@/app/org-invite/[token]/actions");
    const form = new FormData();
    form.set("token", invite.rawToken);
    const redirectUrl = await captureRedirectUrl(() => acceptOrgInviteAction(form));
    const decoded = decodeURIComponent(redirectUrl);
    expect(decoded.includes("@")).toBe(false);
    expect(decoded.includes(instructor.email)).toBe(false);
    expect(decoded.includes("session=")).toBe(false);

    const parsed = new URL(redirectUrl, "http://localhost");
    expect(parsed.searchParams.get("error")).toBe("invite_session_in_progress");
    const { default: OrgInvitePage } = await import("@/app/org-invite/[token]/page");
    const { renderToStaticMarkup } = await import("react-dom/server");
    const element = await OrgInvitePage({
      params: Promise.resolve({ token: invite.rawToken }),
      searchParams: Promise.resolve({
        error: parsed.searchParams.get("error") ?? undefined,
      }),
    });
    const html = renderToStaticMarkup(element);
    const errorMatch = html.match(/data-testid="org-invite-accept-error">([^<]+)/);
    expect(errorMatch?.[1]).toBe(
      "You can accept this invitation 15 minutes after that session ends."
    );
    expect(errorMatch?.[1]?.includes("@")).toBe(false);
    expect(errorMatch?.[1]?.includes(instructor.email)).toBe(false);
  });
});

describe("SF-4 org recordings with no session still use org access", () => {
  it("a removed tutor gets 404 for an org recording whose session id is null, and a private recording still plays", async () => {
    const { org, owner } = await seedOrg("active");
    const instructor = await seedInstructor(org.id, { removedAt: new Date() });
    const { student } = await seedOrgLearner(org.id, owner.id);
    const orgRecording = await db.sessionRecording.create({
      data: {
        adminUserId: instructor.id,
        studentId: student.id,
        whiteboardSessionId: null,
        blobUrl: ownedAudioUrl(student.id, "org-orphan.webm"),
        mimeType: "audio/webm",
        sizeBytes: 100,
        orderIndex: 0,
      },
    });
    const privateStudent = await db.student.create({
      data: { name: "Private Learner", adminUserId: instructor.id },
    });
    const privateRecording = await db.sessionRecording.create({
      data: {
        adminUserId: instructor.id,
        studentId: privateStudent.id,
        whiteboardSessionId: null,
        blobUrl: ownedAudioUrl(privateStudent.id, "private-orphan.webm"),
        mimeType: "audio/webm",
        sizeBytes: 100,
        orderIndex: 0,
      },
    });
    mockSession(instructor.email, instructor.id);

    const orgRes = await adminAudioGet(
      new Request(`http://localhost/api/audio/admin/${orgRecording.id}`),
      { params: Promise.resolve({ recordingId: orgRecording.id }) }
    );
    expect(orgRes.status).toBe(404);

    const privateRes = await adminAudioGet(
      new Request(`http://localhost/api/audio/admin/${privateRecording.id}`),
      { params: Promise.resolve({ recordingId: privateRecording.id }) }
    );
    expect(privateRes.status).toBe(200);
  });

  it("an inactive-org tutor gets 404 for an org session recording", async () => {
    const { org, owner } = await seedOrg("active");
    const instructor = await seedInstructor(org.id);
    const { student } = await seedOrgLearner(org.id, owner.id);
    const session = await seedSession({
      adminUserId: instructor.id,
      studentId: student.id,
      endedAt: new Date("2026-06-01T00:00:00.000Z"),
    });
    const recording = await db.sessionRecording.create({
      data: {
        adminUserId: instructor.id,
        studentId: student.id,
        whiteboardSessionId: session.id,
        blobUrl: ownedAudioUrl(student.id, "inactive-org-rec.webm"),
        mimeType: "audio/webm",
        sizeBytes: 100,
        orderIndex: 0,
      },
    });
    await db.organization.update({
      where: { id: org.id },
      data: { status: "suspended", statusChangedAt: new Date() },
    });
    mockSession(instructor.email, instructor.id);

    const res = await adminAudioGet(new Request(`http://localhost/api/audio/admin/${recording.id}`), {
      params: Promise.resolve({ recordingId: recording.id }),
    });
    expect(res.status).toBe(404);
  });
});

describe("SF-5 stamp racing End", () => {
  it("two concurrent stamp and End calls leave one endedAt and both finish", async () => {
    const previousPlaywright = process.env.PLAYWRIGHT_TEST;
    process.env.PLAYWRIGHT_TEST = "1";
    const { org, owner } = await seedOrg("active");
    const instructor = await seedInstructor(org.id, { removedAt: pastDeadlineRemovedAt() });
    const { student, consent } = await seedOrgLearner(org.id, owner.id);
    const session = await seedSession({
      adminUserId: instructor.id,
      studentId: student.id,
      consent,
    });
    mockSession(instructor.email, instructor.id);
    armHold({ name: "end:tx:before_update", sessionId: session.id, parkFirstN: 1 });

    try {
      const stampPromise = touchOrgForceEndIfDue(session.id, instructor.id);
      await waitForHoldParked(session.id);
      const lockBaseline = await ungrantedLockCount();
      const endPromise = endWhiteboardSession(
        session.id,
        ownedEventsUrl(instructor.id, student.id, "race-end-events.json")
      );
      await waitForBlockedRowLock(lockBaseline);
      expect(releaseHold("end:tx:before_update", session.id)).toBe(1);
      await stampPromise;
      const stamped = await db.whiteboardSession.findUniqueOrThrow({ where: { id: session.id } });
      expect(stamped.endedAt).not.toBeNull();
      const stampEndedAt = stamped.endedAt!.toISOString();
      const endResult = await endPromise;
      expect(endResult.endedAt).toBe(stampEndedAt);
      const row = await db.whiteboardSession.findUniqueOrThrow({ where: { id: session.id } });
      expect(row.endedAt).not.toBeNull();
      expect(row.endedAt!.toISOString()).toBe(stampEndedAt);
      expect(holdPointState("end:tx:before_update", session.id).autoReleased).toBe(0);
    } finally {
      releaseHold("end:tx:before_update", session.id);
      disarmHold("end:tx:before_update", session.id);
      if (previousPlaywright === undefined) delete process.env.PLAYWRIGHT_TEST;
      else process.env.PLAYWRIGHT_TEST = previousPlaywright;
    }
  });
});

describe("M3 billing freeze is written once", () => {
  async function seedDueBillableSession() {
    const { org, owner } = await seedOrg("active");
    const instructor = await seedInstructor(org.id, { removedAt: pastDeadlineRemovedAt() });
    const { student, consent } = await seedOrgLearner(org.id, owner.id);
    const activatedAt = new Date(Date.now() - 7 * MINUTE_MS);
    const session = await seedSession({
      adminUserId: instructor.id,
      studentId: student.id,
      consent,
    });
    await db.whiteboardSession.update({
      where: { id: session.id },
      data: {
        startedAt: activatedAt,
        activatedAt,
        lastActiveAt: activatedAt,
        sessionMode: "LIVE",
        bothConnectedAt: null,
        activeMs: 0,
      },
    });
    mockSession(instructor.email, instructor.id);
    return { instructor, session };
  }

  it("two accepts in a row leave billedDurationMin unchanged after the first freeze", async () => {
    const { session } = await seedDueBillableSession();
    await endWhiteboardSession(session.id, ownedEventsUrl(session.adminUserId, session.studentId, "m3-first-end.json"));
    const first = await db.whiteboardSession.findUniqueOrThrow({ where: { id: session.id } });
    expect(first.billedDurationMin).toBe(10);

    await endWhiteboardSession(session.id, ownedEventsUrl(session.adminUserId, session.studentId, "m3-second-end.json"));
    const second = await db.whiteboardSession.findUniqueOrThrow({ where: { id: session.id } });
    expect(second.billedDurationMin).toBe(10);
    expect(second.billedDurationMin).toBe(first.billedDurationMin);
  });

  it("a stamp racing an accept leaves billedDurationMin unchanged after the first freeze", async () => {
    const previousPlaywright = process.env.PLAYWRIGHT_TEST;
    process.env.PLAYWRIGHT_TEST = "1";
    const { session } = await seedDueBillableSession();
    armHold({ name: "end:tx:before_update", sessionId: session.id, parkFirstN: 1 });
    try {
      const stampPromise = touchOrgForceEndIfDue(session.id, session.adminUserId);
      await waitForHoldParked(session.id);
      const endPromise = endWhiteboardSession(
        session.id,
        ownedEventsUrl(session.adminUserId, session.studentId, "m3-race-end.json")
      );
      expect(releaseHold("end:tx:before_update", session.id)).toBe(1);
      await stampPromise;
      await endPromise;
      const first = await db.whiteboardSession.findUniqueOrThrow({ where: { id: session.id } });
      expect(first.billedDurationMin).toBe(10);

      await endWhiteboardSession(session.id, ownedEventsUrl(session.adminUserId, session.studentId, "m3-race-second.json"));
      const second = await db.whiteboardSession.findUniqueOrThrow({ where: { id: session.id } });
      expect(second.billedDurationMin).toBe(10);
      expect(holdPointState("end:tx:before_update", session.id).autoReleased).toBe(0);
    } finally {
      releaseHold("end:tx:before_update", session.id);
      disarmHold("end:tx:before_update", session.id);
      if (previousPlaywright === undefined) delete process.env.PLAYWRIGHT_TEST;
      else process.env.PLAYWRIGHT_TEST = previousPlaywright;
    }
  });

  it("two concurrent late accepts leave billedDurationMin null while the first is held, then keep the first freeze", async () => {
    const previousPlaywright = process.env.PLAYWRIGHT_TEST;
    process.env.PLAYWRIGHT_TEST = "1";
    const { instructor, session } = await seedDueBillableSession();
    await touchOrgForceEndIfDue(session.id, instructor.id);
    const stamped = await db.whiteboardSession.findUniqueOrThrow({ where: { id: session.id } });
    expect(stamped.endedAt).not.toBeNull();
    expect(stamped.billedDurationMin).toBeNull();

    armHold({ name: "end:late:after_read", sessionId: session.id, parkFirstN: 1 });
    let secondFinished = false;
    let firstPromise: Promise<unknown> | undefined;
    let secondPromise: Promise<unknown> | undefined;
    try {
      firstPromise = endWhiteboardSession(
        session.id,
        ownedEventsUrl(session.adminUserId, session.studentId, "s8-first-late.json")
      );
      await waitForHoldParked(session.id, "end:late:after_read");
      const held = await db.whiteboardSession.findUniqueOrThrow({ where: { id: session.id } });
      expect(held.billedDurationMin).toBeNull();

      const lockBaseline = await ungrantedLockCount();
      secondPromise = endWhiteboardSession(
        session.id,
        ownedEventsUrl(session.adminUserId, session.studentId, "s8-second-late.json")
      ).finally(() => {
        secondFinished = true;
      });

      const deadline = Date.now() + 2_000;
      while (Date.now() < deadline) {
        const row = await db.whiteboardSession.findUniqueOrThrow({ where: { id: session.id } });
        if (row.billedDurationMin != null) break;
        if (secondFinished) break;
        if ((await ungrantedLockCount()) > lockBaseline) break;
        await new Promise<void>((resolve) => setImmediate(resolve));
      }

      const whileHeld = await db.whiteboardSession.findUniqueOrThrow({ where: { id: session.id } });
      // WhiteboardSession has no @updatedAt, so a second freeze write is observed as billedDurationMin leaving null.
      expect(whileHeld.billedDurationMin).toBeNull();
      expect(secondFinished).toBe(false);

      expect(releaseHold("end:late:after_read", session.id)).toBe(1);
      await firstPromise;
      const afterFirst = await db.whiteboardSession.findUniqueOrThrow({ where: { id: session.id } });
      expect(afterFirst.billedDurationMin).toBe(10);
      const freezeAfterFirst = {
        billedDurationMin: afterFirst.billedDurationMin,
        billedStartLocal: afterFirst.billedStartLocal,
        billedEndLocal: afterFirst.billedEndLocal,
        sessionDateLocal: afterFirst.sessionDateLocal,
        tutorTimezone: afterFirst.tutorTimezone,
        roundingIncrementMin: afterFirst.roundingIncrementMin,
        roundingMode: afterFirst.roundingMode,
      };

      await secondPromise;
      const afterBoth = await db.whiteboardSession.findUniqueOrThrow({ where: { id: session.id } });
      expect({
        billedDurationMin: afterBoth.billedDurationMin,
        billedStartLocal: afterBoth.billedStartLocal,
        billedEndLocal: afterBoth.billedEndLocal,
        sessionDateLocal: afterBoth.sessionDateLocal,
        tutorTimezone: afterBoth.tutorTimezone,
        roundingIncrementMin: afterBoth.roundingIncrementMin,
        roundingMode: afterBoth.roundingMode,
      }).toEqual(freezeAfterFirst);
      expect(holdPointState("end:late:after_read", session.id).autoReleased).toBe(0);
    } finally {
      releaseHold("end:late:after_read", session.id);
      await Promise.allSettled([firstPromise, secondPromise].filter(Boolean));
      disarmHold("end:late:after_read", session.id);
      if (previousPlaywright === undefined) delete process.env.PLAYWRIGHT_TEST;
      else process.env.PLAYWRIGHT_TEST = previousPlaywright;
    }
  });
});

describe("S6 repeated who query on the staff organization page", () => {
  it("a repeated who query uses the first id and does not throw", async () => {
    const { org, owner } = await seedOrg("active");
    const instructor = await seedInstructor(org.id, { displayName: "Ira Instructor" });
    mockSession(owner.email, owner.id);
    const { default: StaffOrganizationPage } = await import(
      "@/app/admin/organization/[id]/page"
    );
    const { renderToStaticMarkup } = await import("react-dom/server");
    const element = await StaffOrganizationPage({
      params: Promise.resolve({ id: org.id }),
      searchParams: Promise.resolve({
        error: "session_in_progress",
        who: [instructor.id, "other-id"],
      }),
    });
    const html = renderToStaticMarkup(element);
    expect(html).toContain("Ira Instructor has a session in progress");
    const errorMatch = html.match(/data-testid="org-staff-error">([^<]+)/);
    expect(errorMatch?.[1]).toBe(
      "Ira Instructor has a session in progress. Change their role after it ends."
    );
    expect(errorMatch?.[1]?.includes("@")).toBe(false);
  });
});
