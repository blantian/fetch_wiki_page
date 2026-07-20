import { Buffer } from "node:buffer";
import { fetch as undiciFetch, type Response } from "undici";

import { AuthRequiredError, type AuthResolver } from "./auth/index.js";

const DEFAULT_TIMEOUT_MS = 15000;

export interface WikiHttpClientOptions {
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
  readonly timeoutMs: number;
  private readonly fetch: typeof undiciFetch;

  constructor(
    private readonly authResolver: AuthResolver,
    options: WikiHttpClientOptions = {}
  ) {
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
    const { cookie } = await this.authResolver.resolveCookie();
    let response: Response;

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), this.timeoutMs);

    try {
      response = await this.fetch(url, {
        method: "GET",
        headers: wikiHeaders(cookie, accept),
        redirect: "follow",
        signal: controller.signal
      });
    } catch (error) {
      throw new Error(isAbortError(error) ? "The operation was aborted" : "Wiki request failed");
    } finally {
      clearTimeout(timeout);
    }

    if (!response.ok) {
      if (response.status === 401 || response.status === 403) {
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
  try {
    return await response.text();
  } catch {
    return undefined;
  }
}
