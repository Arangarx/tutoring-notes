/**
 * @jest-environment node
 */

/**
 * Unit coverage for `createWhiteboardSession`.
 *
 * CC-1 gates session create on ConsentRecord existence. A self-learner
 * with no record is denied the same way as a child. Snapshot freeze
 * logic is in consent-b2.test.ts / consent-cc1.test.ts.
 */

jest.mock("next/navigation", () => {
  const { nextNavigationMock } = require("../helpers/next-navigation-mock");
  return nextNavigationMock({
  __esModule: true,
  redirect: jest.fn((url: string) => {
    const err = new Error(`NEXT_REDIRECT to ${url}`);
    (err as Error & { digest: string }).digest = `NEXT_REDIRECT;${url}`;
    throw err;
  }),
  });
});

jest.mock("@vercel/blob", () => ({
  __esModule: true,
  put: jest.fn(),
}));

const dbCreateMock = jest.fn();
const dbStudentFindUniqueMock = jest.fn();
const dbErasureJobFindFirstMock = jest.fn();
const dbConsentRecordFindFirstMock = jest.fn();
const dbLearnerProfileFindUniqueMock = jest.fn();
const dbSessionParticipantCreateManyMock = jest.fn();
const dbSessionConsentSnapshotCreateMock = jest.fn();
const dbTransactionMock = jest.fn(async (fn: (tx: unknown) => Promise<unknown>) => {
  const tx = {
    whiteboardSession: {
      create: (...args: unknown[]) => dbCreateMock(...args),
      findUnique: jest.fn().mockResolvedValue({
        adminUserId: "admin-1",
        student: { adminUserId: "admin-1", organizationId: null, learnerProfileId: "lp-1" },
      }),
    },
    consentRecord: { findFirst: (...args: unknown[]) => dbConsentRecordFindFirstMock(...args) },
    consentRestriction: { findUnique: jest.fn().mockResolvedValue(null) },
    sessionConsentSnapshot: {
      findUnique: jest.fn().mockResolvedValue(null),
      upsert: (...args: unknown[]) => dbSessionConsentSnapshotCreateMock(...args),
    },
    sessionParticipant: {
      createMany: (...args: unknown[]) => dbSessionParticipantCreateManyMock(...args),
    },
  };
  return fn(tx);
});
jest.mock("@/lib/db", () => ({
  __esModule: true,
  db: {
    adminUser: { findUnique: jest.fn().mockResolvedValue({ approvalStatus: "APPROVED" }) },
    costEvent: {
      aggregate: jest.fn().mockResolvedValue({ _sum: { estimatedCostUsd: 0 } }),
    },
    authThrottle: {
      findUnique: jest.fn().mockResolvedValue(null),
    },
    student: {
      findUnique: (...args: unknown[]) => dbStudentFindUniqueMock(...args),
    },
    consentRecord: {
      findFirst: (...args: unknown[]) => dbConsentRecordFindFirstMock(...args),
    },
    consentRestriction: {
      findUnique: jest.fn().mockResolvedValue(null),
    },
    learnerProfile: {
      findUnique: (...args: unknown[]) => dbLearnerProfileFindUniqueMock(...args),
    },
    erasureJob: {
      findFirst: (...args: unknown[]) => dbErasureJobFindFirstMock(...args),
    },
    $transaction: (fn: (tx: unknown) => Promise<unknown>) => dbTransactionMock(fn),
    $queryRaw: jest.fn().mockResolvedValue([
      { requestCount: 1, windowResetAt: new Date(Date.now() + 24 * 60 * 60 * 1000) },
    ]),
    $executeRaw: jest.fn().mockResolvedValue(1),
  },
  withDbRetry: <T,>(fn: () => Promise<T>) => fn(),
}));

const mockLogProductEvent = jest.fn();

jest.mock("@/lib/observability/product-events", () => ({
  __esModule: true,
  logProductEvent: (...args: unknown[]) => mockLogProductEvent(...args),
}));

const requireStudentScopeMock = jest.fn();
const assertOwnsStudentMock = jest.fn(async (..._args: unknown[]) => {});
jest.mock("@/lib/student-scope", () => ({
  __esModule: true,
  requireStudentScope: () => requireStudentScopeMock(),
  assertOwnsStudent: (id: string) => assertOwnsStudentMock(id),
}));
import { createWhiteboardSession } from "@/app/admin/students/[id]/whiteboard/actions";
import { put } from "@vercel/blob";
import { redirect } from "next/navigation";
const putMock = put as jest.MockedFunction<typeof put>;
const redirectMock = redirect as jest.MockedFunction<typeof redirect>;

