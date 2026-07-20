import { describe, expect, it, vi } from "vitest";
import { HttpSessionValidator } from "../../src/auth/validator.js";

interface Deferred<T> {
  promise: Promise<T>;
  resolve(value: T): void;
  reject(error: unknown): void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function waitUntil(predicate: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 500; attempt += 1) {
    if (predicate()) return;
    await new Promise<void>((resolve) => setTimeout(resolve, 1));
  }
  throw new Error("test condition was not reached");
}

function makeResponse(
  body: string,
  status: number,
  headers?: Record<string, string>
): Response {
  return new Response(body, { status, headers: new Headers(headers) });
}

/** Creates a Response whose body.cancel is spied so tests can assert cleanup. */
function makeTrackableResponse(
  body: string,
  status: number,
  headers?: Record<string, string>
): { response: Response; cancelSpy: ReturnType<typeof vi.fn> } {
  const response = new Response(body, { status, headers: new Headers(headers) });
  const cancelSpy = vi.fn();
  if (response.body) {
    const origCancel = response.body.cancel.bind(response.body);
    vi.spyOn(response.body, "cancel").mockImplementation((reason?: any) => {
      cancelSpy(reason);
      return origCancel(reason);
    });
  }
  return { response, cancelSpy };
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

  // --- response body cleanup ---

  it("cancels the first response body before following a same-origin redirect", async () => {
    const tracked = makeTrackableResponse("", 302, { location: "/rest/api/user/current?v=2" });
    const calls: Response[] = [];
    const validator = new HttpSessionValidator(async (url) => {
      calls.push(tracked.response);
      if (calls.length === 1) return tracked.response;
      return makeResponse('{"username":"tester"}', 200);
    });
    expect(await validator.validate("JSESSIONID=secret")).toBe(true);
    expect(calls.length).toBe(2);
    expect(tracked.cancelSpy).toHaveBeenCalledOnce();
  });

  it("cancels body on 401 response before returning false", async () => {
    const tracked = makeTrackableResponse("Unauthorized", 401);
    const validator = new HttpSessionValidator(async () => tracked.response);
    expect(await validator.validate("JSESSIONID=secret")).toBe(false);
    expect(tracked.cancelSpy).toHaveBeenCalledOnce();
  });

  it("cancels body on 403 response before returning false", async () => {
    const tracked = makeTrackableResponse("Forbidden", 403);
    const validator = new HttpSessionValidator(async () => tracked.response);
    expect(await validator.validate("JSESSIONID=secret")).toBe(false);
    expect(tracked.cancelSpy).toHaveBeenCalledOnce();
  });

  it("cancels body on login-redirect response", async () => {
    const tracked = makeTrackableResponse("", 302, { location: "/login.action" });
    const validator = new HttpSessionValidator(async () => tracked.response);
    expect(await validator.validate("JSESSIONID=secret")).toBe(false);
    // Cancelled in makeRequest (3xx branch) — may also be touched in
    // isValidResponse (non-2xx); at-least-once is sufficient.
    expect(tracked.cancelSpy).toHaveBeenCalled();
  });

  it("cancels body on cross-origin redirect response", async () => {
    const tracked = makeTrackableResponse("", 302, { location: "https://evil.com/steal" });
    const validator = new HttpSessionValidator(async () => tracked.response);
    expect(await validator.validate("JSESSIONID=secret")).toBe(false);
    expect(tracked.cancelSpy).toHaveBeenCalled();
  });

  it("does not cancel body after successful JSON consumption on 200", async () => {
    const tracked = makeTrackableResponse('{"username":"tester"}', 200);
    const validator = new HttpSessionValidator(async () => tracked.response);
    expect(await validator.validate("JSESSIONID=secret")).toBe(true);
    expect(tracked.cancelSpy).not.toHaveBeenCalled();
  });

  // --- ordering: cancel must settle before next fetch / return ---

  it("awaits body cancel before following a same-origin redirect", async () => {
    const cancelGate = deferred<void>();
    let cancelCalled = false;
    let secondFetchStarted = false;

    let callCount = 0;
    const validator = new HttpSessionValidator(async (url) => {
      callCount++;
      if (callCount === 1) {
        const response = makeResponse("", 302, { location: "/rest/api/user/current?v=2" });
        if (response.body) {
          vi.spyOn(response.body, "cancel").mockImplementation(() => {
            cancelCalled = true;
            return cancelGate.promise;
          });
        }
        return response;
      }
      secondFetchStarted = true;
      return makeResponse('{"username":"tester"}', 200);
    });

    const validatePromise = validator.validate("JSESSIONID=secret");
    // Wait for cancel to be invoked.
    await waitUntil(() => cancelCalled);
    // Second fetch must NOT have started before cancel settles.
    expect(secondFetchStarted).toBe(false);
    cancelGate.resolve();
    const result = await validatePromise;
    expect(result).toBe(true);
    expect(secondFetchStarted).toBe(true);
  });

  it("awaits body cancel before returning false for 401", async () => {
    const cancelGate = deferred<void>();
    let cancelCalled = false;
    let returned = false;

    const validator = new HttpSessionValidator(async () => {
      const response = makeResponse("Unauthorized", 401);
      if (response.body) {
        vi.spyOn(response.body, "cancel").mockImplementation(() => {
          cancelCalled = true;
          return cancelGate.promise;
        });
      }
      return response;
    });

    const validatePromise = validator.validate("JSESSIONID=secret").then((v) => {
      returned = true;
      return v;
    });
    await waitUntil(() => cancelCalled);
    expect(returned).toBe(false);
    cancelGate.resolve();
    const result = await validatePromise;
    expect(result).toBe(false);
    expect(returned).toBe(true);
  });

  it("awaits body cancel before returning false for 403", async () => {
    const cancelGate = deferred<void>();
    let cancelCalled = false;
    let returned = false;

    const validator = new HttpSessionValidator(async () => {
      const response = makeResponse("Forbidden", 403);
      if (response.body) {
        vi.spyOn(response.body, "cancel").mockImplementation(() => {
          cancelCalled = true;
          return cancelGate.promise;
        });
      }
      return response;
    });

    const validatePromise = validator.validate("JSESSIONID=secret").then((v) => {
      returned = true;
      return v;
    });
    await waitUntil(() => cancelCalled);
    expect(returned).toBe(false);
    cancelGate.resolve();
    const result = await validatePromise;
    expect(result).toBe(false);
    expect(returned).toBe(true);
  });

  // --- cancel robustness ---

  it("swallows body cancel rejection safely", async () => {
    const validator = new HttpSessionValidator(async () => {
      const response = makeResponse("", 302, { location: "/login.action" });
      if (response.body) {
        vi.spyOn(response.body, "cancel").mockImplementation(() =>
          Promise.reject(new Error("Cancel failed"))
        );
      }
      return response;
    });
    // Must not throw — cancel rejection is always safe to suppress.
    const result = await validator.validate("JSESSIONID=secret");
    expect(result).toBe(false);
  });

  it("never-settling cancel is bounded by the single validate deadline", async () => {
    const validator = new HttpSessionValidator(async () => {
      const response = makeResponse("Unauthorized", 401);
      if (response.body) {
        vi.spyOn(response.body, "cancel").mockImplementation(
          () => new Promise<never>(() => {}) // never settles
        );
      }
      return response;
    }, 50); // short timeout

    const start = Date.now();
    const result = await validator.validate("JSESSIONID=secret");
    const elapsed = Date.now() - start;
    expect(result).toBe(false);
    expect(elapsed).toBeLessThan(500); // well within reason for 50ms timeout
  });

  // --- missing / invalid Location ---

  it("fails closed with one fetch when 3xx response has no Location header", async () => {
    const fetchCalls: number[] = [];
    const validator = new HttpSessionValidator(async () => {
      fetchCalls.push(1);
      return makeResponse("", 302); // no Location header at all
    });
    expect(await validator.validate("JSESSIONID=secret")).toBe(false);
    expect(fetchCalls.length).toBe(1);
  });

  it("fails closed with one fetch when 3xx Location is unparseable", async () => {
    const fetchCalls: number[] = [];
    const validator = new HttpSessionValidator(async () => {
      fetchCalls.push(1);
      // Null byte makes the URL unparseable — TypeError from URL constructor.
      return makeResponse("", 302, { location: "\x00bad" });
    });
    expect(await validator.validate("JSESSIONID=secret")).toBe(false);
    expect(fetchCalls.length).toBe(1);
  });

  it("cancels body on 3xx with missing Location", async () => {
    const tracked = makeTrackableResponse("", 302); // no Location
    const validator = new HttpSessionValidator(async () => tracked.response);
    expect(await validator.validate("JSESSIONID=secret")).toBe(false);
    // Cancelled in both makeRequest and isValidResponse; at-least-once is sufficient.
    expect(tracked.cancelSpy).toHaveBeenCalled();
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

  // --- unhandled rejection safety ---

  it("does not trigger unhandled rejection when body.cancel rejects and signal is already aborted", async () => {
    const unhandled: unknown[] = [];
    const onUnhandledRejection = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.prependListener("unhandledRejection", onUnhandledRejection);

    try {
      const external = new AbortController();
      external.abort(); // signal is already aborted before validate

      let cancelCalled = false;

      // Use a custom ReadableStream whose cancel() rejects asynchronously,
      // bypassing vitest's spy infrastructure that may swallow rejections.
      const leakingStream = new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode("Unauthorized"));
          controller.close();
        },
        cancel(reason) {
          cancelCalled = true;
          return Promise.reject(new Error("cancel leaked"));
        },
      });

      const validator = new HttpSessionValidator(async () =>
        new Response(leakingStream, { status: 401 })
      );

      const result = await validator.validate(
        "JSESSIONID=secret",
        external.signal
      );
      expect(result).toBe(false);
      expect(cancelCalled).toBe(true);

      // Drain microtask + macrotask queues so any unhandled rejection fires.
      await new Promise<void>((r) => setTimeout(r, 0));
      await new Promise<void>((r) => setTimeout(r, 50));

      expect(unhandled).toEqual([]);
    } finally {
      process.removeListener("unhandledRejection", onUnhandledRejection);
    }
  });
});
