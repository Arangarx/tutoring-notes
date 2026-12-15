import path from "node:path";

const PW_FAKE_MIC_WAV = path
  .resolve(__dirname, "../fixtures/pw-fake-mic.wav")
  .replace(/\\/g, "/");

/**
 * Chromium fake-device launch args. `wavPath` is the file the fake mic loops.
 * Local projects pass the tone in `tests/fixtures/pw-fake-mic.wav`. The preview
 * config passes the speech wav.
 */
export function fakeMediaCaptureArgs(wavPath: string): string[] {
  const normalized = wavPath.replace(/\\/g, "/");
  return [
    "--use-fake-ui-for-media-stream",
    "--use-fake-device-for-media-stream",
    `--use-file-for-fake-audio-capture=${normalized}`,
  ];
}

/** Local Playwright projects: fake UI, fake device, and the shared tone file. */
export const PW_FAKE_MEDIA_ARGS = fakeMediaCaptureArgs(PW_FAKE_MIC_WAV);
