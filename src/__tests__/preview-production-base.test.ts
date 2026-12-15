/**
 * @jest-environment node
 *
 * Loading the preview browser with PREVIEW_BASE_URL pointed at production
 * must throw. The old guard exempted that host, so isProductionHost("usemynk.com")
 * stayed false and no test could go red.
 */
import { afterEach, describe, expect, it, jest } from "@jest/globals";

import {
  LEGACY_PRODUCTION_HOST,
  PRODUCTION_CANONICAL_HOST,
} from "@/lib/seo/canonical-host";
const ORIGINAL = process.env.PREVIEW_BASE_URL;

afterEach(() => {
  if (ORIGINAL === undefined) delete process.env.PREVIEW_BASE_URL;
  else process.env.PREVIEW_BASE_URL = ORIGINAL;
  jest.resetModules();
});

function loadPreviewBrowser(): typeof import("../../tests/preview/preview-browser") {
  jest.resetModules();
  let loaded: typeof import("../../tests/preview/preview-browser") | undefined;
  jest.isolateModules(() => {
    loaded = require("../../tests/preview/preview-browser");
  });
  if (!loaded) throw new Error("preview-browser did not load");
  return loaded;
}

describe("PREVIEW_BASE_URL is refused when it is production", () => {
  it.each([
    [`https://${PRODUCTION_CANONICAL_HOST}/`, PRODUCTION_CANONICAL_HOST],
    [`https://www.${PRODUCTION_CANONICAL_HOST}/start`, `www.${PRODUCTION_CANONICAL_HOST}`],
    [`https://${PRODUCTION_CANONICAL_HOST.toUpperCase()}`, PRODUCTION_CANONICAL_HOST],
    [`https://${PRODUCTION_CANONICAL_HOST}./`, PRODUCTION_CANONICAL_HOST],
    [`https://${LEGACY_PRODUCTION_HOST}/`, LEGACY_PRODUCTION_HOST],
  ])("throws at module load for %s", (base, host) => {
    process.env.PREVIEW_BASE_URL = base;
    expect(() => loadPreviewBrowser()).toThrow(host);
  });

  it("throws at module load when PREVIEW_BASE_URL cannot be parsed", () => {
    process.env.PREVIEW_BASE_URL = "not a url";
    expect(() => loadPreviewBrowser()).toThrow("not a url");
  });

  it("still treats those hosts as production when the base is a branch preview", () => {
    process.env.PREVIEW_BASE_URL =
      "https://tutoring-notes-git-feat-org-qol-example.vercel.app";
    const mod = loadPreviewBrowser();
    expect(mod.isProductionHost(PRODUCTION_CANONICAL_HOST)).toBe(true);
    expect(mod.isProductionHost(`${PRODUCTION_CANONICAL_HOST}.`)).toBe(true);
    expect(mod.isProductionHost(`www.${PRODUCTION_CANONICAL_HOST}`)).toBe(true);
    expect(mod.isProductionHost(LEGACY_PRODUCTION_HOST)).toBe(true);
    expect(mod.isProductionHost(`preview.${PRODUCTION_CANONICAL_HOST}`)).toBe(false);
    expect(mod.isProductionHost(new URL(mod.PREVIEW_BASE_URL).hostname)).toBe(false);
  });
});
