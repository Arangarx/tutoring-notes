/**
 * Preview drops Chromium `--mute-audio` so the speech wav reaches the recorder.
 * Playback is muted with the same helper the local config starts from its
 * globalSetup (`scripts/playwright-mute-output.cjs`). The helper only mutes
 * executables under ms-playwright.
 */
const os = require("os");
const path = require("path");
const {
  startPlaywrightOutputMute,
} = require("../../scripts/playwright-mute-output.cjs");

export default async function globalSetup(): Promise<() => void> {
  const stopOutputMute = await startPlaywrightOutputMute({
    logPath: path.join(os.tmpdir(), "tn-preview-playwright", "playwright-mute.log"),
  });
  return () => {
    stopOutputMute();
  };
}
