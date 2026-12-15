/**
 * Smokebook item 3 (PR-01): freedraw latency from the author's pointerup
 * to the other peer's scene containing that stroke.
 * Author settle and peer arrival are polled together. The sample is
 * pointerup → peer render, not pointerup → author settled → then peer.
 *
 * Local hermetic relay. p95 must stay under 1500ms in each direction.
 * `TN_PENCIL_RELAY_DELAY_MS` delays relay frames on the test side
 * (Playwright routeWebSocket) so the budget can be shown to fail
 * without touching product sync code. Leave it unset.
 *
 * Gate: npx playwright test tests/integration/wb-pencil-latency.spec.ts --project=wb-regression
 */
import type { BrowserContext, Page } from "@playwright/test";

import { test, expect } from "./fixtures";
import { TAG } from "../test-tags";
import {
  canvasMountTestId,
  openTutorAndStudent,
  pageForRole,
  peerOf,
  readSceneElementSummary,
  seedWbLiveSyncSession,
  selectStripTool,
  type SceneElementSummary,
  type WbSyncRole,
} from "./whiteboard-live-sync.helpers";

const LATENCY_TAGS = [TAG.WB_STROKES, TAG.WB_SYNC] as const;

const STROKE_COUNT = 10;
const P95_BUDGET_MS = 1500;
const POLL_MS = 30;

/** Test-only relay delay. Unset in the real gate. */
const RELAY_DELAY_MS = Number(process.env.TN_PENCIL_RELAY_DELAY_MS ?? "0");

function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) throw new Error("no samples");
  const idx = (sorted.length - 1) * p;
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  if (lo === hi) return sorted[lo]!;
  const w = idx - lo;
  return sorted[lo]! * (1 - w) + sorted[hi]! * w;
}

function summarize(samples: readonly number[]): { min: number; median: number; p95: number } {
  const sorted = [...samples].sort((a, b) => a - b);
  return {
    min: sorted[0]!,
    median: percentile(sorted, 0.5),
    p95: percentile(sorted, 0.95),
  };
}

function freedrawOk(element: SceneElementSummary): boolean {
  return element.type === "freedraw" && !element.isDeleted && Math.abs(element.width) > 1 && Math.abs(element.height) > 1;
}

/** Point count and bounds of the author's finished stroke. Ids may or may not sync. */
function matchesFinished(peer: SceneElementSummary, author: SceneElementSummary): boolean {
  if (!freedrawOk(peer)) return false;
  const pointTol = 1;
  const boundTol = 4;
  return (
    Math.abs(peer.pointCount - author.pointCount) <= pointTol &&
    Math.abs(peer.x - author.x) <= boundTol &&
    Math.abs(peer.y - author.y) <= boundTol &&
    Math.abs(peer.width - author.width) <= boundTol &&
    Math.abs(peer.height - author.height) <= boundTol
  );
}

async function delayRelay(context: BrowserContext): Promise<void> {
  if (!Number.isFinite(RELAY_DELAY_MS) || RELAY_DELAY_MS <= 0) return;
  await context.routeWebSocket(/socket\.io/, (ws) => {
    const server = ws.connectToServer();
    ws.onMessage((message) => {
      server.send(message);
    });
    server.onMessage((message) => {
      setTimeout(() => {
        try {
          ws.send(message);
        } catch {
          /* The page may already be closed when a delayed frame is due. */
        }
      }, RELAY_DELAY_MS);
    });
  });
}

async function drawPencil(
  page: Page,
  role: WbSyncRole,
  index: number
): Promise<number> {
  const canvas = page.locator(`[data-testid="${canvasMountTestId(role)}"] canvas`).first();
  await canvas.waitFor({ state: "visible", timeout: 30_000 });
  const box = await canvas.boundingBox();
  if (!box) throw new Error(`${role} canvas has no bounding box`);
  const yFrac = 0.12 + index * 0.065;
  const x0 = box.x + box.width * 0.22;
  const y0 = box.y + box.height * yFrac;
  const x1 = box.x + box.width * 0.58;
  const y1 = box.y + box.height * (yFrac + 0.06);
  await page.mouse.move(x0, y0);
  await page.mouse.down();
  await page.mouse.move(x1, y1, { steps: 8 });
  await page.evaluate(() => {
    const target = window as Window & { __tnPencilPointerUpAt?: number };
    target.__tnPencilPointerUpAt = 0;
    document.addEventListener(
      "pointerup",
      () => {
        target.__tnPencilPointerUpAt = Date.now();
      },
      { capture: true, once: true }
    );
  });
  await page.mouse.up();
  const pointerUpAt = await page.evaluate(
    () => (window as Window & { __tnPencilPointerUpAt?: number }).__tnPencilPointerUpAt ?? 0
  );
  if (!pointerUpAt) throw new Error(`${role} pointerup timestamp was not recorded`);
  return pointerUpAt;
}

function peerHasFinished(
  summary: readonly SceneElementSummary[],
  beforeIds: ReadonlySet<string>,
  authorFinal: SceneElementSummary
): boolean {
  const byId = summary.find((element) => element.id === authorFinal.id);
  if (byId && matchesFinished(byId, authorFinal)) return true;
  const byShape = summary.find(
    (element) =>
      !beforeIds.has(element.id) &&
      element.id !== authorFinal.id &&
      matchesFinished(element, authorFinal)
  );
  return !byId && Boolean(byShape);
}

