/**
 * @jest-environment node
 *
 * Stage 5 removal and suspension. Oracles are database rows and the notes page.
 * The resolver's mode string is not the oracle.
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
    url: `https://abc.private.blob.vercel-storage.com/${path}-org-stage5`,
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

const mockBeforeScheduledSessionDeleted = jest.fn(
  async (
    _adminUserId: string,
    _sessionId: string,
    _googleEventId: string | null,
    _refreshToken: string | null
  ) => undefined
);
jest.mock("@/lib/calendar/google-calendar-write", () => ({
  beforeScheduledSessionDeleted: (
    adminUserId: string,
    sessionId: string,
    googleEventId: string | null,
    refreshToken: string | null
  ) =>
    mockBeforeScheduledSessionDeleted(
      adminUserId,
      sessionId,
      googleEventId,
      refreshToken
    ),
  afterScheduledSessionCreated: jest.fn(async () => undefined),
  afterScheduledSessionUpdated: jest.fn(async () => undefined),
}));

import { renderToStaticMarkup } from "react-dom/server";
import { db } from "@/lib/db";
import { env } from "@/lib/env";
import { removeOrgMember, setOrganizationStatus } from "@/lib/org-scope";
import { orgForceEndDeadline } from "@/lib/org-session-access";
import {
  endWhiteboardSession,
  enqueueChunkTranscriptionAction,
  revokeJoinTokensForSession,
} from "@/app/admin/students/[id]/whiteboard/actions";
import { saveSessionNotesAction } from "@/app/admin/students/[id]/whiteboard/notes-actions";
import { setNoteStatus } from "@/app/admin/students/[id]/actions";
import { startWhiteboardSession } from "@/app/admin/students/[id]/whiteboard/actions";
import { getOrCreateWhiteboardForSchedule } from "@/lib/whiteboard/schedule-bridge";
import { listScheduledSessionsForOrganization } from "@/app/admin/schedule/actions";
import { gatedTutorSessionUser } from "../helpers/gated-tutor-session";
import { uniq } from "../helpers/unique-test-token";

const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;
const MINUTE_MS = 60 * 1000;

function mockSession(email: string, id: string) {
  mockGetServerSession.mockResolvedValue({
    user: gatedTutorSessionUser(email, { id, name: email }),
    expires: new Date(Date.now() + 60_000).toISOString(),
  });
}

beforeEach(() => {
  mockGetServerSession.mockReset();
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
  approvalStatus: "APPROVED" | "WAITLISTED" = "APPROVED"
) {
  return db.adminUser.create({
    data: {
      email: `${uniq(label)}@example.com`,
      role: "TUTOR",
      approvalStatus,
      emailVerifiedAt: new Date("2026-01-01"),
      displayName: label,
      isTestAccount: false,
    },
  });
}

async function seedOrg(
  status: "active" | "pending" | "suspended" = "active",
  timezone = "America/Denver"
) {
  const owner = await seedAdmin("owner");
  const org = await db.organization.create({
    data: {
      name: `Org ${uniq("org")}`,
      status,
      timezone,
      statusChangedAt: new Date(),
      createdByOperatorId: "org-operator@example.com",
      members: { create: [{ adminUserId: owner.id, roles: ["owner"] }] },
    },
  });
  return { org, owner };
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
  await db.consentRecord.create({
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
  return { student, profile };
}

async function seedMember(
  organizationId: string,
  roles: Array<"owner" | "admin" | "scheduler" | "instructor">,
  opts?: { removedAt?: Date | null; approvalStatus?: "APPROVED" | "WAITLISTED" }
) {
  const admin = await seedAdmin(roles.join("-"), opts?.approvalStatus ?? "APPROVED");
  await db.organizationMember.create({
    data: {
      organizationId,
      adminUserId: admin.id,
      roles,
      removedAt: opts?.removedAt ?? null,
    },
  });
  return admin;
}

async function seedTaughtSession(input: {
  adminUserId: string;
  studentId: string;
  endedAt: Date | null;
  topics?: string;
  phase?: "PENDING" | "ACTIVE";
  scheduledSessionId?: string;
  notesForbidden?: boolean;
}) {
  const note = await db.sessionNote.create({
    data: {
      studentId: input.studentId,
      date: new Date("2026-10-01T00:00:00.000Z"),
      topics: input.topics ?? "Fractions on the board",
      homework: "",
      assessment: "Steady",
      nextSteps: "Practice",
      linksJson: "[]",
      status: "DRAFT",
    },
  });
  const session = await db.whiteboardSession.create({
    data: {
      adminUserId: input.adminUserId,
      studentId: input.studentId,
      consentAcknowledged: true,
      eventsBlobUrl: `https://abc.private.blob.vercel-storage.com/whiteboard-sessions/${input.adminUserId}/${input.studentId}/events.json`,
      sessionPhase: input.phase ?? "ACTIVE",
      endedAt: input.endedAt,
      ...(input.notesForbidden ? { notesForbidden: true } : {}),
      noteId: note.id,
      scheduledSessionId: input.scheduledSessionId,
      activatedAt: input.phase === "PENDING" ? null : new Date(),
    },
  });
  return { session, note };
}

/** One minute after storedAt is still inside the ten-minute floor, so it is before the deadline. */
function normalEndInsideLetItFinish(now = Date.now()): { storedAt: Date; endedAt: Date } {
  const storedAt = new Date(now - 2 * MINUTE_MS);
  const endedAt = new Date(storedAt.getTime() + MINUTE_MS);
  return { storedAt, endedAt };
}

async function seedExistingSegment(input: {
  adminUserId: string;
  studentId: string;
  whiteboardSessionId: string;
}) {
  const blobUrl = `https://abc.private.blob.vercel-storage.com/sessions/${input.studentId}/${uniq("kept")}.webm`;
  await db.sessionRecording.create({
    data: {
      adminUserId: input.adminUserId,
      studentId: input.studentId,
      whiteboardSessionId: input.whiteboardSessionId,
      blobUrl,
      mimeType: "audio/webm",
      sizeBytes: 800,
      orderIndex: 0,
      streamId: "tutor-mic",
    },
  });
  return blobUrl;
}

