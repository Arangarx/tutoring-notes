/**
 * @jest-environment node
 *
 * Apply the unshipped tombstone migration to a scratch local database that
 * already has a snapshot row, and prove the backfill copies session id and
 * startedAt. Does not touch tutoring_notes_test.
 */

import { execSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { PrismaClient } from "@prisma/client";

const ADMIN_URL = "postgresql://postgres:postgres@127.0.0.1:5432/postgres";
const SCRATCH = "tutoring_notes_tombstone_backfill";
const SCRATCH_URL = `postgresql://postgres:postgres@127.0.0.1:5432/${SCRATCH}`;

describe("session consent snapshot tombstone migration backfill", () => {
  it("copies whiteboardSessionId and startedAt onto a pre-existing snapshot row", async () => {
    const admin = new PrismaClient({ datasources: { db: { url: ADMIN_URL } } });
    try {
      await admin.$executeRawUnsafe(
        `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = '${SCRATCH}' AND pid <> pg_backend_pid()`
      );
      await admin.$executeRawUnsafe(`DROP DATABASE IF EXISTS ${SCRATCH}`);
      await admin.$executeRawUnsafe(`CREATE DATABASE ${SCRATCH}`);
    } finally {
      await admin.$disconnect();
    }

    const db = new PrismaClient({ datasources: { db: { url: SCRATCH_URL } } });
    try {
      execSync("npx prisma db push --skip-generate --accept-data-loss", {
        stdio: "pipe",
        env: {
          ...process.env,
          DATABASE_URL: SCRATCH_URL,
          DIRECT_URL: SCRATCH_URL,
        },
      });

      await db.$executeRawUnsafe(
        `ALTER TABLE "SessionConsentSnapshot" ALTER COLUMN "whiteboardSessionId" SET NOT NULL`
      );
      await db.$executeRawUnsafe(
        `DROP INDEX IF EXISTS "SessionConsentSnapshot_tombstonedSessionId_idx"`
      );
      await db.$executeRawUnsafe(
        `ALTER TABLE "SessionConsentSnapshot" DROP COLUMN IF EXISTS "tombstonedSessionId"`
      );
      await db.$executeRawUnsafe(
        `ALTER TABLE "SessionConsentSnapshot" DROP COLUMN IF EXISTS "sessionStartedAt"`
      );
      await db.$executeRawUnsafe(
        `ALTER TABLE "SessionConsentSnapshot" DROP COLUMN IF EXISTS "tombstonedAt"`
      );

      const tutor = await db.adminUser.create({
        data: { email: "backfill-tutor@example.com", role: "TUTOR" },
      });
      const student = await db.student.create({
        data: { name: "Backfill Student", adminUserId: tutor.id },
      });
      const startedAt = new Date("2026-03-04T15:04:00.000Z");
      const session = await db.whiteboardSession.create({
        data: {
          adminUserId: tutor.id,
          studentId: student.id,
          consentAcknowledged: true,
          eventsBlobUrl: "https://placeholder.example/events.json",
          startedAt,
        },
      });
      await db.$executeRawUnsafe(
        `INSERT INTO "SessionConsentSnapshot"
           (id, "whiteboardSessionId", "allowLiveSession", "allowAudioRecording",
            "allowWhiteboardRecording", "allowNoteSending", "frozenAt")
         VALUES ('snap-backfill', '${session.id}', true, false, false, false, NOW())`
      );

      const sql = fs.readFileSync(
        path.join(
          process.cwd(),
          "prisma/migrations/20261218130000_session_consent_snapshot_tombstone/migration.sql"
        ),
        "utf8"
      );
      const statements = sql
        .split("\n")
        .filter((line) => !line.trim().startsWith("--"))
        .join("\n")
        .split(";")
        .map((part) => part.trim())
        .filter((part) => part.length > 0);
      await db.$transaction(async (tx) => {
        for (const statement of statements) {
          await tx.$executeRawUnsafe(statement);
        }
      });

      const rows = await db.$queryRawUnsafe<
        { tombstonedSessionId: string; sessionStartedAt: Date; whiteboardSessionId: string }[]
      >(
        `SELECT "tombstonedSessionId", "sessionStartedAt", "whiteboardSessionId"
           FROM "SessionConsentSnapshot" WHERE id = 'snap-backfill'`
      );
      expect(rows[0]?.tombstonedSessionId).toBe(session.id);
      expect(new Date(rows[0]!.sessionStartedAt).toISOString()).toBe(startedAt.toISOString());
      expect(rows[0]?.whiteboardSessionId).toBe(session.id);

      const dropSql = fs.readFileSync(
        path.join(
          process.cwd(),
          "prisma/migrations/20261220120000_drop_consent_stub_student_id/migration.sql"
        ),
        "utf8"
      );
      const dropStatements = dropSql
        .split("\n")
        .filter((line) => !line.trim().startsWith("--"))
        .join("\n")
        .split(";")
        .map((part) => part.trim())
        .filter((part) => part.length > 0);
      await db.$transaction(async (tx) => {
        for (const statement of dropStatements) {
          await tx.$executeRawUnsafe(statement);
        }
      });
      const columns = await db.$queryRawUnsafe<{ column_name: string }[]>(
        `SELECT column_name FROM information_schema.columns
           WHERE table_name = 'SessionConsentSnapshot' AND column_name = 'tombstonedStudentId'`
      );
      expect(columns).toEqual([]);
      const afterDrop = await db.$queryRawUnsafe<
        { tombstonedSessionId: string; sessionStartedAt: Date }[]
      >(
        `SELECT "tombstonedSessionId", "sessionStartedAt"
           FROM "SessionConsentSnapshot" WHERE id = 'snap-backfill'`
      );
      expect(afterDrop[0]?.tombstonedSessionId).toBe(session.id);
      expect(new Date(afterDrop[0]!.sessionStartedAt).toISOString()).toBe(startedAt.toISOString());
    } finally {
      await db.$disconnect();
      const cleanup = new PrismaClient({ datasources: { db: { url: ADMIN_URL } } });
      try {
        await cleanup.$executeRawUnsafe(
          `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = '${SCRATCH}' AND pid <> pg_backend_pid()`
        );
        await cleanup.$executeRawUnsafe(`DROP DATABASE IF EXISTS ${SCRATCH}`);
      } finally {
        await cleanup.$disconnect();
      }
    }
  }, 60_000);
});
