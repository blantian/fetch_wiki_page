import { Buffer } from "node:buffer";
import { fetch as undiciFetch, type Response } from "undici";

import { AuthRequiredError, type AuthResolver } from "./auth/index.js";
import { inSite, WIKI_BASE_URL } from "./wikiUrl.js";

const DEFAULT_TIMEOUT_MS = 15000;
const MAX_ERROR_BODY_BYTES = 300;
const MAX_REDIRECT_HOPS = 5;
const REQUEST_REJECTED = "Wiki request rejected";
const REDIRECT_FAILED = "Wiki redirect failed";

export interface WikiHttpClientOptions {
  baseUrl?: string;
  owns?: (url: URL) => boolean;
  timeoutMs?: number;
  fetch?: typeof undiciFetch;
}

function normalizeTimeoutMs(value: number | undefined): number {
  return Number.isInteger(value) && (value as number) > 0 ? (value as number) : DEFAULT_TIMEOUT_MS;
}

function timeoutFromEnv(): number | undefined {
  const raw = process.env.WIKI_REQUEST_TIMEOUT_MS;
  if (!raw) {
    return undefined;
  }

  const parsed = Number(raw);
  return Number.isInteger(parsed) ? parsed : undefined;
}

export class WikiHttpError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly body?: string
  ) {
    super(message);
    this.name = "WikiHttpError";
  }
}

export function userFacingHttpError(error: unknown): string {
  if (error instanceof AuthRequiredError) {
    return "认证失效，请运行 confluence-wiki-mcp auth login";
  }

  if (error instanceof WikiHttpError) {
    if (error.status === 401 || error.status === 403) {
      return "认证失效，请运行 confluence-wiki-mcp auth login";
    }

    if (error.status === 404) {
      return "页面不存在，请检查 url/pageId";
    }

    return `Wiki 请求失败：HTTP ${error.status}`;
  }

  if (error instanceof Error) {
    if (error.message.includes("aborted") || error.message.includes("AbortError")) {
      return "网络异常：Wiki 请求超时";
    }

    return "网络异常：Wiki 请求失败";
  }

  return "网络异常：未知错误";
}

export class WikiHttpClient {
  readonly baseUrl: string;
  readonly timeoutMs: number;
  private readonly fetch: typeof undiciFetch;

  constructor(
    private readonly authResolver: AuthResolver,
    private options: WikiHttpClientOptions = {}
  ) {
    this.baseUrl = options.baseUrl ?? WIKI_BASE_URL;
    this.timeoutMs = normalizeTimeoutMs(options.timeoutMs ?? timeoutFromEnv());
    this.fetch = options.fetch ?? undiciFetch;
  }

  async getJson<T>(url: string): Promise<T> {
    const response = await this.request(url, "json");
    return (await response.json()) as T;
  }

  async getText(url: string): Promise<string> {
    const response = await this.request(url, "html");
    return response.text();
  }

  async getBinary(url: string): Promise<{ bytes: Buffer; mediaType?: string }> {
    const response = await this.request(url, "html");
    return {
      bytes: Buffer.from(await response.arrayBuffer()),
      mediaType: response.headers.get("content-type") ?? undefined
    };
  }

  private async request(url: string, accept: "json" | "html"): Promise<Response> {
    let currentUrl = requireWikiUrl(url, this.baseUrl);
    const { cookie, authorization } = currentUrl.protocol === "http:"
      ? { cookie: "", authorization: undefined } : await this.authResolver.resolveCookie();
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), this.timeoutMs);
    const headers = wikiHeaders(cookie, accept);
    if (!cookie) delete headers.Cookie;
    if (authorization) headers.Authorization = authorization;
    let redirectHops = 0;

    try {
      while (true) {
        if (this.options.owns && !this.options.owns(currentUrl)) throw new Error(REQUEST_REJECTED);
        let response: Response;
        try {
          response = await this.fetch(currentUrl.href, {
            method: "GET",
            headers,
            redirect: "manual",
            signal: controller.signal
          });
        } catch (error) {
          throw new Error(isAbortError(error) ? "The operation was aborted" : "Wiki request failed");
        }

        if (isRedirect(response.status)) {
          await discardBody(response);
          if (redirectHops >= MAX_REDIRECT_HOPS) throw new Error(REDIRECT_FAILED);
          currentUrl = requireRedirectUrl(response, currentUrl, this.baseUrl);
          if (/\/login(?:\.action)?\/?$/i.test(currentUrl.pathname)) {
            this.authResolver.invalidate();
            throw new AuthRequiredError("Login required");
          }
          redirectHops += 1;
          continue;
        }

        if (!response.ok) {
          if (response.status === 401 || response.status === 403) {
            await discardBody(response);
            this.authResolver.invalidate();
            throw new WikiHttpError(
              "认证失效，请运行 confluence-wiki-mcp auth login",
              response.status
            );
          }
          const body = await safeBody(response);
          throw new WikiHttpError(`HTTP ${response.status}`, response.status, body);
        }

        return response;
      }
    } finally {
      clearTimeout(timeout);
    }
  }
}

function requireWikiUrl(value: string, base: string): URL {
  try {
    const url = new URL(value);
    if (!inSite(url, base)) throw new Error(REQUEST_REJECTED);
    return url;
  } catch {
    throw new Error(REQUEST_REJECTED);
  }
}

function requireRedirectUrl(response: Response, currentUrl: URL, base: string): URL {
  const location = response.headers.get("location");
  if (!location) throw new Error(REDIRECT_FAILED);

  let nextUrl: URL;
  try {
    nextUrl = new URL(location, currentUrl);
  } catch {
    throw new Error(REDIRECT_FAILED);
  }

  if (!inSite(nextUrl, base)) throw new Error(REQUEST_REJECTED);
  return nextUrl;
}

function isRedirect(status: number): boolean {
  return status === 301 || status === 302 || status === 303 || status === 307 || status === 308;
}

async function discardBody(response: Response): Promise<void> {
  try {
    await response.body?.cancel();
  } catch {
    // Cleanup must not replace the request's redirect or authentication result.
  }
}

function isAbortError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const message = error.message.toLowerCase();
  return error.name === "AbortError" || message.includes("aborted") || message.includes("aborterror");
}

function browserUserAgent(): string {
  return [
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)",
    "AppleWebKit/537.36 (KHTML, like Gecko)",
    "Chrome/126.0.0.0 Safari/537.36"
  ].join(" ");
}

function wikiHeaders(cookie: string, accept: "json" | "html"): Record<string, string> {
  return {
    Accept: accept === "json" ? "application/json, text/plain, */*" : "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
    Cookie: cookie,
    "User-Agent": browserUserAgent()
  };
}

async function safeBody(response: Response): Promise<string | undefined> {
  if (!response.body) return undefined;

  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let bytes = 0;
  try {
    while (bytes < MAX_ERROR_BODY_BYTES) {
      const { done, value } = await reader.read();
      if (done) break;

      const remaining = MAX_ERROR_BODY_BYTES - bytes;
      const chunk = value.subarray(0, remaining);
      chunks.push(Buffer.from(chunk));
      bytes += chunk.byteLength;

      if (value.byteLength > remaining || bytes === MAX_ERROR_BODY_BYTES) {
        try {
          await reader.cancel();
        } catch {
          // The bounded diagnostic body is optional.
        }
        break;
      }
    }
    return Buffer.concat(chunks, bytes).toString("utf8");
  } catch {
    try {
      await reader.cancel();
    } catch {
      // Ignore cleanup errors while producing a safe HTTP error.
    }
    return undefined;
  } finally {
    reader.releaseLock();
  }
}
