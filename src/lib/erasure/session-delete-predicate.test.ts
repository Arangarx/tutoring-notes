/**
 * @jest-environment node
 *
 * DELETABLE_SESSION_WHERE is the Prisma encoding of the idle rule.
 * The expected column is written here from the matrix, not from the
 * WHERE clause or from isRunningSession. sessionPhase is a required
 * enum, so null is not a legal column value.
 *
 * DB: tutoring_notes_test via jest.global-setup.ts (PW_DB_NAME wins).
 */

import { db } from "@/lib/db";
import { isRunningSession } from "@/lib/session-running";
import { DELETABLE_SESSION_WHERE } from "@/lib/erasure/blob-purge";
import { uniq } from "../../__tests__/helpers/unique-test-token";

const PHASES = ["PENDING", "ACTIVE"] as const;
const FLAGS = [null, new Date("2026-03-04T15:04:00.000Z")] as const;

/** Hand-written: ended rows are idle; a never-started PENDING room is idle. */
function expectedDeletable(row: {
  sessionPhase: (typeof PHASES)[number];
  activatedAt: Date | null;
  endedAt: Date | null;
}): boolean {
  if (row.endedAt != null) return true;
  return row.sessionPhase === "PENDING" && row.activatedAt == null;
}

describe("session delete predicates", () => {
  afterAll(async () => {
    await db.$disconnect();
  });

  it("DELETABLE_SESSION_WHERE matches the hand-written matrix and isRunningSession is its inverse", async () => {
    const tutor = await db.adminUser.create({
      data: {
        email: `${uniq("tutor")}@example.com`,
        role: "TUTOR",
        approvalStatus: "APPROVED",
      },
    });
    const student = await db.student.create({
      data: { name: `Learner ${uniq()}`, adminUserId: tutor.id },
    });

    const created: {
      id: string;
      sessionPhase: (typeof PHASES)[number];
      activatedAt: Date | null;
      endedAt: Date | null;
    }[] = [];

    for (const sessionPhase of PHASES) {
      for (const activatedAt of FLAGS) {
        for (const endedAt of FLAGS) {
          const session = await db.whiteboardSession.create({
            data: {
              adminUserId: tutor.id,
              studentId: student.id,
              consentAcknowledged: true,
              eventsBlobUrl: "https://placeholder.example/events.json",
              sessionPhase,
              activatedAt,
              endedAt,
            },
          });
          created.push({
            id: session.id,
            sessionPhase,
            activatedAt,
            endedAt,
          });
        }
      }
    }

    const deletableIds = new Set(
      (
        await db.whiteboardSession.findMany({
          where: { id: { in: created.map((row) => row.id) }, ...DELETABLE_SESSION_WHERE },
          select: { id: true },
        })
      ).map((row) => row.id)
    );

    for (const row of created) {
      const expected = expectedDeletable(row);
      expect(deletableIds.has(row.id)).toBe(expected);
      expect(isRunningSession(row)).toBe(!expected);
    }
  });
});
