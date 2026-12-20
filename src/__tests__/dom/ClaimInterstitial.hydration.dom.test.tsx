/**
 * @jest-environment jsdom
 *
 * Claim radios start uncontrolled so a click on the SSR markup survives
 * hydrate. They stay uncontrolled, so React must not warn about switching
 * from uncontrolled to controlled.
 */

import React from "react";
import { render, waitFor } from "@testing-library/react";
import { ClaimInterstitial } from "@/app/claim/[token]/ClaimInterstitial";

describe("ClaimInterstitial radio hydration", () => {
  it("emits no React warning when claim radios switch from unchecked to controlled", async () => {
    const error = jest.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      render(
        <ClaimInterstitial
          rawToken="tok_hydrate"
          studentName="Learner"
          tutorName="Tutor"
          signedInEmail="parent@example.com"
          ownedProfiles={[{ id: "lp_1", displayName: "Child", isSelfLearner: false }]}
          inviteTarget="child_learner"
        />
      );
      await waitFor(() => {
        const radio = document.querySelector<HTMLInputElement>(
          'input[name="claim-target"][value="create_child"]'
        );
        expect(radio).not.toBeNull();
      });
      expect(error).not.toHaveBeenCalled();
    } finally {
      error.mockRestore();
    }
  });
});
