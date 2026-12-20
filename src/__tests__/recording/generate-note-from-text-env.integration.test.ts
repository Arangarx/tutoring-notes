/**
 * @jest-environment node
 *
 * Env-only login cannot generate a text note. Same copy as send/save email.
 */

const scopeMock = jest.fn();
jest.mock("@/lib/student-scope", () => {
  const actual = jest.requireActual("@/lib/student-scope");
  return {
    ...actual,
    getStudentScope: () => scopeMock(),
    assertOwnsMutableStudent: async () => undefined,
  };
});

const generateSessionNoteMock = jest.fn();
jest.mock("@/lib/ai", () => {
  const actual = jest.requireActual("@/lib/ai");
  return {
    ...actual,
    generateSessionNote: (...args: unknown[]) => generateSessionNoteMock(...args),
  };
});

import { generateNoteFromTextAction } from "@/app/admin/students/[id]/actions";

describe("generateNoteFromTextAction env login", () => {
  it("refuses when adminUserId is null", async () => {
    scopeMock.mockResolvedValue({ kind: "env", email: "env-admin@example.com" });
    generateSessionNoteMock.mockReset();
    const result = await generateNoteFromTextAction(
      "student-1",
      "We practiced fractions for twenty minutes today."
    );
    expect(result).toEqual({
      ok: false,
      error: "You need to be signed in as a tutor.",
    });
    expect(generateSessionNoteMock).not.toHaveBeenCalled();
  });
});
