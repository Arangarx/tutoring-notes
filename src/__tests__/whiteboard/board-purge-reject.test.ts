/**
 * @jest-environment node
 *
 * A blob the guard rejects is recorded and logged. The pass is not stamped:
 * the sweep retries and board_purge_stuck can fire. Independent oracle is
 * the returned outcome and whether the pass-stamp updateMany ran.
 */

const mockDeleteBlob = jest.fn();
const mockList = jest.fn();
const mockFindUnique = jest.fn();
const mockUpdate = jest.fn();
const mockUpdateMany = jest.fn();
const mockBatchDelete = jest.fn();

jest.mock("@/lib/db", () => ({
  db: {
    whiteboardSession: {
      findUnique: (...args: unknown[]) => mockFindUnique(...args),
      update: (...args: unknown[]) => mockUpdate(...args),
      updateMany: (...args: unknown[]) => mockUpdateMany(...args),
    },
    whiteboardEventBatch: {
      deleteMany: (...args: unknown[]) => mockBatchDelete(...args),
    },
  },
  withDbRetry: (fn: () => Promise<unknown>) => fn(),
}));

jest.mock("@/lib/blob", () => ({
  deleteBlob: (...args: unknown[]) => mockDeleteBlob(...args),
}));

jest.mock("@/lib/blob-list", () => ({
  listBlobsByPrefix: (...args: unknown[]) => mockList(...args),
}));

jest.mock("@/lib/consent-scope", () => ({
  resolveFrozenSessionCapabilities: jest.fn(async () => ({
    whiteboard: { persist: false },
  })),
}));

import { runBoardPurge } from "@/lib/whiteboard/board-purge";

describe("runBoardPurge — guard rejection", () => {
  beforeEach(() => {
    mockDeleteBlob.mockReset();
    mockList.mockReset();
    mockFindUnique.mockReset();
    mockUpdate.mockReset();
    mockUpdateMany.mockReset();
    mockBatchDelete.mockReset();
    mockFindUnique.mockResolvedValue({
      studentId: "stu",
      boardPurgeRequestedAt: new Date("2026-01-01T00:00:00Z"),
      boardPurgeFirstPassAt: null,
      boardPurgedAt: null,
    });
    mockUpdate.mockResolvedValue({});
    mockUpdateMany.mockResolvedValue({ count: 1 });
    mockBatchDelete.mockResolvedValue({ count: 0 });
    mockList.mockImplementation(async (prefix: string) => {
      if (String(prefix).includes("whiteboard-checkpoints")) return [];
      return [
        {
          url: "https://evil.example/whiteboard-sessions/stu/wb/x.png",
          pathname: "whiteboard-sessions/stu/wb/x.png",
          size: 4,
        },
      ];
    });
    mockDeleteBlob.mockResolvedValue(undefined);
  });

  it("returns blob_failed and leaves the pass unstamped when a listed URL is rejected", async () => {
    const warn = jest.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const outcome = await runBoardPurge("wb");
      expect(outcome).toBe("blob_failed");
      expect(mockDeleteBlob).not.toHaveBeenCalled();
      expect(mockUpdateMany).not.toHaveBeenCalled();
      const lines = warn.mock.calls.map((call) => String(call[0]));
      expect(lines.some((line) => line.includes("[bua] action=rejected surface=board-purge"))).toBe(
        true
      );
      expect(lines.join("\n")).not.toContain("evil.example");
    } finally {
      warn.mockRestore();
    }
  });
});
