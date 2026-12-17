/**
 * @jest-environment node
 *
 * TURN credential mints are capped per tutor per day. Further page loads
 * return null (STUN only) and do not call Cloudflare. The cap applies only
 * when a mint would actually be requested.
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
    const cap = 2;
    const results = [];
    for (let i = 0; i < cap + 2; i++) {
      results.push(
        await getTurnIceServers(`avx=${admin.id}`, admin.id, fetchImpl as unknown as typeof fetch)
      );
    }

    expect(fetchImpl).toHaveBeenCalledTimes(cap);
    expect(results[0]).not.toBeNull();
    expect(results[cap]).toBeNull();
    expect(results[cap + 1]).toBeNull();

    await db.authThrottle.deleteMany({ where: { scopeKey: `turn-mint:${admin.id}` } });
    await db.adminUser.delete({ where: { id: admin.id } });
  });
});
