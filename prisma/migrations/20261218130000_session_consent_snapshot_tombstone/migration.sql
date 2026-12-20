-- Consent stub. Additive only: new columns, nullable FK, ON DELETE SET NULL.
-- No column is dropped or renamed. The Restrict FK is replaced so deleting a
-- session no longer fails, and the plain copies below are not foreign keys.
-- Existing rows are backfilled from the session that still exists.
-- tombstonedStudentId is not stored: the stub is session id, date, and what was allowed.

SET LOCAL lock_timeout = '5s';

ALTER TABLE "SessionConsentSnapshot" ADD COLUMN "tombstonedSessionId" TEXT;
ALTER TABLE "SessionConsentSnapshot" ADD COLUMN "sessionStartedAt" TIMESTAMP(3);
ALTER TABLE "SessionConsentSnapshot" ADD COLUMN "tombstonedAt" TIMESTAMP(3);

UPDATE "SessionConsentSnapshot" AS s
SET
    "tombstonedSessionId" = s."whiteboardSessionId",
    "sessionStartedAt" = w."startedAt"
FROM "WhiteboardSession" AS w
WHERE w."id" = s."whiteboardSessionId"
  AND s."tombstonedSessionId" IS NULL;

CREATE INDEX "SessionConsentSnapshot_tombstonedSessionId_idx"
    ON "SessionConsentSnapshot"("tombstonedSessionId");

ALTER TABLE "SessionConsentSnapshot" DROP CONSTRAINT "SessionConsentSnapshot_whiteboardSessionId_fkey";

ALTER TABLE "SessionConsentSnapshot" ALTER COLUMN "whiteboardSessionId" DROP NOT NULL;

ALTER TABLE "SessionConsentSnapshot"
    ADD CONSTRAINT "SessionConsentSnapshot_whiteboardSessionId_fkey"
    FOREIGN KEY ("whiteboardSessionId") REFERENCES "WhiteboardSession"("id")
    ON DELETE SET NULL ON UPDATE CASCADE;
