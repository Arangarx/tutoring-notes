/**
 * Blob URL guard — SSRF and cross-tenant oracles.
 *
 * The listener is an independent oracle: a rejected URL must not be fetched.
 * The marker bytes are an independent oracle: tutor B must not receive tutor A's blob.
 */
import http from "node:http";
import { expect, test } from "@playwright/test";
import { PrismaClient } from "@prisma/client";

import { invokeConsentAction, seedHarnessBlobs } from "../helpers/consent-harness";
import { seedStartFixture, type StartFixture } from "../helpers/consent-start-fixture";
import { currentHarnessOrigin } from "../helpers/consent-board-fixture";
import { TAG } from "../test-tags";

const MARKER = "CROSS_TENANT_MARKER_pw";

function listen(): Promise<{ port: number; hits: () => number; close: () => Promise<void> }> {
  const hits = { n: 0 };
  const server = http.createServer((_req, res) => {
    hits.n += 1;
    res.writeHead(200, { "content-type": "text/plain" });
    res.end("hit");
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        reject(new Error("listener has no port"));
        return;
      }
      resolve({
        port: address.port,
        hits: () => hits.n,
        close: () =>
          new Promise((done, fail) => {
            server.close((err) => (err ? fail(err) : done()));
          }),
      });
    });
  });
}

async function activeSession(): Promise<StartFixture> {
  const fixture = await seedStartFixture({
    record: {
      allowLiveSession: true,
      allowAudioRecording: true,
      allowWhiteboardRecording: true,
      allowNoteSending: true,
    },
    snapshot: true,
  });
  const prisma = new PrismaClient();
  try {
    const now = new Date();
    await prisma.whiteboardSession.update({
      where: { id: fixture.whiteboardSessionId },
      data: { sessionPhase: "ACTIVE", activatedAt: now, startedAt: new Date(now.getTime() - 60_000) },
    });
  } finally {
    await prisma.$disconnect();
  }
  return fixture;
}

