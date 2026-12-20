/**
 * @jest-environment node
 *
 * A blob the guard rejects is not a successful purge. The pass stays unstamped
 * so the sweep retries and the stuck alert can fire.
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

import { BlobUrlRejectedError } from "@/lib/blob-url-guard";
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
          url: "https://bbbb.private.blob.vercel-storage.com/whiteboard-sessions/stu/wb/x.png",
          pathname: "whiteboard-sessions/stu/wb/x.png",
          size: 4,
        },
      ];
    });
    mockDeleteBlob.mockRejectedValue(new BlobUrlRejectedError("host"));
  });

  it("does not stamp the pass when deleteBlob rejects the URL", async () => {
    const warn = jest.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const outcome = await runBoardPurge("wb");
      expect(outcome).toBe("blob_failed");
      expect(mockUpdateMany).not.toHaveBeenCalled();
      const lines = warn.mock.calls.map((call) => String(call[0]));
      expect(lines.some((line) => line.includes("action=board_purge_blob_failed"))).toBe(true);
      expect(lines.some((line) => line.includes("[bua] action=rejected surface=board-purge"))).toBe(
        true
      );
      expect(lines.join("\n")).not.toContain("bbbb.private");
    } finally {
      warn.mockRestore();
    }
  });
});
