/**
 * @jest-environment node
 */

const updateManyMock = jest.fn();
const adminFindUniqueMock = jest.fn();
const studentFindUniqueMock = jest.fn();

jest.mock("@/lib/db", () => ({
  __esModule: true,
  db: {
    $transaction: (fn: (tx: unknown) => Promise<unknown>) =>
      fn({ whiteboardSession: { updateMany: (...args: unknown[]) => updateManyMock(...args) } }),
    student: {
      findUnique: (...args: unknown[]) => studentFindUniqueMock(...args),
    },
    whiteboardSession: {
      updateMany: (...args: unknown[]) => updateManyMock(...args),
      findUnique: jest.fn().mockResolvedValue({
        sessionPhase: "PENDING",
        adminUserId: "admin_1",
        student: { adminUserId: "admin_1", organizationId: null, organization: null },
      }),
    },
    costEvent: {
      aggregate: jest.fn().mockResolvedValue({ _sum: { estimatedCostUsd: 0 } }),
    },
    authThrottle: {
      findUnique: jest.fn().mockResolvedValue(null),
    },
    adminUser: {
      findUnique: (...args: unknown[]) => adminFindUniqueMock(...args),
    },
  },
  withDbRetry: <T,>(fn: () => Promise<T>) => fn(),
}));

const assertOwnsWhiteboardSessionMock = jest.fn();
jest.mock("@/lib/whiteboard-scope", () => ({
  __esModule: true,
  assertOwnsWhiteboardSession: (id: string) =>
    assertOwnsWhiteboardSessionMock(id),
}));

jest.mock("@/lib/student-scope", () => ({
  __esModule: true,
  requireStudentScope: async () => ({
    kind: "admin",
    adminId: "admin_1",
    email: "tutor@example.com",
  }),
}));

jest.mock("@/lib/erasure/active-erasure-scope", () => ({
  __esModule: true,
  isWhiteboardSessionBlockedByErasure: jest.fn().mockResolvedValue({ blocked: false }),
  ErasureAccessSuspendedError: class ErasureAccessSuspendedError extends Error {},
}));

// The transaction body is covered by startWhiteboardSession.test.ts; this file only proves the billing fields
// reach the conditional update, so the body is a pass-through that runs the update it is handed.
jest.mock("@/lib/whiteboard/start-session-tx", () => ({
  __esModule: true,
  StartRefusedSignal: class StartRefusedSignal extends Error {},
  startSessionTx: async (
    tx: { whiteboardSession: { updateMany: (a: unknown) => Promise<{ count: number }> } },
    input: { pendingUpdate: unknown }
  ) => {
    const updated = await tx.whiteboardSession.updateMany(input.pendingUpdate);
    return { count: updated.count, noopReason: "not_pending", sessionMode: "IN_PERSON", capabilities: {} };
  },
}));

import { startWhiteboardSession } from "@/app/admin/students/[id]/whiteboard/actions";

beforeEach(() => {
  updateManyMock.mockReset();
  adminFindUniqueMock.mockReset();
  studentFindUniqueMock.mockReset();
  assertOwnsWhiteboardSessionMock.mockReset();
  assertOwnsWhiteboardSessionMock.mockResolvedValue({
    id: "wb_1",
    adminUserId: "admin_1",
    studentId: "stu_1",
    sessionPhase: "PENDING",
    endedAt: null,
    eventsBlobUrl: "placeholder",
    consentAcknowledged: true,
  });
  studentFindUniqueMock.mockResolvedValue({ learnerProfileId: "lp_1" });
  adminFindUniqueMock.mockResolvedValue({
    defaultRoundingIncrementMin: 15,
    defaultRoundingMode: "up",
    tutorTimezone: "America/Chicago",
  });
  updateManyMock.mockResolvedValue({ count: 1 });
});

describe("startWhiteboardSession — WS-J copy-at-start", () => {
  it("copies AdminUser billing defaults onto the session row at activation", async () => {
    await startWhiteboardSession("wb_1", "IN_PERSON");

    expect(adminFindUniqueMock).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: "admin_1" } })
    );
    expect(updateManyMock).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          sessionPhase: "ACTIVE",
          roundingIncrementMin: 15,
          roundingMode: "up",
          tutorTimezone: "America/Chicago",
        }),
      })
    );
  });
});
