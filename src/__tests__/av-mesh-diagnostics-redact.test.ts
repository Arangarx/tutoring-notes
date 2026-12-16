/**
 * Jest ignores `tests/` (jest.config.ts testPathIgnorePatterns) and already
 * unit-tests helpers by importing them from `src/__tests__/`
 * (relay-probe.test.ts, consent-db-oracle.test.ts).
 *
 * The shapes below are ones `redactConsoleText` at dfe44b20 does not scrub
 * (`k=` only). Each secret assertion fails on that version.
 * Later cases cover percent-encoded separators, JSON fields, Authorization
 * schemes, and signature params on any host.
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

  test("scrubs percent-encoded separators on sensitive params", () => {
    const raw = [
      `token%3D${JOIN_TOKEN}`,
      `%26token%3D${JOIN_TOKEN}`,
      `%3Ftoken%3D${JOIN_TOKEN}`,
      `%3ftoken%3d${JOIN_TOKEN}`,
      "ok%3D1",
    ].join(" ");
    const out = redactConsoleText(raw);
    expect(out).not.toContain(JOIN_TOKEN);
    expect(out).toContain("token%3D<redacted>");
    expect(out).toContain("%26token%3D<redacted>");
    expect(out).toContain("%3Ftoken%3D<redacted>");
    expect(out).toContain("%3ftoken%3d<redacted>");
    expect(out).toContain("ok%3D1");
    expect(redactConsoleText(out)).toBe(out);
  });

  test("scrubs sensitive JSON string fields case-insensitively", () => {
    const raw = [
      `"token":"sek-token"`,
      `"joinToken": "sek-jointoken"`,
      `"access_token":"sek-access"`,
      `"id_token":"sek-id"`,
      `"sig":"sek-sig"`,
      `"signature":"sek-signature"`,
      `"_vercel_share":"sek-share"`,
      `"x-vercel-protection-bypass":"sek-bypass"`,
      `"code":"sek-code"`,
      `"state":"sek-state"`,
      `"k":"sek-k"`,
      `"api_key":"sek-apikey"`,
      `"client_secret":"sek-clientsecret"`,
      `"refresh_token":"sek-refresh"`,
      `"TOKEN":"sek-token-upper"`,
      `"Access_Token":"sek-access-mixed"`,
      `"signalingState":"have-local-offer"`,
      `"ok":"fine"`,
    ].join(" ");
    const out = redactConsoleText(raw);
    for (const secret of [
      "sek-token",
      "sek-jointoken",
      "sek-access",
      "sek-id",
      "sek-sig",
      "sek-signature",
      "sek-share",
      "sek-bypass",
      "sek-code",
      "sek-state",
      "sek-k",
      "sek-apikey",
      "sek-clientsecret",
      "sek-refresh",
      "sek-token-upper",
      "sek-access-mixed",
    ]) {
      expect(out).not.toContain(secret);
    }
    expect(out).toContain(`"token":"<redacted>"`);
    expect(out).toContain(`"joinToken": "<redacted>"`);
    expect(out).toContain(`"access_token":"<redacted>"`);
    expect(out).toContain(`"TOKEN":"<redacted>"`);
    expect(out).toContain(`"Access_Token":"<redacted>"`);
    expect(out).toContain(`"signalingState":"have-local-offer"`);
    expect(out).toContain(`"ok":"fine"`);
    expect(redactConsoleText(out)).toBe(out);
  });

  test("scrubs Authorization scheme credentials beyond Bearer", () => {
    const basic = "dXNlcjpwYXNzd29yZA";
    const digest = "digest-secret-value";
    const negotiate = "negotiate-secret-value";
    const raw = `Authorization: Basic ${basic} Authorization: Digest ${digest} Authorization: Negotiate ${negotiate} tail`;
    const out = redactConsoleText(raw);
    expect(out).not.toContain(basic);
    expect(out).not.toContain(digest);
    expect(out).not.toContain(negotiate);
    expect(out).toContain("Authorization: Basic <redacted>");
    expect(out).toContain("Authorization: Digest <redacted>");
    expect(out).toContain("Authorization: Negotiate <redacted>");
    expect(out).toContain("tail");
    expect(redactConsoleText(out)).toBe(out);
  });

  test("scrubs X-Amz credential params and any signature param on any host", () => {
    const raw =
      "https://s3.example/obj?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Credential=CREDVALUE&X-Amz-Signature=SIGVALUE&X-Amz-Security-Token=TOKVALUE&file_signature=FILESIG&MySignature=MYSIG&ok=1";
    const out = redactConsoleText(raw);
    for (const secret of ["CREDVALUE", "SIGVALUE", "TOKVALUE", "FILESIG", "MYSIG"]) {
      expect(out).not.toContain(secret);
    }
    expect(out).toContain("X-Amz-Algorithm=AWS4-HMAC-SHA256");
    expect(out).toContain("X-Amz-Credential=<redacted>");
    expect(out).toContain("X-Amz-Signature=<redacted>");
    expect(out).toContain("X-Amz-Security-Token=<redacted>");
    expect(out).toContain("file_signature=<redacted>");
    expect(out).toContain("MySignature=<redacted>");
    expect(out).toContain("ok=1");
    expect(redactConsoleText(out)).toBe(out);
  });

  test("keeps space-separated diagnostic fields and still scrubs URL iceKey", () => {
    // `iceKey` ends in "key", so `&iceKey=` is a URL secret. A space-separated
    // `iceKey=` debug field is not. `state` is exact, so `signalingState=`
    // and `connectionState=` stay readable, as does `state=connected`.
    const raw =
      "peer=x state=connected signalingState=have-local-offer connectionState=failed iceKey=debug-field https://preview.example/p?ok=1&iceKey=url-secret";
    const out = redactConsoleText(raw);
    expect(out).toContain("peer=x");
    expect(out).toContain("state=connected");
    expect(out).toContain("signalingState=have-local-offer");
    expect(out).toContain("connectionState=failed");
    expect(out).toContain("iceKey=debug-field");
    expect(out).toContain("ok=1");
    expect(out).toContain("&iceKey=<redacted>");
    expect(out).not.toContain("url-secret");
  });

  // Unanchored blob scans took ~35s here (16k was 223ms, about 4× per 2× length).
  test("redacts a 200k alphanumeric line in under 500ms", () => {
    const line = "a".repeat(200_000);
    const started = performance.now();
    const out = redactConsoleText(line);
    const elapsed = performance.now() - started;
    expect(elapsed).toBeLessThan(500);
    expect(out).toHaveLength(64_000);
    expect(out).toBe(line.slice(0, 64_000));
  }, 120_000);
});