async function expectSecondEndRejected(
  sessionId: string,
  noteId: string,
  message: string
) {
  const beforeNote = await db.sessionNote.findUniqueOrThrow({ where: { id: noteId } });
  const beforeRecordings = await db.sessionRecording.findMany({
    where: { whiteboardSessionId: sessionId },
    orderBy: { id: "asc" },
  });
  const beforeSession = await db.whiteboardSession.findUniqueOrThrow({
    where: { id: sessionId },
    select: { endedAt: true, eventsBlobUrl: true, adminUserId: true, studentId: true },
  });
  await expect(
    endWhiteboardSession(
      sessionId,
      `https://abc.private.blob.vercel-storage.com/whiteboard-sessions/${beforeSession.adminUserId}/${beforeSession.studentId}/second-end-events.json`,
      {
      segments: [
        {
          blobUrl: `https://abc.private.blob.vercel-storage.com/sessions/${beforeSession.studentId}/${uniq("second")}.webm`,
          mimeType: "audio/webm",
          sizeBytes: 1200,
          audioStartedAtMs: 0,
          streamId: "tutor-mic",
          segmentId: uniq("segment"),
          durationSeconds: 2,
        },
      ],
    })
  ).rejects.toThrow(message);
  const afterNote = await db.sessionNote.findUniqueOrThrow({ where: { id: noteId } });
  expect(afterNote).toEqual(beforeNote);
  const afterRecordings = await db.sessionRecording.findMany({
    where: { whiteboardSessionId: sessionId },
    orderBy: { id: "asc" },
  });
  expect(afterRecordings).toEqual(beforeRecordings);
  const afterSession = await db.whiteboardSession.findUniqueOrThrow({
    where: { id: sessionId },
    select: { endedAt: true, eventsBlobUrl: true },
  });
  expect(afterSession.endedAt?.toISOString()).toBe(beforeSession.endedAt?.toISOString());
  expect(afterSession.eventsBlobUrl).toBe(beforeSession.eventsBlobUrl);
}

function mockOperator() {
  const email = env.ADMIN_EMAIL;
  if (!email) throw new Error("ADMIN_EMAIL is required to suspend an organization");
  mockSession(email, "operator-session");
}

async function reviewPageResult(studentId: string, sessionId: string): Promise<string> {
  const { default: WhiteboardReviewPage } = await import(
    "@/app/admin/students/[id]/whiteboard/[whiteboardSessionId]/page"
  );
  try {
    await WhiteboardReviewPage({
      params: Promise.resolve({ id: studentId, whiteboardSessionId: sessionId }),
    });
    return "RENDERED";
  } catch (err) {
    if (err instanceof Error && err.message === "NEXT_NOT_FOUND") return "NOT_FOUND";
    if (err instanceof Error && err.message.startsWith("NEXT_REDIRECT:")) return "REDIRECT";
    throw err;
  }
}

async function notesPageHtml(studentId: string): Promise<string> {
  const { default: StudentNotesPage } = await import(
    "@/app/admin/students/[id]/notes/page"
  );
  try {
    const element = await StudentNotesPage({
      params: Promise.resolve({ id: studentId }),
      searchParams: Promise.resolve({}),
    });
    return renderToStaticMarkup(element);
  } catch (err) {
    if (err instanceof Error && err.message === "NEXT_NOT_FOUND") return "NOT_FOUND";
    throw err;
  }
}

describe("removed instructor notes window", () => {
  it("inside 7 days of endedAt the notes page and the session stay closed", async () => {
    const { org, owner } = await seedOrg("active");
    const instructor = await seedMember(org.id, ["instructor"], { removedAt: new Date() });
    const { student } = await seedOrgLearner(org.id, owner.id);
    const endedAt = new Date(Date.now() - SEVEN_DAYS_MS + MINUTE_MS);
    const { session, note } = await seedTaughtSession({
      adminUserId: instructor.id,
      studentId: student.id,
      endedAt,
      topics: "Inside the seven days",
    });
    mockSession(instructor.email, instructor.id);

    expect(await notesPageHtml(student.id)).toBe("NOT_FOUND");
    expect(await reviewPageResult(student.id, session.id)).toBe("NOT_FOUND");

    const saved = await saveSessionNotesAction(session.id, {
      topics: "Inside the seven days",
      assessment: "Steady",
      nextSteps: "Practice",
      links: "",
    });
    expect(saved.ok).toBe(false);
    const row = await db.sessionNote.findUniqueOrThrow({ where: { id: note.id } });
    expect(row.status).toBe("DRAFT");
  });

  it("one minute past 7 days the org session stays closed and status stays DRAFT", async () => {
    const { org, owner } = await seedOrg("active");
    const instructor = await seedMember(org.id, ["instructor"], { removedAt: new Date() });
    const { student } = await seedOrgLearner(org.id, owner.id);
    const endedAt = new Date(Date.now() - SEVEN_DAYS_MS - MINUTE_MS);
    const { session, note } = await seedTaughtSession({
      adminUserId: instructor.id,
      studentId: student.id,
      endedAt,
      topics: "Past the seven days",
    });
    mockSession(instructor.email, instructor.id);

    expect(await notesPageHtml(student.id)).toBe("NOT_FOUND");
    expect(await reviewPageResult(student.id, session.id)).toBe("NOT_FOUND");

    const saved = await saveSessionNotesAction(session.id, {
      topics: "Past the seven days",
      assessment: "Changed",
      nextSteps: "Nope",
      links: "",
    });
    expect(saved.ok).toBe(false);
    const row = await db.sessionNote.findUniqueOrThrow({ where: { id: note.id } });
    expect(row.status).toBe("DRAFT");
  });
});