const defaultAdminScope = {
  kind: "admin" as const,
  adminId: "admin-1",
  email: "tutor@example.com",
};

const defaultBlobResult = {
  url: "https://blob.example.com/whiteboard-sessions/admin-1/student-1/123-events.json",
  pathname: "x",
  contentType: "application/json",
  contentDisposition: "",
  downloadUrl: "x",
} as Awaited<ReturnType<typeof put>>;

/** Erasure guard happy path — no tombstone, no active job. */
const erasureClearStudent = {
  erasedAt: null,
  learnerProfileId: "lp-1",
  learnerProfile: {
    tombstonedAt: null,
    accountHolderId: null,
    accountHolder: { tombstonedAt: null },
  },
};

/** Claimed minor with a consent record — default happy path after CC-1. */
function mockClaimedWithRecord() {
  dbStudentFindUniqueMock.mockResolvedValue(erasureClearStudent);
  dbConsentRecordFindFirstMock.mockResolvedValue({
    id: "cr-1",
    version: 1,
    allowLiveSession: true,
    allowAudioRecording: true,
    allowWhiteboardRecording: true,
    allowNoteSending: true,
    learnerProfile: { isSelfLearner: false },
  });
}

beforeEach(() => {
  putMock.mockReset();
  dbCreateMock.mockReset();
  dbTransactionMock.mockClear();
  dbStudentFindUniqueMock.mockReset();
  dbErasureJobFindFirstMock.mockReset();
  dbErasureJobFindFirstMock.mockResolvedValue(null);
  dbConsentRecordFindFirstMock.mockReset();
  dbLearnerProfileFindUniqueMock.mockReset();
  dbSessionParticipantCreateManyMock.mockReset();
  dbSessionConsentSnapshotCreateMock.mockReset();
  dbSessionParticipantCreateManyMock.mockResolvedValue({ count: 0 });
  dbSessionConsentSnapshotCreateMock.mockResolvedValue({});
  requireStudentScopeMock.mockReset();
  assertOwnsStudentMock.mockClear();
  redirectMock.mockClear();
  mockLogProductEvent.mockReset();

  mockClaimedWithRecord();
});

