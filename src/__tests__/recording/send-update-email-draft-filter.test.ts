/**
 * B1 privacy regression: sendUpdateEmail must exclude DRAFT auto-notes.
 *
 * Slice-3 auto-creates a DRAFT SessionNote on every whiteboard session end.
 * Before the fix, sendUpdateEmail swept DRAFT notes into three operations:
 *   (1) noteCount — counted DRAFTs, inflating the parent-visible count
 *   (2) latestNote — could surface DRAFT topics in the email body
 *   (3) updateMany — could flip DRAFT → SENT, permanently marking it sent
 *
 * This suite proves red-before/green-after for all three query call-sites by
 * asserting the Prisma where-clause arguments passed to each db call.
 *
 * Red state (pre-fix):
 *   (1) db.sessionNote.count called with { where: { studentId } }           → assertion on status.not fails
 *   (2) db.sessionNote.findFirst called with { where: { studentId } }        → assertion on status.not fails
 *   (3) db.sessionNote.updateMany called with { in: ["READY","DRAFT"] }      → assertion on status: "READY" fails
 *
 * Green state (post-fix):
 *   (1) db.sessionNote.count: status: { not: "DRAFT" }                       → passes
 *   (2) db.sessionNote.findFirst: status: { not: "DRAFT" }                   → passes
 *   (3) db.sessionNote.updateMany: status: "READY"                           → passes
 *
 * All DB / email / auth calls are mocked — no live DB or network.
 */

// ---------------------------------------------------------------------------
// Mocks (must be before imports)
// ---------------------------------------------------------------------------

jest.mock("@/lib/db", () => ({
  __esModule: true,
  db: {
    shareLink: {
      findFirst: jest.fn(),
      create: jest.fn(),
    },
    student: {
      findUniqueOrThrow: jest.fn(),
      findUnique: jest.fn(),
      update: jest.fn(),
    },
    studentClaimInvite: {
      findMany: jest.fn().mockResolvedValue([]),
    },
    sessionNote: {
      count: jest.fn(),
      findFirst: jest.fn(),
      updateMany: jest.fn(),
    },
    emailMessage: {
      create: jest.fn(),
    },
  },
  withDbRetry: jest.fn((fn: () => unknown) => fn()),
  isTransientDbConnectionError: jest.fn(() => false),
}));

jest.mock("@/lib/email", () => ({
  __esModule: true,
  sendMail: jest.fn(),
}));

jest.mock("@/lib/security", () => ({
  __esModule: true,
  generateShareToken: jest.fn(() => "tok-test"),
  parseLinksFromTextarea: jest.fn(() => []),
}));

jest.mock("@/lib/student-scope", () => ({
  __esModule: true,
  // sendUpdateEmail calls assertOwnsMutableStudent; owner passes, same as assertOwnsStudent here.
  assertOwnsStudent: jest.fn().mockResolvedValue(undefined),
  assertOwnsMutableStudent: jest.fn().mockResolvedValue(undefined),
  requireStudentScope: jest.fn(),
  getStudentScope: jest.fn(),
}));

jest.mock("next-auth", () => ({
  __esModule: true,
  getServerSession: jest.fn(),
}));

jest.mock("@/auth-options", () => ({
  __esModule: true,
  authOptions: {},
}));

jest.mock("@/lib/auth-db", () => ({
  __esModule: true,
  getAdminByEmail: jest.fn(),
}));

jest.mock("@/lib/tutor-approval-scope", () => ({
  __esModule: true,
  assertTutorApproved: jest.fn().mockResolvedValue(undefined),
  TutorNotApprovedError: class TutorNotApprovedError extends Error {},
}));

jest.mock("@/lib/auth-rate-limit", () => ({
  __esModule: true,
  checkUpdateEmailRateLimit: jest.fn().mockResolvedValue({
    allowed: true,
    requestCount: 1,
    retryAfterMs: 0,
  }),
}));

