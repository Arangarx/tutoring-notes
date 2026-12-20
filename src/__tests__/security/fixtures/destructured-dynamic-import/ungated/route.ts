/**
 * Fixture: POST spends through a destructured dynamic import, with no gate.
 */

export async function POST(): Promise<void> {
  const { transcribeChunk } = await import("@/lib/recording/transcribe-chunk");
  await transcribeChunk({
    buffer: Buffer.from("x"),
    filename: "a.webm",
    mimeType: "audio/webm",
    sessionId: "fixture",
    adminUserId: "tutor",
  });
}
