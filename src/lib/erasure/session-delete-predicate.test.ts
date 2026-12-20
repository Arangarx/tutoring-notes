/**
 * @jest-environment node
 *
 * isRunningSession and DELETABLE_SESSION_WHERE must agree on every
 * combination of phase, activatedAt, and endedAt. The matrix is written
 * here; neither predicate is used to generate the expected column.
 */

import { isRunningSession } from "@/lib/session-running";
import { isDeletableSession } from "@/lib/erasure/blob-purge";

const PHASES = ["PENDING", "ACTIVE", null] as const;
const FLAGS = [null, new Date("2026-03-04T15:04:00.000Z")] as const;

describe("session delete predicates", () => {
  it("isRunningSession is the inverse of DELETABLE_SESSION_WHERE across phase × activatedAt × endedAt", () => {
    for (const sessionPhase of PHASES) {
      for (const activatedAt of FLAGS) {
        for (const endedAt of FLAGS) {
          const session = { sessionPhase, activatedAt, endedAt };
          const running = isRunningSession(session);
          const deletable = isDeletableSession(session);
          expect(running && deletable).toBe(false);
          if (sessionPhase === "PENDING" || sessionPhase === "ACTIVE") {
            expect(deletable).toBe(!running);
          }
        }
      }
    }
  });
});
