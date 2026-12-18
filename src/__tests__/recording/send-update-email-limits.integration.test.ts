/**
 * @jest-environment node
 *
 * Update email goes only to a student's stored contacts, only from an
 * approved tutor, and only up to the daily cap. It does not save a new
 * parent email.
 */

const scopeMock = jest.fn();
jest.mock("next/cache", () => ({
  __esModule: true,
  revalidatePath: jest.fn(),
  revalidateTag: jest.fn(),
}));
jest.mock("next-auth", () => ({
  __esModule: true,
  getServerSession: jest.fn(async () => null),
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

import { createHash } from "node:crypto";
import { db } from "@/lib/db";
import { sendUpdateEmail } from "@/app/admin/students/[id]/actions";
import { uniq } from "../helpers/unique-test-token";

const UPDATE_CAP_MESSAGE = "You've reached today's limit for update emails. Try again tomorrow.";

const prevCap = process.env.TUTOR_DAILY_UPDATE_EMAIL_CAP;

beforeAll(() => {
  process.env.TUTOR_DAILY_UPDATE_EMAIL_CAP = "20";
});

afterAll(async () => {
  if (prevCap === undefined) delete process.env.TUTOR_DAILY_UPDATE_EMAIL_CAP;
  else process.env.TUTOR_DAILY_UPDATE_EMAIL_CAP = prevCap;
  await db.$disconnect();
});

function actAs(tutor: { id: string; email: string }) {
  scopeMock.mockResolvedValue({ kind: "admin", adminId: tutor.id, email: tutor.email });
}

function form(studentId: string, toEmail: string): FormData {
  const fd = new FormData();
  fd.set("studentId", studentId);
  fd.set("toEmail", toEmail);
  return fd;
}

async function seedPair(status: "APPROVED" | "WAITLISTED") {
  const tutor = await db.adminUser.create({
    data: {
      email: `${uniq("update-mail")}@example.com`,
      role: "TUTOR",
      approvalStatus: status,
      displayName: "Update Tutor",
    },
  });
  const parentEmail = `${uniq("parent")}@example.com`;
  const holderEmail = `${uniq("holder")}@example.com`;
  const inviteEmail = `${uniq("invite")}@example.com`;
  const ah = await db.accountHolder.create({
    data: { email: holderEmail, emailVerifiedAt: new Date() },
  });
  const profile = await db.learnerProfile.create({
    data: { accountHolderId: ah.id, displayName: "Update child", isSelfLearner: false },
  });
  const student = await db.student.create({
    data: {
      name: "Update child",
      adminUserId: tutor.id,
      learnerProfileId: profile.id,
      parentEmail,
    },
  });
  await db.studentClaimInvite.create({
    data: {
      studentId: student.id,
      adminUserId: tutor.id,
      tokenHash: createHash("sha256").update(uniq("invite-token")).digest("hex"),
      expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
      intendedEmail: inviteEmail,
    },
  });
  return { tutor, student, parentEmail, holderEmail, inviteEmail };
}

describe("sendUpdateEmail recipient and cap limits", () => {
  it("sends to each stored contact and does not change the saved parent email", async () => {
    const { tutor, student, parentEmail, holderEmail, inviteEmail } = await seedPair("APPROVED");
    actAs(tutor);
    for (const toEmail of [parentEmail, holderEmail, inviteEmail]) {
      const result = await sendUpdateEmail(null, form(student.id, toEmail));
      expect(result.ok).toBe(true);
    }
    const row = await db.student.findUniqueOrThrow({
      where: { id: student.id },
      select: { parentEmail: true },
    });
    expect(row.parentEmail).toBe(parentEmail);
    const sent = await db.emailMessage.count({ where: { adminUserId: tutor.id } });
    expect(sent).toBe(3);
  });

  it("refuses an email that is not a stored contact and leaves parentEmail unchanged", async () => {
    const { tutor, student, parentEmail } = await seedPair("APPROVED");
    actAs(tutor);
    const stranger = `${uniq("stranger")}@example.com`;
    const result = await sendUpdateEmail(null, form(student.id, stranger));
    expect(result.ok).toBe(false);
    expect(result.sent).toBe(false);
    expect(await db.shareLink.count({ where: { studentId: student.id } })).toBe(0);
    const row = await db.student.findUniqueOrThrow({
      where: { id: student.id },
      select: { parentEmail: true },
    });
    expect(row.parentEmail).toBe(parentEmail);
    const sent = await db.emailMessage.count({
      where: { adminUserId: tutor.id, toEmail: stranger },
    });
    expect(sent).toBe(0);
  });

  it("refuses a waitlisted tutor before creating an outbox row", async () => {
    const { tutor, student, parentEmail } = await seedPair("WAITLISTED");
    actAs(tutor);
    const result = await sendUpdateEmail(null, form(student.id, parentEmail));
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/not yet approved/);
    const sent = await db.emailMessage.count({ where: { adminUserId: tutor.id } });
    expect(sent).toBe(0);
    expect(await db.shareLink.count({ where: { studentId: student.id } })).toBe(0);
  });

  it("refuses an env-only login the same way saving a parent email does, and writes no share link", async () => {
    const { student, parentEmail } = await seedPair("APPROVED");
    scopeMock.mockResolvedValue({ kind: "env", email: "env-admin@example.com" });
    const result = await sendUpdateEmail(null, form(student.id, parentEmail));
    expect(result).toEqual({
      ok: false,
      sent: false,
      error: "You need to be signed in as a tutor.",
    });
    expect(await db.shareLink.count({ where: { studentId: student.id } })).toBe(0);
    expect(await db.emailMessage.count({ where: { toEmail: parentEmail } })).toBe(0);
  });

  it("refuses the send after the daily cap and does not add another outbox row", async () => {
    process.env.TUTOR_DAILY_UPDATE_EMAIL_CAP = "2";
    const { tutor, student, parentEmail } = await seedPair("APPROVED");
    actAs(tutor);
    const first = await sendUpdateEmail(null, form(student.id, parentEmail));
    const second = await sendUpdateEmail(null, form(student.id, parentEmail));
    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    const before = await db.emailMessage.count({ where: { adminUserId: tutor.id } });
    const linksBefore = await db.shareLink.count({ where: { studentId: student.id } });
    const third = await sendUpdateEmail(null, form(student.id, parentEmail));
    expect(third).toEqual({ ok: false, sent: false, error: UPDATE_CAP_MESSAGE });
    expect(await db.shareLink.count({ where: { studentId: student.id } })).toBe(linksBefore);
    const after = await db.emailMessage.count({ where: { adminUserId: tutor.id } });
    expect(after).toBe(before);
    expect(before).toBe(2);
  });
});
