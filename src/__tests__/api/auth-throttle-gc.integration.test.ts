/**
 * @jest-environment node
 *
 * session-cleanup drops AuthThrottle rows whose window ended more than a day ago.
 * A row still inside its window stays.
 */

const reaperMock = jest.fn();
const sweepMock = jest.fn();
jest.mock("@/lib/whiteboard/stale-session-reaper", () => ({
  __esModule: true,
  resolveReaperModeForRun: () => "dry_run",
  runStaleSessionReaper: (...args: unknown[]) => reaperMock(...args),
}));
jest.mock("@/lib/whiteboard/board-purge", () => ({
  __esModule: true,
  runBoardPurgeSweep: (...args: unknown[]) => sweepMock(...args),
}));
jest.mock("@/lib/cron-auth", () => ({
  __esModule: true,
  verifyCronSecret: (req: Request) => req.headers.get("authorization") === "Bearer ok",
}));

import { GET } from "@/app/api/cron/session-cleanup/route";
import { db } from "@/lib/db";
import { uniq } from "../helpers/unique-test-token";

beforeEach(() => {
  reaperMock.mockReset();
  reaperMock.mockResolvedValue({
    mode: "dry_run",
    candidates: 0,
    reaped: 0,
    wouldReap: 0,
    skipped: 0,
    errors: 0,
  });
  sweepMock.mockReset();
  sweepMock.mockResolvedValue({
    candidates: 0,
    pass1: 0,
    pass2: 0,
    failed: 0,
    skipped: 0,
    stuck: 0,
    stoppedAtDeadline: false,
  });
});

afterAll(async () => {
  await db.$disconnect();
});

describe("auth throttle cardinality cleanup", () => {
  it("deletes windows that ended more than a day ago and keeps a live window", async () => {
    const oldKey = `gc-old:${uniq("throttle")}`;
    const liveKey = `gc-live:${uniq("throttle")}`;
    await db.authThrottle.create({
      data: {
        scopeKey: oldKey,
        kind: "gc-test",
        requestCount: 3,
        windowResetAt: new Date(Date.now() - 2 * 24 * 60 * 60 * 1000),
      },
    });
    await db.authThrottle.create({
      data: {
        scopeKey: liveKey,
        kind: "gc-test",
        requestCount: 1,
        windowResetAt: new Date(Date.now() + 60 * 60 * 1000),
      },
    });

    const res = await GET(
      new Request("http://localhost/api/cron/session-cleanup", {
        headers: { authorization: "Bearer ok" },
      })
    );
    expect(res.status).toBe(200);

    const oldRow = await db.authThrottle.findUnique({ where: { scopeKey: oldKey } });
    const liveRow = await db.authThrottle.findUnique({ where: { scopeKey: liveKey } });
    expect(oldRow).toBeNull();
    expect(liveRow?.requestCount).toBe(1);

    await db.authThrottle.deleteMany({ where: { scopeKey: { in: [oldKey, liveKey] } } });
  });
});
