/**
 * Unit tests for src/lib/recording/transcribe-chunk.ts
 *
 * Tests:
 *  1. Happy path — primary model returns good transcript.
 *  2. Silence drop — empty or hallucination is stored as '' and whisper-1 is not called.
 *     whisper-1 is only a primary-API-error fallback, and its text is dropped
 *     when it matches the same predicate.
 *  3. Split path — oversized buffer triggers ffmpeg split, parts assembled.
 *  4. Missing API key — returns error without calling API.
 *  5. Retry on 429 then success.
 *  6. API failure after retries — returns error.
 *  7. ffmpeg split failure on oversized buffer — returns error.
 */

import { APIError, RateLimitError } from "openai";

const mockTranscriptionsCreate = jest.fn();

jest.mock("openai", () => {
  const actual = jest.requireActual<typeof import("openai")>("openai");
  return {
    ...actual,
    __esModule: true,
    default: jest.fn().mockImplementation(() => ({
      audio: {
        transcriptions: {
          create: mockTranscriptionsCreate,
        },
      },
    })),
    toFile: jest.fn().mockImplementation(
      async (buffer: Buffer, filename: string, opts: Record<string, string>) => ({
        buffer,
        name: filename,
        type: opts?.type ?? "audio/webm",
        async arrayBuffer() {
          return Uint8Array.from(buffer).buffer;
        },
      })
    ),
  };
});

jest.mock("@/lib/env", () => ({
  env: { OPENAI_API_KEY: "sk-test-key" },
}));

jest.mock("@/lib/observability/cost-events", () => ({
  estimateCostUsd: jest.fn().mockReturnValue(0.001),
  logCostEvent: jest.fn().mockResolvedValue(undefined),
}));

jest.mock("@/lib/transcribe-ffmpeg", () => ({
  splitAudioIntoWhisperParts: jest.fn(),
  probeAudioBufferDurationSeconds: jest.fn(),
}));

import { probeAudioBufferDurationSeconds, splitAudioIntoWhisperParts } from "@/lib/transcribe-ffmpeg";
import { transcribeChunk, TRANSCRIBE_PRIMARY_MODEL, TRANSCRIBE_FALLBACK_MODEL } from "@/lib/recording/transcribe-chunk";
import { estimateCostUsd, logCostEvent } from "@/lib/observability/cost-events";
import {
  WHISPER_CONSERVATIVE_BYTES_PER_SECOND,
  WHISPER_MAX_BYTES,
  WHISPER_TARGET_CHUNK_SECONDS,
} from "@/lib/transcribe-constants";

const mockSplit = splitAudioIntoWhisperParts as jest.MockedFunction<typeof splitAudioIntoWhisperParts>;
const mockProbe = probeAudioBufferDurationSeconds as jest.MockedFunction<
  typeof probeAudioBufferDurationSeconds
>;

const SMALL_BUFFER = Buffer.alloc(1024, 0xaa);
const SESSION_ID = "test-session-123";
const rateLimitHeaders = new Headers();

