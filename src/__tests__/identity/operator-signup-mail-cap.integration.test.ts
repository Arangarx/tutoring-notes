/**
 * @jest-environment node
 *
 * Operator notification of a new tutor signup is capped per new-tutor email.
 * A throttle lookup failure must still send (fail-open). A denial does not.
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

beforeEach(() => {
  platformSend.mockClear();
});

afterAll(async () => {
  await db.$disconnect();
});

describe("operator new-signup mail cap", () => {
  it("sends at most the hourly cap for one new tutor email", async () => {
    const email = `${uniq("ops-notify")}@example.com`;
    for (let i = 0; i < 6; i++) {
      await notifyOperatorsOfNewSignup({ email, displayName: "New Tutor", method: "credentials" });
    }
    expect(platformSend).toHaveBeenCalledTimes(5);
    await db.authThrottle.deleteMany({ where: { kind: { in: ["operator-signup", "outbound-mail"] } } });
  });
});