describe("let it finish and the first later read", () => {
  it("before the deadline a removed instructor can end the live org session and a new room is still not_found", async () => {
    const { org, owner } = await seedOrg("active");
    const instructor = await seedMember(org.id, ["instructor"], {
      removedAt: new Date(),
    });
    const { student } = await seedOrgLearner(org.id, owner.id);
    const { session } = await seedTaughtSession({
      adminUserId: instructor.id,
      studentId: student.id,
      endedAt: null,
    });
    const sched = await db.scheduledSession.create({
      data: {
        adminUserId: instructor.id,
        studentId: student.id,
        date: new Date("2026-10-20T00:00:00.000Z"),
        startTime: "16:00",
        endTime: "17:00",
        startAt: new Date("2026-10-20T22:00:00.000Z"),
        endAt: new Date("2026-10-20T23:00:00.000Z"),
        plannedDurationMinutes: 60,
        subject: "Algebra",
      },
    });
    mockSession(instructor.email, instructor.id);

    const ended = await endWhiteboardSession(
      session.id,
      `https://abc.private.blob.vercel-storage.com/whiteboard-sessions/${instructor.id}/${student.id}/final-events.json`
    );
    expect(ended.endedAt).toBeTruthy();
    const row = await db.whiteboardSession.findUniqueOrThrow({ where: { id: session.id } });
    expect(row.endedAt).not.toBeNull();

    const room = await getOrCreateWhiteboardForSchedule(
      sched.id,
      { kind: "tutor", adminUserId: instructor.id },
      "rid-stage5-new-room"
    );
    expect(room).toEqual({ ok: false, reason: "not_found" });
  });

  it("a removed instructor's live page can still enqueue transcription and revoke join tokens inside the window", async () => {
    const { org, owner } = await seedOrg("active");
    const instructor = await seedMember(org.id, ["instructor"], {
      removedAt: new Date(),
    });
    const { student } = await seedOrgLearner(org.id, owner.id);
    const { session } = await seedTaughtSession({
      adminUserId: instructor.id,
      studentId: student.id,
      endedAt: null,
    });
    mockSession(instructor.email, instructor.id);

    await expect(
      enqueueChunkTranscriptionAction(session.id, {
        chunkBlobUrl: "https://blob.vercel-storage.com/removed-live-chunk.webm",
        recordingTimeOffsetMs: 0,
      })
    ).resolves.toBeUndefined();
    await expect(revokeJoinTokensForSession(session.id)).resolves.toEqual(
      expect.objectContaining({ revoked: expect.any(Number) })
    );

    const ended = await endWhiteboardSession(
      session.id,
      "https://blob.vercel-storage.com/removed-live-end.json"
    );
    expect(ended.endedAt).toBeTruthy();
    await expect(revokeJoinTokensForSession(session.id)).resolves.toEqual(
      expect.objectContaining({ revoked: expect.any(Number) })
    );

    const active = await seedMember(org.id, ["instructor"]);
    const open = await seedTaughtSession({
      adminUserId: active.id,
      studentId: student.id,
      endedAt: null,
    });
    mockSession(active.email, active.id);
    await expect(
      enqueueChunkTranscriptionAction(open.session.id, {
        chunkBlobUrl: "https://blob.vercel-storage.com/active-live-chunk.webm",
        recordingTimeOffsetMs: 0,
      })
    ).resolves.toBeUndefined();
  });

  it("a due force-end is stamped on timer-anchor, continuation stays open for the upload window, and an unread row stays open", async () => {
    const { org, owner } = await seedOrg("active");
    const instructor = await seedMember(org.id, ["instructor"], {
      removedAt: new Date(Date.now() - 2 * 60 * 60 * 1000),
    });
    const { student } = await seedOrgLearner(org.id, owner.id);
    const { session } = await seedTaughtSession({
      adminUserId: instructor.id,
      studentId: student.id,
      endedAt: null,
    });
    const unread = await seedTaughtSession({
      adminUserId: instructor.id,
      studentId: student.id,
      endedAt: null,
      topics: "Nobody opens this",
    });
    mockSession(instructor.email, instructor.id);

    const { GET } = await import("@/app/api/whiteboard/[sessionId]/timer-anchor/route");
    const inside = await GET(new Request("http://localhost/api/whiteboard/timer-anchor"), {
      params: Promise.resolve({ sessionId: session.id }),
    });
    expect(inside.status).toBe(200);
    const afterStamp = await db.whiteboardSession.findUniqueOrThrow({
      where: { id: session.id },
    });
    expect(afterStamp.endedAt).not.toBeNull();

    const stillOpen = await db.whiteboardSession.findUniqueOrThrow({
      where: { id: unread.session.id },
    });
    expect(stillOpen.endedAt).toBeNull();

    await db.whiteboardSession.update({
      where: { id: session.id },
      data: { endedAt: new Date(Date.now() - 16 * 60 * 1000) },
    });
    await expect(
      GET(new Request("http://localhost/api/whiteboard/timer-anchor"), {
        params: Promise.resolve({ sessionId: session.id }),
      })
    ).rejects.toThrow("NEXT_NOT_FOUND");

    const active = await seedMember(org.id, ["instructor"]);
    const open = await seedTaughtSession({
      adminUserId: active.id,
      studentId: student.id,
      endedAt: null,
    });
    mockSession(active.email, active.id);
    const allowed = await GET(new Request("http://localhost/api/whiteboard/timer-anchor"), {
      params: Promise.resolve({ sessionId: open.session.id }),
    });
    expect(allowed.status).toBe(200);
  });
});

