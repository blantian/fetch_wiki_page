/**
 * 会话验证器：协议定义与基于 Wiki 用户端点的 HTTP 验证器。
 * 只使用 Node.js 内置 fetch（undici），无额外依赖。
 * 永远不在错误或日志中输出 Cookie 值。
 */

/** Wiki 用户身份端点——验证 Cookie 有效性的探测 URL。 */
const WIKI_USER_ENDPOINT = "https://wiki.imgo.tv/rest/api/user/current";

/** macOS Chrome 常规 User-Agent 标识。 */
const BROWSER_UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36";

/** 可通过依赖注入替换的 fetch 函数类型。 */
type FetchFn = (
  url: string,
  init?: RequestInit
) => Promise<Response>;

/** 会话验证协议：验证 Cookie 头是否代表有效会话。 */
export interface SessionValidator {
  validate(cookieHeader: string): Promise<boolean>;
}

/**
 * 通过请求 Wiki 用户端点验证 Cookie 头有效性。
 * 返回 true 仅当：200 OK 且响应体可解析为 JSON 对象。
 * 任何其他情况均返回 false，不抛出异常，不记录 Cookie 值。
 */
export class HttpSessionValidator implements SessionValidator {
  private readonly fetchFn: FetchFn;
  private readonly timeoutMs: number;
  private readonly maxRedirects: number;

  constructor(
    fetchFn?: FetchFn,
    timeoutMs: number = 10_000,
    maxRedirects: number = 5
  ) {
    this.fetchFn = fetchFn ?? ((url, init) => fetch(url, init));
    this.timeoutMs = timeoutMs;
    this.maxRedirects = maxRedirects;
  }

  async validate(cookieHeader: string): Promise<boolean> {
    try {
      const response = await this.makeRequest(
        WIKI_USER_ENDPOINT,
        cookieHeader,
        0
      );
      return await this.isValidResponse(response);
    } catch {
      // 网络错误、超时等——所有异常统一返回 false，不记录 Cookie
      return false;
    }
  }

  /**
   * 发送 GET 请求，手动处理重定向链。
   * 不使用自动 redirect: "follow" 以逐跳检测登录重定向。
   */
  private async makeRequest(
    url: string,
    cookieHeader: string,
    redirectCount: number
  ): Promise<Response> {
    if (redirectCount > this.maxRedirects) {
      throw new Error("Too many redirects");
    }

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), this.timeoutMs);

    let response: Response;
    try {
      response = await this.fetchFn(url, {
        method: "GET",
        headers: {
          Accept: "application/json, text/plain, */*",
          "User-Agent": BROWSER_UA,
          Cookie: cookieHeader,
        },
        redirect: "manual",
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timeout);
    }

    // 手动跟随重定向——检查目标是否包含 login
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get("location") ?? "";
      if (location.toLowerCase().includes("login")) {
        // 重定向到登录页——会话无效
        return response;
      }
      // 跟随重定向
      const resolvedUrl = new URL(
        location || "/",
        url
      ).toString();
      return this.makeRequest(resolvedUrl, cookieHeader, redirectCount + 1);
    }

    return response;
  }

  /**
   * 判断响应是否代表有效会话。
   * 有效条件：2xx 状态码 + 可解析为 JSON 对象的响应体。
   */
  private async isValidResponse(response: Response): Promise<boolean> {
    if (response.status < 200 || response.status >= 300) {
      return false;
    }

    try {
      const data = await response.json();
      return typeof data === "object" && data !== null && !Array.isArray(data);
    } catch {
      return false;
    }
  }
}
