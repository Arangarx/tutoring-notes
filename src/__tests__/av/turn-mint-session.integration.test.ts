/**
 * @jest-environment node
 *
 * TURN: first mint per (session, role) counts once toward the daily cap.
 * A denied daily-cap check happens at session create/start, not at render.
 * Reloads of one (session, role) are bounded. Cleanup deletes only rows
 * this file created.
 */

jest.mock("next/headers", () => ({
  cookies: jest.fn(),
}));

jest.mock("next/navigation", () => ({
  __esModule: true,
  redirect: (url: string) => {
    const err = new Error(`NEXT_REDIRECT to ${url}`);
    (err as Error & { digest: string }).digest = `NEXT_REDIRECT;${url}`;
    throw err;
  },
  notFound: () => {
    throw new Error("NEXT_NOT_FOUND");
  },
}));

jest.mock("@vercel/blob", () => ({
  __esModule: true,
  put: jest.fn(async (blobPath: string) => ({
    url: `https://blob.vercel-storage.com/${blobPath}-turn`,
    pathname: blobPath,
    contentType: "application/json",
    contentDisposition: "",
    downloadUrl: blobPath,
  })),
}));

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
import { getTurnIceServers } from "@/lib/av/turn-ice-servers";
import {
  createWhiteboardSession,
  startWhiteboardSession,
} from "@/app/admin/students/[id]/whiteboard/actions";
import { checkTurnMintRateLimit } from "@/lib/auth-rate-limit";
import { uniq } from "../helpers/unique-test-token";

const PILOT_LIMIT =
  "You've reached today's usage limit for the pilot. You can start a new session tomorrow.";

const prev = {
  cap: process.env.TUTOR_DAILY_TURN_MINT_CAP,
  keyId: process.env.CLOUDFLARE_TURN_KEY_ID,
  token: process.env.CLOUDFLARE_TURN_API_TOKEN,
  playwright: process.env.PLAYWRIGHT_TEST,
  vercel: process.env.VERCEL_ENV,
  totp: process.env.TOTP_ENCRYPTION_KEY,
};

beforeAll(() => {
  process.env.TUTOR_DAILY_TURN_MINT_CAP = "50";
  process.env.CLOUDFLARE_TURN_KEY_ID = "test-key-id";
  process.env.CLOUDFLARE_TURN_API_TOKEN = "test-api-token";
  process.env.TOTP_ENCRYPTION_KEY = randomBytes(32).toString("base64url");
  delete process.env.PLAYWRIGHT_TEST;
  delete process.env.VERCEL_ENV;
});

afterAll(async () => {
  if (prev.cap === undefined) delete process.env.TUTOR_DAILY_TURN_MINT_CAP;
  else process.env.TUTOR_DAILY_TURN_MINT_CAP = prev.cap;
  if (prev.keyId === undefined) delete process.env.CLOUDFLARE_TURN_KEY_ID;
  else process.env.CLOUDFLARE_TURN_KEY_ID = prev.keyId;
  if (prev.token === undefined) delete process.env.CLOUDFLARE_TURN_API_TOKEN;
  else process.env.CLOUDFLARE_TURN_API_TOKEN = prev.token;
  if (prev.playwright === undefined) delete process.env.PLAYWRIGHT_TEST;
  else process.env.PLAYWRIGHT_TEST = prev.playwright;
  if (prev.vercel === undefined) delete process.env.VERCEL_ENV;
  else process.env.VERCEL_ENV = prev.vercel;
  if (prev.totp === undefined) delete process.env.TOTP_ENCRYPTION_KEY;
  else process.env.TOTP_ENCRYPTION_KEY = prev.totp;
  await db.$disconnect();
});

function cloudflareFetch() {
  return jest.fn(async () =>
    new Response(JSON.stringify({ iceServers: [{ urls: "turn:example.invalid:3478" }] }), {
      status: 200,
      headers: { "content-type": "application/json" },
    })
  );
}

