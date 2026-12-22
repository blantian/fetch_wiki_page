/**
 * 浏览器适配器：会话协议、后端协议与 Playwright 实现。
 * 使用系统 Chrome（playwright-core），无需额外下载浏览器二进制文件。
 * 关闭持久化 BrowserContext 即关闭其浏览器进程。
 */

import {
  AuthCleanupError,
  AuthDependencyError,
  AuthProfileLockedError,
} from "./models.js";

/** Wiki 登录页面 URL——可见模式下自动导航至此处。 */
import { WIKI_BASE_URL } from "../wikiUrl.js";

/** 浏览器会话协议：暴露 Cookie 读取、关闭状态与生命周期方法。 */
export interface BrowserSession {
  cookies(): Promise<Array<{ name: string; value: string; domain: string }>>;
  isClosed(): boolean;
  close(): Promise<void>;
}

/** 浏览器后端协议：打开指定 Profile 目录的浏览器上下文。 */
export interface BrowserBackend {
  open(
    profileDir: string,
    options: { headless: boolean; timeoutMs?: number }
  ): Promise<BrowserSession>;
}

/** 可通过依赖注入替换的 playwright-core 加载函数类型。 */
type PlaywrightFactory = () => Promise<any>;

/**
 * 基于 playwright-core + 系统 Chrome 的浏览器后端实现。
 * 生产环境默认导入 playwright-core；测试可注入假的工厂函数。
 */
export class PlaywrightBrowserBackend implements BrowserBackend {
  private readonly factory: PlaywrightFactory;

  constructor(factory?: PlaywrightFactory, private base = WIKI_BASE_URL) {
    this.factory =
      factory ??
      (async () => {
        try {
          return await import("playwright-core");
        } catch (e) {
          throw new AuthDependencyError(
            "Install automatic login with: npm install playwright-core"
          );
        }
      });
  }

  async open(
    profileDir: string,
    options: { headless: boolean; timeoutMs?: number }
  ): Promise<BrowserSession> {
    // 工厂/导入失败一律映射为 AuthDependencyError
    let pw: any;
    try {
      pw = await this.factory();
    } catch (e) {
      if (e instanceof AuthDependencyError) throw e;
      throw new AuthDependencyError(
        "Install automatic login with: npm install playwright-core"
      );
    }

    let context: any;
    let page: any;
    try {
      context = await pw.chromium.launchPersistentContext(profileDir, {
        channel: "chrome",
        headless: options.headless,
        args: ["--restore-last-session"],
        ...(options.timeoutMs === undefined ? {} : { timeout: options.timeoutMs }),
      });
    } catch (e: any) {
      const msg: string = e?.message?.toLowerCase() ?? "";

      // 精确 Chrome 未找到签名——可执行文件路径与发行版 channel
      if (
        (msg.includes("executable") &&
          (msg.includes("not found") ||
            msg.includes("doesn't exist") ||
            msg.includes("could not"))) ||
        (msg.includes("chromium") &&
          msg.includes("distribution") &&
          msg.includes("not found"))
      ) {
        throw new AuthDependencyError(
          "Google Chrome is required for automatic login."
        );
      }

      // 精确 Profile 锁定签名——ProcessSingleton / exitCode=21（边界精确） / 传统 in-use
      if (
        msg.includes("processsingleton") ||
        /\bexitcode=21\b/.test(msg) ||
        /\bexit code 21\b/.test(msg) ||
        (msg.includes("profile") &&
          (msg.includes("in use") || msg.includes("locked"))) ||
        (msg.includes("lock") &&
          (msg.includes("profile") || msg.includes("user data")))
      ) {
        throw new AuthProfileLockedError(
          "The managed browser profile is locked by another process."
        );
      }

      // 未知错误——原样抛出
      throw e;
    }

    // 可见模式下导航到 Wiki 登录页面
    if (!options.headless) {
      try {
        const pages =
          typeof context.pages === "function" ? context.pages() : [];
        page = pages[0] ?? (await context.newPage());
        await page.goto(this.base, { waitUntil: "domcontentloaded" });
      } catch (e) {
        try {
          await context.close();
        } catch {
          // Both navigation and cleanup failed — the context handle is
          // lost.  Propagate a safe typed error so the manager can block
          // further operations rather than retry with a possibly locked
          // Profile.
          throw new AuthCleanupError(
            "Browser cleanup failed after navigation error."
          );
        }
        throw e;
      }
    }

    let closed = false;
    let closePromise: Promise<void> | null = null;

    context.on("close", () => {
      closed = true;
    });

    return {
      cookies: async () => await context.cookies(this.base + "/"),

      isClosed: () => closed,

      close: (): Promise<void> => {
        // 先检查进行中的关闭 Promise——即使 close 事件已将 closed 置为 true，
        // 底层关闭可能尚未完成，并发调用者必须等待同一 Promise
        if (closePromise) return closePromise;

        // 已真正关闭（无进行中的 Promise）——直接返回
        if (closed) return Promise.resolve();

        closePromise = (async () => {
          try {
            await context.close();
            closed = true;
          } catch (e) {
            // 失败时重置——允许后续调用重试
            closePromise = null;
            throw e;
          }
        })();

        return closePromise;
      },
    };
  }
}
