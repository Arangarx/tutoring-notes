/**
 * @jest-environment node
 *
 * Signup, verify, forgot-password, and operator-notify share one hourly
 * ceiling. Different recipients still stop at that ceiling. No IP key.
 */

import { db } from "@/lib/db";
import { checkOutboundMailRateLimit } from "@/lib/auth-rate-limit";
import { uniq } from "../helpers/unique-test-token";

const prev = process.env.OUTBOUND_MAIL_GLOBAL_HOURLY_CAP;

beforeAll(() => {
  process.env.OUTBOUND_MAIL_GLOBAL_HOURLY_CAP = "2";
});

afterAll(async () => {
  if (prev === undefined) delete process.env.OUTBOUND_MAIL_GLOBAL_HOURLY_CAP;
  else process.env.OUTBOUND_MAIL_GLOBAL_HOURLY_CAP = prev;
  await db.authThrottle.deleteMany({
    where: {
      OR: [{ scopeKey: "outbound-mail-global" }, { scopeKey: { startsWith: "outbound-mail:" } }],
    },
  });
  await db.$disconnect();
});

describe("outbound mail global hourly cap", () => {
  it("stops a third send to a new address across signup, verify, and operator notify", async () => {
    await db.authThrottle.deleteMany({ where: { scopeKey: "outbound-mail-global" } });
    const a = `${uniq("global-a")}@example.com`;
    const b = `${uniq("global-b")}@example.com`;
    const c = `${uniq("global-c")}@example.com`;
    const d = `${uniq("global-d")}@example.com`;

    const first = await checkOutboundMailRateLimit("ah-signup", a);
    const second = await checkOutboundMailRateLimit("tutor-resend", b);
    const third = await checkOutboundMailRateLimit("operator-signup", c);
    const fourth = await checkOutboundMailRateLimit("ah-forgot", d);

    expect(first.allowed).toBe(true);
    expect(second.allowed).toBe(true);
    expect(third.allowed).toBe(false);
    expect(fourth.allowed).toBe(false);

    const ipRows = await db.authThrottle.count({
      where: { scopeKey: { startsWith: "outbound-mail-ip:" } },
    });
    expect(ipRows).toBe(0);
    const globalRow = await db.authThrottle.findUnique({
      where: { scopeKey: "outbound-mail-global" },
    });
    expect(globalRow?.requestCount).toBeGreaterThanOrEqual(3);
  });
});
