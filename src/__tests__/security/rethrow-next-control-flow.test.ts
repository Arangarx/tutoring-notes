/**
 * @jest-environment node
 *
 * rethrowNextControlFlow must rethrow Next's real notFound digest. A mocked
 * `Error("NEXT_NOT_FOUND")` is not a Next control-flow signal.
 */

import { notFound } from "next/navigation";
import { rethrowNextControlFlow } from "@/lib/rethrow-next-control-flow";

function digestOf(err: unknown): string | undefined {
  if (err && typeof err === "object" && "digest" in err) {
    const digest = (err as { digest: unknown }).digest;
    return typeof digest === "string" ? digest : undefined;
  }
  return undefined;
}

describe("rethrowNextControlFlow", () => {
  it("rethrows a real notFound() digest", () => {
    let caught: unknown;
    try {
      notFound();
    } catch (err) {
      caught = err;
    }
    expect(digestOf(caught)?.startsWith("NEXT_HTTP_ERROR_FALLBACK")).toBe(true);

    expect(() => rethrowNextControlFlow(caught)).toThrow();
    try {
      rethrowNextControlFlow(caught);
    } catch (err) {
      expect(digestOf(err)?.startsWith("NEXT_HTTP_ERROR_FALLBACK")).toBe(true);
    }
  });

  it("does not treat a plain Error as Next control flow", () => {
    expect(() => rethrowNextControlFlow(new Error("NEXT_NOT_FOUND"))).not.toThrow();
  });
});
