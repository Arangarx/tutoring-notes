/**
 * Org sales stage 5 — removal and suspension pills, the three end choices,
 * notes after removal, and a late segment after End it now.
 * Tags: @wb-chrome @wb-presence
 */
import { expect, test, type Page } from "@playwright/test";
import { PrismaClient } from "@prisma/client";
import bcrypt from "bcryptjs";
import { signInApprovedTutor } from "./sign-in-approved-tutor";
import { TAG } from "../test-tags";
import { TEST_ADMIN } from "../visual/helpers";
import {
  loginLearnerInContext,
  readEncryptionKeyFromHash,
} from "./whiteboard-live-sync.helpers";
import { postBoardBatch, seedHarnessBlobs } from "../helpers/consent-harness";

const { applyWbRegressionLocalDatabaseEnv } = require("../../scripts/wb-regression-local-db.cjs");
applyWbRegressionLocalDatabaseEnv();

const prisma = new PrismaClient();
const PIN = "482916";
const TUTOR_SENTENCE =
  "This session will end soon because you are no longer part of the organization that set up this tutoring.";
const STUDENT_SENTENCE =
  "This session will end soon. The organization that set up this tutoring has changed who teaches it.";
const SUSPENSION_SENTENCE =
  "This session will end soon because the organization that set up this tutoring has had its account suspended.";
const NO_NOTES_WARNING =
  "No notes will come from this session. Ending it does not give the time back. After the free pilot, that time still counts as time used.";

function uniq(label: string): string {
  const slug = label.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
  return `${slug}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

async function seedAdmin(label: string, email?: string) {
  return prisma.adminUser.create({
    data: {
      email: email ?? `${uniq(label)}@example.com`,
      role: "TUTOR",
      approvalStatus: "APPROVED",
      emailVerifiedAt: new Date("2026-01-01"),
      displayName: label,
      isTestAccount: false,
    },
  });
}

async function seedOrg() {
  const owner = await seedAdmin("Owner Ada");
  const org = await prisma.organization.create({
    data: {
      name: `Org ${uniq("removal")}`,
      status: "active",
      timezone: "America/Denver",
      statusChangedAt: new Date(),
      createdByOperatorId: "org-operator@example.com",
      members: { create: [{ adminUserId: owner.id, roles: ["owner"] }] },
    },
  });
  return { org, owner };
}

async function seedLearner(organizationId: string, createdByAdminUserId: string) {
  const familyId = uniq("fam").replace(/[^a-z0-9]/g, "").slice(-16);
  const username = uniq("child").replace(/[^a-z0-9]/g, "").slice(-12);
  const ah = await prisma.accountHolder.create({
    data: {
      email: `${uniq("ah")}@example.com`,
      emailVerifiedAt: new Date(),
      familyId,
    },
  });
  const profile = await prisma.learnerProfile.create({
    data: {
      accountHolderId: ah.id,
      displayName: "Mary Ann Lee",
      isSelfLearner: false,
      accessMode: "child_pin_required",
    },
  });
  const student = await prisma.student.create({
    data: {
      name: "Mary Ann Lee",
      adminUserId: null,
      organizationId,
      learnerProfileId: profile.id,
      parentEmail: `${uniq("parent")}@example.com`,
    },
  });
  await prisma.organizationLearner.create({
    data: {
      studentId: student.id,
      organizationId,
      givenName: "Mary Ann",
      familyName: "Lee",
      createdByAdminUserId,
    },
  });
  await prisma.learnerCredential.create({
    data: {
      learnerProfileId: profile.id,
      accountHolderId: ah.id,
      username,
      secretHash: await bcrypt.hash(PIN, 10),
    },
  });
  await prisma.consentRecord.create({
    data: {
      learnerProfileId: profile.id,
      adminUserId: null,
      organizationId,
      version: 1,
      allowLiveSession: true,
      allowAudioRecording: true,
      allowWhiteboardRecording: true,
      allowNoteSending: true,
      setByAccountHolderId: ah.id,
      captureMethod: "electronic",
    },
  });
  return { student, profile, handle: `${username}@${familyId}` };
}

async function seedInstructor(organizationId: string, removedAt: Date | null = null) {
  const instructor = await seedAdmin("Instructor Ira");
  await prisma.organizationMember.create({
    data: {
      organizationId,
      adminUserId: instructor.id,
      roles: ["instructor"],
      removedAt,
    },
  });
  return instructor;
}

async function seedLiveSession(input: {
  adminUserId: string;
  studentId: string;
  learnerProfileId: string;
  endedAt?: Date | null;
  topics?: string;
  noteStatus?: "DRAFT" | "READY";
}) {
  const now = new Date();
  const note = await prisma.sessionNote.create({
    data: {
      studentId: input.studentId,
      date: new Date("2026-10-01T00:00:00.000Z"),
      topics: input.topics ?? "Fractions on the board",
      homework: "",
      assessment: "Steady",
      nextSteps: "Practice",
      linksJson: "[]",
      status: input.noteStatus ?? "DRAFT",
    },
  });
  const session = await prisma.whiteboardSession.create({
    data: {
      adminUserId: input.adminUserId,
      studentId: input.studentId,
      consentAcknowledged: true,
      eventsBlobUrl: `https://abc.private.blob.vercel-storage.com/whiteboard-sessions/${input.adminUserId}/${input.studentId}/events.json`,
      sessionPhase: "ACTIVE",
      startedAt: now,
      lastActiveAt: now,
      activatedAt: now,
      endedAt: input.endedAt ?? null,
      noteId: note.id,
    },
  });
  await prisma.tutorNote.create({
    data: {
      sessionId: session.id,
      status: "done",
      content: JSON.stringify({
        topics: input.topics ?? "Fractions on the board",
        assessment: "Steady",
        nextSteps: "Practice",
        links: "",
      }),
    },
  });
  await prisma.sessionParticipant.create({
    data: {
      whiteboardSessionId: session.id,
      learnerProfileId: input.learnerProfileId,
      joinedAt: now,
    },
  });
  const consent = await prisma.consentRecord.findFirst({
    where: { learnerProfileId: input.learnerProfileId },
    orderBy: { version: "desc" },
  });
  if (consent) {
    await prisma.sessionConsentSnapshot.create({
      data: {
        whiteboardSessionId: session.id,
        allowLiveSession: true,
        allowAudioRecording: consent.allowAudioRecording,
        allowWhiteboardRecording: consent.allowWhiteboardRecording,
        allowNoteSending: consent.allowNoteSending,
        consentRecordId: consent.id,
        consentRecordVersion: consent.version,
      },
    });
  }
  return { session, note };
}

