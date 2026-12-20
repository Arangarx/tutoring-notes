/**
 * @jest-environment node
 *
 * Operator notification of a new tutor signup uses its own hourly counter
 * (default 100), not the per-recipient user-mail cap. A throttle lookup
 * failure must still send (fail-open). A denial does not.
 */

const platformSend = jest.fn(async (..._args: unknown[]) => ({ sent: true }));
jest.mock("@/lib/email", () => ({
  __esModule: true,
  sendPlatformMail: (...args: unknown[]) => platformSend(...args),
}));
jest.mock("@/lib/operator", () => ({
  __esModule: true,
  getOperatorEmailSet: () => new Set(["ops@example.com"]),
}));

import { notifyOperatorsOfNewSignup } from "@/lib/notify-operator-new-signup";
import { db } from "@/lib/db";
import { uniq } from "../helpers/unique-test-token";

const prevOperator = process.env.OUTBOUND_MAIL_OPERATOR_HOURLY_CAP;

beforeAll(() => {
  process.env.OUTBOUND_MAIL_OPERATOR_HOURLY_CAP = "5";
});

beforeEach(() => {
  platformSend.mockClear();
});

afterAll(async () => {
  if (prevOperator === undefined) delete process.env.OUTBOUND_MAIL_OPERATOR_HOURLY_CAP;
  else process.env.OUTBOUND_MAIL_OPERATOR_HOURLY_CAP = prevOperator;
  await db.$disconnect();
});

describe("operator new-signup mail cap", () => {
  it("sends at most the operator hourly cap", async () => {
    await db.authThrottle.deleteMany({ where: { scopeKey: "outbound-mail-operator" } });
    const email = `${uniq("ops-notify")}@example.com`;
    for (let i = 0; i < 6; i++) {
      await notifyOperatorsOfNewSignup({ email, displayName: "New Tutor", method: "credentials" });
    }
    expect(platformSend).toHaveBeenCalledTimes(5);
    await db.authThrottle.deleteMany({
      where: { scopeKey: "outbound-mail-operator" },
    });
  });
});
