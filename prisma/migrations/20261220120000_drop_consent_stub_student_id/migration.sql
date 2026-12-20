-- Drop tombstonedStudentId. The column was added by 20261218130000 on
-- unreleased branches only, never read by code, and holds a student id the
-- stub must not keep.

SET LOCAL lock_timeout = '5s';

ALTER TABLE "SessionConsentSnapshot" DROP COLUMN IF EXISTS "tombstonedStudentId";
