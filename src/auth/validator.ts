/**
 * 会话验证器：协议定义与基于 Wiki 用户端点的 HTTP 验证器。
 * 只使用 Node.js 内置 fetch（undici），无额外依赖。
 * 永远不在错误或日志中输出 Cookie 值。
 */

import { inSite, WIKI_BASE_URL } from "../wikiUrl.js";

/** macOS Chrome 常规 User-Agent 标识。 */
const BROWSER_UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36";

/** 可通过依赖注入替换的 fetch 函数类型。 */
type FetchFn = (url: string, init?: RequestInit) => Promise<Response>;

/**
 * Best-effort cancel/drain of a response body so the underlying connection
 * is released.  Awaits cancel settlement but races against `signal` abort
 * so a never-settling cancel cannot hang the validate deadline.
 * Never throws — cancel failure is always safe to suppress, including
 * asynchronous rejection from the ReadableStream controller.
 */
async function safeCancel(response: Response, signal?: AbortSignal): Promise<void> {
  try {
    const cancelPromise = response.body?.cancel();
    if (!cancelPromise) return;
    if (signal?.aborted) {
      cancelPromise.catch(() => {});
      return;
    }

    await new Promise<void>((resolve) => {
      let settled = false;
      const finish = (): void => {
        if (settled) return;
        settled = true;
        signal?.removeEventListener("abort", onAbort);
        resolve();
      };
      const onAbort = (): void => { finish(); };

      signal?.addEventListener("abort", onAbort, { once: true });
      cancelPromise.then(finish, finish);

      // Guard against abort between check and listener registration.
      if (signal?.aborted) finish();
    });
  } catch {
    // Best-effort cleanup; suppress all cancel failures.
  }
}

/** 会话验证协议：验证 Cookie 头是否代表有效会话。 */
export interface SessionValidator {
  validate(cookieHeader: string, signal?: AbortSignal): Promise<boolean>;
}

/**
 * 通过请求 Wiki 用户端点验证 Cookie 头有效性。
 * 返回 true 仅当：2xx + JSON 对象 + 有意义的非匿名 username。
 * 整个验证（请求、重定向链、响应体消费）受单一截止时间约束。
 * 跨域重定向拒绝跟随且不转发 Cookie。
 */
export class HttpSessionValidator implements SessionValidator {
  private readonly fetchFn: FetchFn;
  private readonly timeoutMs: number;
  private readonly maxRedirects: number;

  constructor(
    fetchFn?: FetchFn,
    timeoutMs: number = 10_000,
    maxRedirects: number = 5,
    private base = WIKI_BASE_URL,
    private authorization?: string,
    private owns?: (url: URL) => boolean
  ) {
    this.fetchFn = fetchFn ?? ((url, init) => fetch(url, init));
    this.timeoutMs = timeoutMs;
    this.maxRedirects = maxRedirects;
  }

  async validate(cookieHeader: string, externalSignal?: AbortSignal): Promise<boolean> {
    if (!this.base.startsWith("https://")) return false;
    const controller = new AbortController();
    const onExternalAbort = (): void => { controller.abort(); };
    if (externalSignal?.aborted) controller.abort();
    else externalSignal?.addEventListener("abort", onExternalAbort, { once: true });

    const deadlineId = setTimeout(() => { controller.abort(); }, this.timeoutMs);

    try {
      const response = await this.makeRequest(
        this.base + "/rest/api/user/current",
        cookieHeader,
        0,
        controller.signal
      );
      return await this.isValidResponse(response, controller.signal);
    } catch {
      return false;
    } finally {
      clearTimeout(deadlineId);
      externalSignal?.removeEventListener("abort", onExternalAbort);
      controller.abort();
    }
  }

  /**
   * 发送 GET 请求，手动处理重定向链。
   * 跨域（非当前站点）重定向直接拒绝，不转发 Cookie。
   * 所有请求共享同一个 AbortSignal。
   */
  private async makeRequest(
    url: string,
    cookieHeader: string,
    redirectCount: number,
    signal: AbortSignal
  ): Promise<Response> {
    if (redirectCount > this.maxRedirects) {
      throw new Error("Too many redirects");
    }

    if (this.owns && !this.owns(new URL(url))) throw new Error("Site mismatch");
    const response = await this.fetchFn(url, {
      method: "GET",
      headers: {
        Accept: "application/json, text/plain, */*",
        "User-Agent": BROWSER_UA,
        ...(this.authorization ? { Authorization: this.authorization } : { Cookie: cookieHeader }),
      },
      redirect: "manual",
      signal,
    });

    if (response.status >= 300 && response.status < 400) {
      const location = (response.headers.get("location") ?? "").trim();

      // Missing or empty Location — fail closed, single fetch.
      if (!location) {
        await safeCancel(response, signal);
        return response;
      }

      // Unparseable Location — fail closed, single fetch.
      let resolvedUrl: URL;
      try {
        resolvedUrl = new URL(location, url);
      } catch {
        await safeCancel(response, signal);
        return response;
      }

      // 登录重定向——会话无效
      if (location.toLowerCase().includes("login")) {
        await safeCancel(response, signal);
        return response;
      }

      // 跨域保护——仅允许同源跟随
      if (!inSite(resolvedUrl, this.base)) {
        // 跨域——不转发 Cookie，直接返回未认证
        await safeCancel(response, signal);
        return response;
      }

      // Same-origin redirect: cancel current body before following.
      await safeCancel(response, signal);

      return this.makeRequest(
        resolvedUrl.toString(),
        cookieHeader,
        redirectCount + 1,
        signal
      );
    }

    return response;
  }

  /**
   * 判断响应是否代表有效会话。
   * 条件：2xx + JSON 对象 + username 为非空非 "anonymous" 的字符串。
   */
  private async isValidResponse(response: Response, signal?: AbortSignal): Promise<boolean> {
    if (response.status < 200 || response.status >= 300) {
      await safeCancel(response, signal);
      return false;
    }

    let data: unknown;
    try {
      data = await response.json();
    } catch {
      // JSON read or parse failed.  The body is already consumed / locked /
      // aborted — do NOT attempt cancel (it would race with the stream
      // error and may throw "Invalid state: ReadableStream is locked").
      return false;
    }

    // Body already consumed by json() — do NOT cancel.

    if (typeof data !== "object" || data === null || Array.isArray(data)) {
      return false;
    }

    const user = data as Record<string, unknown>;
    if (user.type === "anonymous") return false;
    const username = user.username || user.accountId;
    if (typeof username !== "string") {
      return false;
    }

    const trimmed = username.trim();
    if (trimmed.length === 0) {
      return false;
    }

    if (trimmed.toLowerCase() === "anonymous") {
      return false;
    }

    return true;
  }
}
