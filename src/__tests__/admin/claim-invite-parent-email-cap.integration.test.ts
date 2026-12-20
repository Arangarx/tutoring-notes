/**
 * @jest-environment node
 *
 * POST /api/students/[studentId]/claim-invites must not store a new parent
 * address outside the daily save cap. A student who already has a stored
 * parent email keeps today's mint-and-mail path.
 */

const mockGetServerSession = jest.fn();
jest.mock("next-auth", () => ({
  getServerSession: (...args: unknown[]) => mockGetServerSession(...args),
}));
jest.mock("next-auth/next", () => ({
  getServerSession: (...args: unknown[]) => mockGetServerSession(...args),
}));
jest.mock("@/auth-options", () => ({ authOptions: {} }));
jest.mock("next/cache", () => ({
  __esModule: true,
  revalidatePath: jest.fn(),
  revalidateTag: jest.fn(),
}));
jest.mock("next/navigation", () => {
  const { nextNavigationMock } = require("../helpers/next-navigation-mock");
  return nextNavigationMock({
  __esModule: true,
  redirect: (url: string) => {
    throw new Error(`NEXT_REDIRECT:${url}`);
  },
  notFound: () => {
    throw new Error("NEXT_NOT_FOUND");
  },
  });
});

import { NextRequest } from "next/server";
import { db } from "@/lib/db";
import { POST } from "@/app/api/students/[studentId]/claim-invites/route";
import { uniq } from "../helpers/unique-test-token";
import { gatedTutorSessionUser } from "../helpers/gated-tutor-session";

const SAVE_CAP_MESSAGE =
  "You've reached today's limit for saving a parent email. Try again tomorrow.";

const prevCap = process.env.TUTOR_DAILY_PARENT_EMAIL_SAVE_CAP;

beforeAll(() => {
  process.env.TUTOR_DAILY_PARENT_EMAIL_SAVE_CAP = "5";
});

afterAll(async () => {
  if (prevCap === undefined) delete process.env.TUTOR_DAILY_PARENT_EMAIL_SAVE_CAP;
  else process.env.TUTOR_DAILY_PARENT_EMAIL_SAVE_CAP = prevCap;
  await db.$disconnect();
});

function actAs(tutor: { id: string; email: string }) {
  mockGetServerSession.mockResolvedValue({
    user: gatedTutorSessionUser(tutor.email, { id: tutor.id }),
  });
}

async function seedTutor() {
  return db.adminUser.create({
    data: {
      email: `${uniq("claim-cap")}@example.com`,
      role: "TUTOR",
      approvalStatus: "APPROVED",
      emailVerifiedAt: new Date("2026-01-01"),
    },
  });
}

async function seedUnclaimedStudent(adminUserId: string, parentEmail: string | null) {
  return db.student.create({
    data: {
      name: `Claim child ${uniq("stu")}`,
      adminUserId,
      parentEmail,
    },
  });
}

async function postClaimInvite(studentId: string, inviteEmail?: string) {
  const req = new NextRequest(`http://localhost/api/students/${studentId}/claim-invites`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(inviteEmail ? { inviteEmail } : {}),
  });
  return POST(req, { params: Promise.resolve({ studentId }) });
}

describe("claim-invite parent email save cap", () => {
  it("refuses the 6th new parent address in a day and writes no invite or mail row", async () => {
    const tutor = await seedTutor();
    actAs(tutor);

    for (let i = 0; i < 5; i++) {
      const student = await seedUnclaimedStudent(tutor.id, null);
      const email = `${uniq(`new${i}`)}@example.com`;
      const res = await postClaimInvite(student.id, email);
      expect(res.status).toBe(200);
      const stored = await db.student.findUniqueOrThrow({
        where: { id: student.id },
        select: { parentEmail: true },
      });
      expect(stored.parentEmail).toBe(email);
    }

    const sixth = await seedUnclaimedStudent(tutor.id, null);
    const sixthEmail = `${uniq("sixth")}@example.com`;
    const invitesBefore = await db.studentClaimInvite.count({ where: { adminUserId: tutor.id } });
    const mailBefore = await db.emailMessage.count();

    const refused = await postClaimInvite(sixth.id, sixthEmail);
    expect(refused.status).toBe(429);
    const body = (await refused.json()) as { error?: string };
    expect(body.error).toBe(SAVE_CAP_MESSAGE);

    const sixthRow = await db.student.findUniqueOrThrow({
      where: { id: sixth.id },
      select: { parentEmail: true },
    });
    expect(sixthRow.parentEmail).toBeNull();
    expect(await db.studentClaimInvite.count({ where: { adminUserId: tutor.id } })).toBe(invitesBefore);
    expect(await db.studentClaimInvite.count({ where: { studentId: sixth.id } })).toBe(0);
    expect(await db.emailMessage.count()).toBe(mailBefore);
  });

  it("still mints when a parent email is already stored, even after the save cap is spent", async () => {
    const tutor = await seedTutor();
    actAs(tutor);

    for (let i = 0; i < 5; i++) {
      const student = await seedUnclaimedStudent(tutor.id, null);
      const res = await postClaimInvite(student.id, `${uniq(`spent${i}`)}@example.com`);
      expect(res.status).toBe(200);
    }

    const storedEmail = `${uniq("stored")}@example.com`;
    const stored = await seedUnclaimedStudent(tutor.id, storedEmail);
    const res = await postClaimInvite(stored.id);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { inviteLink?: string };
    expect(body.inviteLink).toMatch(/^\/claim\//);
    expect(await db.studentClaimInvite.count({ where: { studentId: stored.id } })).toBe(1);
    const row = await db.student.findUniqueOrThrow({
      where: { id: stored.id },
      select: { parentEmail: true },
    });
    expect(row.parentEmail).toBe(storedEmail);
  });
});
