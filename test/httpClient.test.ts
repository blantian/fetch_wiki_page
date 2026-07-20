import { fetch as undiciFetch, Response } from "undici";
import { describe, expect, it, vi } from "vitest";

import { AuthRequiredError, type AuthResolver } from "../src/auth/index.js";
import {
  WikiHttpClient,
  WikiHttpError,
  userFacingHttpError,
} from "../src/httpClient.js";

function fakeResolver(cookie = "JSESSIONID=secret"): AuthResolver & {
  resolveCookie: ReturnType<typeof vi.fn<AuthResolver["resolveCookie"]>>;
  invalidate: ReturnType<typeof vi.fn<AuthResolver["invalidate"]>>;
} {
  return {
    resolveCookie: vi.fn(async () => ({
      cookie,
      source: "managed_browser" as const,
      cookieNames: ["JSESSIONID"],
    })),
    invalidate: vi.fn(),
  };
}

function responseFetch(status = 200, body = "ok") {
  return vi.fn<typeof undiciFetch>(async () => new Response(body, { status }));
}

describe("WikiHttpClient", () => {
  it("resolves managed authentication for each request and sends its Cookie header", async () => {
    const auth = fakeResolver();
    const request = responseFetch(200, JSON.stringify({ ok: true }));
    const client = new WikiHttpClient(auth, { fetch: request });

    await client.getJson("https://wiki.imgo.tv/rest/api/content/1");
    await client.getText("https://wiki.imgo.tv/pages/1");

    expect(auth.resolveCookie).toHaveBeenCalledTimes(2);
    expect(request).toHaveBeenCalledTimes(2);
    expect(request.mock.calls[0]?.[1]?.headers).toMatchObject({
      Cookie: "JSESSIONID=secret",
    });
  });

  it.each([401, 403])("invalidates managed auth once after HTTP %s without retrying", async (status) => {
    const auth = fakeResolver();
    const request = responseFetch(status, "secret-response-body");
    const client = new WikiHttpClient(auth, { fetch: request });

    await expect(client.getText("https://wiki.imgo.tv/pages/1")).rejects.toMatchObject({ status });

    expect(auth.invalidate).toHaveBeenCalledOnce();
    expect(auth.resolveCookie).toHaveBeenCalledOnce();
    expect(request).toHaveBeenCalledOnce();
  });

  it("does not invalidate managed auth after a non-authentication HTTP error", async () => {
    const auth = fakeResolver();
    const client = new WikiHttpClient(auth, {
      fetch: responseFetch(500, "secret-response-body"),
    });

    await expect(client.getText("https://wiki.imgo.tv/pages/1")).rejects.toBeInstanceOf(WikiHttpError);
    expect(auth.invalidate).not.toHaveBeenCalled();
  });

  it("uses the injected fetch implementation", async () => {
    const auth = fakeResolver();
    const request = responseFetch(200, "injected response");
    const client = new WikiHttpClient(auth, { fetch: request });

    await expect(client.getText("https://wiki.imgo.tv/pages/1")).resolves.toBe("injected response");
    expect(request).toHaveBeenCalledOnce();
  });

  it("aborts a request at the configured timeout", async () => {
    const auth = fakeResolver();
    const request = vi.fn<typeof undiciFetch>((_url, init) => new Promise((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(new Error("The operation was aborted")), {
        once: true,
      });
    }));
    const client = new WikiHttpClient(auth, { fetch: request, timeoutMs: 5 });

    await expect(client.getText("https://wiki.imgo.tv/pages/1")).rejects.toThrow(/aborted/);
    expect(userFacingHttpError(new Error("The operation was aborted"))).toBe("网络异常：Wiki 请求超时");
  });

  it("does not expose injected fetch failure details", async () => {
    const request = vi.fn<typeof undiciFetch>(async () => {
      throw new Error("secret-cookie");
    });
    const client = new WikiHttpClient(fakeResolver(), { fetch: request });

    await expect(client.getText("https://wiki.imgo.tv/pages/1")).rejects.toThrow(
      "Wiki request failed",
    );
  });

  it("returns fixed safe authentication guidance without response secrets", () => {
    const message = userFacingHttpError(
      new WikiHttpError("HTTP 401", 401, "secret-response-body"),
    );

    expect(message).toBe("认证失效，请运行 confluence-wiki-mcp auth login");
    expect(message).not.toContain("secret-response-body");
    expect(userFacingHttpError(new AuthRequiredError("secret-cookie"))).toBe(
      "认证失效，请运行 confluence-wiki-mcp auth login",
    );
  });

  it("does not expose a response body in other user-facing HTTP errors", () => {
    const message = userFacingHttpError(
      new WikiHttpError("HTTP 500", 500, "secret-response-body"),
    );

    expect(message).toBe("Wiki 请求失败：HTTP 500");
    expect(message).not.toContain("secret-response-body");
  });

  it("does not reflect unexpected error details in user-facing output", () => {
    const message = userFacingHttpError(new Error("secret-cookie"));

    expect(message).toBe("网络异常：Wiki 请求失败");
    expect(message).not.toContain("secret-cookie");
  });

  it("normalizes invalid timeout options", () => {
    expect(new WikiHttpClient(fakeResolver(), { timeoutMs: 1234 }).timeoutMs).toBe(1234);
    expect(new WikiHttpClient(fakeResolver(), { timeoutMs: 0 }).timeoutMs).toBe(15000);
  });
});
