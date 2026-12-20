import { NextRequest, NextResponse } from "next/server";
import {
  isPlaywrightTestEnvEnabled,
  isPlaywrightTestProductionLocked,
} from "@/lib/playwright-test-env";

export {
  isPlaywrightTestEnvEnabled,
  isPlaywrightTestProductionLocked,
};

/**
 * Canonical gate for `/api/test/whiteboard/*` Playwright helpers.
 * Returns a response when the request must be rejected; `null` when allowed.
 */
export function guardPlaywrightTestRoute(
  req: NextRequest
): NextResponse | null {
  if (!isPlaywrightTestEnvEnabled()) {
    return NextResponse.json({ error: "Not found" }, { status: 404 });
  }

  const secret = process.env.PLAYWRIGHT_TEST_SECRET;
  if (!secret) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  const auth = req.headers.get("authorization");
  if (auth !== `Bearer ${secret}`) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  return null;
}
