/**
 * @jest-environment node
 *
 * deleteWhiteboardSessionAndDataAction must propagate notFound() from
 * assertStudentNotErased. Oracle: Next's notFound digest, not `{ ok: false }`.
 */

const mockGetServerSession = jest.fn();
jest.mock("next-auth", () => ({
  getServerSession: (...args: unknown[]) => mockGetServerSession(...args),
}));
jest.mock("@/auth-options", () => ({ authOptions: {} }));
jest.mock("next/cache", () => ({
  revalidatePath: jest.fn(),
}));

import { db } from "@/lib/db";
import { deleteWhiteboardSessionAndDataAction } from "@/app/admin/students/[id]/whiteboard/notes-actions";
import { gatedTutorServerSession } from "../helpers/gated-tutor-session";
import { uniq } from "../helpers/unique-test-token";

function digestOf(err: unknown): string | undefined {
  if (err && typeof err === "object" && "digest" in err) {
    const digest = (err as { digest: unknown }).digest;
    return typeof digest === "string" ? digest : undefined;
  }
  return undefined;
}

async function seedTutor() {
  return db.adminUser.create({
    data: {
      email: `${uniq("tutor")}@example.com`,
      role: "TUTOR",
      approvalStatus: "APPROVED",
      emailVerifiedAt: new Date("2026-01-01"),
    },
  });
}

beforeEach(() => {
  mockGetServerSession.mockReset();
  jest.spyOn(console, "error").mockImplementation(() => {});
  jest.spyOn(console, "warn").mockImplementation(() => {});
  jest.spyOn(console, "log").mockImplementation(() => {});
});
afterEach(() => jest.restoreAllMocks());
afterAll(async () => {
  await db.$disconnect();
});

describe("deleteWhiteboardSessionAndDataAction notFound propagation", () => {
  it("propagates notFound from assertStudentNotErased for an erased student", async () => {
    const tutor = await seedTutor();
    const student = await db.student.create({
      data: {
        name: `Erased ${uniq()}`,
        adminUserId: tutor.id,
        erasedAt: new Date(),
      },
    });
    const session = await db.whiteboardSession.create({
      data: {
        adminUserId: tutor.id,
        studentId: student.id,
        consentAcknowledged: true,
        eventsBlobUrl: "https://placeholder.example/events.json",
        endedAt: new Date("2026-12-01T00:00:00.000Z"),
      },
    });
    mockGetServerSession.mockResolvedValue(gatedTutorServerSession(tutor.email));

    let returned: unknown;
    let thrown: unknown;
    try {
      returned = await deleteWhiteboardSessionAndDataAction(session.id);
    } catch (err) {
      thrown = err;
    }

    expect(returned).toBeUndefined();
    expect(digestOf(thrown)?.startsWith("NEXT_HTTP_ERROR_FALLBACK")).toBe(true);
    expect(await db.whiteboardSession.findUnique({ where: { id: session.id } })).not.toBeNull();
  });
});
