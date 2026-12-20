/**
 * @jest-environment node
 *
 * Events fetch classification. 401 and 403 are a bad token, so they retry.
 * 404 is handled separately as missing. Other 4xx stay permanent.
 */

import { classifyEventsFetchFailure } from "@/lib/erasure/blob-inventory";

describe("classifyEventsFetchFailure", () => {
  it("treats HTTP 401 and HTTP 403 as transient", () => {
    expect(classifyEventsFetchFailure(new Error("HTTP 401 Unauthorized"))).toBe("transient");
    expect(classifyEventsFetchFailure(new Error("HTTP 403 Forbidden"))).toBe("transient");
  });

  it("treats HTTP 400 and a JSON parse error as permanent", () => {
    expect(classifyEventsFetchFailure(new Error("HTTP 400 Bad Request"))).toBe("permanent");
    expect(classifyEventsFetchFailure(new SyntaxError("Unexpected token"))).toBe("permanent");
  });

  it("treats HTTP 500 as transient", () => {
    expect(classifyEventsFetchFailure(new Error("HTTP 500 Internal Server Error"))).toBe("transient");
  });
});
