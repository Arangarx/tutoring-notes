/**
 * One rethrow for Next.js control-flow errors (redirect, notFound).
 * Server-action catches must call this before turning an error into `{ ok: false }`.
 */
import { unstable_rethrow } from "next/navigation";

export function rethrowNextControlFlow(err: unknown): void {
  unstable_rethrow(err);
}