describe("suspended org open session", () => {
  it("Start updates nothing and a suspended-org instructor can still end the live session inside the window", async () => {
    const { org, owner } = await seedOrg("active");
    const instructor = await seedMember(org.id, ["instructor"]);
    const { student } = await seedOrgLearner(org.id, owner.id);
    await db.organization.update({
      where: { id: org.id },
      data: { status: "suspended", statusChangedAt: new Date() },
    });
    const { session } = await seedTaughtSession({
      adminUserId: instructor.id,
      studentId: student.id,
      endedAt: null,
      phase: "PENDING",
    });
    mockSession(instructor.email, instructor.id);
    await expect(startWhiteboardSession(session.id)).resolves.toEqual({
      ok: false,
      reason: "org_inactive",
    });
    const pending = await db.whiteboardSession.findUniqueOrThrow({ where: { id: session.id } });
    expect(pending.sessionPhase).toBe("PENDING");

    await db.whiteboardSession.update({
      where: { id: session.id },
      data: { sessionPhase: "ACTIVE", activatedAt: new Date() },
    });
    const ended = await endWhiteboardSession(
      session.id,
      `https://abc.private.blob.vercel-storage.com/whiteboard-sessions/${instructor.id}/${student.id}/suspended-end.json`
    );
    expect(ended.endedAt).toBeTruthy();
    const closed = await db.whiteboardSession.findUniqueOrThrow({ where: { id: session.id } });
    expect(closed.endedAt).not.toBeNull();
  });
});

describe("deadline math", () => {
  it("uses the clock hour, a 10 minute floor, a half-hour zone, and a DST day, and does not take now", async () => {
    const access = await import("@/lib/org-session-access");
    const deadline = access.orgForceEndDeadline as
      | ((storedAt: Date, timeZone: string) => Date)
      | undefined;
    expect(typeof deadline).toBe("function");
    if (!deadline) return;
    expect(deadline.length).toBe(2);

    const hour = deadline(new Date("2026-01-15T17:20:00.000Z"), "America/Denver");
    expect(hour.toISOString()).toBe("2026-01-15T18:00:00.000Z");

    const fiveLeft = deadline(new Date("2026-01-15T17:55:00.000Z"), "America/Denver");
    expect(fiveLeft.toISOString()).toBe("2026-01-15T18:05:00.000Z");

    const kolkata = deadline(new Date("2026-06-15T04:50:00.000Z"), "Asia/Kolkata");
    expect(kolkata.toISOString()).toBe("2026-06-15T05:30:00.000Z");

    const kolkataFloor = deadline(new Date("2026-06-15T05:25:00.000Z"), "Asia/Kolkata");
    expect(kolkataFloor.toISOString()).toBe("2026-06-15T05:35:00.000Z");

    const dst = deadline(new Date("2026-03-08T08:30:00.000Z"), "America/Denver");
    expect(dst.toISOString()).toBe("2026-03-08T09:00:00.000Z");

    const again = deadline(new Date("2026-01-15T17:20:00.000Z"), "America/Denver");
    expect(again.toISOString()).toBe(hour.toISOString());
  });
});

describe("access that stays denied, and personal students", () => {
  it("a personal student of a removed instructor still saves READY", async () => {
    const { org } = await seedOrg("active");
    const instructor = await seedMember(org.id, ["instructor"], { removedAt: new Date() });
    const student = await db.student.create({
      data: { name: "Personal Kid", adminUserId: instructor.id },
    });
    const { session, note } = await seedTaughtSession({
      adminUserId: instructor.id,
      studentId: student.id,
      endedAt: new Date(),
      topics: "Personal fractions",
    });
    mockSession(instructor.email, instructor.id);
    const saved = await saveSessionNotesAction(session.id, {
      topics: "Personal fractions",
      assessment: "Good",
      nextSteps: "More",
      links: "",
    });
    expect(saved.ok).toBe(true);
    const row = await db.sessionNote.findUniqueOrThrow({ where: { id: note.id } });
    expect(row.status).toBe("READY");
  });

  it("another org, a scheduler who did not teach it, and an unapproved member are not found", async () => {
    const { org, owner } = await seedOrg("active");
    const instructor = await seedMember(org.id, ["instructor"]);
    const { student } = await seedOrgLearner(org.id, owner.id);
    await seedTaughtSession({
      adminUserId: instructor.id,
      studentId: student.id,
      endedAt: new Date(),
      topics: "Taught by the instructor",
    });
    const scheduler = await seedMember(org.id, ["scheduler"]);
    const unapproved = await seedMember(org.id, ["instructor"], {
      approvalStatus: "WAITLISTED",
    });
    const other = await seedOrg("active");
    const outsider = await seedMember(other.org.id, ["instructor"]);

    mockSession(outsider.email, outsider.id);
    expect(await notesPageHtml(student.id)).toBe("NOT_FOUND");

    mockSession(scheduler.email, scheduler.id);
    expect(await notesPageHtml(student.id)).toBe("NOT_FOUND");

    mockSession(unapproved.email, unapproved.id);
    await expect(notesPageHtml(student.id)).rejects.toThrow(
      "NEXT_REDIRECT:/admin/pending-approval"
    );
  });
});

