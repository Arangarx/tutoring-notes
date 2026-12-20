/**
 * Fixture: POST spends through a .then binding-pattern callback, with no gate.
 */

export async function POST(): Promise<void> {
  await import("@/lib/recording/transcribe-chunk").then(({ transcribeChunk }) =>
    transcribeChunk({
      buffer: Buffer.from("x"),
      filename: "a.webm",
      mimeType: "audio/webm",
      sessionId: "fixture",
      adminUserId: "tutor",
    })
  );
}
