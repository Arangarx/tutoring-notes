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
    url: `https://blob.vercel-storage.com/${path}-verify`,
  })),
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
import {
  orgForceEndDeadline,
  ORG_FORCED_END_UPLOAD_WINDOW_MS,
  resolveOrgSessionAccess,
} from "@/lib/org-session-access";
import { setOrgMemberRoles } from "@/lib/org-scope";
import { assertOwnsWhiteboardSession } from "@/lib/whiteboard-scope";
import {
  endWhiteboardSession,
  issueJoinToken,
  registerWhiteboardSessionAudioSegmentAction,
  startWhiteboardSession,
} from "@/app/admin/students/[id]/whiteboard/actions";
import { deleteWhiteboardSessionAndDataAction } from "@/app/admin/students/[id]/whiteboard/notes-actions";
import { POST as checkpointPost } from "@/app/api/whiteboard/[sessionId]/checkpoint/route";
import { GET as timerAnchorGet } from "@/app/api/whiteboard/[sessionId]/timer-anchor/route";
import { POST as mathRenderPost } from "@/app/api/whiteboard/[sessionId]/math/render/route";
import { GET as adminAudioGet } from "@/app/api/audio/admin/[recordingId]/route";
import { startSessionTx } from "@/lib/whiteboard/start-session-tx";
import { gatedTutorSessionUser } from "../helpers/gated-tutor-session";
import { uniq } from "../helpers/unique-test-token";

const MINUTE_MS = 60 * 1000;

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
      eventsBlobUrl: "https://blob.vercel-storage.com/events.json",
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
      "https://blob.vercel-storage.com/mf1-end-events.json"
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
        blobUrl: "https://blob.vercel-storage.com/org-rec.webm",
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
        blobUrl: "https://blob.vercel-storage.com/private-rec.webm",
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
    const closedAt = new Date(endedAt.getTime() + ORG_FORCED_END_UPLOAD_WINDOW_MS);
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
    const windowOpenAt = new Date(endedAt.getTime() + ORG_FORCED_END_UPLOAD_WINDOW_MS - 1);
    const windowClosedAt = new Date(endedAt.getTime() + ORG_FORCED_END_UPLOAD_WINDOW_MS);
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
    const blobUrl = `https://blob.vercel-storage.com/${uniq("sf5")}.webm`;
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
      data: { endedAt: new Date(Date.now() - ORG_FORCED_END_UPLOAD_WINDOW_MS) },
    });
    const tooLate = await registerWhiteboardSessionAudioSegmentAction(session.id, {
      blobUrl: `https://blob.vercel-storage.com/${uniq("sf5-late")}.webm`,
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
      "https://blob.vercel-storage.com/pending-end-events.json"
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
    const removedAt = new Date("2026-06-01T12:00:00.000Z");
    const instructor = await seedInstructor(org.id, { removedAt });
    const deadline = orgForceEndDeadline(removedAt, "America/Denver");
    const before = await resolveOrgSessionAccess({
      callerAdminUserId: instructor.id,
      sessionAdminUserId: instructor.id,
      organizationId: org.id,
      endedAt: null,
      sessionPhase: "ACTIVE",
      intent: "continue",
      now: new Date(deadline.getTime() - 1),
    });
    expect(before).toEqual({ ok: true, mode: "continue" });
    const at = await resolveOrgSessionAccess({
      callerAdminUserId: instructor.id,
      sessionAdminUserId: instructor.id,
      organizationId: org.id,
      endedAt: null,
      sessionPhase: "ACTIVE",
      intent: "continue",
      now: deadline,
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
      now: new Date(endedAt.getTime() + ORG_FORCED_END_UPLOAD_WINDOW_MS - 1),
    });
    expect(open).toEqual({ ok: true, mode: "continue" });
    const closed = await resolveOrgSessionAccess({
      callerAdminUserId: instructor.id,
      sessionAdminUserId: instructor.id,
      organizationId: org.id,
      endedAt,
      intent: "continue",
      now: new Date(endedAt.getTime() + ORG_FORCED_END_UPLOAD_WINDOW_MS),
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