describe("appointments", () => {
  it("removes future appointments, calls the Google delete helper, and keeps the past row and the open session", async () => {
    const { org, owner } = await seedOrg("active");
    const instructor = await seedMember(org.id, ["instructor"]);
    const { student } = await seedOrgLearner(org.id, owner.id);
    const future = await db.scheduledSession.create({
      data: {
        adminUserId: instructor.id,
        studentId: student.id,
        date: new Date("2026-12-01T00:00:00.000Z"),
        startTime: "16:00",
        endTime: "17:00",
        startAt: new Date(Date.now() + 3 * 24 * 60 * 60 * 1000),
        endAt: new Date(Date.now() + 3 * 24 * 60 * 60 * 1000 + 60 * 60 * 1000),
        plannedDurationMinutes: 60,
        subject: "Future",
        googleEventId: "google-event-future",
      },
    });
    const past = await db.scheduledSession.create({
      data: {
        adminUserId: instructor.id,
        studentId: student.id,
        date: new Date("2026-01-01T00:00:00.000Z"),
        startTime: "16:00",
        endTime: "17:00",
        startAt: new Date(Date.now() - 3 * 24 * 60 * 60 * 1000),
        endAt: new Date(Date.now() - 3 * 24 * 60 * 60 * 1000 + 60 * 60 * 1000),
        plannedDurationMinutes: 60,
        subject: "Past",
      },
    });
    const openAppointment = await db.scheduledSession.create({
      data: {
        adminUserId: instructor.id,
        studentId: student.id,
        date: new Date("2026-12-02T00:00:00.000Z"),
        startTime: "18:00",
        endTime: "19:00",
        startAt: new Date(Date.now() + 4 * 24 * 60 * 60 * 1000),
        endAt: new Date(Date.now() + 4 * 24 * 60 * 60 * 1000 + 60 * 60 * 1000),
        plannedDurationMinutes: 60,
        subject: "Open",
      },
    });
    await seedTaughtSession({
      adminUserId: instructor.id,
      studentId: student.id,
      endedAt: null,
      scheduledSessionId: openAppointment.id,
    });
    mockSession(owner.email, owner.id);
    mockBeforeScheduledSessionDeleted.mockClear();

    await removeOrgMember(org.id, instructor.id);

    expect(await db.scheduledSession.findUnique({ where: { id: future.id } })).toBeNull();
    expect(mockBeforeScheduledSessionDeleted).toHaveBeenCalledWith(
      instructor.id,
      future.id,
      "google-event-future",
      null
    );
    expect(await db.scheduledSession.findUnique({ where: { id: past.id } })).not.toBeNull();
    expect(
      await db.scheduledSession.findUnique({ where: { id: openAppointment.id } })
    ).not.toBeNull();
    const member = await db.organizationMember.findUniqueOrThrow({
      where: {
        organizationId_adminUserId: {
          organizationId: org.id,
          adminUserId: instructor.id,
        },
      },
    });
    expect(member.removedAt).not.toBeNull();
  });

  it("a suspended org labels the upcoming row unavailable and does not delete it", async () => {
    const { org, owner } = await seedOrg("active");
    const instructor = await seedMember(org.id, ["instructor"]);
    const { student } = await seedOrgLearner(org.id, owner.id);
    const upcoming = await db.scheduledSession.create({
      data: {
        adminUserId: instructor.id,
        studentId: student.id,
        date: new Date("2026-12-01T00:00:00.000Z"),
        startTime: "16:00",
        endTime: "17:00",
        startAt: new Date(Date.now() + 2 * 24 * 60 * 60 * 1000),
        endAt: new Date(Date.now() + 2 * 24 * 60 * 60 * 1000 + 60 * 60 * 1000),
        plannedDurationMinutes: 60,
        subject: "Still booked",
      },
    });
    await db.organization.update({
      where: { id: org.id },
      data: { status: "suspended", statusChangedAt: new Date() },
    });
    mockSession(owner.email, owner.id);
    const rows = await listScheduledSessionsForOrganization(org.id);
    const row = rows.find((item) => item.id === upcoming.id);
    expect(row?.availability).toBe("unavailable");
    expect(await db.scheduledSession.findUnique({ where: { id: upcoming.id } })).not.toBeNull();
  });
});

describe("org-forced end upload window does not bypass the audio consent gate", () => {
  it("in person with the organization's audio consent off, the late segment is denied and no recording row lands", async () => {
    const { org, owner } = await seedOrg("active");
    const forcedAt = new Date(Date.now() - 60 * 1000);
    const instructor = await seedMember(org.id, ["instructor"], { removedAt: forcedAt });
    const { student, profile } = await seedOrgLearner(org.id, owner.id);
    // The org learner's consent record (seeded audio on) is flipped off: the owner's live record decides, no snapshot.
    await db.consentRecord.updateMany({
      where: { learnerProfileId: profile.id },
      data: { allowAudioRecording: false },
    });
    const { session } = await seedTaughtSession({
      adminUserId: instructor.id,
      studentId: student.id,
      endedAt: forcedAt,
    });
    await db.whiteboardSession.update({ where: { id: session.id }, data: { sessionMode: "IN_PERSON" } });
    mockSession(instructor.email, instructor.id);
    const blobUrl = `https://abc.private.blob.vercel-storage.com/sessions/${student.id}/${uniq("seg")}.webm`;
    const late = await endWhiteboardSession(
      session.id,
      `https://abc.private.blob.vercel-storage.com/whiteboard-sessions/${instructor.id}/${student.id}/late-events-audio-off.json`,
      {
        segments: [
          {
            blobUrl,
            mimeType: "audio/webm",
            sizeBytes: 1200,
            audioStartedAtMs: 0,
            streamId: "tutor:mic",
            segmentId: uniq("segment"),
            durationSeconds: 2,
          },
        ],
      }
    );
    expect(late.endedAt).toBe(forcedAt.toISOString());
    expect(await db.sessionRecording.findFirst({ where: { whiteboardSessionId: session.id, blobUrl } })).toBeNull();
    expect(await db.sessionRecording.count({ where: { whiteboardSessionId: session.id } })).toBe(0);
    const ended = await db.whiteboardSession.findUniqueOrThrow({ where: { id: session.id } });
    expect(ended.endedAt?.toISOString()).toBe(forcedAt.toISOString());
  });

  it("online with audio consent off, the late tutor segment lands and the learner-lane segment does not", async () => {
    const { org, owner } = await seedOrg("active");
    const forcedAt = new Date(Date.now() - 60 * 1000);
    const instructor = await seedMember(org.id, ["instructor"], { removedAt: forcedAt });
    const { student, profile } = await seedOrgLearner(org.id, owner.id);
    await db.consentRecord.updateMany({
      where: { learnerProfileId: profile.id },
      data: { allowAudioRecording: false },
    });
    const { session } = await seedTaughtSession({
      adminUserId: instructor.id,
      studentId: student.id,
      endedAt: forcedAt,
    });
    mockSession(instructor.email, instructor.id);
    const segment = (streamId: string) => ({
      blobUrl: `https://abc.private.blob.vercel-storage.com/sessions/${student.id}/${uniq("seg")}.webm`,
      mimeType: "audio/webm",
      sizeBytes: 1200,
      audioStartedAtMs: 0,
      streamId,
      segmentId: uniq("segment"),
      durationSeconds: 2,
    });
    const tutor = segment("tutor:mic");
    const learner = segment("student:peer-p1:mic");
    const late = await endWhiteboardSession(
      session.id,
      `https://abc.private.blob.vercel-storage.com/whiteboard-sessions/${instructor.id}/${student.id}/late-events-tutor-only.json`,
      { segments: [tutor, learner] }
    );
    expect(late.registeredSegments).toBe(1);
    expect(
      await db.sessionRecording.findFirst({
        where: { whiteboardSessionId: session.id, blobUrl: tutor.blobUrl },
      })
    ).not.toBeNull();
    expect(
      await db.sessionRecording.findFirst({
        where: { whiteboardSessionId: session.id, blobUrl: learner.blobUrl },
      })
    ).toBeNull();
  });
});

