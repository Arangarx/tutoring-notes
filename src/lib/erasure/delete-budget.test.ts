/**
 * @jest-environment node
 *
 * Student-delete wall clock. Every number below is a spec literal from
 * PLATFORM-ASSUMPTIONS §1.1. The imported constants are checked against
 * those literals; the sum uses the literals, not the imports.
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
const MARGIN_MS = 15_000;
const DELETE_CALL_MS = 15_000;
const LIST_PAGE_MS = 15_000;
const EVENTS_FETCH_MS = 15_000;
const TX_MAX_WAIT_MS = 10_000;
const TX_TIMEOUT_MS = 60_000;
const STRAGGLER_MS = 30_000;
const DEADLINE_MS = 140_000;

describe("student delete time budget", () => {
  it("pins each timeout to its spec literal and keeps their sum plus the 140s deadline inside 300s", () => {
    expect(STUDENT_DELETE_MAX_DURATION_MS).toBe(PLATFORM_CEILING_MS);
    expect(DELETE_BLOBS_MARGIN_MS).toBe(MARGIN_MS);
    expect(BLOB_DELETE_CALL_TIMEOUT_MS).toBe(DELETE_CALL_MS);
    expect(BLOB_LIST_PAGE_TIMEOUT_MS).toBe(LIST_PAGE_MS);
    expect(EVENTS_FETCH_TIMEOUT_MS).toBe(EVENTS_FETCH_MS);
    expect(DELETE_ROWS_TX_MAX_WAIT_MS).toBe(TX_MAX_WAIT_MS);
    expect(DELETE_ROWS_TX_TIMEOUT_MS).toBe(TX_TIMEOUT_MS);
    expect(DELETE_STRAGGLER_BUDGET_MS).toBe(STRAGGLER_MS);
    expect(DELETE_BLOBS_DEADLINE_MS).toBe(DEADLINE_MS);

    const leftover =
      DELETE_CALL_MS +
      LIST_PAGE_MS +
      EVENTS_FETCH_MS +
      TX_MAX_WAIT_MS +
      TX_TIMEOUT_MS +
      STRAGGLER_MS +
      MARGIN_MS;
    expect(DEADLINE_MS + leftover).toBe(PLATFORM_CEILING_MS);
  });
});