async function cleanupTutor(adminId: string, sessionIds: string[], roles: string[] = ["tutor"]) {
  const keys = [`turn-mint:${adminId}`];
  for (const sessionId of sessionIds) {
    for (const role of roles) {
      keys.push(`turn-mint-session:${sessionId}:${role}`);
      keys.push(`turn-mint-calls:${sessionId}:${role}`);
    }
  }
  await db.authThrottle.deleteMany({ where: { scopeKey: { in: keys } } });
  const students = await db.student.findMany({
    where: { adminUserId: adminId },
    select: { id: true, learnerProfileId: true },
  });
  const studentIds = students.map((row) => row.id);
  const sessions = await db.whiteboardSession.findMany({
    where: { studentId: { in: studentIds } },
    select: { id: true },
  });
  const ownedSessionIds = sessions.map((row) => row.id);
  await db.sessionConsentSnapshot.deleteMany({
    where: { whiteboardSessionId: { in: ownedSessionIds } },
  });
  await db.whiteboardSession.deleteMany({ where: { id: { in: ownedSessionIds } } });
  await db.scheduledSession.deleteMany({ where: { adminUserId: adminId } });
  await db.consentRecord.deleteMany({ where: { adminUserId: adminId } });
  await db.student.deleteMany({ where: { id: { in: studentIds } } });
  const profileIds = students
    .map((row) => row.learnerProfileId)
    .filter((id): id is string => Boolean(id));
  if (profileIds.length > 0) {
    const profiles = await db.learnerProfile.findMany({
      where: { id: { in: profileIds } },
      select: { accountHolderId: true },
    });
    await db.learnerProfile.deleteMany({ where: { id: { in: profileIds } } });
    await db.accountHolder.deleteMany({
      where: { id: { in: profiles.map((row) => row.accountHolderId) } },
    });
  }
  await db.adminUser.delete({ where: { id: adminId } });
}

