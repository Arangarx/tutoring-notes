/**
 * @jest-environment node
 *
 * Blob URL ownership oracle. Rows are hand-written from RFC 3986 and the
 * production pathname shapes (sessions/, whiteboard-sessions/, whiteboard-checkpoints/).
 * They are not generated from the guard.
 *
 * The first reject row is accepted by the old unanchored host regex
 * (`(^|\/\/)[\w.-]*blob\.vercel-storage\.com\/`). That acceptance is the red.
 */

import { checkpointBlobPrefix } from "@/lib/blob-url-prefixes";
import {
  assertAudioMintPathname,
  assertOwnedBlobUrl,
  BlobUrlRejectedError,
  fetchBlobWithToken,
  isOurBlobHost,
  isOwnedBlobUrl,
  listedBlobAllowed,
} from "@/lib/blob-url-guard";

const AUDIO = { kind: "student-audio" as const, studentId: "own" };
const WB = {
  kind: "wb-session" as const,
  adminUserId: "admin",
  studentId: "stu",
  whiteboardSessionId: "sess",
};
const REJECTS: { url: string; owner: typeof AUDIO | typeof WB; reason: string }[] = [
  {
    url: "https://evil.com/?//a.private.blob.vercel-storage.com/x",
    owner: AUDIO,
    reason: "host",
  },
  {
    url: "https://a.private.blob.vercel-storage.com.evil.com/x",
    owner: AUDIO,
    reason: "host",
  },
  {
    url: "https://a.private.blob.vercel-storage.com@evil.com/x",
    owner: AUDIO,
    reason: "userinfo",
  },
  {
    url: "http://a.private.blob.vercel-storage.com/sessions/own/x.webm",
    owner: AUDIO,
    reason: "scheme",
  },
  {
    url: "https://a.private.blob.vercel-storage.com:444/sessions/own/x.webm",
    owner: AUDIO,
    reason: "port",
  },
  {
    url: "https://a.private.blob.vercel-storage.com/sessions/own/../other/x.webm",
    owner: AUDIO,
    reason: "traversal",
  },
  {
    url: "https://a.private.blob.vercel-storage.com/sessions/own/%2e%2e/other/x.webm",
    owner: AUDIO,
    reason: "traversal",
  },
  {
    url: "https://a.private.blob.vercel-storage.com/sessions/ownx/file.webm",
    owner: AUDIO,
    reason: "prefix",
  },
  {
    url: "https://a.private.blob.vercel-storage.com/sessions/own/.\t./victim/f.webm",
    owner: AUDIO,
    reason: "traversal",
  },
  {
    url: "https://a.private.blob.vercel-storage.com\t/sessions/own/x.webm",
    owner: AUDIO,
    reason: "traversal",
  },
  {
    url: "https://a.private.blob.vercel-storage.com/sessions/own/.%09./victim/f.webm",
    owner: AUDIO,
    reason: "traversal",
  },
  {
    url: "https://a.private.blob.vercel-storage.com/sessions/own/x.webm\n",
    owner: AUDIO,
    reason: "traversal",
  },
  {
    url: "https://a.private.blob.vercel-storage.com\\/sessions/own/x.webm",
    owner: AUDIO,
    reason: "traversal",
  },
  {
    url: "https://a.private.blob.vercel-storage.com?/sessions/own/x.webm",
    owner: AUDIO,
    reason: "parse",
  },
  {
    url: "https://a.private.blob.vercel-storage.com./sessions/own/x.webm",
    owner: AUDIO,
    reason: "host",
  },
  {
    url: "https://é.private.blob.vercel-storage.com/sessions/own/x.webm",
    owner: AUDIO,
    reason: "host",
  },
  {
    url: "https://a.private.blob.vercel-storage.com/sessions/own/foo%2fbar.webm",
    owner: AUDIO,
    reason: "traversal",
  },
  {
    url: "https://a.private.blob.vercel-storage.com/sessions/own/foo%252fbar.webm",
    owner: AUDIO,
    reason: "traversal",
  },
  {
    url: "https://a.private.blob.vercel-storage.com//sessions/own/x.webm",
    owner: AUDIO,
    reason: "traversal",
  },
];