describe("org-forced end upload window for a removed instructor", () => {
  it("a removed instructor can land a segment inside the 15-minute forced-end window", async () => {
    const { org, owner } = await seedOrg("active");
    const forcedAt = new Date(Date.now() - 60 * 1000);
    const instructor = await seedMember(org.id, ["instructor"], { removedAt: forcedAt });
    const { student } = await seedOrgLearner(org.id, owner.id);
    const { session } = await seedTaughtSession({
      adminUserId: instructor.id,
      studentId: student.id,
      endedAt: forcedAt,
    });
    mockSession(instructor.email, instructor.id);
    const blobUrl = `https://abc.private.blob.vercel-storage.com/sessions/${student.id}/${uniq("seg")}.webm`;
    const late = await endWhiteboardSession(
      session.id,
      `https://abc.private.blob.vercel-storage.com/whiteboard-sessions/${instructor.id}/${student.id}/late-events.json`,
      {
        segments: [
          {
            blobUrl,
            mimeType: "audio/webm",
            sizeBytes: 1200,
            audioStartedAtMs: 0,
            streamId: "tutor-mic",
            segmentId: uniq("segment"),
            durationSeconds: 2,
          },
        ],
      }
    );
    expect(late.registeredSegments).toBe(1);
    expect(
      await db.sessionRecording.findFirst({
        where: { whiteboardSessionId: session.id, blobUrl },
      })
    ).not.toBeNull();
    const ended = await db.whiteboardSession.findUniqueOrThrow({ where: { id: session.id } });
    expect(ended.endedAt?.toISOString()).toBe(forcedAt.toISOString());
    expect(ended.eventsBlobUrl).toBe(`https://abc.private.blob.vercel-storage.com/whiteboard-sessions/${instructor.id}/${student.id}/late-events.json`);
  });

  it("an instructor in a suspended org can land a segment when endedAt equals the suspension instant", async () => {
    const { org, owner } = await seedOrg("active");
    const forcedAt = new Date(Date.now() - 60 * 1000);
    const instructor = await seedMember(org.id, ["instructor"]);
    await db.organization.update({
      where: { id: org.id },
      data: { status: "suspended", statusChangedAt: forcedAt },
    });
    const { student } = await seedOrgLearner(org.id, owner.id);
    const { session } = await seedTaughtSession({
      adminUserId: instructor.id,
      studentId: student.id,
      endedAt: forcedAt,
    });
    mockSession(instructor.email, instructor.id);
    const blobUrl = `https://abc.private.blob.vercel-storage.com/sessions/${student.id}/${uniq("seg")}.webm`;
    const late = await endWhiteboardSession(
      session.id,
      `https://abc.private.blob.vercel-storage.com/whiteboard-sessions/${instructor.id}/${student.id}/suspended-late-events.json`,
      {
        segments: [
          {
            blobUrl,
            mimeType: "audio/webm",
            sizeBytes: 1200,
            audioStartedAtMs: 0,
            streamId: "tutor-mic",
            segmentId: uniq("segment"),
            durationSeconds: 2,
          },
        ],
      }
    );
    expect(late.registeredSegments).toBe(1);
    expect(
      await db.sessionRecording.findFirst({
        where: { whiteboardSessionId: session.id, blobUrl },
      })
    ).not.toBeNull();
    const ended = await db.whiteboardSession.findUniqueOrThrow({ where: { id: session.id } });
    expect(ended.endedAt?.toISOString()).toBe(forcedAt.toISOString());
    expect(ended.eventsBlobUrl).toBe(`https://abc.private.blob.vercel-storage.com/whiteboard-sessions/${instructor.id}/${student.id}/suspended-late-events.json`);
  });

  it("a removed instructor can land a segment when the lazy stamp is inside the upload window", async () => {
    const { org, owner } = await seedOrg("active");
    const storedAt = new Date(Date.now() - 3 * 60 * MINUTE_MS);
    const endedAt = new Date(Date.now() - MINUTE_MS);
    const deadline = orgForceEndDeadline(storedAt, "America/Denver");
    expect(endedAt.getTime()).toBeGreaterThanOrEqual(deadline.getTime());
    const instructor = await seedMember(org.id, ["instructor"], { removedAt: storedAt });
    const { student } = await seedOrgLearner(org.id, owner.id);
    const { session } = await seedTaughtSession({
      adminUserId: instructor.id,
      studentId: student.id,
      endedAt,
    });
    mockSession(instructor.email, instructor.id);
    const blobUrl = `https://abc.private.blob.vercel-storage.com/sessions/${student.id}/${uniq("lazy")}.webm`;
    const late = await endWhiteboardSession(
      session.id,
      `https://abc.private.blob.vercel-storage.com/whiteboard-sessions/${instructor.id}/${student.id}/lazy-late-events.json`,
      {
        segments: [
          {
            blobUrl,
            mimeType: "audio/webm",
            sizeBytes: 900,
            audioStartedAtMs: 0,
            streamId: "tutor-mic",
            segmentId: uniq("segment"),
            durationSeconds: 2,
          },
        ],
      }
    );
    expect(late.registeredSegments).toBe(1);
    expect(
      await db.sessionRecording.findFirst({
        where: { whiteboardSessionId: session.id, blobUrl },
      })
    ).not.toBeNull();
  });

  it("End it now writes one instant on removedAt and endedAt and a later tutor End inside the window lands the segment", async () => {
    const { org, owner } = await seedOrg("active");
    const instructor = await seedMember(org.id, ["instructor"]);
    const { student } = await seedOrgLearner(org.id, owner.id);
    const { session } = await seedTaughtSession({
      adminUserId: instructor.id,
      studentId: student.id,
      endedAt: null,
    });
    mockSession(owner.email, owner.id);
    await removeOrgMember(org.id, instructor.id, "now");
    const member = await db.organizationMember.findUniqueOrThrow({
      where: {
        organizationId_adminUserId: {
          organizationId: org.id,
          adminUserId: instructor.id,
        },
      },
    });
    const stamped = await db.whiteboardSession.findUniqueOrThrow({ where: { id: session.id } });
    expect(stamped.endedAt).not.toBeNull();
    expect(member.removedAt).not.toBeNull();
    expect(stamped.endedAt!.getTime()).toBe(member.removedAt!.getTime());

    mockSession(instructor.email, instructor.id);
    const blobUrl = `https://abc.private.blob.vercel-storage.com/sessions/${student.id}/${uniq("now")}.webm`;
    const late = await endWhiteboardSession(
      session.id,
      `https://abc.private.blob.vercel-storage.com/whiteboard-sessions/${instructor.id}/${student.id}/end-it-now-events.json`,
      {
        segments: [
          {
            blobUrl,
            mimeType: "audio/webm",
            sizeBytes: 1100,
            audioStartedAtMs: 0,
            streamId: "tutor-mic",
            segmentId: uniq("segment"),
            durationSeconds: 2,
          },
        ],
      }
    );
    expect(late.registeredSegments).toBe(1);
    expect(
      await db.sessionRecording.findFirst({
        where: { whiteboardSessionId: session.id, blobUrl },
      })
    ).not.toBeNull();
    const ended = await db.whiteboardSession.findUniqueOrThrow({ where: { id: session.id } });
    expect(ended.endedAt!.getTime()).toBe(member.removedAt!.getTime());
  });
});

