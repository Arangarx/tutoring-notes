/**
 * @jest-environment node
 *
 * deleteBlobUrls calls deleteBlob for every URL that sits on our store and
 * under an allowed prefix. The oracle is which URLs deleteBlob was asked to
 * remove, and whether a throw is absent from `deleted`. A pw.local fixture
 * URL was never stored, so it is not sent to deleteBlob and is not a failure.
 * A URL outside the allowed prefix is rejected and never deleted.
 */

const mockDeleteBlob = jest.fn();

jest.mock("@/lib/blob", () => ({
  deleteBlob: (...args: unknown[]) => mockDeleteBlob(...args),
}));

import { deleteBlobUrls } from "@/lib/erasure/blob-purge";
import { TEST_BLOB_STORE } from "../../__tests__/helpers/owned-blob-urls";

const STORE = TEST_BLOB_STORE;
const REAL = `${STORE}/sessions/a/file.webm`;
const NEXT = `${STORE}/sessions/a/next.webm`;
const FOREIGN = `${STORE}/sessions/other/file.webm`;
const PLACEHOLDER = "https://pw.local/placeholder-whiteboard-events.json";
const PREFIXES = ["sessions/a/"];

beforeEach(() => {
  mockDeleteBlob.mockReset();
  mockDeleteBlob.mockResolvedValue(undefined);
});

describe("deleteBlobUrls", () => {
  it("asks deleteBlob to remove an owned store URL and records that delete", async () => {
    const result = await deleteBlobUrls([REAL], {
      allowedPrefixes: PREFIXES,
      surface: "delete",
    });

    expect(mockDeleteBlob).toHaveBeenCalledWith(REAL);
    expect(result.deleted).toEqual([REAL]);
    expect(result.failed).toEqual([]);
    expect(result.rejected).toEqual([]);
  });

  it("keeps a thrown URL out of deleted and still deletes the next URL", async () => {
    mockDeleteBlob.mockImplementation(async (url: string) => {
      if (url === REAL) throw new Error("blob host rejected");
    });

    const result = await deleteBlobUrls([REAL, NEXT], {
      allowedPrefixes: PREFIXES,
      surface: "delete",
    });

    expect(result.deleted).not.toContain(REAL);
    expect(result.deleted).toContain(NEXT);
    expect(result.failed.map((item) => item.url)).toEqual([REAL]);
    expect(mockDeleteBlob).toHaveBeenCalledWith(NEXT);
  });

  it("collects every failure and stops only when the deadline has passed", async () => {
    mockDeleteBlob.mockImplementation(async (url: string) => {
      if (url === REAL || url === NEXT) throw new Error("blob host rejected");
    });
    const third = `${STORE}/sessions/a/third.webm`;

    const continued = await deleteBlobUrls([REAL, NEXT, third], {
      allowedPrefixes: PREFIXES,
      surface: "delete",
    });
    expect(continued.failed.map((item) => item.url)).toEqual([REAL, NEXT]);
    expect(continued.deleted).toEqual([third]);

    mockDeleteBlob.mockClear();
    const expired = await deleteBlobUrls([REAL, NEXT], {
      allowedPrefixes: PREFIXES,
      surface: "delete",
      deadlineAt: Date.now() - 1,
    });
    expect(mockDeleteBlob).not.toHaveBeenCalled();
    expect(expired.deleted).toEqual([]);
    expect(expired.failed.map((item) => item.url)).toEqual([REAL]);
  });

  it("does not call deleteBlob for a pw.local fixture placeholder", async () => {
    const result = await deleteBlobUrls([PLACEHOLDER, REAL], {
      allowedPrefixes: PREFIXES,
      surface: "delete",
    });

    expect(mockDeleteBlob).not.toHaveBeenCalledWith(PLACEHOLDER);
    expect(result.deleted).toEqual([REAL]);
    expect(result.failed).toEqual([]);
  });

  it("sends a pw.local fixture URL through the guard when VERCEL_ENV is production", async () => {
    const previous = process.env.VERCEL_ENV;
    process.env.VERCEL_ENV = "production";
    try {
      const result = await deleteBlobUrls([PLACEHOLDER], {
        allowedPrefixes: PREFIXES,
        surface: "delete",
      });
      expect(mockDeleteBlob).not.toHaveBeenCalledWith(PLACEHOLDER);
      expect(result.deleted).toEqual([]);
      expect(result.rejected.map((item) => item.url)).toEqual([PLACEHOLDER]);
    } finally {
      if (previous === undefined) delete process.env.VERCEL_ENV;
      else process.env.VERCEL_ENV = previous;
    }
  });

  it("rejects a URL outside the allowed prefix and never deletes it", async () => {
    const result = await deleteBlobUrls([FOREIGN, REAL], {
      allowedPrefixes: PREFIXES,
      surface: "erasure",
    });

    expect(mockDeleteBlob).not.toHaveBeenCalledWith(FOREIGN);
    expect(result.deleted).toEqual([REAL]);
    expect(result.rejected.map((item) => item.url)).toEqual([FOREIGN]);
    expect(result.rejected[0]?.reason).toBe("prefix");
  });
});