async function noticeResponseHasSentence(
  res: { url: () => string; ok: () => boolean; json: () => Promise<unknown> },
  pathPart: string,
  sentence: string
): Promise<boolean> {
  if (!res.url().includes(pathPart) || !res.ok()) return false;
  try {
    const body = (await res.json()) as { pillSentence?: string | null };
    return body.pillSentence === sentence;
  } catch {
    return false;
  }
}

async function expectSentenceInsideChrome(page: Page, chromeTestId: string, sentence: string) {
  const chrome = page.getByTestId(chromeTestId);
  const pill = chrome.getByTestId("wb-org-force-end-pill");
  const text = pill.getByTestId("wb-org-force-end-pill-text");
  await expect(chrome).toBeVisible({ timeout: 20_000 });
  await expect(text).toHaveText(sentence, { timeout: 20_000 });
  const chromeBox = await chrome.boundingBox();
  const pillBox = await pill.boundingBox();
  const textBox = await text.boundingBox();
  expect(chromeBox).toBeTruthy();
  expect(pillBox).toBeTruthy();
  expect(textBox).toBeTruthy();
  if (!chromeBox || !pillBox || !textBox) return;
  expect(pillBox.x).toBeGreaterThanOrEqual(chromeBox.x - 2);
  expect(pillBox.y).toBeGreaterThanOrEqual(chromeBox.y - 2);
  expect(pillBox.x + pillBox.width).toBeLessThanOrEqual(chromeBox.x + chromeBox.width + 2);
  expect(pillBox.y + pillBox.height).toBeLessThanOrEqual(chromeBox.y + chromeBox.height + 2);
  expect(textBox.x).toBeGreaterThanOrEqual(pillBox.x - 2);
  expect(textBox.y).toBeGreaterThanOrEqual(pillBox.y - 2);
  expect(textBox.x + textBox.width).toBeLessThanOrEqual(pillBox.x + pillBox.width + 2);
  expect(textBox.y + textBox.height).toBeLessThanOrEqual(pillBox.y + pillBox.height + 2);
  const clipped = await text.evaluate((el) => {
    const node = el as HTMLElement;
    return node.scrollWidth > node.clientWidth + 2 || node.scrollHeight > node.clientHeight + 2;
  });
  expect(clipped).toBe(false);
}

