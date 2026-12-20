/**
 * One rethrow for Next.js control-flow errors (redirect, notFound).
 * Server-action catches must call this before turning an error into `{ ok: false }`.
 *
 * Uses Next's `unstable_rethrow` when the runtime export is present. Jest files
 * that mock `next/navigation` often omit that export, so the fallback rethrows
 * Next router errors and the mocked `NEXT_REDIRECT` messages those tests throw.
 */
import * as navigation from "next/navigation";
import { isNextRouterError } from "next/dist/client/components/is-next-router-error";

function isMockedRedirect(err: unknown): boolean {
  return err instanceof Error && err.message.startsWith("NEXT_REDIRECT");
}

export function rethrowNextControlFlow(err: unknown): void {
  if (typeof navigation.unstable_rethrow === "function") {
    navigation.unstable_rethrow(err);
    return;
  }
  if (isNextRouterError(err) || isMockedRedirect(err)) throw err;
}
