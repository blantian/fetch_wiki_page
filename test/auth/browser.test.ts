import { describe, expect, it } from "vitest";
import { PlaywrightBrowserBackend } from "../../src/auth/browser.js";
import { AuthDependencyError, AuthProfileLockedError } from "../../src/auth/models.js";

/**
 * Creates a fake playwright-core module for testing.
 * No real Chrome process or network access — everything is in-memory.
 */
function createFakePlaywright() {
  const state = {
    launchOptions: null as any,
    gotoUrl: "",
    contextCloseCount: 0,
  };

  const closeHandlers: Array<() => void> = [];

  const playwright = {
    chromium: {
      launchPersistentContext: async (_userDataDir: string, options: any) => {
        state.launchOptions = options;
        return {
          pages: () => [
            {
              goto: async (url: string) => { state.gotoUrl = url; },
              on: () => {},
            },
          ],
          newPage: async () => ({ goto: async () => {}, on: () => {} }),
          cookies: async () => [
            { name: "JSESSIONID", value: "fake-session", domain: "wiki.imgo.tv" },
          ],
          on: (event: string, cb: () => void) => {
            if (event === "close") closeHandlers.push(cb);
          },
          close: async () => {
            state.contextCloseCount++;
            for (const h of closeHandlers) h();
          },
        };
      },
    },
  };

  return {
    playwright,
    get launchOptions() { return state.launchOptions; },
    get gotoUrl() { return state.gotoUrl; },
    get contextCloseCount() { return state.contextCloseCount; },
  };
}