describe("transcribeChunk", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockTranscriptionsCreate.mockReset();
    // Default: split returns the original buffer as a single part.
    mockSplit.mockImplementation(async (buffer, filename, mimeType) => [
      { buffer, filename, mimeType: mimeType.split(";")[0].trim() },
    ]);
    // Default: ffmpeg probe supplies duration (primary json path omits API duration).
    mockProbe.mockResolvedValue(30.5);
  });

  // -------------------------------------------------------------------------
  // 1. Happy path — primary model
  // -------------------------------------------------------------------------
  test("happy path: returns transcript and durationMs from primary model", async () => {
    mockProbe.mockResolvedValueOnce(30.5);
    mockTranscriptionsCreate.mockResolvedValue({
      text: "  Reviewed quadratic formula today.  ",
    });

    const result = await transcribeChunk({
      buffer: SMALL_BUFFER,
      filename: "chunk.webm",
      mimeType: "audio/webm",
      sessionId: SESSION_ID,
    });

    expect("error" in result).toBe(false);
    if (!("error" in result)) {
      expect(result.transcript).toBe("Reviewed quadratic formula today.");
      expect(result.durationMs).toBe(30500);
      expect(result.modelUsed).toBe(TRANSCRIBE_PRIMARY_MODEL);
    }
    expect(mockTranscriptionsCreate).toHaveBeenCalledTimes(1);
    expect(mockTranscriptionsCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        model: TRANSCRIBE_PRIMARY_MODEL,
        response_format: "json",
        language: "en",
      })
    );
  });

  // -------------------------------------------------------------------------
  // 2. Silence drop — do not store a whisper-1 retry of junk
  // -------------------------------------------------------------------------
  test("primary empty transcript is stored as '' and whisper-1 is not called", async () => {
    mockProbe.mockResolvedValueOnce(8);
    mockTranscriptionsCreate.mockResolvedValueOnce({ text: "" });

    const result = await transcribeChunk({
      buffer: SMALL_BUFFER,
      filename: "chunk.webm",
      mimeType: "audio/webm",
      sessionId: SESSION_ID,
    });

    expect(result).toMatchObject({ transcript: "" });
    expect(mockTranscriptionsCreate).toHaveBeenCalledTimes(1);
    expect(mockTranscriptionsCreate.mock.calls[0][0].model).toBe(TRANSCRIBE_PRIMARY_MODEL);
  });

  test("primary 'Thanks for watching!' is stored as '' and whisper-1 is not called", async () => {
    const logSpy = jest.spyOn(console, "log").mockImplementation(() => undefined);
    mockProbe.mockResolvedValueOnce(12);
    mockTranscriptionsCreate
      .mockResolvedValueOnce({ text: "Thanks for watching!" })
      .mockResolvedValueOnce({ text: "5.5mm 6mm 7mm should not be stored", duration: 12 });

    const result = await transcribeChunk({
      buffer: SMALL_BUFFER,
      filename: "chunk.webm",
      mimeType: "audio/webm",
      sessionId: SESSION_ID,
    });

    expect(result).toMatchObject({ transcript: "" });
    expect(mockTranscriptionsCreate).toHaveBeenCalledTimes(1);
    expect(logSpy).toHaveBeenCalledWith(
      expect.stringContaining(
        `[txc] wbsid=${SESSION_ID} action=silence_dropped part=1/1 reason=phrase`
      )
    );
    logSpy.mockRestore();
  });

  test("primary API error falls back to whisper-1, then drops a number-unit hallucination", async () => {
    mockProbe.mockResolvedValueOnce(12);
    mockTranscriptionsCreate
      .mockRejectedValueOnce(new APIError(400, { message: "bad" }, "bad audio", new Headers()))
      .mockResolvedValueOnce({ text: "5.5mm 6mm 7mm", duration: 12 });

    const result = await transcribeChunk({
      buffer: SMALL_BUFFER,
      filename: "chunk.webm",
      mimeType: "audio/webm",
      sessionId: SESSION_ID,
    });

    expect(result).toMatchObject({ transcript: "" });
    expect("error" in result).toBe(false);
    expect(mockTranscriptionsCreate).toHaveBeenCalledTimes(2);
    expect(mockTranscriptionsCreate.mock.calls[1][0]).toMatchObject({
      model: TRANSCRIBE_FALLBACK_MODEL,
      language: "en",
    });
  });

  test("primary API error falls back to whisper-1, then drops a CJK hallucination", async () => {
    mockProbe.mockResolvedValueOnce(9);
    mockTranscriptionsCreate
      .mockRejectedValueOnce(new APIError(400, { message: "bad" }, "bad audio", new Headers()))
      .mockResolvedValueOnce({
        text: "如果您的電話沒有充電,請先關機。",
        duration: 9,
      });

    const result = await transcribeChunk({
      buffer: SMALL_BUFFER,
      filename: "chunk.webm",
      mimeType: "audio/webm",
      sessionId: SESSION_ID,
    });

    expect(result).toMatchObject({ transcript: "" });
    expect(mockTranscriptionsCreate).toHaveBeenCalledTimes(2);
  });

  test("primary API error keeps real whisper-1 speech", async () => {
    mockProbe.mockResolvedValueOnce(20);
    mockTranscriptionsCreate
      .mockRejectedValueOnce(new APIError(400, { message: "bad" }, "bad audio", new Headers()))
      .mockResolvedValueOnce({
        text: "trigonometric functions work again, finally. The log of x.",
        duration: 20,
      });

    const result = await transcribeChunk({
      buffer: SMALL_BUFFER,
      filename: "chunk.webm",
      mimeType: "audio/webm",
      sessionId: SESSION_ID,
    });

    expect(result).toMatchObject({
      transcript: "trigonometric functions work again, finally. The log of x.",
      modelUsed: TRANSCRIBE_FALLBACK_MODEL,
    });
    expect(mockTranscriptionsCreate).toHaveBeenCalledTimes(2);
  });

  test("mixed parts keep real speech and drop the junk part", async () => {
    mockSplit.mockResolvedValueOnce([
      { buffer: Buffer.alloc(8, 0x01), filename: "chunk-part1.webm", mimeType: "audio/webm" },
      { buffer: Buffer.alloc(8, 0x02), filename: "chunk-part2.webm", mimeType: "audio/webm" },
    ]);
    mockProbe.mockResolvedValueOnce(15).mockResolvedValueOnce(10);
    mockTranscriptionsCreate
      .mockResolvedValueOnce({
        text: "trigonometric functions work again, finally. The log of x.",
      })
      .mockResolvedValueOnce({ text: "Thanks for watching!" })
      .mockResolvedValueOnce({ text: "5.5mm 6mm 7mm", duration: 10 });

    const result = await transcribeChunk({
      buffer: SMALL_BUFFER,
      filename: "chunk.webm",
      mimeType: "audio/webm",
      sessionId: SESSION_ID,
    });

    expect(result).toMatchObject({
      transcript: "trigonometric functions work again, finally. The log of x.",
    });
    // One create() per part. The junk part must not trigger whisper-1.
    expect(mockTranscriptionsCreate).toHaveBeenCalledTimes(2);
    expect(mockTranscriptionsCreate.mock.calls.map((c) => c[0].model)).toEqual([
      TRANSCRIBE_PRIMARY_MODEL,
      TRANSCRIBE_PRIMARY_MODEL,
    ]);
  });

  // -------------------------------------------------------------------------
  // 3. Split path — buffer exceeds limit
  // -------------------------------------------------------------------------
  test("split: oversized buffer is split and transcripts assembled in order", async () => {
    mockSplit.mockResolvedValueOnce([
      { buffer: Buffer.alloc(8, 0x01), filename: "chunk-part1.webm", mimeType: "audio/webm" },
      { buffer: Buffer.alloc(8, 0x02), filename: "chunk-part2.webm", mimeType: "audio/webm" },
    ]);
    mockProbe.mockResolvedValueOnce(15).mockResolvedValueOnce(20);
    mockTranscriptionsCreate
      .mockResolvedValueOnce({ text: "Part one content." })
      .mockResolvedValueOnce({ text: "Part two content." });

    const bigBuffer = Buffer.alloc(WHISPER_MAX_BYTES + 1, 0);
    const result = await transcribeChunk({
      buffer: bigBuffer,
      filename: "long-chunk.webm",
      mimeType: "audio/webm",
      sessionId: SESSION_ID,
    });

    expect("error" in result).toBe(false);
    if (!("error" in result)) {
      expect(result.transcript).toBe("Part one content.\n\nPart two content.");
      expect(result.durationMs).toBe(35000);
    }
    expect(mockTranscriptionsCreate).toHaveBeenCalledTimes(2);
  });

  // -------------------------------------------------------------------------
  // 4. Missing API key
  // -------------------------------------------------------------------------
  test("returns error when OPENAI_API_KEY is absent", async () => {
    jest.resetModules();
    jest.doMock("@/lib/env", () => ({ env: {} }));
    jest.doMock("openai", () => ({
      __esModule: true,
      default: jest.fn().mockImplementation(() => ({
        audio: { transcriptions: { create: mockTranscriptionsCreate } },
      })),
      toFile: jest.fn(),
    }));
    jest.doMock("@/lib/transcribe-ffmpeg", () => ({
      splitAudioIntoWhisperParts: jest.fn(),
    }));
    jest.doMock("@/lib/observability/cost-events", () => ({
      estimateCostUsd: jest.fn(),
      logCostEvent: jest.fn().mockResolvedValue(undefined),
    }));
    jest.doMock("@/lib/whisper-guardrails", () => ({
      looksLikeSilenceHallucination: jest.fn().mockReturnValue(false),
    }));

    const { transcribeChunk: noKeyFn } = await import("@/lib/recording/transcribe-chunk");
    const result = await noKeyFn({
      buffer: SMALL_BUFFER,
      filename: "chunk.webm",
      mimeType: "audio/webm",
      sessionId: SESSION_ID,
    });

    expect(result).toMatchObject({ error: expect.stringContaining("OPENAI_API_KEY") });
    expect(mockTranscriptionsCreate).not.toHaveBeenCalled();
  });

  // -------------------------------------------------------------------------
  // 5. Retry on rate-limit then success
  // -------------------------------------------------------------------------
  test(
    "retries on RateLimitError then succeeds",
    async () => {
      mockProbe.mockResolvedValueOnce(10);
      mockTranscriptionsCreate
        .mockRejectedValueOnce(new RateLimitError(429, { message: "limit" }, "limit", rateLimitHeaders))
        .mockResolvedValueOnce({ text: "Eventually works." });

      const result = await transcribeChunk({
        buffer: SMALL_BUFFER,
        filename: "chunk.webm",
        mimeType: "audio/webm",
        sessionId: SESSION_ID,
      });

      expect("error" in result).toBe(false);
      if (!("error" in result)) {
        expect(result.transcript).toBe("Eventually works.");
      }
      expect(mockTranscriptionsCreate).toHaveBeenCalledTimes(2);
    },
    10_000
  );

  // -------------------------------------------------------------------------
  // 6. API failure after exhausting retries
  // -------------------------------------------------------------------------
  test(
    "returns error after exhausting retries",
    async () => {
      mockTranscriptionsCreate.mockRejectedValue(
        new RateLimitError(429, { message: "limit" }, "limit", rateLimitHeaders)
      );

      const result = await transcribeChunk({
        buffer: SMALL_BUFFER,
        filename: "chunk.webm",
        mimeType: "audio/webm",
        sessionId: SESSION_ID,
      });

      expect("error" in result).toBe(true);
      if ("error" in result) {
        expect(result.error).toMatch(/failed|limit/i);
      }
    },
    20_000
  );

  // -------------------------------------------------------------------------
  // 7. ffmpeg split failure on oversized buffer
  // -------------------------------------------------------------------------
  test("returns error when ffmpeg split fails on oversized buffer", async () => {
    mockSplit.mockRejectedValueOnce(new Error("ffmpeg exited 1"));
    const bigBuffer = Buffer.alloc(WHISPER_MAX_BYTES + 1, 0);

    const result = await transcribeChunk({
      buffer: bigBuffer,
      filename: "big.webm",
      mimeType: "audio/webm",
      sessionId: SESSION_ID,
    });

    expect("error" in result).toBe(true);
    if ("error" in result) {
      expect(result.error).toMatch(/ffmpeg|split/i);
    }
    expect(mockTranscriptionsCreate).not.toHaveBeenCalled();
  });

  // -------------------------------------------------------------------------
  // 8. Null durationMs when API omits duration
  // -------------------------------------------------------------------------
  test("returns null durationMs when API omits duration and ffmpeg probe fails", async () => {
    mockProbe.mockResolvedValueOnce(null);
    mockTranscriptionsCreate.mockResolvedValue({ text: "Hello." });

    const result = await transcribeChunk({
      buffer: SMALL_BUFFER,
      filename: "chunk.webm",
      mimeType: "audio/webm",
      sessionId: SESSION_ID,
    });

    expect("error" in result).toBe(false);
    if (!("error" in result)) {
      expect(result.durationMs).toBeNull();
    }
    const actual = jest.requireActual(
      "@/lib/observability/cost-events"
    ) as typeof import("@/lib/observability/cost-events");
    jest.mocked(estimateCostUsd).mockImplementation((input) => actual.estimateCostUsd(input));
    mockProbe.mockResolvedValueOnce(null);
    mockTranscriptionsCreate.mockResolvedValue({ text: "Hello again." });
    const large = Buffer.alloc(500_000, 1);
    const billed = await transcribeChunk({
      buffer: large,
      filename: "chunk.webm",
      mimeType: "audio/webm",
      sessionId: SESSION_ID,
    });
    expect("error" in billed).toBe(false);
    if (!("error" in billed)) expect(billed.durationMs).toBeNull();
    const logged = jest.mocked(logCostEvent).mock.calls.at(-1)?.[0] as {
      audioSeconds?: number;
      estimatedCostUsd?: number;
    };
    expect(logged.estimatedCostUsd).toBeGreaterThan(0);
    expect(logged.audioSeconds).toBeGreaterThanOrEqual(WHISPER_TARGET_CHUNK_SECONDS);
    expect((logged.audioSeconds ?? 0) * WHISPER_CONSERVATIVE_BYTES_PER_SECOND).toBeGreaterThanOrEqual(
      large.byteLength
    );
    jest.mocked(estimateCostUsd).mockReset();
    jest.mocked(estimateCostUsd).mockReturnValue(0.001);
  });

  // -------------------------------------------------------------------------
  // 9. response_format per model
  // -------------------------------------------------------------------------
  test("both create() calls send language en; whisper-1 fallback keeps verbose_json", async () => {
    mockProbe.mockResolvedValueOnce(12);
    mockTranscriptionsCreate
      .mockRejectedValueOnce(new APIError(400, { message: "bad" }, "bad audio", new Headers()))
      .mockResolvedValueOnce({ text: "Real tutoring content.", duration: 12 });

    await transcribeChunk({
      buffer: SMALL_BUFFER,
      filename: "chunk.webm",
      mimeType: "audio/webm",
      sessionId: SESSION_ID,
    });

    expect(mockTranscriptionsCreate).toHaveBeenCalledTimes(2);
    expect(mockTranscriptionsCreate.mock.calls[0][0]).toMatchObject({
      model: TRANSCRIBE_PRIMARY_MODEL,
      response_format: "json",
      language: "en",
    });
    expect(mockTranscriptionsCreate.mock.calls[1][0]).toMatchObject({
      model: TRANSCRIBE_FALLBACK_MODEL,
      response_format: "verbose_json",
      language: "en",
    });
  });
});
