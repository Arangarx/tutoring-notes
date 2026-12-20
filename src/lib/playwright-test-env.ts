/**
 * Playwright harness env predicates. Kept free of `next/server` so modules
 * that auth and rate-limit load in Jest jsdom can ask whether the harness
 * is on without pulling in the Request global.
 *
 * Production deploys must hard-404 test routes even if Playwright sentinels leak.
 */
export function isPlaywrightTestProductionLocked(): boolean {
  return (
    process.env.NODE_ENV === "production" ||
    process.env.VERCEL_ENV === "production"
  );
}

/**
 * The ONE test-gate predicate: the Playwright sentinel is set AND this is not a
 * production runtime. `next start` (what `npm run test:prod-shape` runs) is
 * NODE_ENV=production, so every gate built on this is closed there even if a
 * sentinel leaks into the environment. The blob harness and the test seams
 * (`src/lib/test-seams.ts`) both compose it; nothing re-derives it.
 */
export function isPlaywrightTestEnvEnabled(): boolean {
  return (
    !isPlaywrightTestProductionLocked() && process.env.PLAYWRIGHT_TEST === "1"
  );
}