describe("createWhiteboardSession — CC-1 consent record gate", () => {
  test("creates session when claimed minor has a ConsentRecord", async () => {
    requireStudentScopeMock.mockResolvedValue(defaultAdminScope);
    putMock.mockResolvedValue(defaultBlobResult);
    dbCreateMock.mockResolvedValue({ id: "wb-session-xyz", studentId: "student-1" });

    await expect(createWhiteboardSession("student-1")).rejects.toThrow(/NEXT_REDIRECT/);

    expect(putMock).toHaveBeenCalledTimes(1);
    expect(dbCreateMock).toHaveBeenCalledTimes(1);
    expect(redirectMock).toHaveBeenCalledWith(
      "/admin/students/student-1/whiteboard/wb-session-xyz/workspace"
    );
    expect(mockLogProductEvent).toHaveBeenCalledWith({
      kind: "SESSION_CREATED",
      adminUserId: "admin-1",
      studentId: "student-1",
      whiteboardSessionId: "wb-session-xyz",
      metadata: { claimed: true },
    });
  });

  // Expected refusals are RETURNED as data (a thrown server-action error is redacted by Next
  // in a production build, so the tutor could not read its reason). Expected reason codes
  // are hand-written from the entry-rule spec.
  test("T-new-A / T1: claimed minor + no ConsentRecord → resolves {ok:false, parent reason}, no Blob, no row", async () => {
    requireStudentScopeMock.mockResolvedValue(defaultAdminScope);
    dbConsentRecordFindFirstMock.mockResolvedValue(null);
    dbLearnerProfileFindUniqueMock.mockResolvedValue({ isSelfLearner: false });

    await expect(createWhiteboardSession("student-1")).resolves.toEqual({
      ok: false,
      reason: "consent_missing_parent",
    });
    expect(redirectMock).not.toHaveBeenCalled();
    expect(putMock).not.toHaveBeenCalled();
    expect(dbCreateMock).not.toHaveBeenCalled();
  });

  test("T2: unclaimed student → resolves {ok:false, unclaimed}, no Blob, no row", async () => {
    requireStudentScopeMock.mockResolvedValue(defaultAdminScope);
    dbStudentFindUniqueMock.mockResolvedValue({
      erasedAt: null,
      learnerProfileId: null,
      learnerProfile: null,
    });

    await expect(createWhiteboardSession("student-1")).resolves.toEqual({
      ok: false,
      reason: "unclaimed",
    });
    expect(redirectMock).not.toHaveBeenCalled();
    expect(putMock).not.toHaveBeenCalled();
    expect(dbCreateMock).not.toHaveBeenCalled();
  });

  test("T3: all-off ConsentRecord → session CREATED, snapshot allowLiveSession=false", async () => {
    requireStudentScopeMock.mockResolvedValue(defaultAdminScope);
    dbConsentRecordFindFirstMock.mockImplementation(async (args: { where?: unknown }) => {
      const isTx = !args || typeof args !== "object" || !("where" in args);
      return {
        id: "cr-all-off",
        version: 1,
        allowLiveSession: false,
        allowAudioRecording: false,
        allowWhiteboardRecording: false,
        allowNoteSending: false,
        learnerProfile: { isSelfLearner: false },
      };
    });
    putMock.mockResolvedValue(defaultBlobResult);
    dbCreateMock.mockResolvedValue({ id: "wb-all-off", studentId: "student-1" });

    await expect(createWhiteboardSession("student-1")).rejects.toThrow(/NEXT_REDIRECT/);

    expect(putMock).toHaveBeenCalledTimes(1);
    expect(dbCreateMock).toHaveBeenCalledTimes(1);
    expect(dbSessionConsentSnapshotCreateMock).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { whiteboardSessionId: "wb-all-off" },
        create: expect.objectContaining({
          allowLiveSession: false,
          consentRecordId: "cr-all-off",
        }),
      })
    );
  });

  test("self-learner without ConsentRecord → resolves {ok:false, consent_missing_self}, no Blob, no row", async () => {
    requireStudentScopeMock.mockResolvedValue(defaultAdminScope);
    dbConsentRecordFindFirstMock.mockResolvedValue(null);
    dbLearnerProfileFindUniqueMock.mockResolvedValue({ isSelfLearner: true });
    dbStudentFindUniqueMock.mockResolvedValue({
      ...erasureClearStudent,
      learnerProfile: { ...erasureClearStudent.learnerProfile, isSelfLearner: true },
    });

    await expect(createWhiteboardSession("student-1")).resolves.toEqual({
      ok: false,
      reason: "consent_missing_self",
    });
    expect(redirectMock).not.toHaveBeenCalled();
    expect(putMock).not.toHaveBeenCalled();
    expect(dbCreateMock).not.toHaveBeenCalled();
  });

  test("rejects an env-only admin (no AdminUser row)", async () => {
    requireStudentScopeMock.mockResolvedValue({
      kind: "env",
      email: "env-admin@example.com",
    });
    await expect(createWhiteboardSession("student-1")).rejects.toThrow(
      /registered admin account/i
    );
    expect(putMock).not.toHaveBeenCalled();
    expect(dbCreateMock).not.toHaveBeenCalled();
  });

  test("claimed student: creates SessionParticipant row in the same transaction", async () => {
    requireStudentScopeMock.mockResolvedValue(defaultAdminScope);
    putMock.mockResolvedValue({ ...defaultBlobResult, url: "https://blob.example.com/x.json" });
    dbCreateMock.mockResolvedValue({ id: "wb-claimed", studentId: "student-1" });

    await expect(createWhiteboardSession("student-1")).rejects.toThrow(/NEXT_REDIRECT/);

    expect(dbSessionParticipantCreateManyMock).toHaveBeenCalledWith({
      data: [{ whiteboardSessionId: "wb-claimed", learnerProfileId: "lp-1" }],
      skipDuplicates: true,
    });
  });

  test("does not insert a row if Blob put fails", async () => {
    requireStudentScopeMock.mockResolvedValue(defaultAdminScope);
    putMock.mockRejectedValue(new Error("blob storage 500"));

    await expect(createWhiteboardSession("student-1")).rejects.toThrow(
      /whiteboard session storage/i
    );
    expect(dbCreateMock).not.toHaveBeenCalled();
  });
});
