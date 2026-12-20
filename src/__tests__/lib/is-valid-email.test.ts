import { isValidEmail } from "@/lib/is-valid-email";

describe("isValidEmail", () => {
  it("accepts a normal address and rejects blanks and missing domains", () => {
    expect(isValidEmail("tutor@example.com")).toBe(true);
    expect(isValidEmail("")).toBe(false);
    expect(isValidEmail("not-an-email")).toBe(false);
    expect(isValidEmail("no-domain@")).toBe(false);
    expect(isValidEmail("spaces @example.com")).toBe(false);
  });
});
