/**
 * @jest-environment node
 *
 * Student-delete wall clock. The literals are the Vercel Pro 300s ceiling
 * and the 285s worst-case cap the platform doc names. The constants under
 * test are imported; the ceiling is not.
 */

import {
  BLOB_DELETE_CALL_TIMEOUT_MS,
  BLOB_LIST_PAGE_TIMEOUT_MS,
  DELETE_BLOBS_DEADLINE_MS,
  DELETE_BLOBS_MARGIN_MS,
  DELETE_ROWS_TX_MAX_WAIT_MS,
  DELETE_ROWS_TX_TIMEOUT_MS,
  DELETE_STRAGGLER_BUDGET_MS,
  EVENTS_FETCH_TIMEOUT_MS,
  STUDENT_DELETE_MAX_DURATION_MS,
} from "@/lib/erasure/blob-purge";

const PLATFORM_CEILING_MS = 300_000;
const WORST_CASE_CAP_MS = 285_000;

describe("student delete time budget", () => {
  it("keeps deadline plus one leftover timeout of each kind, the row transaction, and stragglers inside 285s of the 300s ceiling", () => {
    expect(STUDENT_DELETE_MAX_DURATION_MS).toBe(PLATFORM_CEILING_MS);
    const worstCase =
      DELETE_BLOBS_DEADLINE_MS +
      BLOB_DELETE_CALL_TIMEOUT_MS +
      BLOB_LIST_PAGE_TIMEOUT_MS +
      EVENTS_FETCH_TIMEOUT_MS +
      DELETE_ROWS_TX_MAX_WAIT_MS +
      DELETE_ROWS_TX_TIMEOUT_MS +
      DELETE_STRAGGLER_BUDGET_MS;
    expect(worstCase).toBeLessThanOrEqual(WORST_CASE_CAP_MS);
    expect(worstCase + DELETE_BLOBS_MARGIN_MS).toBeLessThanOrEqual(PLATFORM_CEILING_MS);
  });
});
