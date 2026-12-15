import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";

import { expect } from "@playwright/test";

import speech from "../fixtures/preview-speech.json";

/**
 * The wav script is the source of the spoken sentence. The json stores that
 * sentence plus the sha256 the script wrote. A hand-edited sentence, or a wav
 * left behind after the sentence changed, fails this before any browser work.
 */
export function assertPreviewSpeechFixture(): void {
  const scriptPath = path.resolve(__dirname, "../../scripts/make-preview-speech-wav.ps1");
  const script = readFileSync(scriptPath, "utf8");
  const match = script.match(/^\$sentence = "([^"]+)"\s*$/m);
  expect(match?.[1], "make-preview-speech-wav.ps1 embeds $sentence").toBeTruthy();
  expect(speech.sentence).toBe(match?.[1]);
  const hash = createHash("sha256").update(speech.sentence, "utf8").digest("hex");
  expect(speech.sentenceSha256).toBe(hash);
  expect(speech.keywords[0]).toBe("quadratic");
  expect(speech.canary).toBe("Zanzibar");
  expect(speech.sentence.toLowerCase()).toContain(speech.canary.toLowerCase());
  for (const keyword of speech.keywords) {
    expect(speech.sentence.toLowerCase()).toContain(keyword.toLowerCase());
  }
}
