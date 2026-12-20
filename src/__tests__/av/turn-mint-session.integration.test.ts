/**
 * @jest-environment node
 *
 * TURN: the daily cap counts one unit per session created, not per
 * render. Mode is chosen at Start, so in-person sessions count too.
 * An already-created session still starts at the cap. Render always
 * mints for an allowed session, subject only to the 30 per (session, role)
 * bound. Cleanup deletes only rows this file created.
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
  put: jest.fn(async (blobPath: string) => {
    const token = process.env.BLOB_READ_WRITE_TOKEN ?? "";
    const match = /^vercel_blob_rw_([a-z0-9]+)_/i.exec(token);
    const host = match
      ? `${match[1]}.private.blob.vercel-storage.com`
      : "abc.private.blob.vercel-storage.com";
    return {
      url: `https://${host}/${blobPath}-turn`,
      pathname: blobPath,
      contentType: "application/json",
      contentDisposition: "",
      downloadUrl: blobPath,
    };
  }),
  del: jest.fn(async () => undefined),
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
import { del, put } from "@vercel/blob";
import { db } from "@/lib/db";
import { getTurnIceServers } from "@/lib/av/turn-ice-servers";
import {
  createWhiteboardSession,
  startWhiteboardSession,
} from "@/app/admin/students/[id]/whiteboard/actions";
import { createWhiteboardSessionCore } from "@/lib/whiteboard/create-session-core";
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
  it("bounds Cloudflare calls at 30 per session role and does not count renders toward the daily cap", async () => {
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
        { sessionId, role: "tutor", phase: "PENDING" },
        fetchImpl as unknown as typeof fetch
      );
    }
    const row = await db.authThrottle.findUnique({
      where: { scopeKey: `turn-mint:${admin.id}` },
    });
    expect(row?.requestCount ?? 0).toBe(0);
    expect(fetchImpl).toHaveBeenCalledTimes(30);
    await cleanupTutor(admin.id, [sessionId]);
  });

  it("returns null on the 31st render of one session role without calling Cloudflare", async () => {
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
      { sessionId, role: "tutor", phase: "PENDING" },
      fetchImpl as unknown as typeof fetch
    );
    expect(denied).toBeNull();
    expect(fetchImpl).not.toHaveBeenCalled();
    await cleanupTutor(admin.id, [sessionId]);
  });

  it("refuses a new session create when the tutor is over the daily TURN cap", async () => {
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
    expect(started).toEqual(expect.objectContaining({ ok: true, phase: "active" }));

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

  it("starts a PENDING online session that was created under the daily TURN cap", async () => {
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
    const afterCreate = await db.authThrottle.findUnique({
      where: { scopeKey: `turn-mint:${tutor.id}` },
    });
    expect(afterCreate?.requestCount).toBe(50);

    const minted = await getTurnIceServers(
      `wbsid=${session!.id} role=tutor`,
      { sessionId: session!.id, role: "tutor", phase: "PENDING" },
      fetchImpl as unknown as typeof fetch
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
      { sessionId, role: "tutor", phase: "PENDING" },
      fetchImpl as unknown as typeof fetch
    );
    const active = await getTurnIceServers(
      `wbsid=${sessionId} role=tutor`,
      { sessionId, role: "tutor", phase: "ACTIVE" },
      fetchImpl as unknown as typeof fetch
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
      { sessionId, role: "tutor", phase: "ACTIVE" },
      fetchImpl as unknown as typeof fetch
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
      { sessionId, role: "tutor", phase: "PENDING" },
      fetchImpl as unknown as typeof fetch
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

  it("refuses the 51st PENDING online session create", async () => {
    const tutor = await db.adminUser.create({
      data: {
        email: `${uniq("turn-precreate")}@example.com`,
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

    const studentIds: string[] = [];
    for (let i = 0; i < 51; i++) {
      const ah = await db.accountHolder.create({
        data: {
          email: `${uniq(`turn-ah-pre-${i}`)}@example.com`,
          emailVerifiedAt: new Date(),
        },
      });
      const profile = await db.learnerProfile.create({
        data: {
          accountHolderId: ah.id,
          displayName: `Turn child pre ${i}`,
          isSelfLearner: false,
        },
      });
      const student = await db.student.create({
        data: {
          name: `Turn child pre ${i}`,
          adminUserId: tutor.id,
          learnerProfileId: profile.id,
        },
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
      studentIds.push(student.id);
    }

    for (let i = 0; i < 50; i++) {
      let created: unknown;
      try {
        created = await createWhiteboardSession(studentIds[i]!);
      } catch (err) {
        created = err;
      }
      expect(String(created)).toMatch(/NEXT_REDIRECT/);
    }

    const afterFifty = await db.authThrottle.findUnique({
      where: { scopeKey: `turn-mint:${tutor.id}` },
    });
    expect(afterFifty?.requestCount).toBe(50);
    expect(
      await db.whiteboardSession.count({
        where: { adminUserId: tutor.id, sessionPhase: "PENDING" },
      })
    ).toBe(50);

    let refused: unknown;
    try {
      refused = await createWhiteboardSession(studentIds[50]!);
    } catch (err) {
      refused = err;
    }
    expect(refused).toEqual({ ok: false, error: PILOT_LIMIT });
    expect(
      await db.whiteboardSession.count({
        where: { studentId: studentIds[50]!, sessionPhase: "PENDING" },
      })
    ).toBe(0);
    await cleanupTutor(tutor.id, []);
  });

  it("in-person Start at cap succeeds for a session that already exists (no extra count)", async () => {
    const tutor = await db.adminUser.create({
      data: {
        email: `${uniq("turn-inperson")}@example.com`,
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
        email: `${uniq("turn-ah-ip")}@example.com`,
        emailVerifiedAt: new Date(),
      },
    });
    const profile = await db.learnerProfile.create({
      data: {
        accountHolderId: ah.id,
        displayName: "Turn child ip",
        isSelfLearner: false,
      },
    });
    const student = await db.student.create({
      data: { name: "Turn child ip", adminUserId: tutor.id, learnerProfileId: profile.id },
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
    const session = await db.whiteboardSession.create({
      data: {
        adminUserId: tutor.id,
        studentId: student.id,
        sessionPhase: "PENDING",
        sessionMode: "LIVE",
        eventsBlobUrl: `https://abc.private.blob.vercel-storage.com/whiteboard-sessions/${student.id}/events.json`,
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
    const started = await startWhiteboardSession(session.id, "IN_PERSON");
    expect(started).toEqual(expect.objectContaining({ ok: true, phase: "active" }));
    const row = await db.authThrottle.findUnique({
      where: { scopeKey: `turn-mint:${tutor.id}` },
    });
    expect(row?.requestCount).toBe(50);
    await cleanupTutor(tutor.id, [session.id]);
  });

  async function seedConsentedStudent(tutorId: string, label: string) {
    const ah = await db.accountHolder.create({
      data: {
        email: `${uniq(`turn-ah-${label}`)}@example.com`,
        emailVerifiedAt: new Date(),
      },
    });
    const profile = await db.learnerProfile.create({
      data: {
        accountHolderId: ah.id,
        displayName: `Turn ${label}`,
        isSelfLearner: false,
      },
    });
    const student = await db.student.create({
      data: { name: `Turn ${label}`, adminUserId: tutorId, learnerProfileId: profile.id },
    });
    await db.consentRecord.create({
      data: {
        learnerProfileId: profile.id,
        adminUserId: tutorId,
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

  async function turnCount(tutorId: string): Promise<number> {
    const row = await db.authThrottle.findUnique({
      where: { scopeKey: `turn-mint:${tutorId}` },
    });
    return row?.requestCount ?? 0;
  }

  it("does not keep a TURN unit when Blob put fails", async () => {
    const tutor = await db.adminUser.create({
      data: {
        email: `${uniq("turn-blob-fail")}@example.com`,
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
    const student = await seedConsentedStudent(tutor.id, "blob");
    (put as jest.Mock).mockRejectedValueOnce(new Error("blob down"));
    await expect(
      createWhiteboardSessionCore({
        adminUserId: tutor.id,
        studentId: student.id,
        rid: "rid-blob-fail",
      })
    ).rejects.toThrow(/storage/i);
    expect(await turnCount(tutor.id)).toBe(0);
    expect(await db.whiteboardSession.count({ where: { studentId: student.id } })).toBe(0);
    await cleanupTutor(tutor.id, []);
  });

  it("does not keep a TURN unit when the create transaction fails", async () => {
    const tutor = await db.adminUser.create({
      data: {
        email: `${uniq("turn-tx-fail")}@example.com`,
        role: "TUTOR",
        approvalStatus: "APPROVED",
        emailVerifiedAt: new Date(),
      },
    });
    const student = await seedConsentedStudent(tutor.id, "tx-fail");
    const spy = jest.spyOn(db, "$transaction").mockRejectedValueOnce(new Error("tx down"));
    await expect(
      createWhiteboardSessionCore({
        adminUserId: tutor.id,
        studentId: student.id,
        rid: "rid-tx-fail",
      })
    ).rejects.toThrow(/Could not create the whiteboard session/i);
    spy.mockRestore();
    expect(await turnCount(tutor.id)).toBe(0);
    expect(await db.whiteboardSession.count({ where: { studentId: student.id } })).toBe(0);
    await cleanupTutor(tutor.id, []);
  });

  it("does not keep a TURN unit when minting the live key throws after consume", async () => {
    const tutor = await db.adminUser.create({
      data: {
        email: `${uniq("turn-livekey-fail")}@example.com`,
        role: "TUTOR",
        approvalStatus: "APPROVED",
        emailVerifiedAt: new Date(),
      },
    });
    const student = await seedConsentedStudent(tutor.id, "livekey");
    const prevTotp = process.env.TOTP_ENCRYPTION_KEY;
    try {
      process.env.TOTP_ENCRYPTION_KEY = "short";
      (del as jest.Mock).mockClear();
      await expect(
        createWhiteboardSessionCore({
          adminUserId: tutor.id,
          studentId: student.id,
          rid: "rid-livekey-fail",
        })
      ).rejects.toThrow(/TOTP_ENCRYPTION_KEY must decode to exactly 32 bytes/);
      expect(del).toHaveBeenCalled();
      const deletedUrl = String((del as jest.Mock).mock.calls[0]?.[0] ?? "");
      expect(deletedUrl).toMatch(/events\.json/);
    } finally {
      if (prevTotp === undefined) delete process.env.TOTP_ENCRYPTION_KEY;
      else process.env.TOTP_ENCRYPTION_KEY = prevTotp;
    }
    const throttle = await db.authThrottle.findUnique({
      where: { scopeKey: `turn-mint:${tutor.id}` },
    });
    expect(throttle).not.toBeNull();
    expect(throttle!.requestCount).toBe(0);
    expect(await db.whiteboardSession.count({ where: { studentId: student.id } })).toBe(0);
    await cleanupTutor(tutor.id, []);
  });

  it("still returns the reused session when a refund fails on unique collision", async () => {
    const tutor = await db.adminUser.create({
      data: {
        email: `${uniq("turn-refund-mask")}@example.com`,
        role: "TUTOR",
        approvalStatus: "APPROVED",
        emailVerifiedAt: new Date(),
      },
    });
    const student = await seedConsentedStudent(tutor.id, "refund-mask");
    const sched = await db.scheduledSession.create({
      data: {
        adminUserId: tutor.id,
        studentId: student.id,
        date: new Date("2026-10-06T00:00:00.000Z"),
        startTime: "18:00",
        endTime: "19:00",
        startAt: new Date("2026-10-06T18:00:00.000Z"),
        endAt: new Date("2026-10-06T19:00:00.000Z"),
        plannedDurationMinutes: 60,
        subject: "Math",
      },
    });
    const winner = await createWhiteboardSessionCore({
      adminUserId: tutor.id,
      studentId: student.id,
      rid: "rid-refund-mask-winner",
      scheduledSessionId: sched.id,
    });
    expect(winner).toEqual(expect.objectContaining({ ok: true, created: true }));

    const refundSpy = jest.spyOn(db, "$executeRaw").mockImplementation((() => {
      throw new Error("refund db down");
    }) as typeof db.$executeRaw);
    const findSpy = jest.spyOn(db.whiteboardSession, "findUnique").mockImplementationOnce(
      (async () => null) as unknown as typeof db.whiteboardSession.findUnique
    );

    const info = jest.spyOn(console, "info").mockImplementation(() => undefined);
    const errorLog = jest.spyOn(console, "error").mockImplementation(() => undefined);
    const reused = await createWhiteboardSessionCore({
      adminUserId: tutor.id,
      studentId: student.id,
      rid: "rid-refund-mask-loser",
      scheduledSessionId: sched.id,
    });
    expect(reused).toEqual(expect.objectContaining({ ok: true, created: false }));
    if (winner.ok && reused.ok) expect(reused.id).toBe(winner.id);
    expect(
      info.mock.calls.some((args) => String(args[0]).includes("reason=unique_collision"))
    ).toBe(true);
    expect(
      errorLog.mock.calls.some((args) =>
        String(args[0]).includes("[avx]") && String(args[0]).includes("action=turn_slot_refund_failed")
      )
    ).toBe(true);
    info.mockRestore();
    errorLog.mockRestore();
    findSpy.mockRestore();
    refundSpy.mockRestore();
    await cleanupTutor(tutor.id, []);
  });

  it("refunds the TURN unit when findForSchedule throws after a unique collision", async () => {
    const tutor = await db.adminUser.create({
      data: {
        email: `${uniq("turn-find-throw")}@example.com`,
        role: "TUTOR",
        approvalStatus: "APPROVED",
        emailVerifiedAt: new Date(),
      },
    });
    const student = await seedConsentedStudent(tutor.id, "find-throw");
    const sched = await db.scheduledSession.create({
      data: {
        adminUserId: tutor.id,
        studentId: student.id,
        date: new Date("2026-10-06T00:00:00.000Z"),
        startTime: "18:00",
        endTime: "19:00",
        startAt: new Date("2026-10-06T18:00:00.000Z"),
        endAt: new Date("2026-10-06T19:00:00.000Z"),
        plannedDurationMinutes: 60,
        subject: "Math",
      },
    });
    await db.whiteboardSession.create({
      data: {
        adminUserId: tutor.id,
        studentId: student.id,
        sessionPhase: "PENDING",
        sessionMode: "LIVE",
        scheduledSessionId: sched.id,
        eventsBlobUrl: `https://abc.private.blob.vercel-storage.com/whiteboard-sessions/${student.id}/events.json`,
      },
    });
    expect(await turnCount(tutor.id)).toBe(0);

    const { Prisma } = await import("@prisma/client");
    const collision = new Prisma.PrismaClientKnownRequestError("unique", {
      code: "P2002",
      clientVersion: "test",
      meta: { target: ["scheduledSessionId"] },
    });
    const txSpy = jest.spyOn(db, "$transaction").mockRejectedValueOnce(collision);
    let findCalls = 0;
    const findSpy = jest.spyOn(db.whiteboardSession, "findUnique").mockImplementation((async () => {
      findCalls += 1;
      if (findCalls === 1) return null;
      throw new Error("findForSchedule down");
    }) as unknown as typeof db.whiteboardSession.findUnique);

    await expect(
      createWhiteboardSessionCore({
        adminUserId: tutor.id,
        studentId: student.id,
        rid: "rid-find-throw-loser",
        scheduledSessionId: sched.id,
      })
    ).rejects.toThrow();
    txSpy.mockRestore();
    findSpy.mockRestore();
    expect(await turnCount(tutor.id)).toBe(0);
    await cleanupTutor(tutor.id, []);
  });

  it("does not keep a TURN unit for the scheduled unique-collision loser", async () => {
    const tutor = await db.adminUser.create({
      data: {
        email: `${uniq("turn-collide")}@example.com`,
        role: "TUTOR",
        approvalStatus: "APPROVED",
        emailVerifiedAt: new Date(),
      },
    });
    const student = await seedConsentedStudent(tutor.id, "collide");
    const sched = await db.scheduledSession.create({
      data: {
        adminUserId: tutor.id,
        studentId: student.id,
        date: new Date("2026-10-06T00:00:00.000Z"),
        startTime: "18:00",
        endTime: "19:00",
        startAt: new Date("2026-10-06T18:00:00.000Z"),
        endAt: new Date("2026-10-06T19:00:00.000Z"),
        plannedDurationMinutes: 60,
        subject: "Math",
      },
    });
    const winner = await createWhiteboardSessionCore({
      adminUserId: tutor.id,
      studentId: student.id,
      rid: "rid-collide-winner",
      scheduledSessionId: sched.id,
    });
    expect(winner).toEqual(expect.objectContaining({ ok: true, created: true }));
    expect(await turnCount(tutor.id)).toBe(1);

    const findSpy = jest.spyOn(db.whiteboardSession, "findUnique").mockImplementationOnce(
      (async () => null) as unknown as typeof db.whiteboardSession.findUnique
    );
    const info = jest.spyOn(console, "info").mockImplementation(() => undefined);
    const loser = await createWhiteboardSessionCore({
      adminUserId: tutor.id,
      studentId: student.id,
      rid: "rid-collide-loser",
      scheduledSessionId: sched.id,
    });
    expect(loser).toEqual(expect.objectContaining({ ok: true, created: false }));
    if (winner.ok && loser.ok) expect(loser.id).toBe(winner.id);
    expect(
      info.mock.calls.some((args) => String(args[0]).includes("reason=unique_collision"))
    ).toBe(true);
    expect(await db.whiteboardSession.count({ where: { scheduledSessionId: sched.id } })).toBe(1);
    expect(await turnCount(tutor.id)).toBe(1);
    info.mockRestore();
    findSpy.mockRestore();
    await cleanupTutor(tutor.id, []);
  });

  it("does not count again when a scheduled open reuses an existing session", async () => {
    const tutor = await db.adminUser.create({
      data: {
        email: `${uniq("turn-reuse")}@example.com`,
        role: "TUTOR",
        approvalStatus: "APPROVED",
        emailVerifiedAt: new Date(),
      },
    });
    const student = await seedConsentedStudent(tutor.id, "reuse");
    const sched = await db.scheduledSession.create({
      data: {
        adminUserId: tutor.id,
        studentId: student.id,
        date: new Date("2026-10-06T00:00:00.000Z"),
        startTime: "18:00",
        endTime: "19:00",
        startAt: new Date("2026-10-06T18:00:00.000Z"),
        endAt: new Date("2026-10-06T19:00:00.000Z"),
        plannedDurationMinutes: 60,
        subject: "Math",
      },
    });
    const first = await createWhiteboardSessionCore({
      adminUserId: tutor.id,
      studentId: student.id,
      rid: "rid-reuse-1",
      scheduledSessionId: sched.id,
    });
    expect(first).toEqual(expect.objectContaining({ ok: true, created: true }));
    expect(await turnCount(tutor.id)).toBe(1);
    const second = await createWhiteboardSessionCore({
      adminUserId: tutor.id,
      studentId: student.id,
      rid: "rid-reuse-2",
      scheduledSessionId: sched.id,
    });
    expect(second).toEqual(expect.objectContaining({ ok: true, created: false }));
    expect(await turnCount(tutor.id)).toBe(1);
    await cleanupTutor(tutor.id, []);
  });

  it("Playwright harness counting still happens when PLAYWRIGHT_TEST=1 and VERCEL_ENV=production", async () => {
    const admin = await db.adminUser.create({
      data: {
        email: `${uniq("turn-pw-prod")}@example.com`,
        role: "TUTOR",
        approvalStatus: "APPROVED",
      },
    });
    process.env.PLAYWRIGHT_TEST = "1";
    process.env.VERCEL_ENV = "production";
    try {
      await checkTurnMintRateLimit(admin.id);
      const row = await db.authThrottle.findUnique({
        where: { scopeKey: `turn-mint:${admin.id}` },
      });
      expect(row?.requestCount).toBe(1);
    } finally {
      if (prev.playwright === undefined) delete process.env.PLAYWRIGHT_TEST;
      else process.env.PLAYWRIGHT_TEST = prev.playwright;
      if (prev.vercel === undefined) delete process.env.VERCEL_ENV;
      else process.env.VERCEL_ENV = prev.vercel;
      await cleanupTutor(admin.id, []);
    }
  });

  it("Playwright harness counting still happens when PLAYWRIGHT_TEST=1 and NODE_ENV=production", async () => {
    const admin = await db.adminUser.create({
      data: {
        email: `${uniq("turn-pw-node")}@example.com`,
        role: "TUTOR",
        approvalStatus: "APPROVED",
      },
    });
    const env = process.env as NodeJS.ProcessEnv & { NODE_ENV?: string };
    const prevNode = env.NODE_ENV;
    process.env.PLAYWRIGHT_TEST = "1";
    env.NODE_ENV = "production";
    delete process.env.VERCEL_ENV;
    try {
      await checkTurnMintRateLimit(admin.id);
      const row = await db.authThrottle.findUnique({
        where: { scopeKey: `turn-mint:${admin.id}` },
      });
      expect(row?.requestCount).toBe(1);
    } finally {
      env.NODE_ENV = prevNode;
      if (prev.playwright === undefined) delete process.env.PLAYWRIGHT_TEST;
      else process.env.PLAYWRIGHT_TEST = prev.playwright;
      await cleanupTutor(admin.id, []);
    }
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
