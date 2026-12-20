/**
 * @jest-environment node
 *
 * TURN mints count at most once per (session, role) per day. A 51st
 * distinct PENDING session over the cap gets STUN-only. An ACTIVE session
 * over the cap still gets TURN. A database error fails open.
 */

jest.mock("next/headers", () => ({
  cookies: jest.fn(),
}));

import { db } from "@/lib/db";
import { getTurnIceServers } from "@/lib/av/turn-ice-servers";
import { uniq } from "../helpers/unique-test-token";

const prev = {
  cap: process.env.TUTOR_DAILY_TURN_MINT_CAP,
  keyId: process.env.CLOUDFLARE_TURN_KEY_ID,
  token: process.env.CLOUDFLARE_TURN_API_TOKEN,
  playwright: process.env.PLAYWRIGHT_TEST,
  vercel: process.env.VERCEL_ENV,
};

beforeAll(() => {
  process.env.TUTOR_DAILY_TURN_MINT_CAP = "50";
  process.env.CLOUDFLARE_TURN_KEY_ID = "test-key-id";
  process.env.CLOUDFLARE_TURN_API_TOKEN = "test-api-token";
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

describe("TURN mint per session", () => {
  it("counts 60 renders of one session once", async () => {
    const admin = await db.adminUser.create({
      data: {
        email: `${uniq("turn-once")}@example.com`,
        role: "TUTOR",
        approvalStatus: "APPROVED",
      },
    });
    const fetchImpl = cloudflareFetch();
    for (let i = 0; i < 60; i++) {
      await getTurnIceServers(
        `wbsid=sess-once role=tutor`,
        admin.id,
        fetchImpl as unknown as typeof fetch,
        { sessionId: "sess-once", role: "tutor", phase: "PENDING" }
      );
    }
    const row = await db.authThrottle.findUnique({
      where: { scopeKey: `turn-mint:${admin.id}` },
    });
    expect(row?.requestCount).toBe(1);
    expect(fetchImpl).toHaveBeenCalledTimes(60);
    await db.authThrottle.deleteMany({
      where: { scopeKey: { startsWith: `turn-mint` } },
    });
    await db.adminUser.delete({ where: { id: admin.id } });
  });

  it("returns STUN-only for a 51st distinct PENDING session over the cap", async () => {
    const admin = await db.adminUser.create({
      data: {
        email: `${uniq("turn-51")}@example.com`,
        role: "TUTOR",
        approvalStatus: "APPROVED",
      },
    });
    const fetchImpl = cloudflareFetch();
    let last: unknown = "unset";
    for (let i = 0; i < 51; i++) {
      last = await getTurnIceServers(
        `wbsid=sess-${i} role=tutor`,
        admin.id,
        fetchImpl as unknown as typeof fetch,
        { sessionId: `sess-${i}`, role: "tutor", phase: "PENDING" }
      );
    }
    expect(fetchImpl).toHaveBeenCalledTimes(50);
    expect(last).toBeNull();
    await db.authThrottle.deleteMany({
      where: { scopeKey: { startsWith: `turn-mint` } },
    });
    await db.adminUser.delete({ where: { id: admin.id } });
  });

  it("still mints TURN for an ACTIVE session when the tutor is over the cap", async () => {
    const admin = await db.adminUser.create({
      data: {
        email: `${uniq("turn-active")}@example.com`,
        role: "TUTOR",
        approvalStatus: "APPROVED",
      },
    });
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
      `wbsid=live-1 role=tutor`,
      admin.id,
      fetchImpl as unknown as typeof fetch,
      { sessionId: "live-1", role: "tutor", phase: "ACTIVE" }
    );
    expect(servers).not.toBeNull();
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    await db.authThrottle.deleteMany({
      where: { scopeKey: { startsWith: `turn-mint` } },
    });
    await db.adminUser.delete({ where: { id: admin.id } });
  });

  it("fails open and still mints TURN when the throttle lookup throws", async () => {
    const admin = await db.adminUser.create({
      data: {
        email: `${uniq("turn-open")}@example.com`,
        role: "TUTOR",
        approvalStatus: "APPROVED",
      },
    });
    const spy = jest.spyOn(db, "$queryRaw").mockRejectedValue(new Error("db down"));
    const warn = jest.spyOn(console, "warn").mockImplementation(() => undefined);
    const fetchImpl = cloudflareFetch();
    const servers = await getTurnIceServers(
      `wbsid=fail-open role=tutor`,
      admin.id,
      fetchImpl as unknown as typeof fetch,
      { sessionId: "fail-open", role: "tutor", phase: "PENDING" }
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
    await db.adminUser.delete({ where: { id: admin.id } });
  });
});