describe("PlaywrightBrowserBackend", () => {
  // --- lifecycle ---
  it("navigates visible login sessions to Wiki and closes context", async () => {
    const fake = createFakePlaywright();
    const backend = new PlaywrightBrowserBackend(() => fake.playwright);
    const session = await backend.open("/tmp/profile", { headless: false });
    expect(fake.launchOptions).toMatchObject({ channel: "chrome", headless: false });
    expect(fake.gotoUrl).toBe("https://wiki.imgo.tv");
    await session.close();
    expect(fake.contextCloseCount).toBe(1);
    expect(session.isClosed()).toBe(true);
  });

  it("skips navigation for headless sessions", async () => {
    const fake = createFakePlaywright();
    const backend = new PlaywrightBrowserBackend(() => fake.playwright);
    const session = await backend.open("/tmp/profile", { headless: true });
    expect(fake.launchOptions).toMatchObject({ channel: "chrome", headless: true });
    expect(fake.gotoUrl).toBe("");
    await session.close();
  });

  it("provides cookie access through the session", async () => {
    const fake = createFakePlaywright();
    const backend = new PlaywrightBrowserBackend(() => fake.playwright);
    const session = await backend.open("/tmp/profile", { headless: true });
    const cookies = await session.cookies();
    expect(cookies.length).toBeGreaterThan(0);
    expect(cookies[0].name).toBe("JSESSIONID");
    await session.close();
  });

  it("tracks external close events via isClosed", async () => {
    const fake = createFakePlaywright();
    const backend = new PlaywrightBrowserBackend(() => fake.playwright);
    const session = await backend.open("/tmp/profile", { headless: true });
    expect(session.isClosed()).toBe(false);
    await session.close();
    expect(session.isClosed()).toBe(true);
  });

  // --- concurrent / idempotent close ---
  it("invokes context.close exactly once across concurrent close calls", async () => {
    const fake = createFakePlaywright();
    const backend = new PlaywrightBrowserBackend(() => fake.playwright);
    const session = await backend.open("/tmp/profile", { headless: true });
    await Promise.all([session.close(), session.close(), session.close()]);
    expect(fake.contextCloseCount).toBe(1);
  });

  it("close after explicit close is safe and does not re-invoke context.close", async () => {
    const fake = createFakePlaywright();
    const backend = new PlaywrightBrowserBackend(() => fake.playwright);
    const session = await backend.open("/tmp/profile", { headless: true });
    await session.close();
    expect(fake.contextCloseCount).toBe(1);
    await session.close();
    expect(fake.contextCloseCount).toBe(1); // no second invocation
  });

  it("on close failure keeps isClosed false, resets, and allows successful retry", async () => {
    let callCount = 0;
    const fake = createFakePlaywright();
    // Override launchPersistentContext to return a context whose close fails once then succeeds
    fake.playwright.chromium.launchPersistentContext = async (_dir: string, _opts: any) => {
      return {
        pages: () => [{ goto: async () => {}, on: () => {} }],
        newPage: async () => ({ goto: async () => {}, on: () => {} }),
        cookies: async () => [],
        on: () => {},
        close: async () => {
          callCount++;
          if (callCount === 1) throw new Error("Close failed");
          // second call succeeds
        },
      };
    };
    const backend = new PlaywrightBrowserBackend(() => fake.playwright);
    const session = await backend.open("/tmp/profile", { headless: true });

    // First close rejects, state remains open
    await expect(session.close()).rejects.toThrow("Close failed");
    expect(session.isClosed()).toBe(false);

    // Second close succeeds
    await session.close();
    expect(session.isClosed()).toBe(true);
    expect(callCount).toBe(2); // context.close invoked twice overall
  });

  // --- error classification (all from launchPersistentContext, not factory) ---
  it("maps factory import failure to AuthDependencyError", async () => {
    const backend = new PlaywrightBrowserBackend(() => {
      throw new Error("Cannot find module 'playwright-core'");
    });
    await expect(backend.open("/tmp/profile", { headless: true })).rejects.toThrow(
      AuthDependencyError
    );
  });

  it("maps missing Chrome executable to AuthDependencyError", async () => {
    const fake = createFakePlaywright();
    fake.playwright.chromium.launchPersistentContext = async () => {
      throw new Error("Executable doesn't exist at /path/to/chrome");
    };
    const backend = new PlaywrightBrowserBackend(() => fake.playwright);
    await expect(backend.open("/tmp/profile", { headless: true })).rejects.toThrow(
      AuthDependencyError
    );
  });

  it("maps Chromium distribution channel not found to AuthDependencyError", async () => {
    const fake = createFakePlaywright();
    fake.playwright.chromium.launchPersistentContext = async () => {
      throw new Error("Chromium distribution 'chrome' is not found at /opt/chrome");
    };
    const backend = new PlaywrightBrowserBackend(() => fake.playwright);
    await expect(backend.open("/tmp/profile", { headless: true })).rejects.toThrow(
      AuthDependencyError
    );
  });

  it("maps profile lock from launchPersistentContext to AuthProfileLockedError", async () => {
    const fake = createFakePlaywright();
    fake.playwright.chromium.launchPersistentContext = async () => {
      throw new Error("Profile is locked by another process — user data dir in use");
    };
    const backend = new PlaywrightBrowserBackend(() => fake.playwright);
    await expect(backend.open("/tmp/profile", { headless: true })).rejects.toThrow(
      AuthProfileLockedError
    );
  });

  it("maps ProcessSingleton with exitCode to AuthProfileLockedError", async () => {
    const fake = createFakePlaywright();
    fake.playwright.chromium.launchPersistentContext = async () => {
      throw new Error("processsingleton: exitCode=21");
    };
    const backend = new PlaywrightBrowserBackend(() => fake.playwright);
    await expect(backend.open("/tmp/profile", { headless: true })).rejects.toThrow(
      AuthProfileLockedError
    );
  });

  it("rethrows unknown launchPersistentContext errors", async () => {
    const fake = createFakePlaywright();
    const unknownErr = new Error("Something completely unexpected");
    fake.playwright.chromium.launchPersistentContext = async () => {
      throw unknownErr;
    };
    const backend = new PlaywrightBrowserBackend(() => fake.playwright);
    await expect(backend.open("/tmp/profile", { headless: true })).rejects.toThrow(
      unknownErr
    );
  });
});
