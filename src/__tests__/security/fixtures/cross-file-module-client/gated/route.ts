/**
 * Fixture: POST gates, then calls a helper in another file that uses a
 * module-level OpenAI client.
 */

import { spendWithModuleClient } from "./spend";
import { assertWithinAiBudget } from "@/lib/observability/cost-events";

export async function POST(): Promise<void> {
  await assertWithinAiBudget("tutor", { surface: "notes" });
  await spendWithModuleClient();
}
