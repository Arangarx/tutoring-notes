import os from "node:os";
import path from "node:path";

import { defineConfig, devices } from "@playwright/test";
import dotenv from "dotenv";

import { PREVIEW_BASE_URL, previewExtraHeaders } from "./tests/preview/preview-browser";

/**
 * Real Vercel preview. No webServer, no PLAYWRIGHT_TEST, no local relay.
 * /api/test/* 404s on this deployment (guardPlaywrightTestRoute).
 *
 * Output stays under the OS temp dir so this run does not take
 * $env:TEMP\tn-pw.lock and does not share test-results with the local stack.
 */
dotenv.config({ path: path.resolve(__dirname, ".env") });
delete process.env.PLAYWRIGHT_TEST;

const speechWav = path
  .resolve(__dirname, "tests/fixtures/preview-speech.wav")
  .replace(/\\/g, "/");

const extraHTTPHeaders = previewExtraHeaders();

export default defineConfig({
  testDir: "./tests/preview",
  timeout: 5 * 60 * 1000,
  retries: 0,
  workers: 1,
  fullyParallel: false,
  outputDir: path.join(os.tmpdir(), "tn-preview-playwright"),
  reporter: "list",
  use: {
    baseURL: PREVIEW_BASE_URL,
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
    permissions: ["microphone"],
    ...(extraHTTPHeaders ? { extraHTTPHeaders } : {}),
    launchOptions: {
      // Playwright's default --mute-audio silences the fake capture file.
      ignoreDefaultArgs: ["--mute-audio"],
      args: [
        "--use-fake-ui-for-media-stream",
        "--use-fake-device-for-media-stream",
        `--use-file-for-fake-audio-capture=${speechWav}`,
      ],
    },
  },
  projects: [
    {
      name: "preview-chromium",
      use: {
        ...devices["Desktop Chrome"],
        viewport: { width: 1280, height: 900 },
      },
    },
  ],
});
