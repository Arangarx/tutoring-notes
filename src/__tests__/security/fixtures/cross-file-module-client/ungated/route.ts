/**
 * Fixture: POST calls a helper in another file that uses a module-level
 * OpenAI client. No budget gate.
 */

import { spendWithModuleClient } from "./spend";

export async function POST(): Promise<void> {
  await spendWithModuleClient();
}
