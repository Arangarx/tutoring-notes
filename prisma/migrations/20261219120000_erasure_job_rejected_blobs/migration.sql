-- Durable record of blob URLs the guard refused, and of permanent events.json notes.
-- Additive only. lastError is cleared on phase advance, so rejects cannot live there.

ALTER TABLE "ErasureJob" ADD COLUMN "rejectedBlobsJson" JSONB;