describe("assertOwnedBlobUrl", () => {
  const originalToken = process.env.BLOB_READ_WRITE_TOKEN;

  afterEach(() => {
    if (originalToken === undefined) delete process.env.BLOB_READ_WRITE_TOKEN;
    else process.env.BLOB_READ_WRITE_TOKEN = originalToken;
  });

  test.each(REJECTS)("rejects $url ($reason)", ({ url, owner, reason }) => {
    delete process.env.BLOB_READ_WRITE_TOKEN;
    expect(isOwnedBlobUrl(url, owner)).toBe(false);
    expect(() => assertOwnedBlobUrl(url, owner, { surface: "jest" })).toThrow(BlobUrlRejectedError);
    try {
      assertOwnedBlobUrl(url, owner, { surface: "jest" });
    } catch (err) {
      expect(err).toBeInstanceOf(BlobUrlRejectedError);
      expect((err as BlobUrlRejectedError).reason).toBe(reason);
    }
  });

  test("rejects a different store id when the token names one store", () => {
    process.env.BLOB_READ_WRITE_TOKEN = "vercel_blob_rw_aaaa_notasecret";
    const url = "https://bbbb.private.blob.vercel-storage.com/sessions/own/x.webm";
    expect(isOwnedBlobUrl(url, AUDIO)).toBe(false);
    expect(() => assertOwnedBlobUrl(url, AUDIO, { surface: "jest" })).toThrow(BlobUrlRejectedError);
  });

  test("accepts the production pathname shapes", () => {
    delete process.env.BLOB_READ_WRITE_TOKEN;
    expect(
      assertOwnedBlobUrl(
        "https://a.private.blob.vercel-storage.com/sessions/own/rec.webm",
        AUDIO,
        { surface: "jest" }
      )
    ).toBe("sessions/own/rec.webm");
    expect(
      assertOwnedBlobUrl(
        "https://a.public.blob.vercel-storage.com/whiteboard-sessions/stu/sess/asset.png",
        WB,
        { surface: "jest" }
      )
    ).toBe("whiteboard-sessions/stu/sess/asset.png");
    expect(
      assertOwnedBlobUrl(
        "https://a.private.blob.vercel-storage.com/whiteboard-sessions/admin/stu/1-events.json",
        WB,
        { surface: "jest" }
      )
    ).toBe("whiteboard-sessions/admin/stu/1-events.json");
    expect(checkpointBlobPrefix("sess")).toBe("whiteboard-checkpoints/sess/");
    expect(
      isOwnedBlobUrl(
        "https://a.private.blob.vercel-storage.com/whiteboard-checkpoints/sess/1.json",
        WB
      )
    ).toBe(false);
    expect(
      isOwnedBlobUrl(
        "https://A.Private.blob.vercel-storage.com/sessions/own/rec.webm",
        AUDIO
      )
    ).toBe(true);
    expect(
      assertOwnedBlobUrl(
        "https://a.private.blob.vercel-storage.com/sessions/own/a..b.webm",
        AUDIO,
        { surface: "jest" }
      )
    ).toBe("sessions/own/a..b.webm");
  });

  test("lowercases a mixed-case store id from the token", () => {
    process.env.BLOB_READ_WRITE_TOKEN = "vercel_blob_rw_AbCdEf0123456789_notasecret";
    const lower = "https://abcdef0123456789.private.blob.vercel-storage.com/sessions/own/x.webm";
    const upperHost = "https://ABCDEF0123456789.private.blob.vercel-storage.com/sessions/own/x.webm";
    expect(isOwnedBlobUrl(lower, AUDIO)).toBe(true);
    expect(isOwnedBlobUrl(upperHost, AUDIO)).toBe(true);
    expect(
      isOwnedBlobUrl(
        "https://ffff.private.blob.vercel-storage.com/sessions/own/x.webm",
        AUDIO
      )
    ).toBe(false);
  });

  test("warns once when a production token does not name a store", async () => {
    const env = process.env as NodeJS.ProcessEnv & { NODE_ENV?: string };
    const previousEnv = env.NODE_ENV;
    env.NODE_ENV = "production";
    process.env.BLOB_READ_WRITE_TOKEN = "not-a-store-token";
    jest.resetModules();
    const warn = jest.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const guard = await import("@/lib/blob-url-guard");
      const url = "https://a.private.blob.vercel-storage.com/sessions/own/x.webm";
      expect(guard.isOwnedBlobUrl(url, AUDIO)).toBe(true);
      expect(guard.isOwnedBlobUrl(url, AUDIO)).toBe(true);
      const lines = warn.mock.calls.map((call) => String(call[0]));
      expect(lines.filter((line) => line.includes("action=token_unparsable"))).toHaveLength(1);
      expect(lines.join("\n")).not.toContain("not-a-store-token");
    } finally {
      warn.mockRestore();
      env.NODE_ENV = previousEnv;
      delete process.env.BLOB_READ_WRITE_TOKEN;
      jest.resetModules();
    }
  });

  test("isOurBlobHost rejects a control character or dot-dot even on our host", async () => {
    delete process.env.BLOB_READ_WRITE_TOKEN;
    jest.resetModules();
    const { isOurBlobHost } = await import("@/lib/blob-url-guard");
    expect(
      isOurBlobHost("https://a.private.blob.vercel-storage.com/sessions/own/x.webm\n")
    ).toBe(false);
    expect(
      isOurBlobHost(
        "https://a.private.blob.vercel-storage.com/sessions/own/../other/x.webm"
      )
    ).toBe(false);
    expect(
      isOurBlobHost("https://a.private.blob.vercel-storage.com/sessions/own/x.webm")
    ).toBe(true);
  });

  test("logs store id match once on the first stored blob host and never logs the id or token", async () => {
    process.env.BLOB_READ_WRITE_TOKEN = "vercel_blob_rw_AbCdEf0123456789_notasecret";
    jest.resetModules();
    const warn = jest.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const guard = await import("@/lib/blob-url-guard");
      const matchUrl =
        "https://abcdef0123456789.private.blob.vercel-storage.com/sessions/own/x.webm";
      expect(guard.isOwnedBlobUrl("https://evil.example/not-stored", AUDIO)).toBe(false);
      expect(guard.isOwnedBlobUrl(matchUrl, AUDIO)).toBe(true);
      expect(guard.isOwnedBlobUrl(matchUrl, AUDIO)).toBe(true);
      const lines = warn.mock.calls
        .map((call) => String(call[0]))
        .filter((line) => line.includes("store_id_check"));
      expect(lines).toEqual(["[bua] action=store_id_check match=true"]);
      const dumped = warn.mock.calls.map((call) => String(call[0])).join("\n");
      expect(dumped).not.toContain("AbCdEf0123456789");
      expect(dumped).not.toContain("abcdef0123456789");
      expect(dumped).not.toContain("notasecret");
      expect(dumped).not.toContain("vercel_blob_rw_");
    } finally {
      warn.mockRestore();
      jest.resetModules();
    }
  });

  test("logs store id mismatch once and does not log either id", async () => {
    process.env.BLOB_READ_WRITE_TOKEN = "vercel_blob_rw_aaaa_notasecret";
    jest.resetModules();
    const warn = jest.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const guard = await import("@/lib/blob-url-guard");
      const url = "https://bbbb.private.blob.vercel-storage.com/sessions/own/x.webm";
      expect(guard.isOwnedBlobUrl(url, AUDIO)).toBe(false);
      expect(guard.isOwnedBlobUrl(url, AUDIO)).toBe(false);
      expect(guard.isOwnedBlobUrl(url, AUDIO)).toBe(false);
      expect(guard.isOwnedBlobUrl(url, AUDIO)).toBe(false);
      const lines = warn.mock.calls
        .map((call) => String(call[0]))
        .filter((line) => line.includes("store_id_check"));
      expect(lines).toEqual([
        "[bua] action=store_id_check match=false",
        "[bua] action=store_id_check match=false",
        "[bua] action=store_id_check match=false",
      ]);
      const dumped = lines.join("\n");
      expect(dumped).not.toContain("aaaa");
      expect(dumped).not.toContain("bbbb");
      expect(dumped).not.toContain("notasecret");
    } finally {
      warn.mockRestore();
      jest.resetModules();
    }
  });

  test("audio mint pathname stays under sessions/<studentId>/", () => {
    expect(() => assertAudioMintPathname("sessions/own/a..b.webm", "own")).not.toThrow();
    expect(() => assertAudioMintPathname("sessions/other/a.webm", "own")).toThrow(/namespace/);
    expect(() => assertAudioMintPathname("sessions/own/../other/a.webm", "own")).toThrow(/namespace/);
  });

  test("does not follow redirects when attaching the token", async () => {
    process.env.BLOB_READ_WRITE_TOKEN = "vercel_blob_rw_aaaa_notasecret";
    const fetchImpl = jest.fn(async () => new Response("ok"));
    const url = "https://aaaa.private.blob.vercel-storage.com/sessions/own/x.webm";
    await fetchBlobWithToken(url, { fetchImpl: fetchImpl as unknown as typeof fetch }, "jest");
    expect(fetchImpl).toHaveBeenCalledWith(
      url,
      expect.objectContaining({
        redirect: "error",
        headers: { Authorization: "Bearer vercel_blob_rw_aaaa_notasecret" },
      })
    );
  });

  test("accepts a harness URL under the owner prefix only while the harness is active", async () => {
    process.env.PLAYWRIGHT_TEST = "1";
    process.env.BLOB_HARNESS_LOCAL = "1";
    jest.resetModules();
    const guard = await import("@/lib/blob-url-guard");
    const url = "http://127.0.0.1:3100/api/test/blob/object/sessions/own/a.webm";
    expect(guard.isOwnedBlobUrl(url, AUDIO)).toBe(true);
    expect(
      guard.isOwnedBlobUrl(
        "http://127.0.0.1:3100/api/test/blob/object/sessions/other/a.webm",
        AUDIO
      )
    ).toBe(false);
    delete process.env.PLAYWRIGHT_TEST;
    delete process.env.BLOB_HARNESS_LOCAL;
    jest.resetModules();
  });

  test("listedBlobAllowed requires both the listed pathname and the URL path under a prefix", () => {
    process.env.BLOB_READ_WRITE_TOKEN = "vercel_blob_rw_aaaa_notasecret";
    const prefixes = ["sessions/own/"];
    const ownedUrl = "https://aaaa.private.blob.vercel-storage.com/sessions/own/x.webm";
    const foreignUrl = "https://aaaa.private.blob.vercel-storage.com/sessions/other/x.webm";
    expect(listedBlobAllowed(ownedUrl, "sessions/own/x.webm", prefixes)).toBe(true);
    expect(listedBlobAllowed(ownedUrl, "sessions/other/x.webm", prefixes)).toBe(false);
    expect(listedBlobAllowed(foreignUrl, "sessions/own/x.webm", prefixes)).toBe(false);
  });

  test("after a store-id match, a missing token fails closed", async () => {
    process.env.BLOB_READ_WRITE_TOKEN = "vercel_blob_rw_aaaa_notasecret";
    jest.resetModules();
    const guard = await import("@/lib/blob-url-guard");
    const matchUrl = "https://aaaa.private.blob.vercel-storage.com/sessions/own/x.webm";
    expect(guard.isOwnedBlobUrl(matchUrl, AUDIO)).toBe(true);
    delete process.env.BLOB_READ_WRITE_TOKEN;
    expect(guard.isOwnedBlobUrl(matchUrl, AUDIO)).toBe(false);
  });
});
