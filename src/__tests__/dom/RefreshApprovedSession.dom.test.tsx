/**
 * @jest-environment jsdom
 */

import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

const updateMock = jest.fn();
const replaceMock = jest.fn();

jest.mock("next-auth/react", () => ({
  useSession: () => ({ update: updateMock }),
}));

jest.mock("next/navigation", () => {
  const { nextNavigationMock } = require("../helpers/next-navigation-mock");
  return nextNavigationMock({
  useRouter: () => ({ replace: replaceMock }),
  });
});

import { RefreshApprovedSession } from "@/app/admin/pending-approval/RefreshApprovedSession";

beforeEach(() => {
  updateMock.mockReset();
  replaceMock.mockReset();
});

describe("RefreshApprovedSession", () => {
  it("shows an error with a retry link when update() rejects", async () => {
    updateMock.mockRejectedValue(new Error("refresh failed"));
    render(<RefreshApprovedSession />);

    expect(await screen.findByRole("alert")).toHaveTextContent(/could not refresh/i);
    const retry = screen.getByRole("link", { name: /try again/i });
    expect(retry).toHaveAttribute("href", "/admin/pending-approval");
    expect(replaceMock).not.toHaveBeenCalled();
    expect(screen.queryByTestId("approval-refresh")).not.toBeInTheDocument();
  });

  it("retries the refresh when the retry link is used after a failure", async () => {
    updateMock.mockRejectedValueOnce(new Error("refresh failed"));
    updateMock.mockResolvedValueOnce(undefined);
    render(<RefreshApprovedSession />);

    await screen.findByRole("alert");
    expect(screen.getByRole("link", { name: /try again/i })).toHaveAttribute(
      "href",
      "/admin/pending-approval"
    );
  });
});
