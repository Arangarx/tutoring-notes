/**
 * @jest-environment node
 *
 * deleteBlobUrls calls deleteBlob for every URL that might be a stored
 * object. The oracle is which URLs deleteBlob was asked to remove, and
 * whether a throw is absent from `deleted`. A pw.local fixture URL was
 * never stored, so it is not sent to deleteBlob and is not a failure.
 */

const mockDeleteBlob = jest.fn();

jest.mock("@/lib/blob", () => ({
  deleteBlob: (...args: unknown[]) => mockDeleteBlob(...args),
}));

import { deleteBlobUrls } from "@/lib/erasure/blob-purge";

const REAL = "https://blob.example.com/sessions/a/file.webm";
const NEXT = "https://abc.public.blob.vercel-storage.com/sessions/a/next.webm";
const PLACEHOLDER = "https://pw.local/placeholder-whiteboard-events.json";

beforeEach(() => {
  mockDeleteBlob.mockReset();
  mockDeleteBlob.mockResolvedValue(undefined);
});

describe("deleteBlobUrls", () => {
  it("asks deleteBlob to remove a blob.example.com URL and records that delete", async () => {
    const result = await deleteBlobUrls([REAL]);

    expect(mockDeleteBlob).toHaveBeenCalledWith(REAL);
    expect(result.deleted).toEqual([REAL]);
    expect(result.failed).toEqual([]);
  });

  it("keeps a thrown URL out of deleted and still deletes the next URL", async () => {
    mockDeleteBlob.mockImplementation(async (url: string) => {
      if (url === REAL) throw new Error("blob host rejected");
    });

    const result = await deleteBlobUrls([REAL, NEXT]);

    expect(result.deleted).not.toContain(REAL);
    expect(result.deleted).toContain(NEXT);
    expect(result.failed.map((item) => item.url)).toEqual([REAL]);
    expect(mockDeleteBlob).toHaveBeenCalledWith(NEXT);
  });

  it("collects every failure and stops only when the deadline has passed", async () => {
    mockDeleteBlob.mockImplementation(async (url: string) => {
      if (url === REAL || url === NEXT) throw new Error("blob host rejected");
    });
    const third = "https://blob.example.com/sessions/a/third.webm";

    const continued = await deleteBlobUrls([REAL, NEXT, third]);
    expect(continued.failed.map((item) => item.url)).toEqual([REAL, NEXT]);
    expect(continued.deleted).toEqual([third]);

    mockDeleteBlob.mockClear();
    const expired = await deleteBlobUrls([REAL, NEXT], { deadlineAt: Date.now() - 1 });
    expect(mockDeleteBlob).not.toHaveBeenCalled();
    expect(expired.deleted).toEqual([]);
    expect(expired.failed.map((item) => item.url)).toEqual([REAL]);
  });

  it("does not call deleteBlob for a pw.local fixture placeholder", async () => {
    const result = await deleteBlobUrls([PLACEHOLDER, REAL]);

    expect(mockDeleteBlob).not.toHaveBeenCalledWith(PLACEHOLDER);
    expect(result.deleted).toEqual([REAL]);
    expect(result.failed).toEqual([]);
  });
});
