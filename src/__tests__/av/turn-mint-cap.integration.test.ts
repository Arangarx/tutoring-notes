/**
 * @jest-environment node
 *
 * TURN credential mints for a session are bounded at 30 Cloudflare calls
 * per (session, role) per day. The daily tutor cap is enforced at session
 * create, not at render.
 *
 * RED call shape is (label, fetch). The implementation pass changes the
 * call to (label, adminUserId, fetch) once the signature takes the tutor id.
 */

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
  process.env.TUTOR_DAILY_TURN_MINT_CAP = "2";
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

describe("TURN mint daily cap", () => {
  it("calls Cloudflare only up to the cap and then returns null", async () => {
    const admin = await db.adminUser.create({
      data: {
        email: `${uniq("turn-cap")}@example.com`,
        role: "TUTOR",
        approvalStatus: "APPROVED",
      },
    });
    const fetchImpl = jest.fn(async () =>
      new Response(JSON.stringify({ iceServers: [{ urls: "turn:example.invalid:3478" }] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })
    );
    const sessionId = uniq("turn-cap-sess");
    const results = [];
    for (let i = 0; i < 32; i++) {
      results.push(
        await getTurnIceServers(
          `avx=${admin.id}`,
          admin.id,
          fetchImpl as unknown as typeof fetch,
          { sessionId, role: "tutor", phase: "PENDING" }
        )
      );
    }

    expect(fetchImpl).toHaveBeenCalledTimes(30);
    expect(results[0]).not.toBeNull();
    expect(results[30]).toBeNull();
    expect(results[31]).toBeNull();
    const daily = await db.authThrottle.findUnique({
      where: { scopeKey: `turn-mint:${admin.id}` },
    });
    expect(daily?.requestCount ?? 0).toBe(0);

    await db.authThrottle.deleteMany({
      where: {
        scopeKey: {
          in: [
            `turn-mint:${admin.id}`,
            `turn-mint-calls:${sessionId}:tutor`,
            `turn-mint-session:${sessionId}:tutor`,
          ],
        },
      },
    });
    await db.adminUser.delete({ where: { id: admin.id } });
  });
});