test.describe("org removal and suspension", { tag: [TAG.ORG, TAG.WB_CHROME, TAG.WB_PRESENCE] }, () => {
  test.setTimeout(120_000);

  test.afterAll(async () => {
    await prisma.$disconnect();
  });

  test("removal shows the tutor and student force-end sentences", async ({ browser }) => {
    const { org, owner } = await seedOrg();
    const instructor = await seedInstructor(org.id);
    const learner = await seedLearner(org.id, owner.id);
    const { session } = await seedLiveSession({
      adminUserId: instructor.id,
      studentId: learner.student.id,
      learnerProfileId: learner.profile.id,
    });

    const tutor = await signInApprovedTutor(browser, instructor);
    await tutor.page.goto(
      `/admin/students/${learner.student.id}/whiteboard/${session.id}/workspace`
    );
    await tutor.page.waitForResponse(
      (res) => res.url().includes("/timer-anchor") && res.ok(),
      { timeout: 20_000 }
    );
    await expect(tutor.page.getByTestId("tutor-whiteboard-canvas-mount")).toBeVisible({
      timeout: 20_000,
    });
    const encryptionKey = await readEncryptionKeyFromHash(tutor.page);

    const ownerSession = await signInApprovedTutor(browser, owner);
    await ownerSession.page.goto(`/admin/organization/${org.id}`);
    await ownerSession.page.getByTestId(`org-remove-${instructor.id}`).click();
    await expect(ownerSession.page.getByTestId("org-session-end-warning")).toBeVisible();
    await expect(ownerSession.page.getByTestId("org-let-it-finish")).toBeVisible();
    await expect(ownerSession.page.getByTestId("org-end-it-now")).toBeVisible();
    await expect(ownerSession.page.getByTestId("org-session-end-warning")).not.toContainText(
      "no notes"
    );
    await ownerSession.page.getByTestId("org-let-it-finish").click();
    await expect
      .poll(async () => {
        const member = await prisma.organizationMember.findUnique({
          where: {
            organizationId_adminUserId: { organizationId: org.id, adminUserId: instructor.id },
          },
          select: { removedAt: true },
        });
        return member?.removedAt != null;
      }, { timeout: 20_000 })
      .toBe(true);
    await ownerSession.context.close();

    // Already-open live page keeps the canvas. Continuation surfaces still work.
    const tutorNotice = tutor.page.waitForResponse(
      (res) => noticeResponseHasSentence(res, "/timer-anchor", TUTOR_SENTENCE),
      { timeout: 20_000 }
    );
    await expect(tutor.page.getByTestId("tutor-whiteboard-canvas-mount")).toBeVisible();
    await tutorNotice;
    await expect(tutor.page.getByTestId("wb-org-force-end-pill-text")).toHaveText(TUTOR_SENTENCE, {
      timeout: 20_000,
    });
    const checkpoint = await postBoardBatch(tutor.page.request, session.id, 1);
    expect(checkpoint.status()).toBe(200);
    const mint = await tutor.page.request.post("/api/upload/blob", {
      data: {
        type: "blob.generate-client-token",
        payload: {
          pathname: `whiteboard-sessions/${learner.student.id}/${session.id}/events.json`,
          clientPayload: JSON.stringify({
            kind: "whiteboard-events",
            whiteboardSessionId: session.id,
          }),
          multipart: false,
        },
      },
    });
    expect(mint.status()).toBe(200);

    const studentContext = await browser.newContext();
    await loginLearnerInContext(studentContext, learner.handle, PIN);
    const studentPage = await studentContext.newPage();
    const studentNotice = studentPage.waitForResponse(
      (res) => noticeResponseHasSentence(res, "/join-timer", STUDENT_SENTENCE),
      { timeout: 20_000 }
    );
    await studentPage.goto(`/join/${session.id}#k=${encodeURIComponent(encryptionKey)}`);
    await studentNotice;
    await expectSentenceInsideChrome(
      studentPage,
      "student-whiteboard-canvas-mount",
      STUDENT_SENTENCE
    );
    await studentContext.close();

    const endPosted = tutor.page.waitForResponse(
      (res) =>
        res.request().method() === "POST" &&
        res.url().includes(`/whiteboard/${session.id}/workspace`) &&
        res.ok(),
      { timeout: 20_000 }
    );
    await tutor.page.getByTestId("wb-end-session").click();
    await tutor.page.getByTestId("wb-end-session-confirm-yes").click();
    await endPosted;
    await expect
      .poll(
        async () => {
          const row = await prisma.whiteboardSession.findUnique({
            where: { id: session.id },
            select: { endedAt: true },
          });
          return row?.endedAt != null;
        },
        { timeout: 20_000 }
      )
      .toBe(true);
    const reload = await tutor.page.goto(
      `/admin/students/${learner.student.id}/whiteboard/${session.id}/workspace`
    );
    expect(reload?.status()).toBe(404);
    await tutor.context.close();
  });

  test("suspension Let it finish shows the proposed suspension sentence", async ({ browser }) => {
    const { org, owner } = await seedOrg();
    const instructor = await seedInstructor(org.id);
    const learner = await seedLearner(org.id, owner.id);
    const { session } = await seedLiveSession({
      adminUserId: instructor.id,
      studentId: learner.student.id,
      learnerProfileId: learner.profile.id,
    });
    // Operator access is the email (OPERATOR_EMAILS includes this row). The
    // display name is the shared harness admin's canonical name. This spec's
    // assertions never read "Playwright Operator"; renaming the row made
    // consent V4 look for a name that was no longer stored.
    const operatorRow = await prisma.adminUser.upsert({
      where: { email: TEST_ADMIN.email },
      update: {
        approvalStatus: "APPROVED",
        emailVerifiedAt: new Date("2026-01-01"),
        isTestAccount: false,
        displayName: TEST_ADMIN.displayName,
      },
      create: {
        email: TEST_ADMIN.email,
        role: "TUTOR",
        approvalStatus: "APPROVED",
        emailVerifiedAt: new Date("2026-01-01"),
        displayName: TEST_ADMIN.displayName,
        isTestAccount: false,
      },
    });

    const operatorSession = await signInApprovedTutor(browser, operatorRow);
    await operatorSession.page.goto(`/admin/orgs/${org.id}`);
    await expect(operatorSession.page.getByTestId("org-suspend")).toBeVisible();
    await operatorSession.page.getByTestId("org-suspend").click();
    await expect(operatorSession.page.getByTestId("org-session-end-warning")).toBeVisible();
    await expect(
      operatorSession.page.getByRole("button", { name: "End it now, and no notes", exact: true })
    ).toBeVisible();
    await expect(operatorSession.page.getByText(NO_NOTES_WARNING)).toBeVisible();
    await operatorSession.page.getByTestId("org-let-it-finish").click();
    await expect
      .poll(async () => {
        const row = await prisma.organization.findUnique({
          where: { id: org.id },
          select: { status: true },
        });
        return row?.status;
      }, { timeout: 20_000 })
      .toBe("suspended");
    await operatorSession.context.close();

    const tutor = await signInApprovedTutor(browser, instructor);
    const suspendedLoad = await tutor.page.goto(
      `/admin/students/${learner.student.id}/whiteboard/${session.id}/workspace`
    );
    expect(suspendedLoad?.status()).toBe(404);
    await tutor.context.close();
  });

  test("a removed instructor cannot open the org session workspace or finalize the note", async ({
    browser,
  }) => {
    const { org, owner } = await seedOrg();
    const instructor = await seedInstructor(org.id, new Date());
    const learner = await seedLearner(org.id, owner.id);
    const endedAt = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000 + 60 * 1000);
    const { session, note } = await seedLiveSession({
      adminUserId: instructor.id,
      studentId: learner.student.id,
      learnerProfileId: learner.profile.id,
      endedAt,
      topics: "Inside the seven days",
    });
    const tutor = await signInApprovedTutor(browser, instructor);
    const notes = await tutor.page.goto(`/admin/students/${learner.student.id}/notes`);
    expect(notes?.status()).toBe(404);
    const workspace = await tutor.page.goto(
      `/admin/students/${learner.student.id}/whiteboard/${session.id}/workspace`
    );
    expect(workspace?.status()).toBe(404);
    const stored = await prisma.sessionNote.findUniqueOrThrow({ where: { id: note.id } });
    expect(stored.status).toBe("DRAFT");
    await tutor.context.close();
  });

  test("past seven days a removed instructor still cannot open the org session", async ({ browser }) => {
    const { org, owner } = await seedOrg();
    const instructor = await seedInstructor(org.id, new Date());
    const learner = await seedLearner(org.id, owner.id);
    const endedAt = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000 - 60 * 1000);
    const { session, note } = await seedLiveSession({
      adminUserId: instructor.id,
      studentId: learner.student.id,
      learnerProfileId: learner.profile.id,
      endedAt,
      topics: "Past the seven days",
    });
    const tutor = await signInApprovedTutor(browser, instructor);
    const notes = await tutor.page.goto(`/admin/students/${learner.student.id}/notes`);
    expect(notes?.status()).toBe(404);
    const workspace = await tutor.page.goto(
      `/admin/students/${learner.student.id}/whiteboard/${session.id}/workspace`
    );
    expect(workspace?.status()).toBe(404);
    const stored = await prisma.sessionNote.findUniqueOrThrow({ where: { id: note.id } });
    expect(stored.status).toBe("DRAFT");
    await tutor.context.close();
  });

  test("End it now stamps the session and a late segment lands inside the upload window", async ({
    browser,
  }) => {
    const { org, owner } = await seedOrg();
    const instructor = await seedInstructor(org.id);
    const learner = await seedLearner(org.id, owner.id);
    const { session } = await seedLiveSession({
      adminUserId: instructor.id,
      studentId: learner.student.id,
      learnerProfileId: learner.profile.id,
    });

    const tutor = await signInApprovedTutor(browser, instructor);
    await tutor.page.goto(
      `/admin/students/${learner.student.id}/whiteboard/${session.id}/workspace`
    );
    await tutor.page.waitForResponse(
      (res) => res.url().includes("/timer-anchor") && res.ok()
    );
    await expect(tutor.page.getByTestId("tutor-whiteboard-canvas-mount")).toBeVisible({
      timeout: 45_000,
    });
    await tutor.page.route("**/timer-anchor**", (route) =>
      route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          bothConnectedAt: null,
          activeMs: 0,
          lastActiveAt: null,
          forceEndAt: null,
          pillSentence: null,
        }),
      })
    );
    await tutor.page.evaluate(async ({ sessionId, studentId }) => {
      const db = await new Promise<IDBDatabase>((resolve, reject) => {
        const req = indexedDB.open("tutoring-notes-upload-outbox", 1);
        req.onupgradeneeded = () => {
          const store = req.result.createObjectStore("rows", { keyPath: "id" });
          store.createIndex("by_session", "sessionId", { unique: false });
          store.createIndex("by_session_stream", ["sessionId", "streamId"], { unique: false });
          store.createIndex("by_session_stream_segment", ["sessionId", "streamId", "segmentId"], {
            unique: true,
          });
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction("rows", "readwrite");
        tx.objectStore("rows").put({
          id: `late-${sessionId}`,
          sessionId,
          streamId: "tutor:mic",
          segmentId: `seg-${sessionId}`,
          blobLocalRef: null,
          blobRemoteUrl: `https://abc.private.blob.vercel-storage.com/sessions/${studentId}/e2e-org-late-segment.webm`,
          mimeType: "audio/webm",
          sizeBytes: 4,
          audioStartedAtMs: Date.now() - 1000,
          durationSeconds: 1,
          registerOk: true,
          attempts: 0,
          lastError: null,
          createdAt: Date.now(),
        });
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      });
      db.close();
    }, { sessionId: session.id, studentId: learner.student.id });

    const ownerSession = await signInApprovedTutor(browser, owner);
    await ownerSession.page.goto(`/admin/organization/${org.id}`);
    await ownerSession.page.getByTestId(`org-remove-${instructor.id}`).click();
    const stampClickedAt = Date.now();
    await ownerSession.page.getByTestId("org-end-it-now").click();
    await expect
      .poll(async () => {
        const row = await prisma.whiteboardSession.findUnique({
          where: { id: session.id },
          select: { endedAt: true },
        });
        return row?.endedAt != null;
      })
      .toBe(true);
    await ownerSession.context.close();

    const stamped = await prisma.whiteboardSession.findUniqueOrThrow({
      where: { id: session.id },
    });
    expect(stamped.endedAt).not.toBeNull();
    expect(Math.abs(stamped.endedAt!.getTime() - stampClickedAt)).toBeLessThan(5_000);
    const endedAt = stamped.endedAt!.toISOString();

    await tutor.page.unroute("**/timer-anchor**");
    const endPosted = tutor.page.waitForResponse(
      (res) =>
        res.request().method() === "POST" &&
        res.url().includes(`/whiteboard/${session.id}/workspace`) &&
        res.ok()
    );
    await tutor.page.getByTestId("wb-end-session").click();
    await tutor.page.getByTestId("wb-end-session-confirm-yes").click();
    await endPosted;
    await expect
      .poll(
        async () =>
          prisma.sessionRecording.count({ where: { whiteboardSessionId: session.id } }),
      )
      .toBeGreaterThan(0);

    const after = await prisma.whiteboardSession.findUniqueOrThrow({ where: { id: session.id } });
    expect(after.endedAt!.toISOString()).toBe(endedAt);
    const registered = await prisma.sessionRecording.findFirst({
      where: { whiteboardSessionId: session.id },
      select: { id: true, blobUrl: true },
    });
    expect(registered).not.toBeNull();

    await prisma.whiteboardSession.update({
      where: { id: session.id },
      data: { endedAt: new Date(Date.now() - 16 * 60 * 1000) },
    });
    await prisma.organizationMember.update({
      where: {
        organizationId_adminUserId: { organizationId: org.id, adminUserId: instructor.id },
      },
      data: { removedAt: new Date(Date.now() - 16 * 60 * 1000) },
    });
    const lateAfterWindow = await postBoardBatch(tutor.page.request, session.id, 2);
    expect(lateAfterWindow.status()).toBe(404);

    const reload = await tutor.page.goto(
      `/admin/students/${learner.student.id}/whiteboard/${session.id}/workspace`
    );
    expect(reload?.status()).toBe(404);
    await tutor.context.close();
  });

  test("removed instructor continuation fails after the force-end window and a reload 404s", async ({
    browser,
  }) => {
    const { org, owner } = await seedOrg();
    const instructor = await seedInstructor(org.id);
    const learner = await seedLearner(org.id, owner.id);
    const { session } = await seedLiveSession({
      adminUserId: instructor.id,
      studentId: learner.student.id,
      learnerProfileId: learner.profile.id,
    });

    const tutor = await signInApprovedTutor(browser, instructor);
    await tutor.page.goto(
      `/admin/students/${learner.student.id}/whiteboard/${session.id}/workspace`
    );
    await tutor.page.waitForResponse(
      (res) => res.url().includes("/timer-anchor") && res.ok(),
      { timeout: 20_000 }
    );
    await expect(tutor.page.getByTestId("tutor-whiteboard-canvas-mount")).toBeVisible({
      timeout: 20_000,
    });

    const ownerSession = await signInApprovedTutor(browser, owner);
    await ownerSession.page.goto(`/admin/organization/${org.id}`);
    await ownerSession.page.getByTestId(`org-remove-${instructor.id}`).click();
    await ownerSession.page.getByTestId("org-let-it-finish").click();
    await expect
      .poll(async () => {
        const member = await prisma.organizationMember.findUnique({
          where: {
            organizationId_adminUserId: { organizationId: org.id, adminUserId: instructor.id },
          },
          select: { removedAt: true },
        });
        return member?.removedAt != null;
      }, { timeout: 20_000 })
      .toBe(true);
    await ownerSession.context.close();

    const inside = await postBoardBatch(tutor.page.request, session.id, 1);
    expect(inside.status()).toBe(200);

    const past = new Date(Date.now() - 3 * 60 * 60 * 1000);
    await prisma.organizationMember.update({
      where: {
        organizationId_adminUserId: { organizationId: org.id, adminUserId: instructor.id },
      },
      data: { removedAt: past },
    });
    const closedAt = new Date(Date.now() - 16 * 60 * 1000);
    await prisma.whiteboardSession.update({
      where: { id: session.id },
      data: { endedAt: closedAt },
    });
    const afterWindow = await postBoardBatch(tutor.page.request, session.id, 2);
    expect(afterWindow.status()).toBe(404);
    const mintAfter = await tutor.page.request.post("/api/upload/blob", {
      data: {
        type: "blob.generate-client-token",
        payload: {
          pathname: `whiteboard-sessions/${learner.student.id}/${session.id}/events.json`,
          clientPayload: JSON.stringify({
            kind: "whiteboard-events",
            whiteboardSessionId: session.id,
          }),
          multipart: false,
        },
      },
    });
    expect(mintAfter.status()).toBe(404);
    await tutor.page.getByTestId("wb-end-session").click();
    await tutor.page.getByTestId("wb-end-session-confirm-yes").click();
    await expect
      .poll(async () => {
        const row = await prisma.whiteboardSession.findUnique({
          where: { id: session.id },
          select: { endedAt: true },
        });
        return row?.endedAt?.toISOString() ?? null;
      }, { timeout: 20_000 })
      .toBe(closedAt.toISOString());
    const reload = await tutor.page.goto(
      `/admin/students/${learner.student.id}/whiteboard/${session.id}/workspace`
    );
    expect(reload?.status()).toBe(404);
    await tutor.context.close();
  });

  test("End it now, and no notes shows the proposed warning and finalize leaves DRAFT", async ({
    browser,
  }) => {
    const { org, owner } = await seedOrg();
    const instructor = await seedInstructor(org.id);
    const learner = await seedLearner(org.id, owner.id);
    const { session, note } = await seedLiveSession({
      adminUserId: instructor.id,
      studentId: learner.student.id,
      learnerProfileId: learner.profile.id,
      topics: "No notes from this session",
    });

    const ownerSession = await signInApprovedTutor(browser, owner);
    await ownerSession.page.goto(`/admin/organization/${org.id}`);
    await ownerSession.page.getByTestId(`org-remove-${instructor.id}`).click();
    await expect(
      ownerSession.page.getByRole("button", { name: "End it now, and no notes", exact: true })
    ).toBeVisible();
    await expect(ownerSession.page.getByText(NO_NOTES_WARNING)).toBeVisible();
    await ownerSession.page
      .getByRole("button", { name: "End it now, and no notes", exact: true })
      .click();
    await expect
      .poll(async () => {
        const row = await prisma.whiteboardSession.findUnique({
          where: { id: session.id },
          select: { endedAt: true, notesForbidden: true },
        });
        return row?.notesForbidden === true && row.endedAt != null;
      }, { timeout: 20_000 })
      .toBe(true);
    await ownerSession.context.close();

    const tutor = await signInApprovedTutor(browser, instructor);
    const notes = await tutor.page.goto(`/admin/students/${learner.student.id}/notes`);
    expect(notes?.status()).toBe(404);
    const workspace = await tutor.page.goto(
      `/admin/students/${learner.student.id}/whiteboard/${session.id}/workspace`
    );
    expect(workspace?.status()).toBe(404);
    const stored = await prisma.sessionNote.findUniqueOrThrow({ where: { id: note.id } });
    expect(stored.status).toBe("DRAFT");
    await tutor.context.close();
  });

  test("each instructor sees only the note from the session they taught", async ({ browser }) => {
    const { org, owner } = await seedOrg();
    const instructorA = await seedInstructor(org.id);
    const instructorB = await seedInstructor(org.id);
    const learner = await seedLearner(org.id, owner.id);
    const endedAt = new Date();
    const adaTopics = "Only Ada taught quadratic factoring";
    const beaTopics = "Only Bea taught linear graphs";
    await seedLiveSession({
      adminUserId: instructorA.id,
      studentId: learner.student.id,
      learnerProfileId: learner.profile.id,
      endedAt,
      topics: adaTopics,
    });
    await seedLiveSession({
      adminUserId: instructorB.id,
      studentId: learner.student.id,
      learnerProfileId: learner.profile.id,
      endedAt,
      topics: beaTopics,
    });

    const ada = await signInApprovedTutor(browser, instructorA);
    try {
      const notes = await ada.page.goto(`/admin/students/${learner.student.id}/notes`);
      expect(notes?.status()).not.toBe(404);
      await expect(ada.page.getByText(adaTopics)).toBeVisible();
      await expect(ada.page.getByText(beaTopics)).toHaveCount(0);
    } finally {
      await ada.context.close();
    }

    const bea = await signInApprovedTutor(browser, instructorB);
    try {
      const notes = await bea.page.goto(`/admin/students/${learner.student.id}/notes`);
      expect(notes?.status()).not.toBe(404);
      await expect(bea.page.getByText(beaTopics)).toBeVisible();
      await expect(bea.page.getByText(adaTopics)).toHaveCount(0);
    } finally {
      await bea.context.close();
    }
  });

  test("due force-end stamps from the tutor page without a timer-anchor call first", async ({
    browser,
  }) => {
    const { org, owner } = await seedOrg();
    const instructor = await seedInstructor(org.id);
    const learner = await seedLearner(org.id, owner.id);
    const { session } = await seedLiveSession({
      adminUserId: instructor.id,
      studentId: learner.student.id,
      learnerProfileId: learner.profile.id,
    });

    const tutor = await signInApprovedTutor(browser, instructor);
    await tutor.page.goto(
      `/admin/students/${learner.student.id}/whiteboard/${session.id}/workspace`
    );
    await tutor.page.waitForResponse(
      (res) => res.url().includes("/timer-anchor") && res.ok()
    );
    await expect(tutor.page.getByTestId("tutor-whiteboard-canvas-mount")).toBeVisible();
    await tutor.page.route("**/timer-anchor**", (route) =>
      route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          bothConnectedAt: null,
          activeMs: 0,
          lastActiveAt: null,
          forceEndAt: null,
          pillSentence: null,
        }),
      })
    );

    const ownerSession = await signInApprovedTutor(browser, owner);
    await ownerSession.page.goto(`/admin/organization/${org.id}`);
    await ownerSession.page.getByTestId(`org-remove-${instructor.id}`).click();
    await ownerSession.page.getByTestId("org-let-it-finish").click();
    await expect
      .poll(async () => {
        const member = await prisma.organizationMember.findUnique({
          where: {
            organizationId_adminUserId: { organizationId: org.id, adminUserId: instructor.id },
          },
          select: { removedAt: true },
        });
        return member?.removedAt != null;
      })
      .toBe(true);
    await ownerSession.context.close();

    await prisma.organizationMember.update({
      where: {
        organizationId_adminUserId: { organizationId: org.id, adminUserId: instructor.id },
      },
      data: { removedAt: new Date(Date.now() - 3 * 60 * 60 * 1000) },
    });
    const before = await prisma.whiteboardSession.findUniqueOrThrow({
      where: { id: session.id },
      select: { endedAt: true },
    });
    expect(before.endedAt).toBeNull();

    const checkpoint = await postBoardBatch(tutor.page.request, session.id, 1);
    expect(checkpoint.status()).toBe(200);
    const stamped = await prisma.whiteboardSession.findUniqueOrThrow({
      where: { id: session.id },
      select: { endedAt: true },
    });
    expect(stamped.endedAt).not.toBeNull();
    expect(Math.abs(stamped.endedAt!.getTime() - Date.now())).toBeLessThan(5_000);
    await tutor.context.close();
  });

  test("org settings refuse a role change while an ACTIVE session is open and allow it otherwise", async ({
    browser,
  }) => {
    const { org, owner } = await seedOrg();
    const instructor = await seedInstructor(org.id);
    const learner = await seedLearner(org.id, owner.id);
    const { session } = await seedLiveSession({
      adminUserId: instructor.id,
      studentId: learner.student.id,
      learnerProfileId: learner.profile.id,
    });

    const ownerSession = await signInApprovedTutor(browser, owner);
    await ownerSession.page.goto(`/admin/organization/${org.id}`);
    const memberCard = ownerSession.page.getByTestId(`org-member-${instructor.id}`);
    await memberCard.getByLabel("Instructor").click();
    await memberCard.getByLabel("Scheduler").click();
    await memberCard.getByRole("button", { name: "Save roles" }).click();
    await expect(ownerSession.page.getByTestId("org-staff-error")).toContainText(
      "has a session in progress. Change their role after it ends."
    );
    expect(ownerSession.page.url()).not.toContain(instructor.email);
    expect(ownerSession.page.url()).toContain(`who=${instructor.id}`);
    const blocked = await prisma.organizationMember.findUniqueOrThrow({
      where: {
        organizationId_adminUserId: { organizationId: org.id, adminUserId: instructor.id },
      },
    });
    expect(blocked.roles).toEqual(["instructor"]);

    await ownerSession.page.goto(
      `/admin/organization/${org.id}?error=session_in_progress&who=${encodeURIComponent("crafted<script>@evil.example")}`
    );
    await expect(ownerSession.page.getByTestId("org-staff-error")).toBeVisible();
    await expect(ownerSession.page.getByTestId("org-staff-error")).not.toContainText(
      "crafted<script>@evil.example"
    );
    await expect(ownerSession.page.getByTestId("org-staff-error")).toContainText("This member");

    await prisma.whiteboardSession.update({
      where: { id: session.id },
      data: { endedAt: new Date(Date.now() - 16 * 60 * 1000) },
    });
    await ownerSession.page.goto(`/admin/organization/${org.id}`);
    const again = ownerSession.page.getByTestId(`org-member-${instructor.id}`);
    await again.getByLabel("Instructor").click();
    await again.getByLabel("Scheduler").click();
    await again.getByRole("button", { name: "Save roles" }).click();
    await expect
      .poll(async () => {
        const row = await prisma.organizationMember.findUniqueOrThrow({
          where: {
            organizationId_adminUserId: { organizationId: org.id, adminUserId: instructor.id },
          },
        });
        return row.roles;
      })
      .toEqual(["scheduler"]);
    await ownerSession.context.close();
  });

  test("org settings refuse a role change while a PENDING session is open", async ({
    browser,
  }) => {
    const { org, owner } = await seedOrg();
    const instructor = await seedInstructor(org.id);
    const learner = await seedLearner(org.id, owner.id);
    await prisma.whiteboardSession.create({
      data: {
        adminUserId: instructor.id,
        studentId: learner.student.id,
        consentAcknowledged: true,
        eventsBlobUrl: `https://abc.private.blob.vercel-storage.com/whiteboard-sessions/${instructor.id}/${learner.student.id}/pending-events.json`,
        sessionPhase: "PENDING",
      },
    });

    const ownerSession = await signInApprovedTutor(browser, owner);
    await ownerSession.page.goto(`/admin/organization/${org.id}`);
    const memberCard = ownerSession.page.getByTestId(`org-member-${instructor.id}`);
    await memberCard.getByLabel("Instructor").click();
    await memberCard.getByLabel("Scheduler").click();
    await memberCard.getByRole("button", { name: "Save roles" }).click();
    await expect(ownerSession.page.getByTestId("org-staff-error")).toContainText(
      "has a session in progress. Change their role after it ends."
    );
    const blocked = await prisma.organizationMember.findUniqueOrThrow({
      where: {
        organizationId_adminUserId: { organizationId: org.id, adminUserId: instructor.id },
      },
    });
    expect(blocked.roles).toEqual(["instructor"]);
    await ownerSession.context.close();
  });

  test("removed tutor org audio is 404 and a private recording still plays", async ({
    browser,
  }) => {
    const { org, owner } = await seedOrg();
    const instructor = await seedInstructor(org.id);
    const learner = await seedLearner(org.id, owner.id);
    const { session } = await seedLiveSession({
      adminUserId: instructor.id,
      studentId: learner.student.id,
      learnerProfileId: learner.profile.id,
      endedAt: new Date(),
    });
    const orgRecording = await prisma.sessionRecording.create({
      data: {
        adminUserId: instructor.id,
        studentId: learner.student.id,
        whiteboardSessionId: session.id,
        blobUrl: `https://abc.private.blob.vercel-storage.com/sessions/${learner.student.id}/org-audio.webm`,
        mimeType: "audio/webm",
        sizeBytes: 64,
        orderIndex: 0,
      },
    });
    const privateStudent = await prisma.student.create({
      data: { name: "Private audio learner", adminUserId: instructor.id },
    });
    const privateSession = await prisma.whiteboardSession.create({
      data: {
        adminUserId: instructor.id,
        studentId: privateStudent.id,
        consentAcknowledged: true,
        eventsBlobUrl: `https://abc.private.blob.vercel-storage.com/whiteboard-sessions/${instructor.id}/${privateStudent.id}/private-events.json`,
        sessionPhase: "ACTIVE",
      },
    });
    const tutor = await signInApprovedTutor(browser, instructor);
    const origin = `http://localhost:${process.env.PW_PORT ?? "3100"}`;
    const privateKey = `e2e-private-audio/${privateSession.id}.webm`;
    await seedHarnessBlobs(tutor.page.request, [
      { key: privateKey, text: "webm", contentType: "audio/webm" },
    ]);
    const privateRecording = await prisma.sessionRecording.create({
      data: {
        adminUserId: instructor.id,
        studentId: privateStudent.id,
        whiteboardSessionId: privateSession.id,
        blobUrl: `${origin}/api/test/blob/object/${privateKey
          .split("/")
          .map(encodeURIComponent)
          .join("/")}`,
        mimeType: "audio/webm",
        sizeBytes: 4,
        orderIndex: 0,
      },
    });
    await prisma.whiteboardSession.update({
      where: { id: privateSession.id },
      data: { endedAt: new Date() },
    });
    await prisma.organizationMember.update({
      where: {
        organizationId_adminUserId: { organizationId: org.id, adminUserId: instructor.id },
      },
      data: { removedAt: new Date() },
    });

    const orgAudio = await tutor.page.request.get(`/api/audio/admin/${orgRecording.id}`);
    expect(orgAudio.status()).toBe(404);
    const privateAudio = await tutor.page.request.get(
      `/api/audio/admin/${privateRecording.id}`
    );
    expect([200, 206]).toContain(privateAudio.status());
    await tutor.context.close();
  });
});
