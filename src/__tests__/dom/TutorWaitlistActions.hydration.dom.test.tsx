/**
 * @jest-environment jsdom
 */

/**
 * Server HTML for tutor waitlist Approve/Reject must ship both controls
 * disabled. A click before React hydrates never reaches onClick.
 * renderToString does not run effects, so useHydrated() is still false.
 *
 * red-proof is temporarily removing `disabled={!hydrated || isPending}`
 * from TutorWaitlistActions (do not actually leave it removed).
 */

import { renderToString } from "react-dom/server";

jest.mock("@/app/admin/tutor-approvals/actions", () => ({
  __esModule: true,
  approveTutorAction: jest.fn(),
  rejectTutorAction: jest.fn(),
}));

import { TutorWaitlistActions } from "@/app/admin/tutor-approvals/TutorWaitlistActions";
import { DISABLED_ATTR, openTagAt } from "@/__tests__/helpers/note-form-disabled-html";

function buttonTag(html: string, testId: string): string {
  const marker = html.indexOf(`data-testid="${testId}"`);
  if (marker < 0) throw new Error(`missing ${testId}`);
  return openTagAt(html, marker);
}

describe("TutorWaitlistActions server HTML", () => {
  it("disables Approve and Reject until hydration", () => {
    const html = renderToString(
      <TutorWaitlistActions adminUserId="adm_hydrate" tutorEmail="tutor@example.com" />
    );
    expect(buttonTag(html, "tutor-approve-button")).toMatch(DISABLED_ATTR);
    expect(buttonTag(html, "tutor-reject-button")).toMatch(DISABLED_ATTR);
  });
});
