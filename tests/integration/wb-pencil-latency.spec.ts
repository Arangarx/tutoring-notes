/**
 * Smokebook item 3 (PR-01): freedraw latency from the author's pointerup
 * to the other peer's scene containing that stroke.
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
): Promise<void> {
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
  await page.mouse.up();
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

async function waitForPeerFreedraw(
  page: Page,
  role: WbSyncRole,
  beforeIds: ReadonlySet<string>,
  authorFinal: SceneElementSummary,
  t0: number,
): Promise<number> {
  const deadline = t0 + 20_000;
  while (Date.now() < deadline) {
    const summary = await readSceneElementSummary(page, role, {
      type: "freedraw",
      omitDeleted: true,
    });
    const byId = summary.find((element) => element.id === authorFinal.id);
    if (byId && matchesFinished(byId, authorFinal)) return Date.now() - t0;
    const byShape = summary.find(
      (element) => !beforeIds.has(element.id) && element.id !== authorFinal.id && matchesFinished(element, authorFinal),
    );
    if (!byId && byShape) return Date.now() - t0;
    await page.waitForTimeout(POLL_MS);
  }
  throw new Error(`${role} did not receive the author's finished freedraw within 20s of pointerup`);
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
            await drawPencil(authorPage, author, i);
            const t0 = Date.now();
            const authorFinal = await readFinishedFreedraw(authorPage, author, authorBefore);
            const ms = await waitForPeerFreedraw(peerPage, peer, peerBefore, authorFinal, t0);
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
