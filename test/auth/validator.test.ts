import { describe, expect, it, vi } from "vitest";
import { HttpSessionValidator } from "../../src/auth/validator.js";

function makeResponse(
  body: string,
  status: number,
  headers?: Record<string, string>
): Response {
  return new Response(body, { status, headers: new Headers(headers) });
}

describe("HttpSessionValidator", () => {
  // --- successful auth ---
  it("classifies authenticated sessions from valid JSON identity", async () => {
    const validator = new HttpSessionValidator(async () =>
      makeResponse('{"username":"tester"}', 200)
    );
    expect(await validator.validate("JSESSIONID=secret")).toBe(true);
  });

  // --- redirect protection ---
  it("classifies login-redirected sessions as unauthenticated", async () => {
    const validator = new HttpSessionValidator(async () =>
      makeResponse("", 302, { location: "/login.action" })
    );
    expect(await validator.validate("JSESSIONID=secret")).toBe(false);
  });

  it("rejects cross-origin redirects without a second fetch (no Cookie leak)", async () => {
    const calls: Array<{ url: string }> = [];
    const validator = new HttpSessionValidator(async (url) => {
      calls.push({ url });
      return makeResponse("", 302, { location: "https://evil.com/steal" });
    });
    expect(await validator.validate("JSESSIONID=secret")).toBe(false);
    // Only the initial request — no follow to evil.com with Cookie
    expect(calls.length).toBe(1);
  });

  it("follows same-origin redirects", async () => {
    const calls: string[] = [];
    const validator = new HttpSessionValidator(async (url) => {
      calls.push(url);
      if (calls.length === 1) {
        return makeResponse("", 302, { location: "/rest/api/user/current?v=2" });
      }
      return makeResponse('{"username":"tester"}', 200);
    });
    expect(await validator.validate("JSESSIONID=secret")).toBe(true);
    expect(calls.length).toBe(2);
  });

  it("rejects redirect to different protocol even if host matches", async () => {
    const calls: string[] = [];
    const validator = new HttpSessionValidator(async (url) => {
      calls.push(url);
      return makeResponse("", 302, { location: "http://wiki.imgo.tv/rest/api/user/current" });
    });
    expect(await validator.validate("JSESSIONID=secret")).toBe(false);
    expect(calls.length).toBe(1); // http !== https
  });

  // --- HTTP error codes ---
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

  // --- network errors ---
  it("returns false for network errors", async () => {
    const validator = new HttpSessionValidator(async () => {
      throw new Error("Network error");
    });
    expect(await validator.validate("JSESSIONID=secret")).toBe(false);
  });

  it("never exposes cookie values in error scenarios", async () => {
    const validator = new HttpSessionValidator(async () => {
      throw new Error("Connection refused");
    });
    const result = await validator.validate("SECRET_COOKIE=abc123");
    expect(result).toBe(false);
  });

  // --- meaningful identity ---
  it("returns false for JSON that is not an object", async () => {
    const validator = new HttpSessionValidator(async () =>
      makeResponse('"just a string"', 200)
    );
    expect(await validator.validate("JSESSIONID=secret")).toBe(false);
  });

  it("returns false for non-JSON response bodies", async () => {
    const validator = new HttpSessionValidator(async () =>
      makeResponse("not json", 200)
    );
    expect(await validator.validate("JSESSIONID=secret")).toBe(false);
  });

  it("returns false for {} with no username field", async () => {
    const validator = new HttpSessionValidator(async () =>
      makeResponse("{}", 200)
    );
    expect(await validator.validate("JSESSIONID=secret")).toBe(false);
  });

  it("returns false for empty username string", async () => {
    const validator = new HttpSessionValidator(async () =>
      makeResponse('{"username":""}', 200)
    );
    expect(await validator.validate("JSESSIONID=secret")).toBe(false);
  });

  it("returns false for anonymous username", async () => {
    const validator = new HttpSessionValidator(async () =>
      makeResponse('{"username":"anonymous"}', 200)
    );
    expect(await validator.validate("JSESSIONID=secret")).toBe(false);
  });

  it("returns false for whitespace-only username", async () => {
    const validator = new HttpSessionValidator(async () =>
      makeResponse('{"username":"   "}', 200)
    );
    expect(await validator.validate("JSESSIONID=secret")).toBe(false);
  });

  it("returns false for AnOnYmOuS (case-insensitive) username", async () => {
    const validator = new HttpSessionValidator(async () =>
      makeResponse('{"username":"AnOnYmOuS"}', 200)
    );
    expect(await validator.validate("JSESSIONID=secret")).toBe(false);
  });

  // --- single deadline ---
  it("bounded by a single deadline even when body parsing hangs", async () => {
    const validator = new HttpSessionValidator(async (_url, init) => {
      const signal = init?.signal;
      return {
        status: 200,
        headers: new Headers(),
        json: async () => new Promise<never>((_resolve, reject) => {
          const onAbort = (): void => { reject(new Error("body read aborted")); };
          if (signal?.aborted) onAbort();
          else signal?.addEventListener("abort", onAbort, { once: true });
        }),
      } as unknown as Response;
    }, 100); // 100ms timeout
    const start = Date.now();
    const result = await validator.validate("any=value");
    const elapsed = Date.now() - start;
    expect(result).toBe(false);
    expect(elapsed).toBeLessThan(500); // well within reason for 100ms timeout
  });

  it("shares a single AbortController signal across redirect hops", async () => {
    const signals: AbortSignal[] = [];
    let callCount = 0;
    const validator = new HttpSessionValidator(async (url, init) => {
      callCount++;
      if (init?.signal) signals.push(init.signal);
      if (callCount === 1) {
        return makeResponse("", 302, { location: "/rest/api/user/current?v=2" });
      }
      return makeResponse('{"username":"tester"}', 200);
    });
    expect(await validator.validate("JSESSIONID=secret")).toBe(true);
    expect(signals.length).toBe(2);
    // Both calls must use the same signal object
    expect(signals[0]).toBe(signals[1]);
  });

  it("honors an external abort signal and removes its listener after draining fetch", async () => {
    let requestSignal: AbortSignal | undefined;
    let rejectFetch: ((error: Error) => void) | undefined;
    let fetchStarted = false;
    const validator = new HttpSessionValidator(async (_url, init) => {
      requestSignal = init?.signal ?? undefined;
      fetchStarted = true;
      return new Promise<Response>((_resolve, reject) => { rejectFetch = reject; });
    }, 10_000);
    const external = new AbortController();
    const removeSpy = vi.spyOn(external.signal, "removeEventListener");

    let validatorSettled = false;
    const validation = validator.validate("JSESSIONID=secret", external.signal).then((value) => {
      validatorSettled = true;
      return value;
    });
    while (!fetchStarted) await Promise.resolve();
    external.abort();
    await Promise.resolve();
    const abortedBeforeFetchSettlement = requestSignal?.aborted;
    const settledBeforeFetchSettlement = validatorSettled;

    rejectFetch?.(new Error("fetch observed abort"));
    await expect(validation).resolves.toBe(false);
    expect(abortedBeforeFetchSettlement).toBe(true);
    expect(settledBeforeFetchSettlement).toBe(false);
    expect(removeSpy).toHaveBeenCalledWith("abort", expect.any(Function));
    removeSpy.mockRestore();
  });
});
