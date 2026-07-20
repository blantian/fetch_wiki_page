/**
 * 浏览器适配器：会话协议、后端协议与 Playwright 实现。
 * 使用系统 Chrome（playwright-core），无需额外下载浏览器二进制文件。
 */

import { AuthDependencyError, AuthProfileLockedError } from "./models.js";

/** Wiki 登录页面 URL——可见模式下自动导航至此处。 */
const WIKI_LOGIN_URL = "https://wiki.imgo.tv";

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
    options: { headless: boolean }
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

  constructor(factory?: PlaywrightFactory) {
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
    options: { headless: boolean }
  ): Promise<BrowserSession> {
    let pw: any;
    try {
      pw = await this.factory();
    } catch (e: any) {
      if (e instanceof AuthDependencyError) throw e;
      if (e instanceof AuthProfileLockedError) throw e;
      const msg: string = e?.message?.toLowerCase() ?? "";
      if (msg.includes("lock") || msg.includes("profile")) {
        throw new AuthProfileLockedError(
          "The managed browser profile is locked by another process."
        );
      }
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
      });
    } catch (e: any) {
      const msg: string = e.message?.toLowerCase() ?? "";
      if (
        (msg.includes("executable") || msg.includes("chrome") || msg.includes("browser")) &&
        (msg.includes("not found") ||
          msg.includes("doesn't exist") ||
          msg.includes("not exist") ||
          msg.includes("could not"))
      ) {
        throw new AuthDependencyError(
          "Google Chrome is required for automatic login."
        );
      }
      if (msg.includes("lock") || msg.includes("profile")) {
        throw new AuthProfileLockedError(
          "The managed browser profile is locked by another process."
        );
      }
      throw e;
    }

    // 可见模式下导航到 Wiki 登录页面
    if (!options.headless) {
      try {
        const pages = typeof context.pages === "function" ? context.pages() : [];
        page = pages[0] ?? (await context.newPage());
        await page.goto(WIKI_LOGIN_URL, { waitUntil: "domcontentloaded" });
      } catch (e) {
        try {
          await context.close();
        } catch {}
        throw e;
      }
    }

    let closed = false;
    let driverStopped = false;

    context.on("close", () => {
      closed = true;
    });

    return {
      cookies: async () => await context.cookies(),

      isClosed: () => closed,

      close: async () => {
        // 幂等——已完全关闭则直接返回
        if (closed && driverStopped) return;
        closed = true;
        try {
          await context.close();
        } catch {
          // 上下文可能已被外部关闭
        }
        driverStopped = true;
        // 测试钩子——生产环境 playwright-core 无此方法，安全跳过
        if (typeof pw._signalDriverStopped === "function") {
          pw._signalDriverStopped();
        }
      },
    };
  }
}