jest.mock("next/cache", () => ({
  __esModule: true,
  revalidatePath: jest.fn(),
}));

jest.mock("@/lib/revalidateStudentSharePages", () => ({
  __esModule: true,
  revalidateStudentSharePages: jest.fn().mockResolvedValue(undefined),
}));

// Heavy imports not needed for this test path
jest.mock("@/lib/ai", () => ({
  __esModule: true,
  generateSessionNote: jest.fn(),
  estimateTokens: (s: string) => Math.ceil(s.length / 4),
  MAX_INPUT_TOKENS: 30000,
}));
jest.mock("@/lib/transcribe", () => ({
  __esModule: true,
  transcribeAudio: jest.fn(),
  mapWithConcurrency: jest.fn(),
}));
jest.mock("@/lib/blob", () => ({
  __esModule: true,
  getAudioUrl: jest.fn(),
  getBlobMetadata: jest.fn(),
  deleteBlob: jest.fn(),
}));
jest.mock("@/lib/action-correlation", () => ({
  __esModule: true,
  createActionCorrelationId: () => "test-rid",
}));
jest.mock("@/lib/date-only", () => ({
  __esModule: true,
  parseDateOnlyInput: (s: string) => {
    const d = new Date(s + "T00:00:00.000Z");
    return Number.isNaN(d.getTime()) ? null : d;
  },
}));
jest.mock("@/lib/whisper-guardrails", () => ({
  __esModule: true,
  looksLikeSilenceHallucination: () => false,
}));

// ---------------------------------------------------------------------------
// Imports (after mocks)
// ---------------------------------------------------------------------------

import { db } from "@/lib/db";
import { sendMail } from "@/lib/email";
import { env } from "@/lib/env";
import { getPublicBaseUrl } from "@/lib/public-url";
import { requireStudentScope } from "@/lib/student-scope";
import { getServerSession } from "next-auth";
import { getAdminByEmail } from "@/lib/auth-db";
import { sendUpdateEmail } from "@/app/admin/students/[id]/actions";

// ---------------------------------------------------------------------------
// Typed mock handles
// ---------------------------------------------------------------------------

const mockNoteCount = db.sessionNote.count as jest.Mock;
const mockNoteFindFirst = db.sessionNote.findFirst as jest.Mock;
const mockNoteUpdateMany = db.sessionNote.updateMany as jest.Mock;
const mockShareLinkFindFirst = db.shareLink.findFirst as jest.Mock;
const mockShareLinkCreate = db.shareLink.create as jest.Mock;
const mockStudentFindOrThrow = db.student.findUniqueOrThrow as jest.Mock;
const mockStudentUpdate = db.student.update as jest.Mock;
const mockEmailCreate = db.emailMessage.create as jest.Mock;
const mockSendMail = sendMail as jest.Mock;
const mockRequireScope = requireStudentScope as jest.Mock;
const mockGetSession = getServerSession as jest.Mock;
const mockGetAdmin = getAdminByEmail as jest.Mock;

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const STUDENT_ID = "stu-email-test-01";
const ADMIN_ID = "admin-email-test-01";
const SHARE_TOKEN = "tok-test";
const SHARE_LINK = { id: "link-1", token: SHARE_TOKEN, studentId: STUDENT_ID, revokedAt: null };

function makeFormData(): FormData {
  const fd = new FormData();
  fd.set("studentId", STUDENT_ID);
  fd.set("toEmail", "parent@example.com");
  return fd;
}

