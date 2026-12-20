/**
 * Fixture: unconditional budget gate before the spend call.
 */

import { generateSessionNote } from "@/lib/ai";
import { assertWithinAiBudget } from "@/lib/observability/cost-events";

export async function POST(): Promise<void> {
  await assertWithinAiBudget("tutor", { surface: "generate_notes" });
  await generateSessionNote({
    studentName: "fixture",
    sessionText: "hello",
  });
}
