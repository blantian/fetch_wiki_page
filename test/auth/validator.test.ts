import { describe, expect, it } from "vitest";
import { HttpSessionValidator } from "../../src/auth/validator.js";

/** Creates a Response-like object matching the minimal fetch API surface. */
function makeResponse(
  body: string,
  status: number,
  headers?: Record<string, string>
): Response {
  return new Response(body, {
    status,
    headers: new Headers(headers),
  });
}

describe("HttpSessionValidator", () => {
  it("classifies authenticated sessions from valid JSON identity", async () => {
    const validator = new HttpSessionValidator(async () =>
      makeResponse('{"username":"tester"}', 200)
    );
    expect(await validator.validate("JSESSIONID=secret")).toBe(true);
  });

  it("classifies redirected sessions as unauthenticated", async () => {
    const validator = new HttpSessionValidator(async () =>
      makeResponse("", 302, { location: "/login.action" })
    );
    expect(await validator.validate("JSESSIONID=secret")).toBe(false);
  });

  it("returns false for 401 responses", async () => {
    const validator = new HttpSessionValidator(async () =>
      makeResponse("Unauthorized", 401)
    );
    expect(await validator.validate("JSESSIONID=secret")).toBe(false);
  });

  it("returns false for 403 responses", async () => {
    const validator = new HttpSessionValidator(async () =>
      makeResponse("Forbidden", 403)
    );
    expect(await validator.validate("JSESSIONID=secret")).toBe(false);
  });

  it("returns false for network errors", async () => {
    const validator = new HttpSessionValidator(async () => {
      throw new Error("Network error");
    });
    expect(await validator.validate("JSESSIONID=secret")).toBe(false);
  });

  it("returns false for non-JSON identity response bodies", async () => {
    const validator = new HttpSessionValidator(async () =>
      makeResponse("not json", 200)
    );
    expect(await validator.validate("JSESSIONID=secret")).toBe(false);
  });

  it("returns false for JSON identity that is not an object", async () => {
    const validator = new HttpSessionValidator(async () =>
      makeResponse('"just a string"', 200)
    );
    expect(await validator.validate("JSESSIONID=secret")).toBe(false);
  });

  it("never exposes cookie values in error scenarios", async () => {
    // The validator should not throw errors containing the cookie value.
    // It should return false silently.
    const validator = new HttpSessionValidator(async () => {
      throw new Error("Connection refused");
    });
    const result = await validator.validate("SECRET_COOKIE=abc123");
    expect(result).toBe(false);
    // If it threw, the test would fail — returning false is the contract.
  });

  it("resolves true for 200 with minimal valid JSON object", async () => {
    const validator = new HttpSessionValidator(async () =>
      makeResponse("{}", 200)
    );
    expect(await validator.validate("any=value")).toBe(true);
  });

  it("treats 302 without login in location as unauthenticated", async () => {
    // Any redirect response is treated as unauthenticated
    const validator = new HttpSessionValidator(async () =>
      makeResponse("", 302, { location: "/dashboard" })
    );
    expect(await validator.validate("any=value")).toBe(false);
  });
});
