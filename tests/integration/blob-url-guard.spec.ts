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
    try {
      const attack = `http://127.0.0.1:${listener.port}/?//x.blob.vercel-storage.com/`;
      const end = await invokeConsentAction(request, "endWhiteboardSession", fixture.whiteboardSessionId, {
        finalEventsBlobUrl: "https://example.com/events.json",
        opts: { snapshotBlobUrl: attack },
      });
      expect(end.status(), await end.text()).not.toBe(200);
      await request.get(`/api/whiteboard/${fixture.whiteboardSessionId}/snapshot`);
      expect(listener.hits()).toBe(0);
    } finally {
      await listener.close();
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

      const end = await invokeConsentAction(request, "endWhiteboardSession", fixture.whiteboardSessionId, {
        finalEventsBlobUrl: eventsUrl,
      });
      expect(end.status(), await end.text()).not.toBe(200);

      await prisma.whiteboardSession.update({
        where: { id: fixture.whiteboardSessionId },
        data: { eventsBlobUrl: eventsUrl },
      });
      const replay = await request.get(`/api/whiteboard/${fixture.whiteboardSessionId}/events`);
      expect(await replay.text()).not.toContain(MARKER);
    } finally {
      await prisma.$disconnect();
      await fixture.cleanup();
    }
  });
});