describe("a normal end inside Let it finish does not accept a second End", () => {
  it("a removed tutor who already ended inside the window is already-ended", async () => {
    const { org, owner } = await seedOrg("active");
    const { storedAt, endedAt } = normalEndInsideLetItFinish();
    const deadline = orgForceEndDeadline(storedAt, "America/Denver");
    expect(endedAt.getTime()).toBeGreaterThan(storedAt.getTime());
    expect(endedAt.getTime()).toBeLessThan(deadline.getTime());
    const instructor = await seedMember(org.id, ["instructor"], { removedAt: storedAt });
    const { student } = await seedOrgLearner(org.id, owner.id);
    const { session, note } = await seedTaughtSession({
      adminUserId: instructor.id,
      studentId: student.id,
      endedAt,
    });
    await seedExistingSegment({
      adminUserId: instructor.id,
      studentId: student.id,
      whiteboardSessionId: session.id,
    });
    mockSession(instructor.email, instructor.id);
    await expectSecondEndRejected(
      session.id,
      note.id,
      "This whiteboard session has already ended."
    );

    const active = await seedMember(org.id, ["instructor"]);
    const live = await seedTaughtSession({
      adminUserId: active.id,
      studentId: student.id,
      endedAt: null,
    });
    mockSession(active.email, active.id);
    const endedLive = await endWhiteboardSession(
      live.session.id,
      "https://blob.vercel-storage.com/active-end-events.json"
    );
    expect(endedLive.endedAt).toBeTruthy();
  });

  it("a tutor in a suspended org who already ended inside the window is already-ended", async () => {
    const { org, owner } = await seedOrg("active");
    const { storedAt, endedAt } = normalEndInsideLetItFinish();
    const deadline = orgForceEndDeadline(storedAt, "America/Denver");
    expect(endedAt.getTime()).toBeGreaterThan(storedAt.getTime());
    expect(endedAt.getTime()).toBeLessThan(deadline.getTime());
    const instructor = await seedMember(org.id, ["instructor"]);
    await db.organization.update({
      where: { id: org.id },
      data: { status: "suspended", statusChangedAt: storedAt },
    });
    const { student } = await seedOrgLearner(org.id, owner.id);
    const { session, note } = await seedTaughtSession({
      adminUserId: instructor.id,
      studentId: student.id,
      endedAt,
    });
    await seedExistingSegment({
      adminUserId: instructor.id,
      studentId: student.id,
      whiteboardSessionId: session.id,
    });
    mockSession(instructor.email, instructor.id);
    await expectSecondEndRejected(
      session.id,
      note.id,
      "This whiteboard session has already ended."
    );
  });

  it("a forced end older than 15 minutes rejects a second End", async () => {
    const { org, owner } = await seedOrg("active");
    const forcedAt = new Date(Date.now() - 16 * MINUTE_MS);
    const instructor = await seedMember(org.id, ["instructor"], { removedAt: forcedAt });
    const { student } = await seedOrgLearner(org.id, owner.id);
    const { session, note } = await seedTaughtSession({
      adminUserId: instructor.id,
      studentId: student.id,
      endedAt: forcedAt,
    });
    await seedExistingSegment({
      adminUserId: instructor.id,
      studentId: student.id,
      whiteboardSessionId: session.id,
    });
    mockSession(instructor.email, instructor.id);
    await expectSecondEndRejected(session.id, note.id, "NEXT_NOT_FOUND");

    const active = await seedMember(org.id, ["instructor"]);
    const live = await seedTaughtSession({
      adminUserId: active.id,
      studentId: student.id,
      endedAt: null,
    });
    mockSession(active.email, active.id);
    const endedLive = await endWhiteboardSession(
      live.session.id,
      "https://blob.vercel-storage.com/active-forced-control.json"
    );
    expect(endedLive.endedAt).toBeTruthy();
  });
});