describe("TURN mint per session", () => {
  it("counts 60 renders of one session once and bounds Cloudflare calls at 30", async () => {
    const admin = await db.adminUser.create({
      data: {
        email: `${uniq("turn-once")}@example.com`,
        role: "TUTOR",
        approvalStatus: "APPROVED",
      },
    });
    const sessionId = uniq("sess-once");
    const fetchImpl = cloudflareFetch();
    for (let i = 0; i < 60; i++) {
      await getTurnIceServers(
        `wbsid=${sessionId} role=tutor`,
        admin.id,
        fetchImpl as unknown as typeof fetch,
        { sessionId, role: "tutor", phase: "PENDING" }
      );
    }
    const row = await db.authThrottle.findUnique({
      where: { scopeKey: `turn-mint:${admin.id}` },
    });
    expect(row?.requestCount).toBe(1);
    expect(fetchImpl).toHaveBeenCalledTimes(30);
    await cleanupTutor(admin.id, [sessionId]);
  });

  it("does not consume the (session, role) slot when a render is denied", async () => {
    const admin = await db.adminUser.create({
      data: {
        email: `${uniq("turn-deny-slot")}@example.com`,
        role: "TUTOR",
        approvalStatus: "APPROVED",
      },
    });
    const sessionId = uniq("sess-deny");
    await db.authThrottle.create({
      data: {
        scopeKey: `turn-mint-calls:${sessionId}:tutor`,
        kind: "turn-mint-calls",
        requestCount: 30,
        windowResetAt: new Date(Date.now() + 60 * 60 * 1000),
      },
    });
    const fetchImpl = cloudflareFetch();
    const denied = await getTurnIceServers(
      `wbsid=${sessionId} role=tutor`,
      admin.id,
      fetchImpl as unknown as typeof fetch,
      { sessionId, role: "tutor", phase: "PENDING" }
    );
    expect(denied).toBeNull();
    expect(fetchImpl).not.toHaveBeenCalled();
    const slot = await db.authThrottle.findUnique({
      where: { scopeKey: `turn-mint-session:${sessionId}:tutor` },
    });
    expect(slot).toBeNull();
    await cleanupTutor(admin.id, [sessionId]);
  });

  it("refuses a new session start when the tutor is over the daily TURN cap", async () => {
    const tutor = await db.adminUser.create({
      data: {
        email: `${uniq("turn-start")}@example.com`,
        role: "TUTOR",
        approvalStatus: "APPROVED",
        emailVerifiedAt: new Date(),
      },
    });
    scopeMock.mockResolvedValue({
      kind: "admin",
      adminId: tutor.id,
      email: tutor.email,
    });
    const ah = await db.accountHolder.create({
      data: {
        email: `${uniq("turn-ah")}@example.com`,
        emailVerifiedAt: new Date(),
      },
    });
    const profile = await db.learnerProfile.create({
      data: {
        accountHolderId: ah.id,
        displayName: "Turn child",
        isSelfLearner: false,
      },
    });
    const student = await db.student.create({
      data: { name: "Turn child", adminUserId: tutor.id, learnerProfileId: profile.id },
    });
    await db.consentRecord.create({
      data: {
        learnerProfileId: profile.id,
        adminUserId: tutor.id,
        version: 1,
        allowLiveSession: true,
        allowAudioRecording: true,
        allowWhiteboardRecording: true,
        allowNoteSending: true,
        setByAccountHolderId: ah.id,
        captureMethod: "electronic",
      },
    });
    await db.authThrottle.create({
      data: {
        scopeKey: `turn-mint:${tutor.id}`,
        kind: "turn-mint",
        requestCount: 50,
        windowResetAt: new Date(Date.now() + 60 * 60 * 1000),
      },
    });

    let created: unknown;
    try {
      created = await createWhiteboardSession(student.id);
    } catch (err) {
      created = err;
    }
    expect(created).toEqual({ ok: false, error: PILOT_LIMIT });

    const session = await db.whiteboardSession.create({
      data: {
        adminUserId: tutor.id,
        studentId: student.id,
        sessionPhase: "PENDING",
        sessionMode: "LIVE",
        eventsBlobUrl: `https://abc.private.blob.vercel-storage.com/whiteboard-sessions/${student.id}/events.json`,
      },
    });
    const started = await startWhiteboardSession(session.id);
    expect(started).toEqual({ ok: false, error: PILOT_LIMIT });

    process.env.PLAYWRIGHT_TEST = "1";
    delete process.env.VERCEL_ENV;
    try {
      let createdUnderHarness: unknown;
      try {
        createdUnderHarness = await createWhiteboardSession(student.id);
      } catch (err) {
        createdUnderHarness = err;
      }
      expect(createdUnderHarness).toEqual({ ok: false, error: PILOT_LIMIT });
    } finally {
      if (prev.playwright === undefined) delete process.env.PLAYWRIGHT_TEST;
      else process.env.PLAYWRIGHT_TEST = prev.playwright;
    }
    await cleanupTutor(tutor.id, [session.id]);
  });

  it("starts a PENDING session whose own mint filled the daily TURN cap", async () => {
    const tutor = await db.adminUser.create({
      data: {
        email: `${uniq("turn-start-own")}@example.com`,
        role: "TUTOR",
        approvalStatus: "APPROVED",
        emailVerifiedAt: new Date(),
      },
    });
    scopeMock.mockResolvedValue({
      kind: "admin",
      adminId: tutor.id,
      email: tutor.email,
    });
    const ah = await db.accountHolder.create({
      data: {
        email: `${uniq("turn-ah-own")}@example.com`,
        emailVerifiedAt: new Date(),
      },
    });
    const profile = await db.learnerProfile.create({
      data: {
        accountHolderId: ah.id,
        displayName: "Turn child own",
        isSelfLearner: false,
      },
    });
    const student = await db.student.create({
      data: { name: "Turn child own", adminUserId: tutor.id, learnerProfileId: profile.id },
    });
    await db.consentRecord.create({
      data: {
        learnerProfileId: profile.id,
        adminUserId: tutor.id,
        version: 1,
        allowLiveSession: true,
        allowAudioRecording: true,
        allowWhiteboardRecording: true,
        allowNoteSending: true,
        setByAccountHolderId: ah.id,
        captureMethod: "electronic",
      },
    });
    await db.authThrottle.create({
      data: {
        scopeKey: `turn-mint:${tutor.id}`,
        kind: "turn-mint",
        requestCount: 49,
        windowResetAt: new Date(Date.now() + 60 * 60 * 1000),
      },
    });

    let created: unknown;
    try {
      created = await createWhiteboardSession(student.id);
    } catch (err) {
      created = err;
    }
    expect(created).toBeInstanceOf(Error);
    expect(String(created)).toMatch(/NEXT_REDIRECT/);

    const session = await db.whiteboardSession.findFirst({
      where: { studentId: student.id, sessionPhase: "PENDING" },
    });
    expect(session).not.toBeNull();

    const fetchImpl = cloudflareFetch();
    const minted = await getTurnIceServers(
      `wbsid=${session!.id} role=tutor`,
      tutor.id,
      fetchImpl as unknown as typeof fetch,
      { sessionId: session!.id, role: "tutor", phase: "PENDING" }
    );
    expect(minted).not.toBeNull();
    const afterMint = await db.authThrottle.findUnique({
      where: { scopeKey: `turn-mint:${tutor.id}` },
    });
    expect(afterMint?.requestCount).toBe(50);

    const started = await startWhiteboardSession(session!.id);
    expect(started).toEqual(expect.objectContaining({ ok: true, phase: "active" }));
    await cleanupTutor(tutor.id, [session!.id]);
  });

  it("still mints TURN for a session created under the cap after the tutor later goes over", async () => {
    const admin = await db.adminUser.create({
      data: {
        email: `${uniq("turn-existing")}@example.com`,
        role: "TUTOR",
        approvalStatus: "APPROVED",
      },
    });
    const sessionId = uniq("sess-existing");
    await db.authThrottle.create({
      data: {
        scopeKey: `turn-mint:${admin.id}`,
        kind: "turn-mint",
        requestCount: 50,
        windowResetAt: new Date(Date.now() + 60 * 60 * 1000),
      },
    });
    const fetchImpl = cloudflareFetch();
    const pending = await getTurnIceServers(
      `wbsid=${sessionId} role=tutor`,
      admin.id,
      fetchImpl as unknown as typeof fetch,
      { sessionId, role: "tutor", phase: "PENDING" }
    );
    const active = await getTurnIceServers(
      `wbsid=${sessionId} role=tutor`,
      admin.id,
      fetchImpl as unknown as typeof fetch,
      { sessionId, role: "tutor", phase: "ACTIVE" }
    );
    expect(pending).not.toBeNull();
    expect(active).not.toBeNull();
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    await cleanupTutor(admin.id, [sessionId]);
  });

  it("still mints TURN for an ACTIVE session when the tutor is over the cap", async () => {
    const admin = await db.adminUser.create({
      data: {
        email: `${uniq("turn-active")}@example.com`,
        role: "TUTOR",
        approvalStatus: "APPROVED",
      },
    });
    const sessionId = uniq("live-1");
    await db.authThrottle.create({
      data: {
        scopeKey: `turn-mint:${admin.id}`,
        kind: "turn-mint",
        requestCount: 50,
        windowResetAt: new Date(Date.now() + 60 * 60 * 1000),
      },
    });
    const fetchImpl = cloudflareFetch();
    const servers = await getTurnIceServers(
      `wbsid=${sessionId} role=tutor`,
      admin.id,
      fetchImpl as unknown as typeof fetch,
      { sessionId, role: "tutor", phase: "ACTIVE" }
    );
    expect(servers).not.toBeNull();
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    await cleanupTutor(admin.id, [sessionId]);
  });

  it("fails open and still mints TURN when the throttle lookup throws", async () => {
    const admin = await db.adminUser.create({
      data: {
        email: `${uniq("turn-open")}@example.com`,
        role: "TUTOR",
        approvalStatus: "APPROVED",
      },
    });
    const sessionId = uniq("fail-open");
    const spy = jest.spyOn(db, "$queryRaw").mockRejectedValue(new Error("db down"));
    const warn = jest.spyOn(console, "warn").mockImplementation(() => undefined);
    const fetchImpl = cloudflareFetch();
    const servers = await getTurnIceServers(
      `wbsid=${sessionId} role=tutor`,
      admin.id,
      fetchImpl as unknown as typeof fetch,
      { sessionId, role: "tutor", phase: "PENDING" }
    );
    spy.mockRestore();
    expect(servers).not.toBeNull();
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(
      warn.mock.calls.some((args) =>
        String(args[0]).includes("result=throttle_unavailable")
      )
    ).toBe(true);
    warn.mockRestore();
    await cleanupTutor(admin.id, [sessionId]);
  });

  it("Playwright harness mints do not increment the daily TURN counter", async () => {
    const admin = await db.adminUser.create({
      data: {
        email: `${uniq("turn-pw-mint")}@example.com`,
        role: "TUTOR",
        approvalStatus: "APPROVED",
      },
    });
    process.env.PLAYWRIGHT_TEST = "1";
    delete process.env.VERCEL_ENV;
    try {
      await checkTurnMintRateLimit(admin.id);
      await checkTurnMintRateLimit(admin.id);
      const row = await db.authThrottle.findUnique({
        where: { scopeKey: `turn-mint:${admin.id}` },
      });
      // Spec: the shared Playwright tutor opens far more than 50 sessions in a
      // day. Harness mints must not fill the production 50/day cap.
      expect(row?.requestCount ?? 0).toBe(0);
    } finally {
      if (prev.playwright === undefined) delete process.env.PLAYWRIGHT_TEST;
      else process.env.PLAYWRIGHT_TEST = prev.playwright;
      await cleanupTutor(admin.id, []);
    }
  });
});
