/**
 * @jest-environment jsdom
 *
 * Account-holder signup surfaces the server's 503 error text instead of a
 * generic failure line. Independent oracle: the JSON `error` string the
 * signup route actually returns when mail is unavailable.
 */

import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

import AccountSignupPage from "@/app/account/signup/page";
import { ClaimAuthGate } from "@/app/claim/[token]/ClaimAuthGate";
import { OUTBOUND_MAIL_UNAVAILABLE_MESSAGE } from "@/lib/pilot-caps";

jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn() }),
  useSearchParams: () => new URLSearchParams(),
  usePathname: () => "/account/signup",
}));

const STRONG = "Horse-Battery!Staple42";

async function fillAccountSignup() {
  const user = userEvent.setup();
  await user.type(screen.getByLabelText(/^email$/i), "parent@example.com");
  await user.type(screen.getByLabelText(/^password$/i), STRONG);
  await user.type(screen.getByLabelText(/confirm password/i), STRONG);
  await user.click(screen.getByRole("button", { name: /create account/i }));
}

describe("signup 503 copy", () => {
  const originalFetch = global.fetch;

  afterEach(() => {
    global.fetch = originalFetch;
  });

  it("account signup shows the server error text from a 503 body", async () => {
    global.fetch = jest.fn().mockResolvedValue({
      ok: false,
      status: 503,
      json: async () => ({ ok: false, error: OUTBOUND_MAIL_UNAVAILABLE_MESSAGE }),
    }) as unknown as typeof fetch;

    render(<AccountSignupPage />);
    await fillAccountSignup();

    await waitFor(() => {
      expect(screen.getByRole("alert")).toHaveTextContent(OUTBOUND_MAIL_UNAVAILABLE_MESSAGE);
    });
    expect(screen.queryByText("Something went wrong. Please try again.")).toBeNull();
  });

  it("claim signup shows the server error text from a 503 body", async () => {
    global.fetch = jest.fn().mockResolvedValue({
      ok: false,
      status: 503,
      json: async () => ({ ok: false, error: OUTBOUND_MAIL_UNAVAILABLE_MESSAGE }),
    }) as unknown as typeof fetch;

    const user = userEvent.setup();
    render(
      <ClaimAuthGate rawToken="tok" studentName="Sam" tutorName="Sarah" />
    );
    await user.click(screen.getByRole("button", { name: /create self learner \/ parent account/i }));
    await user.type(screen.getByLabelText(/^email$/i), "parent@example.com");
    await user.type(screen.getByLabelText(/^password$/i), STRONG);
    await user.click(screen.getByRole("button", { name: /create account to connect/i }));

    await waitFor(() => {
      expect(screen.getByRole("alert")).toHaveTextContent(OUTBOUND_MAIL_UNAVAILABLE_MESSAGE);
    });
    expect(screen.queryByText("Something went wrong. Please try again.")).toBeNull();
  });
});