async function readFinishedFreedraw(
  page: Page,
  role: WbSyncRole,
  beforeIds: ReadonlySet<string>,
): Promise<SceneElementSummary> {
  const deadline = Date.now() + 5_000;
  let previous: SceneElementSummary | null = null;
  while (Date.now() < deadline) {
    const summary = await readSceneElementSummary(page, role, {
      type: "freedraw",
      omitDeleted: true,
    });
    const created = summary.filter((element) => !beforeIds.has(element.id) && freedrawOk(element));
    const best =
      created.length === 0
        ? null
        : created.reduce((chosen, element) =>
            element.pointCount >= chosen.pointCount ? element : chosen,
          );
    if (
      best &&
      previous &&
      previous.id === best.id &&
      previous.pointCount === best.pointCount &&
      previous.width === best.width &&
      previous.height === best.height
    ) {
      return best;
    }
    previous = best;
    await page.waitForTimeout(POLL_MS);
  }
  throw new Error(`${role} did not finish a freedraw after pointerup`);
}

test.describe("pencil freedraw peer latency", { tag: [...LATENCY_TAGS] }, () => {
  test(
    "p95 from pointerup to the other peer's freedraw stays under 1500ms in both directions",
    { tag: [...LATENCY_TAGS] },
    async ({ browser }) => {
      test.setTimeout(360_000);
      const session = await seedWbLiveSyncSession();
      const peers = await openTutorAndStudent(browser, session, {
        prepareContext: delayRelay,
      });
      try {
        const report: Record<string, { min: number; median: number; p95: number; samples: number[] }> = {};
        for (const author of ["tutor", "student"] as const) {
          const peer = peerOf(author);
          const authorPage = pageForRole(peers, author);
          const peerPage = pageForRole(peers, peer);
          await selectStripTool(authorPage, "Pencil (P)");
          const samples: number[] = [];
          for (let i = 0; i < STROKE_COUNT; i++) {
            const authorBefore = new Set(
              (await readSceneElementSummary(authorPage, author, { omitDeleted: true })).map(
                (element) => element.id,
              ),
            );
            const peerBefore = new Set(
              (await readSceneElementSummary(peerPage, peer, { omitDeleted: true })).map(
                (element) => element.id,
              ),
            );
            const pointerUpAt = await drawPencil(authorPage, author, i);
            let authorFinal: SceneElementSummary | null = null;
            let authorSettledAt = 0;
            let authorError: Error | null = null;
            const authorTask = readFinishedFreedraw(authorPage, author, authorBefore).then(
              async (element) => {
                authorFinal = element;
                authorSettledAt = await authorPage.evaluate(() => Date.now());
              },
              (error: unknown) => {
                authorError = error instanceof Error ? error : new Error(String(error));
              }
            );
            const snapshots: { at: number; summary: SceneElementSummary[] }[] = [];
            let peerAt: number | null = null;
            const deadline = pointerUpAt + 20_000;
            while (Date.now() < deadline) {
              const summary = await readSceneElementSummary(peerPage, peer, {
                type: "freedraw",
                omitDeleted: true,
              });
              const at = await peerPage.evaluate(() => Date.now());
              snapshots.push({ at, summary });
              if (authorError) throw authorError;
              if (authorFinal) {
                const finished = authorFinal;
                const earlier = snapshots.find((snap) =>
                  peerHasFinished(snap.summary, peerBefore, finished)
                );
                if (earlier) {
                  peerAt = earlier.at;
                  break;
                }
              }
              await peerPage.waitForTimeout(POLL_MS);
            }
            await authorTask;
            if (authorError) throw authorError;
            if (!authorFinal) {
              throw new Error(`${author} did not finish a freedraw after pointerup`);
            }
            if (peerAt == null) {
              throw new Error(
                `${peer} did not receive the author's finished freedraw within 20s of pointerup`
              );
            }
            const ms = peerAt - pointerUpAt;
            const authorSettle = authorSettledAt - pointerUpAt;
            const inflated = Math.max(peerAt, authorSettledAt) - pointerUpAt;
            // eslint-disable-next-line no-console
            console.log(
              `[pencil-latency] ${author}→${peer} stroke=${i} pointerup→peer=${ms} authorSettle=${authorSettle} oldStyleFloor=${inflated}`
            );
            expect(ms).toBeGreaterThanOrEqual(0);
            expect(inflated).toBeGreaterThanOrEqual(ms);
            samples.push(ms);
          }
          const stats = summarize(samples);
          report[`${author}→${peer}`] = { ...stats, samples };
          // eslint-disable-next-line no-console
          console.log(
            `[pencil-latency] ${author}→${peer} min=${stats.min} median=${Math.round(stats.median)} p95=${Math.round(stats.p95)} samples=${samples.join(",")}`
          );
          expect(stats.p95, `${author}→${peer} p95`).toBeLessThan(P95_BUDGET_MS);
        }
        expect(Object.keys(report)).toEqual(["tutor→student", "student→tutor"]);
      } finally {
        await peers.close();
      }
    }
  );
});
