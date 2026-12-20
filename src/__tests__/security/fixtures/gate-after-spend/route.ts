/**
 * Fixture: the budget gate runs after the spend call.
 */

import { generateSessionNote } from "@/lib/ai";
import { assertWithinAiBudget } from "@/lib/observability/cost-events";

export async function POST(): Promise<void> {
  await generateSessionNote({
    studentName: "fixture",
    sessionText: "hello",
  });
  await assertWithinAiBudget("tutor", { surface: "generate_notes" });
}
