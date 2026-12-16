/**
 * Jest ignores `tests/` (jest.config.ts testPathIgnorePatterns) and already
 * unit-tests helpers by importing them from `src/__tests__/`
 * (relay-probe.test.ts, consent-db-oracle.test.ts).
 *
 * The shapes below are ones `redactConsoleText` at dfe44b20 does not scrub
 * (`k=` only). Each secret assertion fails on that version.
 */
import {
  meshLinesFromTranscript,
  redactConsoleText,
  type ConsoleTranscriptLine,
} from "../../tests/helpers/av-mesh-diagnostics";

/** 32-byte base64url, the shape `generateJoinToken` mints (43 chars). */
const JOIN_TOKEN = "AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-abcde";
const LIVE_KEY = "ZYXWVUTSRQPONMLKJIHGFEDCBA9876543210_-ZYXWV";
const SESSION_ID = "3f1c2a8e-7b44-4d1a-9c0e-123456789abc";
const JWT =
  "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIiwibmFtZSI6IkpvaG4gRG9lIiwiaWF0IjoxNTE2MjM5MDIyfQ.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c";

describe("redactConsoleText", () => {
  test("fixtures match the join-token and live-key length", () => {
    expect(JOIN_TOKEN).toHaveLength(43);
    expect(LIVE_KEY).toHaveLength(43);
    expect(JOIN_TOKEN).toMatch(/^[A-Za-z0-9_-]{40,}$/);
  });

  test("still scrubs the whiteboard key in #k= and keeps the /join session id", () => {
    const out = redactConsoleText(
      `https://preview.example/join/${SESSION_ID}#k=${LIVE_KEY}`
    );
    expect(out).not.toContain(LIVE_KEY);
    expect(out).toContain(`#k=<redacted>`);
    expect(out).toContain(`/join/${SESSION_ID}`);
  });

  test("scrubs sensitive query values, including names that only end in token, secret, or key", () => {
    const raw = [
      `https://preview.example/path?token=${JOIN_TOKEN}&ok=1`,
      `https://preview.example/path?joinToken=${JOIN_TOKEN}`,
      `https://preview.example/cb?code=oauth-code&state=oauth-state`,
      `https://preview.example/v?x-vercel-protection-bypass=bypass-secret&_vercel_share=share-secret`,
      `https://preview.example/v?sig=sigvalue&signature=sigvalue2&access_token=at-value&id_token=it-value`,
      `https://preview.example/v?api_key=keyvalue&client_secret=secvalue&refresh_token=rt-value`,
    ].join("\n");
    const out = redactConsoleText(raw);
    for (const secret of [
      JOIN_TOKEN,
      "oauth-code",
      "oauth-state",
      "bypass-secret",
      "share-secret",
      "sigvalue",
      "sigvalue2",
      "at-value",
      "it-value",
      "keyvalue",
      "secvalue",
      "rt-value",
    ]) {
      expect(out).not.toContain(secret);
    }
    expect(out).toContain("ok=1");
    expect(out).toContain("token=<redacted>");
    expect(out).toContain("joinToken=<redacted>");
    expect(out).toContain("x-vercel-protection-bypass=<redacted>");
    expect(out).toContain("api_key=<redacted>");
  });

  test("scrubs the query string of a signed Vercel Blob URL and leaves the object path", () => {
    const raw =
      "GET https://abc123.private.blob.vercel-storage.com/whiteboard-sessions/sid/a.webm?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Signature=supersecretblobsig";
    const out = redactConsoleText(raw);
    expect(out).toBe(
      "GET https://abc123.private.blob.vercel-storage.com/whiteboard-sessions/sid/a.webm?<redacted>"
    );
    expect(out).not.toContain("supersecretblobsig");
    const plain = "https://abc.public.blob.vercel-storage.com/whiteboard-sessions/sid/a.webm";
    expect(redactConsoleText(plain)).toBe(plain);
  });

  test("scrubs a percent-encoded blob query and the /api/w join-token path", () => {
    const blob =
      "https://abc123.private.blob.vercel-storage.com/whiteboard-sessions/sid/a.webm?X-Amz-Signature=supersecretblobsig";
    const raw = `https://preview.example/api/w/${JOIN_TOKEN}/wb-asset?u=${encodeURIComponent(blob)}`;
    const out = redactConsoleText(raw);
    expect(out).not.toContain(JOIN_TOKEN);
    expect(out).not.toContain("supersecretblobsig");
    expect(out).toContain(`/api/w/<redacted>/wb-asset`);
    expect(out).toContain("%3F<redacted>");
  });

  test("scrubs Bearer tokens and JWT-shaped strings", () => {
    const wrapped = redactConsoleText(`Authorization: Bearer ${JWT} leftover`);
    expect(wrapped).not.toContain("eyJhbGci");
    expect(wrapped).not.toContain("eyJzdWIi");
    expect(wrapped).toContain("Bearer <redacted>");
    expect(wrapped).toContain("leftover");
    const bare = redactConsoleText(`saw ${JWT} in the log`);
    expect(bare).not.toContain("SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c");
    expect(bare).toContain("<redacted>");
  });

  test("scrubs a legacy /w/<joinToken> path and leaves /join/<sessionId>", () => {
    const raw = `open /w/${JOIN_TOKEN}#k=${LIVE_KEY} and /join/${SESSION_ID} and /w/short`;
    const out = redactConsoleText(raw);
    expect(out).not.toContain(JOIN_TOKEN);
    expect(out).not.toContain(LIVE_KEY);
    expect(out).toContain("/w/<redacted>");
    expect(out).toContain(`/join/${SESSION_ID}`);
    expect(out).toContain("/w/short");
  });

  test("leaves mesh diagnostics that are not URL secrets", () => {
    const raw =
      "signalingState=have-local-offer ice=checking connectionState=connected ice.connection.state [peer-mesh] event=offer-send";
    expect(redactConsoleText(raw)).toBe(raw);
  });

  test("a failed-request line keeps method and failure text while scrubbing the URL", () => {
    const raw = `GET https://preview.example/join/${SESSION_ID}?x-vercel-protection-bypass=bypass-secret&k=${LIVE_KEY} net::ERR_ABORTED`;
    const out = redactConsoleText(raw);
    expect(out.startsWith("GET ")).toBe(true);
    expect(out).toContain("net::ERR_ABORTED");
    expect(out).toContain(`/join/${SESSION_ID}`);
    expect(out).not.toContain("bypass-secret");
    expect(out).not.toContain(LIVE_KEY);
  });

  test("mesh lines come from the redacted transcript", () => {
    const lines: ConsoleTranscriptLine[] = [
      {
        at: "2026-12-16T00:00:00.000Z",
        page: "tutor",
        type: "log",
        text: redactConsoleText(
          `[peer-mesh] offer https://preview.example/w/${JOIN_TOKEN}?token=${JOIN_TOKEN}`
        ),
      },
      {
        at: "2026-12-16T00:00:00.000Z",
        page: "learner",
        type: "log",
        text: "cam acquired",
      },
      {
        at: "2026-12-16T00:00:00.000Z",
        page: "learner",
        type: "pageerror",
        text: "[peer-mesh] pageerror is not a mesh line",
      },
      {
        at: "2026-12-16T00:00:00.000Z",
        page: "tutor",
        type: "log",
        text: "ordinary log",
      },
    ];
    expect(meshLinesFromTranscript(lines)).toEqual([
      `T| [peer-mesh] offer https://preview.example/w/<redacted>?token=<redacted>`,
      "S| cam acquired",
    ]);
  });

  test("is idempotent", () => {
    const raw = `https://preview.example/w/${JOIN_TOKEN}#k=${LIVE_KEY} Bearer ${JWT}`;
    const once = redactConsoleText(raw);
    expect(redactConsoleText(once)).toBe(once);
    expect(once).not.toContain(JOIN_TOKEN);
    expect(once).not.toContain(LIVE_KEY);
    expect(once).not.toContain("eyJhbGci");
  });
});
