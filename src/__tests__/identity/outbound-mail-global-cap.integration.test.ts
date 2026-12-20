/**
 * @jest-environment node
 *
 * Signup, verify, and forgot-password share one hourly user-mail ceiling.
 * Operator alerts use a separate counter. Different recipients still stop
 * at the user-mail ceiling. No IP key.
 */

import { db } from "@/lib/db";
import { checkOperatorMailRateLimit, checkOutboundMailRateLimit } from "@/lib/auth-rate-limit";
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
  it("stops a third user-mail send to a new address and still allows an operator alert", async () => {
    await db.authThrottle.deleteMany({
      where: { scopeKey: { in: ["outbound-mail-global", "outbound-mail-operator"] } },
    });
    const a = `${uniq("global-a")}@example.com`;
    const b = `${uniq("global-b")}@example.com`;
    const d = `${uniq("global-d")}@example.com`;

    const first = await checkOutboundMailRateLimit("ah-signup", a);
    const second = await checkOutboundMailRateLimit("tutor-resend", b);
    const third = await checkOutboundMailRateLimit("ah-forgot", d);
    const operator = await checkOperatorMailRateLimit();

    expect(first.allowed).toBe(true);
    expect(second.allowed).toBe(true);
    expect(third.allowed).toBe(false);
    expect(operator.allowed).toBe(true);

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
