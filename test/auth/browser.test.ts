import { describe, expect, it } from "vitest";
import { PlaywrightBrowserBackend } from "../../src/auth/browser.js";
import {
  AuthCleanupError,
  AuthDependencyError,
  AuthProfileLockedError,
} from "../../src/auth/models.js";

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
    expect(fake.launchOptions.args).toEqual(["--restore-last-session"]);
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
    expect(fake.launchOptions.args).toEqual(["--restore-last-session"]);
    expect(fake.gotoUrl).toBe("");
    await session.close();
  });

  it("passes the manager's remaining timeout to persistent-context launch", async () => {
    const fake = createFakePlaywright();
    const backend = new PlaywrightBrowserBackend(() => fake.playwright);
    const session = await backend.open("/tmp/profile", {
      headless: true,
      timeoutMs: 4321,
    });
    expect(fake.launchOptions).toMatchObject({ timeout: 4321 });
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
    expect(fake.contextCloseCount).toBe(1);
  });

  it("on close failure keeps isClosed false, resets, and allows successful retry", async () => {
    let callCount = 0;
    const fake = createFakePlaywright();
    fake.playwright.chromium.launchPersistentContext = async () => {
      return {
        pages: () => [{ goto: async () => {}, on: () => {} }],
        newPage: async () => ({ goto: async () => {}, on: () => {} }),
        cookies: async () => [],
        on: () => {},
        close: async () => {
          callCount++;
          if (callCount === 1) throw new Error("Close failed");
        },
      };
    };
    const backend = new PlaywrightBrowserBackend(() => fake.playwright);
    const session = await backend.open("/tmp/profile", { headless: true });
    await expect(session.close()).rejects.toThrow("Close failed");
    expect(session.isClosed()).toBe(false);
    await session.close();
    expect(session.isClosed()).toBe(true);
    expect(callCount).toBe(2);
  });

  it("during gated close, concurrent caller awaits same promise despite close event", async () => {
    let resolveGate!: () => void;
    const gate = new Promise<void>((r) => { resolveGate = r; });
    let closeCount = 0;
    const handlers: Array<() => void> = [];

    const fake = createFakePlaywright();
    fake.playwright.chromium.launchPersistentContext = async () => {
      return {
        pages: () => [{ goto: async () => {}, on: () => {} }],
        newPage: async () => ({}),
        cookies: async () => [],
        on: (event: string, cb: () => void) => {
          if (event === "close") handlers.push(cb);
        },
        close: async () => {
          closeCount++;
          // Fire close event while underlying close still in-flight
          for (const h of handlers) h();
          // Block until gate released
          await gate;
        },
      };
    };
    const backend = new PlaywrightBrowserBackend(() => fake.playwright);
    const session = await backend.open("/tmp/profile", { headless: true });

    // Start close — blocks on gate
    const p1 = session.close();

    // Yield so close event fires and close blocks on gate
    await new Promise((r) => setTimeout(r, 20));

    // Second close must not return early — must be the same in-flight promise
    const p2 = session.close();
    expect(p2).toBe(p1); // strict identity: same shared close Promise

    // Release gate
    resolveGate();
    await Promise.all([p1, p2]);

    expect(closeCount).toBe(1);
    expect(session.isClosed()).toBe(true);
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

  it("maps ProcessSingleton alone to AuthProfileLockedError", async () => {
    const fake = createFakePlaywright();
    fake.playwright.chromium.launchPersistentContext = async () => {
      throw new Error("processsingleton: something else");
    };
    const backend = new PlaywrightBrowserBackend(() => fake.playwright);
    await expect(backend.open("/tmp/profile", { headless: true })).rejects.toThrow(
      AuthProfileLockedError
    );
  });

  it("maps exitCode=21 alone to AuthProfileLockedError", async () => {
    const fake = createFakePlaywright();
    fake.playwright.chromium.launchPersistentContext = async () => {
      throw new Error("Browser closed unexpectedly: exitCode=21");
    };
    const backend = new PlaywrightBrowserBackend(() => fake.playwright);
    await expect(backend.open("/tmp/profile", { headless: true })).rejects.toThrow(
      AuthProfileLockedError
    );
  });

  it("rethrows exitCode=1 as unknown", async () => {
    const fake = createFakePlaywright();
    const origErr = new Error("exitCode=1");
    fake.playwright.chromium.launchPersistentContext = async () => {
      throw origErr;
    };
    const backend = new PlaywrightBrowserBackend(() => fake.playwright);
    await expect(backend.open("/tmp/profile", { headless: true })).rejects.toThrow(
      origErr
    );
  });

  it("rethrows exit code 1 as unknown", async () => {
    const fake = createFakePlaywright();
    const origErr = new Error("Browser exit code 1");
    fake.playwright.chromium.launchPersistentContext = async () => {
      throw origErr;
    };
    const backend = new PlaywrightBrowserBackend(() => fake.playwright);
    await expect(backend.open("/tmp/profile", { headless: true })).rejects.toThrow(
      origErr
    );
  });

  it("rethrows exitCode=210 as unknown (boundary — not code 21)", async () => {
    const fake = createFakePlaywright();
    const origErr = new Error("exitCode=210");
    fake.playwright.chromium.launchPersistentContext = async () => {
      throw origErr;
    };
    const backend = new PlaywrightBrowserBackend(() => fake.playwright);
    await expect(backend.open("/tmp/profile", { headless: true })).rejects.toThrow(
      origErr
    );
  });

  it("rethrows exit code 211 as unknown (boundary — not code 21)", async () => {
    const fake = createFakePlaywright();
    const origErr = new Error("Browser exit code 211");
    fake.playwright.chromium.launchPersistentContext = async () => {
      throw origErr;
    };
    const backend = new PlaywrightBrowserBackend(() => fake.playwright);
    await expect(backend.open("/tmp/profile", { headless: true })).rejects.toThrow(
      origErr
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

  // --- cleanup double-failure: goto + close both fail ---

  it("propagates AuthCleanupError when both visible navigation and close fail", async () => {
    const fake = createFakePlaywright();
    // Make goto throw and close throw
    fake.playwright.chromium.launchPersistentContext = async () => {
      return {
        pages: () => [
          {
            goto: async () => { throw new Error("Navigation failed"); },
            on: () => {},
          },
        ],
        newPage: async () => ({
          goto: async () => { throw new Error("Navigation failed"); },
          on: () => {},
        }),
        cookies: async () => [],
        on: () => {},
        close: async () => { throw new Error("Close also failed"); },
      };
    };
    const backend = new PlaywrightBrowserBackend(() => fake.playwright);
    await expect(backend.open("/tmp/profile", { headless: false })).rejects.toThrow(
      AuthCleanupError
    );
  });

  it("still throws original navigation error when close succeeds after goto failure", async () => {
    const fake = createFakePlaywright();
    fake.playwright.chromium.launchPersistentContext = async () => {
      return {
        pages: () => [
          {
            goto: async () => { throw new Error("Navigation failed"); },
            on: () => {},
          },
        ],
        newPage: async () => ({
          goto: async () => { throw new Error("Navigation failed"); },
          on: () => {},
        }),
        cookies: async () => [],
        on: () => {},
        close: async () => { /* succeeds */ },
      };
    };
    const backend = new PlaywrightBrowserBackend(() => fake.playwright);
    // Original error preserved when close succeeds
    await expect(backend.open("/tmp/profile", { headless: false })).rejects.toThrow(
      "Navigation failed"
    );
  });
});