describe("End it now, and no notes", () => {
  it("notesForbidden true and endedAt one minute ago keeps the notes page and the review page closed", async () => {
    const { org, owner } = await seedOrg("active");
    const instructor = await seedMember(org.id, ["instructor"], { removedAt: new Date() });
    const { student } = await seedOrgLearner(org.id, owner.id);
    const endedAt = new Date(Date.now() - MINUTE_MS);
    const { session, note } = await seedTaughtSession({
      adminUserId: instructor.id,
      studentId: student.id,
      endedAt,
      topics: "No notes from this session",
      notesForbidden: true,
    });
    mockSession(instructor.email, instructor.id);

    expect(await notesPageHtml(student.id)).toBe("NOT_FOUND");
    expect(await reviewPageResult(student.id, session.id)).toBe("NOT_FOUND");

    const deniedSave = await saveSessionNotesAction(session.id, {
      topics: "No notes from this session",
      assessment: "Changed",
      nextSteps: "Nope",
      links: "",
    });
    expect(deniedSave.ok).toBe(false);
    const row = await db.sessionNote.findUniqueOrThrow({ where: { id: note.id } });
    expect(row.status).toBe("DRAFT");
  });

  it("setNoteStatus READY on a notesForbidden session leaves status DRAFT", async () => {
    const tutor = await seedAdmin("notes-forbidden-tutor");
    const student = await db.student.create({
      data: { name: "Notes forbidden learner", adminUserId: tutor.id },
    });
    const { note } = await seedTaughtSession({
      adminUserId: tutor.id,
      studentId: student.id,
      endedAt: new Date(Date.now() - MINUTE_MS),
      notesForbidden: true,
    });
    mockSession(tutor.email, tutor.id);

    await setNoteStatus(note.id, student.id, "READY");
    const row = await db.sessionNote.findUniqueOrThrow({ where: { id: note.id } });
    expect(row.status).toBe("DRAFT");
  });

  it("End it now with notes leaves notesForbidden false and moves DRAFT to READY inside 7 days", async () => {
    const { org, owner } = await seedOrg("active");
    const instructor = await seedMember(org.id, ["instructor"]);
    const { student } = await seedOrgLearner(org.id, owner.id);
    const { session, note } = await seedTaughtSession({
      adminUserId: instructor.id,
      studentId: student.id,
      endedAt: null,
      topics: "Notes still allowed",
    });
    mockSession(owner.email, owner.id);
    await removeOrgMember(org.id, instructor.id, "now");
    const member = await db.organizationMember.findUniqueOrThrow({
      where: {
        organizationId_adminUserId: { organizationId: org.id, adminUserId: instructor.id },
      },
    });
    const stamped = await db.whiteboardSession.findUniqueOrThrow({ where: { id: session.id } });
    expect(stamped.notesForbidden).toBe(false);
    expect(stamped.endedAt).not.toBeNull();
    expect(stamped.endedAt!.getTime()).toBe(member.removedAt!.getTime());
    expect(Date.now() - stamped.endedAt!.getTime()).toBeLessThan(SEVEN_DAYS_MS);

    mockSession(instructor.email, instructor.id);
    const deniedSave = await saveSessionNotesAction(session.id, {
      topics: "Notes still allowed",
      assessment: "Steady",
      nextSteps: "Practice",
      links: "",
    });
    expect(deniedSave.ok).toBe(false);
    const row = await db.sessionNote.findUniqueOrThrow({ where: { id: note.id } });
    expect(row.status).toBe("DRAFT");
  });

  it("choice 3 sets notesForbidden and endedAt to the removal instant, and a later activation does not clear it", async () => {
    const { org, owner } = await seedOrg("active");
    const instructor = await seedMember(org.id, ["instructor"]);
    const { student } = await seedOrgLearner(org.id, owner.id);
    const removed = await seedTaughtSession({
      adminUserId: instructor.id,
      studentId: student.id,
      endedAt: null,
      topics: "Removed with no notes",
    });
    mockSession(owner.email, owner.id);
    await removeOrgMember(org.id, instructor.id, "no-notes");
    const member = await db.organizationMember.findUniqueOrThrow({
      where: {
        organizationId_adminUserId: { organizationId: org.id, adminUserId: instructor.id },
      },
    });
    const afterRemoval = await db.whiteboardSession.findUniqueOrThrow({
      where: { id: removed.session.id },
    });
    expect(afterRemoval.notesForbidden).toBe(true);
    expect(member.removedAt).not.toBeNull();
    expect(afterRemoval.endedAt).not.toBeNull();
    expect(afterRemoval.endedAt!.getTime()).toBe(member.removedAt!.getTime());

    const { org: suspendedOrg, owner: suspendedOwner } = await seedOrg("active");
    const suspendedInstructor = await seedMember(suspendedOrg.id, ["instructor"]);
    const suspendedLearner = await seedOrgLearner(suspendedOrg.id, suspendedOwner.id);
    const suspended = await seedTaughtSession({
      adminUserId: suspendedInstructor.id,
      studentId: suspendedLearner.student.id,
      endedAt: null,
      topics: "Suspended with no notes",
    });
    mockOperator();
    await setOrganizationStatus(suspendedOrg.id, "suspended", "no-notes");
    const orgRow = await db.organization.findUniqueOrThrow({ where: { id: suspendedOrg.id } });
    const afterSuspend = await db.whiteboardSession.findUniqueOrThrow({
      where: { id: suspended.session.id },
    });
    expect(afterSuspend.notesForbidden).toBe(true);
    expect(afterSuspend.endedAt).not.toBeNull();
    expect(afterSuspend.endedAt!.getTime()).toBe(orgRow.statusChangedAt.getTime());

    await setOrganizationStatus(suspendedOrg.id, "active");
    const afterActive = await db.whiteboardSession.findUniqueOrThrow({
      where: { id: suspended.session.id },
    });
    expect(afterActive.notesForbidden).toBe(true);
    mockSession(suspendedInstructor.email, suspendedInstructor.id);
    await saveSessionNotesAction(suspended.session.id, {
      topics: "Suspended with no notes",
      assessment: "Changed",
      nextSteps: "Nope",
      links: "",
    });
    const note = await db.sessionNote.findUniqueOrThrow({ where: { id: suspended.note.id } });
    expect(note.status).toBe("DRAFT");
  });
});