test.describe("blob URL guard", { tag: [TAG.WB_ASSETS, TAG.WB_RECORDING] }, () => {
  test("End rejects an attacker snapshot URL and the listener receives nothing", async ({ request }) => {
    const listener = await listen();
    const fixture = await activeSession();
    const prisma = new PrismaClient();
    try {
      const session = await prisma.whiteboardSession.findUniqueOrThrow({
        where: { id: fixture.whiteboardSessionId },
        select: { eventsBlobUrl: true },
      });
      const attack = `http://127.0.0.1:${listener.port}/?//x.blob.vercel-storage.com/`;
      // Events URL is this session's own placeholder. Only the snapshot is wrong.
      const end = await invokeConsentAction(request, "endWhiteboardSession", fixture.whiteboardSessionId, {
        finalEventsBlobUrl: session.eventsBlobUrl,
        opts: { snapshotBlobUrl: attack },
      });
      const endBody = await end.text();
      expect(end.status(), endBody).not.toBe(200);
      expect(endBody).toContain("Snapshot URL is not in this session's blob namespace.");
      const row = await prisma.whiteboardSession.findUniqueOrThrow({
        where: { id: fixture.whiteboardSessionId },
        select: { endedAt: true, snapshotBlobUrl: true, eventsBlobUrl: true },
      });
      expect(row.endedAt).toBeNull();
      expect(row.snapshotBlobUrl).toBeNull();
      expect(row.eventsBlobUrl).toBe(session.eventsBlobUrl);
      // Tutor cookie from the wb-regression storageState. Auth runs before the blob fetch.
      const snap = await request.get(`/api/whiteboard/${fixture.whiteboardSessionId}/snapshot`);
      const body = await snap.text();
      expect(snap.status(), body).toBe(404);
      expect(body).toContain("No snapshot");
      expect(listener.hits()).toBe(0);
    } finally {
      await listener.close();
      await prisma.$disconnect();
      await fixture.cleanup();
    }
  });

  test("tutor-asset rejects an attacker host that carries this session's path", async ({ request }) => {
    const listener = await listen();
    const fixture = await activeSession();
    try {
      const attack =
        `http://127.0.0.1:${listener.port}/whiteboard-sessions/${fixture.studentId}/` +
        `${fixture.whiteboardSessionId}/x.png?//a.private.blob.vercel-storage.com/`;
      const res = await request.get(
        `/api/whiteboard/${fixture.whiteboardSessionId}/tutor-asset?u=${encodeURIComponent(attack)}`
      );
      // The blob SDK's get() rejects a non-blob host with 500 before this guard's 404.
      // 404 here is the guard. The listener staying at zero is the SSRF oracle either way.
      expect(res.status()).toBe(404);
      expect(listener.hits()).toBe(0);
    } finally {
      await listener.close();
      await fixture.cleanup();
    }
  });

  test("tutor B cannot register or replay tutor A's harness blob", async ({ request }) => {
    const fixture = await activeSession();
    const prisma = new PrismaClient();
    try {
      const otherStudentId = `other-${fixture.studentId}`;
      const eventsKey = `whiteboard-sessions/${fixture.adminUserId}/${otherStudentId}/marker-events.json`;
      const audioKey = `sessions/${otherStudentId}/marker.webm`;
      await seedHarnessBlobs(request, [
        { key: eventsKey, text: MARKER, contentType: "application/json" },
        { key: audioKey, text: MARKER, contentType: "audio/webm" },
      ]);
      const origin = currentHarnessOrigin();
      const eventsUrl = `${origin}/api/test/blob/object/${eventsKey.split("/").map(encodeURIComponent).join("/")}`;
      const audioUrl = `${origin}/api/test/blob/object/${audioKey.split("/").map(encodeURIComponent).join("/")}`;

      const registered = await invokeConsentAction(request, "registerSegment", fixture.whiteboardSessionId, {
        blobUrl: audioUrl,
        mimeType: "audio/webm",
        sizeBytes: MARKER.length,
        streamId: "tutor:mic",
      });
      expect(registered.status()).toBe(200);
      const registeredBody = (await registered.json()) as { result: { ok: boolean } };
      expect(registeredBody.result.ok).toBe(false);
      expect(
        await prisma.sessionRecording.count({
          where: { whiteboardSessionId: fixture.whiteboardSessionId, blobUrl: audioUrl },
        })
      ).toBe(0);

      const before = await prisma.whiteboardSession.findUniqueOrThrow({
        where: { id: fixture.whiteboardSessionId },
        select: { eventsBlobUrl: true },
      });
      const end = await invokeConsentAction(request, "endWhiteboardSession", fixture.whiteboardSessionId, {
        finalEventsBlobUrl: eventsUrl,
      });
      expect(end.status(), await end.text()).not.toBe(200);
      const afterEnd = await prisma.whiteboardSession.findUniqueOrThrow({
        where: { id: fixture.whiteboardSessionId },
        select: { endedAt: true, eventsBlobUrl: true },
      });
      expect(afterEnd.endedAt).toBeNull();
      expect(afterEnd.eventsBlobUrl).toBe(before.eventsBlobUrl);

      await prisma.whiteboardSession.update({
        where: { id: fixture.whiteboardSessionId },
        data: { eventsBlobUrl: eventsUrl },
      });
      const replay = await request.get(`/api/whiteboard/${fixture.whiteboardSessionId}/events`);
      const replayBody = await replay.text();
      expect(replay.status(), replayBody).toBe(404);
      expect(replayBody).toContain("unavailable");
      expect(replayBody).not.toContain(MARKER);
    } finally {
      await prisma.$disconnect();
      await fixture.cleanup();
    }
  });

  test("an in-prefix chunk is transcribed instead of rejected as a foreign blob", async ({ request }) => {
    const fixture = await activeSession();
    const prisma = new PrismaClient();
    const key = `sessions/${fixture.studentId}/${Date.now()}-chunk.webm`;
    const url = `${currentHarnessOrigin()}/api/test/blob/object/${key.split("/").map(encodeURIComponent).join("/")}`;
    try {
      await seedHarnessBlobs(request, [{ key, text: "pw-chunk", contentType: "audio/webm" }]);
      const enqueued = await invokeConsentAction(request, "enqueueChunk", fixture.whiteboardSessionId, {
        chunkBlobUrl: url,
        recordingTimeOffsetMs: 0,
      });
      expect(enqueued.status(), await enqueued.text()).toBe(200);
      await expect
        .poll(async () => {
          const row = await prisma.transcriptChunk.findFirst({
            where: { sessionId: fixture.whiteboardSessionId, chunkBlobUrl: url },
          });
          return row?.status ?? "missing";
        }, { timeout: 60_000 })
        .not.toBe("missing");
      await expect
        .poll(async () => {
          const row = await prisma.transcriptChunk.findFirst({
            where: { sessionId: fixture.whiteboardSessionId, chunkBlobUrl: url },
          });
          return row != null && row.status !== "pending" && row.status !== "transcribing";
        }, { timeout: 60_000 })
        .toBe(true);
      const row = await prisma.transcriptChunk.findFirstOrThrow({
        where: { sessionId: fixture.whiteboardSessionId, chunkBlobUrl: url },
      });
      expect(row.status).not.toBe("refused");
      expect(row.error ?? "").not.toMatch(/Blob URL rejected/);
      if (row.status === "done") {
        expect(row.transcript ?? "").not.toBe("");
      } else {
        expect(row.status).toBe("failed");
        expect(row.error ?? "").toMatch(/OPENAI_API_KEY|transcri|ffmpeg|Whisper|whisper/i);
      }
    } finally {
      await prisma.transcriptChunk.deleteMany({ where: { sessionId: fixture.whiteboardSessionId } });
      await prisma.$disconnect();
      await fixture.cleanup();
    }
  });

  test("a stored recording outside the prefix does not block End", async ({ request }) => {
    const fixture = await activeSession();
    const prisma = new PrismaClient();
    const legacyUrl = "https://evil.example/not-our-store/legacy.webm";
    try {
      const session = await prisma.whiteboardSession.findUniqueOrThrow({
        where: { id: fixture.whiteboardSessionId },
        select: { eventsBlobUrl: true, adminUserId: true, studentId: true },
      });
      await prisma.sessionRecording.create({
        data: {
          adminUserId: session.adminUserId,
          studentId: session.studentId,
          whiteboardSessionId: fixture.whiteboardSessionId,
          blobUrl: legacyUrl,
          mimeType: "audio/webm",
          sizeBytes: 4,
          streamId: "tutor:mic",
          orderIndex: 0,
        },
      });
      const end = await invokeConsentAction(request, "endSession", fixture.whiteboardSessionId, {
        finalEventsBlobUrl: session.eventsBlobUrl,
      });
      expect(end.status(), await end.text()).toBe(200);
      const after = await prisma.whiteboardSession.findUniqueOrThrow({
        where: { id: fixture.whiteboardSessionId },
        select: { endedAt: true },
      });
      expect(after.endedAt).not.toBeNull();
      expect(
        await prisma.sessionRecording.count({
          where: { whiteboardSessionId: fixture.whiteboardSessionId, blobUrl: legacyUrl },
        })
      ).toBe(1);
    } finally {
      await prisma.sessionRecording.deleteMany({ where: { whiteboardSessionId: fixture.whiteboardSessionId } });
      await prisma.$disconnect();
      await fixture.cleanup();
    }
  });
});