function setupHappyPath() {
  mockGetSession.mockResolvedValue({ user: { email: "tutor@example.com" } });
  mockGetAdmin.mockResolvedValue({ displayName: "Ms. Tutor" });
  mockShareLinkFindFirst.mockResolvedValue(SHARE_LINK);
  mockShareLinkCreate.mockResolvedValue(SHARE_LINK);
  mockStudentFindOrThrow.mockResolvedValue({
    id: STUDENT_ID,
    name: "Alice",
    parentEmail: "parent@example.com",
  });
  (db.student.findUnique as jest.Mock).mockResolvedValue({
    parentEmail: "parent@example.com",
    learnerProfile: null,
  });
  mockStudentUpdate.mockResolvedValue({});
  // Simulate: one READY note exists and one DRAFT auto-note exists
  mockNoteCount.mockResolvedValue(1); // correct count (READY only)
  mockNoteFindFirst.mockResolvedValue({
    id: "note-ready-1",
    studentId: STUDENT_ID,
    status: "READY",
    topics: "Algebra basics",
    date: new Date("2026-06-07"),
  });
  mockNoteUpdateMany.mockResolvedValue({ count: 1 });
  mockEmailCreate.mockResolvedValue({});
  mockSendMail.mockResolvedValue({ sent: true, error: undefined });
  mockRequireScope.mockResolvedValue({ kind: "admin", adminId: ADMIN_ID });
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("B1: sendUpdateEmail excludes DRAFT auto-notes (privacy fix)", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    setupHappyPath();
  });

  it("(1) noteCount query excludes DRAFT notes via status: { not: 'DRAFT' }", async () => {
    await sendUpdateEmail(null, makeFormData());

    // Pre-fix: db.sessionNote.count was called with { where: { studentId } } — no status filter.
    // Post-fix: must include status: { not: "DRAFT" }.
    expect(mockNoteCount).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          studentId: STUDENT_ID,
          status: expect.objectContaining({ not: "DRAFT" }),
        }),
      })
    );
  });

  it("(2) latestNote query excludes DRAFT notes via status: { not: 'DRAFT' }", async () => {
    await sendUpdateEmail(null, makeFormData());

    // Pre-fix: db.sessionNote.findFirst was called with { where: { studentId } } — no status filter.
    // Post-fix: must include status: { not: "DRAFT" }.
    expect(mockNoteFindFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          studentId: STUDENT_ID,
          status: expect.objectContaining({ not: "DRAFT" }),
        }),
      })
    );
  });

  it("(3) updateMany only marks READY notes as SENT — DRAFT notes are excluded", async () => {
    await sendUpdateEmail(null, makeFormData());

    // Pre-fix: updateMany where clause was { status: { in: ["READY", "DRAFT"] } } — marked DRAFTs as SENT.
    // Post-fix: must use { status: "READY" } — never touching DRAFTs.
    const call = mockNoteUpdateMany.mock.calls.find(
      (args: unknown[]) =>
        (args[0] as { data?: { status?: string } })?.data?.status === "SENT"
    );
    expect(call).toBeDefined();

    const whereStatus = (call?.[0] as { where?: { status?: unknown } })?.where?.status;

    // Must be exactly "READY" (string), NOT an object with `in: [...]` containing "DRAFT".
    expect(whereStatus).toBe("READY");
    expect(whereStatus).not.toEqual(expect.objectContaining({ in: expect.anything() }));
  });

  it("returns ok:true sent:true when email delivers", async () => {
    const result = await sendUpdateEmail(null, makeFormData());
    expect(result.ok).toBe(true);
    expect(result.sent).toBe(true);
  });

  it("does NOT mark notes SENT when SMTP fails", async () => {
    mockSendMail.mockResolvedValue({ sent: false, error: "SMTP timeout" });

    await sendUpdateEmail(null, makeFormData());

    // On SMTP failure, updateMany should NOT have been called at all.
    expect(mockNoteUpdateMany).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// Share-link host: parent email must use getPublicBaseUrl(), not a local
// NEXTAUTH_URL ?? localhost fallback.
//
// Red (local baseUrl reading process.env.NEXTAUTH_URL):
//   VERCEL_ENV=preview, VERCEL_URL=x, NEXTAUTH_URL unset → http://localhost:3000/s/…
// Green (getPublicBaseUrl):
//   same env → https://x/s/… (not localhost)
//   VERCEL_ENV=production, NEXTAUTH_URL=https://usemynk.com → https://usemynk.com/s/…
// ---------------------------------------------------------------------------

function applyPublicUrlEnv(next: {
  VERCEL_ENV?: string;
  VERCEL_URL?: string;
  NEXTAUTH_URL?: string;
}) {
  if (next.VERCEL_ENV === undefined) delete process.env.VERCEL_ENV;
  else process.env.VERCEL_ENV = next.VERCEL_ENV;
  if (next.VERCEL_URL === undefined) delete process.env.VERCEL_URL;
  else process.env.VERCEL_URL = next.VERCEL_URL;
  if (next.NEXTAUTH_URL === undefined) delete process.env.NEXTAUTH_URL;
  else process.env.NEXTAUTH_URL = next.NEXTAUTH_URL;
}

function parentShareLink(): { linkUrl: string; bodyText: string; mailedText: string } {
  const created = mockEmailCreate.mock.calls.at(-1)?.[0] as
    | { data?: { linkUrl?: string; bodyText?: string } }
    | undefined;
  const mailed = mockSendMail.mock.calls.at(-1)?.[0] as { text?: string } | undefined;
  return {
    linkUrl: created?.data?.linkUrl ?? "",
    bodyText: created?.data?.bodyText ?? "",
    mailedText: mailed?.text ?? "",
  };
}

describe("sendUpdateEmail share link uses getPublicBaseUrl", () => {
  const saved: {
    VERCEL_ENV?: string;
    VERCEL_URL?: string;
    NEXTAUTH_URL?: string;
    envNextAuth?: string;
  } = {};

  beforeEach(() => {
    jest.clearAllMocks();
    setupHappyPath();
    saved.VERCEL_ENV = process.env.VERCEL_ENV;
    saved.VERCEL_URL = process.env.VERCEL_URL;
    saved.NEXTAUTH_URL = process.env.NEXTAUTH_URL;
    saved.envNextAuth = env.NEXTAUTH_URL;
  });

  afterEach(() => {
    applyPublicUrlEnv(saved);
    env.NEXTAUTH_URL = saved.envNextAuth;
  });

  it("preview share link uses the deployment URL when NEXTAUTH_URL is unset", async () => {
    // Parent-facing link on a preview deploy is the deployment host, not localhost.
    applyPublicUrlEnv({ VERCEL_ENV: "preview", VERCEL_URL: "x" });

    await sendUpdateEmail(null, makeFormData());

    const expected = `https://x/s/${SHARE_TOKEN}`;
    const sent = parentShareLink();
    expect(getPublicBaseUrl()).toBe("https://x");
    expect(sent.linkUrl).toBe(expected);
    expect(sent.linkUrl).toBe(`${getPublicBaseUrl()}/s/${SHARE_TOKEN}`);
    expect(sent.linkUrl).not.toContain("localhost");
    expect(sent.bodyText).toContain(expected);
    expect(sent.bodyText).not.toContain("localhost");
    expect(sent.mailedText).toContain(expected);
    expect(sent.mailedText).not.toContain("localhost");
  });

  it("production share link uses https://usemynk.com", async () => {
    applyPublicUrlEnv({
      VERCEL_ENV: "production",
      VERCEL_URL: "x",
      NEXTAUTH_URL: "https://usemynk.com",
    });
    // getPublicBaseUrl reads the env module snapshot, not a later process.env write.
    env.NEXTAUTH_URL = "https://usemynk.com";

    await sendUpdateEmail(null, makeFormData());

    const expected = `https://usemynk.com/s/${SHARE_TOKEN}`;
    const sent = parentShareLink();
    expect(getPublicBaseUrl()).toBe("https://usemynk.com");
    expect(sent.linkUrl).toBe(expected);
    expect(sent.linkUrl).toBe(`${getPublicBaseUrl()}/s/${SHARE_TOKEN}`);
    expect(sent.linkUrl).not.toContain("https://x");
    expect(sent.bodyText).toContain(expected);
    expect(sent.mailedText).toContain(expected);
  });
});
