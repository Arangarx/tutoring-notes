/**
 * Fixture helper: module-level OpenAI client lives in this file, not the route.
 */

import OpenAI from "openai";

const client: { chat: { completions: { create: (args: unknown) => Promise<unknown> } } } =
  new OpenAI({ apiKey: "fixture" }) as never;

export async function spendWithModuleClient(): Promise<void> {
  await client.chat.completions.create({
    model: "gpt-4o-mini",
    messages: [{ role: "user", content: "fixture" }],
  });
  const { assertWithinAiBudget } = await import("@/lib/observability/cost-events");
  await assertWithinAiBudget("tutor", { surface: "notes" });
}
