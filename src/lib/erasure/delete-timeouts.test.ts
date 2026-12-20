/**
 * @jest-environment node
 *
 * Hung blob list, events fetch, and delete each hit withTimeout under fake
 * timers. Prisma is not used here: fake clocks empty the query engine.
 */

const mockList = jest.fn();
const mockDeleteBlob = jest.fn();
const mockFetchPrivateBlobBytes = jest.fn();

jest.mock("@vercel/blob", () => ({
  list: (...args: unknown[]) => mockList(...args),
}));

jest.mock("@/lib/blob", () => ({
  deleteBlob: (...args: unknown[]) => mockDeleteBlob(...args),
  fetchPrivateBlobBytes: (...args: unknown[]) => mockFetchPrivateBlobBytes(...args),
}));

import { listBlobsByPrefix } from "@/lib/blob-list";
import { deleteBlobUrls, purgeBlobsBeforeRowDelete } from "@/lib/erasure/blob-purge";
import { EVENTS_FETCH_TIMEOUT_MS, withTimeout } from "@/lib/blob-io-timeouts";
import { fetchPrivateBlobBytes } from "@/lib/blob";
import { TEST_BLOB_STORE } from "../../__tests__/helpers/owned-blob-urls";

const STORE = TEST_BLOB_STORE;
const REAL = `${STORE}/sessions/a/file.webm`;

function hang(): Promise<never> {
  return new Promise(() => undefined);
}

beforeEach(() => {
  mockList.mockReset();
  mockDeleteBlob.mockReset();
  mockFetchPrivateBlobBytes.mockReset();
  delete process.env.PLAYWRIGHT_TEST;
  delete process.env.BLOB_HARNESS_LOCAL;
  jest.useFakeTimers();
});

afterEach(() => {
  jest.useRealTimers();
});

describe("blob IO withTimeout", () => {
  it("rejects a hung list page when the 15s cap fires", async () => {
    mockList.mockImplementation(() => hang());
    const pending = listBlobsByPrefix("sessions/a/");
    const assertion = expect(pending).rejects.toThrow("blob list timed out");
    await jest.advanceTimersByTimeAsync(15_000);
    await assertion;
  });

  it("rejects a hung events fetch when the 15s cap fires", async () => {
    mockFetchPrivateBlobBytes.mockImplementation(() => hang());
    const pending = withTimeout(
      fetchPrivateBlobBytes(`${STORE}/whiteboard-sessions/a/b/1-events.json`),
      EVENTS_FETCH_TIMEOUT_MS,
      "blob fetch timed out"
    );
    const assertion = expect(pending).rejects.toThrow("blob fetch timed out");
    await jest.advanceTimersByTimeAsync(15_000);
    await assertion;
  });

  it("records incomplete when a hung delete hits the 15s cap", async () => {
    mockDeleteBlob.mockImplementation(() => hang());
    const pending = deleteBlobUrls([REAL], {
      allowedPrefixes: ["sessions/a/"],
      surface: "delete",
    });
    await jest.advanceTimersByTimeAsync(15_000);
    const result = await pending;
    expect(result.deleted).toEqual([]);
    expect(result.failed).toEqual([{ url: REAL, error: "Some data remains. Delete again to finish." }]);
  });

  it("purge returns the incomplete error when a hung delete hits withTimeout", async () => {
    mockDeleteBlob.mockImplementation(() => hang());
    const pending = purgeBlobsBeforeRowDelete({
      inventory: {
        urls: [REAL],
        eventsFetchFailures: 0,
        prefixes: ["sessions/a/"],
        ownedUrls: [REAL],
      },
      deadlineAt: Date.now() + 140_000,
      allowedPrefixes: ["sessions/a/"],
      surface: "delete",
      failedLog: "[slc] action=student_delete_blobs_failed",
      doneLog: (deleted) => `[slc] action=student_delete_blobs_done blobs=${deleted}`,
    });
    await jest.advanceTimersByTimeAsync(15_000);
    const result = await pending;
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe("Some data remains. Delete again to finish.");
  });
});
