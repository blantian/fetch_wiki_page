import { Buffer } from "node:buffer";
import { fetch, type Response } from "undici";

import { requireWikiCookie, wikiHeaders } from "./cookie.js";

const DEFAULT_TIMEOUT_MS = 15000;

export interface WikiHttpClientOptions {
  timeoutMs?: number;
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
  if (error instanceof WikiHttpError) {
    if (error.status === 401 || error.status === 403) {
      return "Cookie 失效或无权限，请更新 WIKI_COOKIE 环境变量";
    }

    if (error.status === 404) {
      return "页面不存在，请检查 url/pageId";
    }

    return `Wiki 请求失败：HTTP ${error.status}${error.body ? ` - ${error.body.slice(0, 300)}` : ""}`;
  }

  if (error instanceof Error) {
    if (error.message.includes("WIKI_COOKIE")) {
      return "未配置 WIKI_COOKIE 环境变量，请按 README 配置标准 Cookie 字符串";
    }

    if (error.message.includes("aborted") || error.message.includes("AbortError")) {
      return "网络异常：Wiki 请求超时";
    }

    return `网络异常：${error.message}`;
  }

  return "网络异常：未知错误";
}

export class WikiHttpClient {
  readonly timeoutMs: number;

  constructor(
    private readonly cookie?: string,
    options: WikiHttpClientOptions = {}
  ) {
    this.timeoutMs = normalizeTimeoutMs(options.timeoutMs ?? timeoutFromEnv());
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
    let response: Response;

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), this.timeoutMs);

    try {
      response = await fetch(url, {
        method: "GET",
        headers: wikiHeaders(this.cookie ?? requireWikiCookie(), accept),
        redirect: "follow",
        signal: controller.signal
      });
    } catch (error) {
      throw new Error(error instanceof Error ? error.message : String(error));
    } finally {
      clearTimeout(timeout);
    }

    if (!response.ok) {
      const body = await safeBody(response);
      throw new WikiHttpError(`HTTP ${response.status}`, response.status, body);
    }

    return response;
  }
}

async function safeBody(response: Response): Promise<string | undefined> {
  try {
    return await response.text();
  } catch {
    return undefined;
  }
}
