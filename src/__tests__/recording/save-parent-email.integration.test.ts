/**
 * @jest-environment node
 *
 * Saving a parent email is its own action, separate from sending an update,
 * with its own daily cap. It does not send mail.
 */

const scopeMock = jest.fn();
jest.mock("next/cache", () => ({
  __esModule: true,
  revalidatePath: jest.fn(),
  revalidateTag: jest.fn(),
}));
jest.mock("@/lib/student-scope", () => {
  const actual = jest.requireActual("@/lib/student-scope");
  return {
    ...actual,
    requireStudentScope: () => scopeMock(),
    getStudentScope: () => scopeMock(),
    assertOwnsStudent: async () => undefined,
    assertOwnsMutableStudent: async () => undefined,
  };
});

import { db } from "@/lib/db";
import { uniq } from "../helpers/unique-test-token";

const SAVE_CAP_MESSAGE = "You've reached today's limit for saving a parent email. Try again tomorrow.";

type SaveParentEmail = (
  studentId: string,
  email: string
) => Promise<{ ok: true } | { ok: false; error: string }>;

const prevCap = process.env.TUTOR_DAILY_PARENT_EMAIL_SAVE_CAP;

beforeAll(() => {
  process.env.TUTOR_DAILY_PARENT_EMAIL_SAVE_CAP = "2";
});

afterAll(async () => {
  if (prevCap === undefined) delete process.env.TUTOR_DAILY_PARENT_EMAIL_SAVE_CAP;
  else process.env.TUTOR_DAILY_PARENT_EMAIL_SAVE_CAP = prevCap;
  await db.$disconnect();
});

describe("saveParentEmail", () => {
  it("stores the address without sending mail and stops at its own daily cap", async () => {
    const actions = await import("@/app/admin/students/[id]/actions");
    const saveParentEmail = (actions as { saveParentEmail?: SaveParentEmail }).saveParentEmail;
    expect(typeof saveParentEmail).toBe("function");

    const tutor = await db.adminUser.create({
      data: {
        email: `${uniq("save-parent")}@example.com`,
        role: "TUTOR",
        approvalStatus: "APPROVED",
      },
    });
    const student = await db.student.create({
      data: { name: "Save child", adminUserId: tutor.id, parentEmail: null },
    });
    scopeMock.mockResolvedValue({
      kind: "admin",
      adminId: tutor.id,
      email: tutor.email,
    });

    const first = `${uniq("first")}@example.com`;
    const second = `${uniq("second")}@example.com`;
    const third = `${uniq("third")}@example.com`;
    const messagesBefore = await db.emailMessage.count();

    expect(await saveParentEmail!(student.id, first)).toEqual({ ok: true });
    expect(await saveParentEmail!(student.id, second)).toEqual({ ok: true });
    expect(await saveParentEmail!(student.id, third)).toEqual({
      ok: false,
      error: SAVE_CAP_MESSAGE,
    });

    const row = await db.student.findUniqueOrThrow({
      where: { id: student.id },
      select: { parentEmail: true },
    });
    expect(row.parentEmail).toBe(second);
    expect(await db.emailMessage.count()).toBe(messagesBefore);
  });
});
