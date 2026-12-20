/**
 * @jest-environment node
 *
 * A tutor-gate redirect thrown inside a server action must propagate as a
 * Next redirect. Swallowing it as `{ ok: false }` hides the gate from the
 * client. Oracle: Next's redirect digest (`NEXT_REDIRECT`), not the action's
 * error object.
 */

const mockGetServerSession = jest.fn();
jest.mock("next-auth", () => ({
  getServerSession: (...args: unknown[]) => mockGetServerSession(...args),
}));
jest.mock("@/auth-options", () => ({ authOptions: {} }));
jest.mock("next/cache", () => ({
  revalidatePath: jest.fn(),
  revalidateTag: jest.fn(),
}));

import { isRedirectError } from "next/dist/client/components/redirect-error";
import {
  deleteWhiteboardSessionAndDataAction,
  regenerateNotesAction,
  saveSessionNotesAction,
  triggerNotesGenerationAction,
} from "@/app/admin/students/[id]/whiteboard/notes-actions";
import { TEST_BLOB_STORE } from "../helpers/owned-blob-urls";
import {
  finalizeWhiteboardSessionFromBackend,
  generateNotesFromWhiteboardSessionAction,
  registerWhiteboardSessionAudioSegmentAction,
} from "@/app/admin/students/[id]/whiteboard/actions";
import { transcribeAndGenerateAction } from "@/app/admin/students/[id]/actions";
import { startTotpEnrollment } from "@/app/admin/settings/2fa/actions";
import {
  cancelErasureByAdminAction,
  requestErasureByAdminAction,
} from "@/app/admin/erasure/actions";
import { actionCreateTutorFixture } from "@/app/admin/dev-tools/actions";

beforeEach(() => {
  mockGetServerSession.mockReset();
  mockGetServerSession.mockResolvedValue(null);
  jest.spyOn(console, "error").mockImplementation(() => {});
  jest.spyOn(console, "warn").mockImplementation(() => {});
  jest.spyOn(console, "log").mockImplementation(() => {});
});
afterEach(() => jest.restoreAllMocks());

async function expectGateRedirect(run: () => Promise<unknown>): Promise<void> {
  let returned: unknown;
  let thrown: unknown;
  try {
    returned = await run();
  } catch (err) {
    thrown = err;
  }
  expect(returned).toBeUndefined();
  expect(isRedirectError(thrown)).toBe(true);
}

describe("gate redirect propagation", () => {
  it("saveSessionNotesAction propagates a signed-out gate redirect", async () => {
    await expectGateRedirect(() =>
      saveSessionNotesAction("sess_gate", {
        topics: "t",
        assessment: "a",
        nextSteps: "p",
        links: "",
      })
    );
  });

  it("triggerNotesGenerationAction propagates a signed-out gate redirect", async () => {
    await expectGateRedirect(() => triggerNotesGenerationAction("sess_gate"));
  });

  it("regenerateNotesAction propagates a signed-out gate redirect", async () => {
    await expectGateRedirect(() => regenerateNotesAction("sess_gate"));
  });

  it("deleteWhiteboardSessionAndDataAction propagates a signed-out gate redirect", async () => {
    await expectGateRedirect(() => deleteWhiteboardSessionAndDataAction("sess_gate"));
  });

  it("registerWhiteboardSessionAudioSegmentAction propagates a signed-out gate redirect", async () => {
    await expectGateRedirect(() =>
      registerWhiteboardSessionAudioSegmentAction("sess_gate", {
        blobUrl: `${TEST_BLOB_STORE}/sessions/stu/a.webm`,
        mimeType: "audio/webm",
        sizeBytes: 12,
      })
    );
  });

  it("generateNotesFromWhiteboardSessionAction propagates a signed-out gate redirect", async () => {
    await expectGateRedirect(() => generateNotesFromWhiteboardSessionAction(`sess_gate`));
  });

  it("transcribeAndGenerateAction propagates a signed-out gate redirect", async () => {
    await expectGateRedirect(() =>
      transcribeAndGenerateAction("stu_gate", [
        { blobUrl: `${TEST_BLOB_STORE}/sessions/stu/a.webm`, mimeType: "audio/webm" },
      ])
    );
  });

  it("finalizeWhiteboardSessionFromBackend propagates a signed-out gate redirect", async () => {
    await expectGateRedirect(() => finalizeWhiteboardSessionFromBackend("sess_gate"));
  });

  it("startTotpEnrollment propagates a signed-out gate redirect", async () => {
    await expectGateRedirect(() => startTotpEnrollment());
  });

  it("requestErasureByAdminAction propagates a signed-out gate redirect", async () => {
    await expectGateRedirect(() =>
      requestErasureByAdminAction(
        { kind: "learner_profile", learnerProfileId: "lp_gate" },
        "DELETE"
      )
    );
  });

  it("cancelErasureByAdminAction propagates a signed-out gate redirect", async () => {
    await expectGateRedirect(() => cancelErasureByAdminAction("job_gate"));
  });

  it("actionCreateTutorFixture propagates a signed-out gate redirect", async () => {
    await expectGateRedirect(() => actionCreateTutorFixture());
  });
});
