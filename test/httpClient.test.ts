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
  it.each([
    "https://attacker.example/steal?url=secret",
    "http://wiki.imgo.tv/pages/1",
    "https://wiki.imgo.tv:8443/pages/1",
    "https://wiki.imgo.tv.attacker.example/pages/1",
  ])("rejects non-exact Wiki origin %s before resolving credentials or fetching", async (url) => {
    const auth = fakeResolver();
    const request = responseFetch(200);
    const client = new WikiHttpClient(auth, { fetch: request });

    const error = await client.getText(url).catch((cause) => cause);

    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe("Wiki request rejected");
    expect((error as Error).message).not.toContain(url);
    expect(auth.resolveCookie).not.toHaveBeenCalled();
    expect(request).not.toHaveBeenCalled();
  });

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

  it("follows a same-origin redirect manually with one credential resolution and one deadline", async () => {
    const auth = fakeResolver();
    const request = vi.fn<typeof undiciFetch>(async (url) => {
      if (String(url).endsWith("/start")) {
        return new Response("redirect", {
          status: 302,
          headers: { Location: "/rest/api/content/1" },
        });
      }
      return new Response("done", { status: 200 });
    });
    const client = new WikiHttpClient(auth, { fetch: request });

    await expect(client.getText("https://wiki.imgo.tv/start")).resolves.toBe("done");

    expect(auth.resolveCookie).toHaveBeenCalledOnce();
    expect(request).toHaveBeenCalledTimes(2);
    expect(request.mock.calls[0]?.[1]?.redirect).toBe("manual");
    expect(request.mock.calls[1]?.[1]?.redirect).toBe("manual");
    expect(request.mock.calls[1]?.[0]).toBe("https://wiki.imgo.tv/rest/api/content/1");
    expect(request.mock.calls[0]?.[1]?.headers).toMatchObject({ Cookie: "JSESSIONID=secret" });
    expect(request.mock.calls[1]?.[1]?.headers).toMatchObject({ Cookie: "JSESSIONID=secret" });
    expect(request.mock.calls[1]?.[1]?.signal).toBe(request.mock.calls[0]?.[1]?.signal);
  });

  it("rejects a cross-origin redirect before a second fetch without exposing its target", async () => {
    const auth = fakeResolver();
    const request = vi.fn<typeof undiciFetch>(async () => new Response("redirect", {
      status: 302,
      headers: { Location: "https://attacker.example/steal?secret=1" },
    }));
    const client = new WikiHttpClient(auth, { fetch: request });

    const error = await client.getText("https://wiki.imgo.tv/start").catch((cause) => cause);

    expect((error as Error).message).toBe("Wiki request rejected");
    expect((error as Error).message).not.toContain("attacker.example");
    expect(auth.resolveCookie).toHaveBeenCalledOnce();
    expect(request).toHaveBeenCalledOnce();
    expect(request.mock.calls[0]?.[1]?.redirect).toBe("manual");
    expect(request.mock.calls[0]?.[1]?.headers).toMatchObject({ Cookie: "JSESSIONID=secret" });
  });

  it("stops after five same-origin redirect hops", async () => {
    const auth = fakeResolver();
    const request = vi.fn<typeof undiciFetch>(async () => new Response("redirect", {
      status: 302,
      headers: { Location: "/loop" },
    }));
    const client = new WikiHttpClient(auth, { fetch: request });

    await expect(client.getText("https://wiki.imgo.tv/start")).rejects.toThrow(
      "Wiki redirect failed",
    );

    expect(auth.resolveCookie).toHaveBeenCalledOnce();
    expect(request).toHaveBeenCalledTimes(6);
  });

  it.each([undefined, "http://["])("rejects a redirect with an unusable Location: %s", async (location) => {
    const auth = fakeResolver();
    const request = vi.fn<typeof undiciFetch>(async () => new Response("redirect", {
      status: 302,
      ...(location === undefined ? {} : { headers: { Location: location } }),
    }));
    const client = new WikiHttpClient(auth, { fetch: request });

    await expect(client.getText("https://wiki.imgo.tv/start")).rejects.toThrow(
      "Wiki redirect failed",
    );

    expect(auth.resolveCookie).toHaveBeenCalledOnce();
    expect(request).toHaveBeenCalledOnce();
  });

  it.each([401, 403])("invalidates managed auth once after HTTP %s without retrying", async (status) => {
    const auth = fakeResolver();
    const response = new Response("secret-response-body", { status });
    const cancel = vi.spyOn(response.body!, "cancel");
    const request = vi.fn<typeof undiciFetch>(async () => response);
    const client = new WikiHttpClient(auth, { fetch: request });

    await expect(client.getText("https://wiki.imgo.tv/pages/1")).rejects.toMatchObject({ status });

    expect(auth.invalidate).toHaveBeenCalledOnce();
    expect(auth.resolveCookie).toHaveBeenCalledOnce();
    expect(request).toHaveBeenCalledOnce();
    expect(cancel).toHaveBeenCalledOnce();
  });

  it.each([401, 403])("preserves HTTP %s authentication failure when body release fails", async (status) => {
    const auth = fakeResolver();
    const response = new Response("secret-response-body", { status });
    const cancel = vi.spyOn(response.body!, "cancel").mockRejectedValueOnce(
      new Error("secret-cleanup-error"),
    );
    const client = new WikiHttpClient(auth, {
      fetch: vi.fn<typeof undiciFetch>(async () => response),
    });

    const error = await client.getText("https://wiki.imgo.tv/pages/1").catch((cause) => cause);

    expect(error).toMatchObject({
      status,
      message: "认证失效，请运行 confluence-wiki-mcp auth login",
    });
    expect((error as Error).message).not.toContain("secret-cleanup-error");
    expect(cancel).toHaveBeenCalledOnce();
    expect(auth.invalidate).toHaveBeenCalledOnce();
  });

  it("does not invalidate managed auth after a non-authentication HTTP error", async () => {
    const auth = fakeResolver();
    const client = new WikiHttpClient(auth, {
      fetch: responseFetch(500, "secret-response-body"),
    });

    await expect(client.getText("https://wiki.imgo.tv/pages/1")).rejects.toBeInstanceOf(WikiHttpError);
    expect(auth.invalidate).not.toHaveBeenCalled();
  });

  it("retains at most 300 bytes from a non-authentication HTTP error body", async () => {
    const client = new WikiHttpClient(fakeResolver(), {
      fetch: responseFetch(500, "x".repeat(1000)),
    });

    const error = await client.getText("https://wiki.imgo.tv/pages/1").catch((cause) => cause);

    expect(error).toBeInstanceOf(WikiHttpError);
    expect((error as WikiHttpError).body).toBe("x".repeat(300));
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

it("never resolves or attaches credentials over HTTP", async () => {
  const resolver = fakeResolver();
  const request = vi.fn<typeof undiciFetch>(async () => new Response("public"));
  const baseUrl = "http://intranet:8090/wiki";
  const client = new WikiHttpClient(resolver, { baseUrl, fetch: request });
  expect(await client.getText(baseUrl + "/index.action")).toBe("public");
  expect(resolver.resolveCookie).not.toHaveBeenCalled();
  expect(Object.keys(request.mock.calls[0][1]!.headers!)).not.toContain("Cookie");
});

it("blocks sibling deployment redirects before forwarding credentials", async () => {
  const request = vi.fn<typeof undiciFetch>(async () =>
    new Response(null, {status:302, headers:{location:"/other/page"}}));
  const baseUrl = "https://intranet/team";
  const client = new WikiHttpClient(fakeResolver(), { baseUrl, fetch: request });
  await expect(client.getText(baseUrl + "/page")).rejects.toThrow("rejected");
  expect(request).toHaveBeenCalledTimes(1);
});
