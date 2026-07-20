import { type as osType } from "node:os";
import { describe, expect, it, vi } from "vitest";
import {
  ManagedBrowserAuth,
  abortableSleep,
  getManagedAuth,
} from "../../src/auth/manager.js";
import { PlaywrightBrowserBackend } from "../../src/auth/browser.js";
import {
  AuthCleanupError,
  AuthDependencyError,
  AuthProfileLockedError,
  AuthRequiredError,
  ProfileNotFoundError,
  UnsafeProfileError,
  UnsupportedPlatformError,
} from "../../src/auth/models.js";
import { defaultProfileDir } from "../../src/auth/profile.js";
import { HttpSessionValidator } from "../../src/auth/validator.js";

type WikiCookie = { name: string; value: string; domain: string };

interface Deferred<T> {
  promise: Promise<T>;
  resolve(value: T): void;
  reject(error: unknown): void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

interface ControlledValidation {
  validate(header: string, signal?: AbortSignal): Promise<boolean>;
  release(value: boolean): void;
  readonly calls: number;
  readonly aborted: boolean;
  readonly settled: boolean;
}

function controlledValidation(): ControlledValidation {
  let calls = 0;
  let aborted = false;
  let settled = false;
  let release: ((value: boolean) => void) | undefined;

  return {
    validate: async (_header: string, signal?: AbortSignal) => {
      calls += 1;
      return new Promise<boolean>((resolve) => {
        const finish = (value: boolean): void => {
          if (settled) return;
          settled = true;
          signal?.removeEventListener("abort", onAbort);
          resolve(value);
        };
        const onAbort = (): void => {
          aborted = true;
          finish(false);
        };
        release = finish;
        if (signal?.aborted) onAbort();
        else signal?.addEventListener("abort", onAbort, { once: true });
      });
    },
    release: (value: boolean) => { release?.(value); },
    get calls() { return calls; },
    get aborted() { return aborted; },
    get settled() { return settled; },
  };
}

async function waitUntil(predicate: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 500; attempt += 1) {
    if (predicate()) return;
    await new Promise<void>((resolve) => setTimeout(resolve, 1));
  }
  throw new Error("test condition was not reached");
}

const WIKI_COOKIE: WikiCookie = {
  name: "JSESSIONID",
  value: "secret",
  domain: "wiki.imgo.tv",
};

class ControlledSession {
  closeGate: Deferred<void> | undefined;
  closeError: Error | undefined;
  cookiesCalls = 0;
  closeCalls = 0;
  private closed = false;
  private onClosed: (() => void) | undefined;

  constructor(
    private readonly events: string[],
    private readonly cookiesImpl: () => Promise<WikiCookie[]>,
    options: { closeGate?: Deferred<void>; closeError?: Error } = {}
  ) {
    this.closeGate = options.closeGate;
    this.closeError = options.closeError;
  }

  attach(onClosed: () => void): void {
    this.onClosed = onClosed;
  }

  async cookies(): Promise<WikiCookie[]> {
    this.cookiesCalls += 1;
    this.events.push("cookies");
    return this.cookiesImpl();
  }

  isClosed(): boolean {
    return this.closed;
  }

  close(): Promise<void> {
    this.closeCalls += 1;
    this.events.push("close:start");
    return (async () => {
      if (this.closeGate) await this.closeGate.promise;
      if (this.closeError) {
        const error = this.closeError;
        this.closeError = undefined;
        throw error;
      }
      if (!this.closed) {
        this.closed = true;
        this.onClosed?.();
      }
      this.events.push("close:end");
    })();
  }

  closeFromBrowser(): void {
    if (!this.closed) {
      this.closed = true;
      this.onClosed?.();
    }
  }
}

interface Harness {
  auth: ManagedBrowserAuth;
  events: string[];
  openCalls: Array<{ headless: boolean; timeoutMs?: number }>;
  readonly maxOpenSessions: number;
  readonly removeCalls: number;
  profilePresent: boolean;
}

function createHarness(options: {
  sessions?: ControlledSession[];
  events?: string[];
  validate?: (header: string, signal?: AbortSignal) => Promise<boolean>;
  profilePresent?: boolean;
  removeError?: Error;
  removeGate?: Deferred<void>;
  timeout?: number;
  pollInterval?: number;
  system?: string;
  now?: () => number;
  profileDir?: string | null;
  defaultProfileDir?: () => string;
} = {}): Harness {
  const events = options.events ?? [];
  const sessions = [...(options.sessions ?? [])];
  const openCalls: Array<{ headless: boolean; timeoutMs?: number }> = [];
  let activeSessions = 0;
  let maxOpenSessions = 0;
  let removeCalls = 0;
  let profilePresent = options.profilePresent ?? true;
  let id = 0;
  const harness = {} as Harness;

  const auth = new ManagedBrowserAuth({
    backend: {
      async open(_profileDir, openOptions) {
        events.push(`open:${openOptions.headless ? "headless" : "visible"}`);
        openCalls.push(openOptions);
        const session = sessions.shift();
        if (!session) throw new Error("No fake session queued");
        activeSessions += 1;
        maxOpenSessions = Math.max(maxOpenSessions, activeSessions);
        session.attach(() => { activeSessions -= 1; });
        return session;
      },
    },
    validator: { validate: options.validate ?? (async () => true) },
    profileDir: options.profileDir === null
      ? undefined
      : options.profileDir ?? "/tmp/managed-auth-test-profile",
    defaultProfileDir: options.defaultProfileDir,
    profileExists: async () => profilePresent,
    ensureOwnedProfile: async () => { events.push("ensure"); },
    removeOwnedProfile: async () => {
      events.push("remove");
      removeCalls += 1;
      if (options.removeGate) await options.removeGate.promise;
      if (options.removeError) throw options.removeError;
      profilePresent = false;
    },
    timeout: options.timeout ?? 1000,
    pollInterval: options.pollInterval ?? 5,
    system: options.system ?? "Darwin",
    now: options.now,
    uuid: () => `login-${++id}`,
    sleep: abortableSleep,
  });

  Object.defineProperties(harness, {
    auth: { value: auth, enumerable: true },
    events: { value: events, enumerable: true },
    openCalls: { value: openCalls, enumerable: true },
    maxOpenSessions: { get: () => maxOpenSessions, enumerable: true },
    removeCalls: { get: () => removeCalls, enumerable: true },
    profilePresent: {
      get: () => profilePresent,
      set: (value: boolean) => { profilePresent = value; },
      enumerable: true,
    },
  });
  return harness;
}

describe("ManagedBrowserAuth concurrency and lifecycle", () => {
  it("holds the mutex for the full visible login before a headless resolve", async () => {
    const events: string[] = [];
    const visibleCookies = deferred<WikiCookie[]>();
    const visible = new ControlledSession(events, () => visibleCookies.promise);
    const headless = new ControlledSession(events, async () => [WIKI_COOKIE]);
    const harness = createHarness({ events, sessions: [visible, headless] });

    await harness.auth.startLogin();
    await waitUntil(() => visible.cookiesCalls === 1);
    const resolvePromise = harness.auth.resolveCookie();
    await Promise.resolve();
    expect(harness.openCalls).toHaveLength(1);

    visible.closeFromBrowser();
    visibleCookies.reject(new Error("context closed"));
    await harness.auth.waitForTerminalState();
    const cookie = await resolvePromise;

    expect(cookie.cookieNames).toEqual(["JSESSIONID"]);
    expect(harness.openCalls.map((call) => call.headless)).toEqual([false, true]);
    expect(harness.maxOpenSessions).toBe(1);
    expect(visible.closeCalls).toBe(1);
    expect(headless.closeCalls).toBe(1);
  });

  it("coalesces two headless resolves into one browser open", async () => {
    const events: string[] = [];
    const validation = deferred<boolean>();
    const session = new ControlledSession(events, async () => [WIKI_COOKIE]);
    const harness = createHarness({ events, sessions: [session], validate: () => validation.promise });

    const first = harness.auth.resolveCookie();
    await waitUntil(() => session.cookiesCalls === 1);
    const second = harness.auth.resolveCookie();
    await Promise.resolve();
    expect(harness.openCalls).toHaveLength(1);

    validation.resolve(true);
    const [firstResult, secondResult] = await Promise.all([first, second]);
    expect(secondResult).toEqual(firstResult);
    expect(harness.openCalls).toHaveLength(1);
    expect(session.closeCalls).toBe(1);
  });

  it("logout waits for login close before removal and clears a prior resolve cache", async () => {
    const events: string[] = [];
    const cachedSession = new ControlledSession(events, async () => [WIKI_COOKIE]);
    const pollGate = deferred<WikiCookie[]>();
    const closeGate = deferred<void>();
    const visible = new ControlledSession(events, () => pollGate.promise, { closeGate });
    const harness = createHarness({ events, sessions: [cachedSession, visible] });

    await harness.auth.resolveCookie();
    await harness.auth.startLogin();
    await waitUntil(() => visible.cookiesCalls === 1);
    const logout = harness.auth.logout(true);
    await waitUntil(() => visible.closeCalls === 1);
    expect(harness.removeCalls).toBe(0);

    closeGate.resolve();
    pollGate.reject(new Error("cookie read drained after close"));
    await expect(logout).resolves.toEqual({ status: "logged_out" });
    expect(events.indexOf("close:end")).toBeLessThan(events.indexOf("remove"));
    expect(harness.auth.statusNow()).toMatchObject({ status: "missing", cookieNames: [] });
  });

  it("linearizes startLogin after an in-flight confirmed logout", async () => {
    const events: string[] = [];
    const removeGate = deferred<void>();
    const cookies = deferred<WikiCookie[]>();
    const session = new ControlledSession(events, () => cookies.promise);
    const harness = createHarness({ events, sessions: [session], removeGate });

    const logout = harness.auth.logout(true);
    await waitUntil(() => harness.removeCalls === 1);
    let startSettled = false;
    const start = harness.auth.startLogin().then((snapshot) => {
      startSettled = true;
      return snapshot;
    });
    await new Promise<void>((resolve) => setTimeout(resolve, 5));
    const settledDuringLogout = startSettled;
    const opensDuringLogout = harness.openCalls.length;

    removeGate.resolve();
    await logout;
    const started = await start;
    await waitUntil(() => session.cookiesCalls === 1);
    const liveSessionId = harness.auth.statusNow().sessionId;
    session.closeFromBrowser();
    cookies.reject(new Error("closed"));
    await harness.auth.waitForTerminalState();

    expect(settledDuringLogout).toBe(false);
    expect(opensDuringLogout).toBe(0);
    expect(started.sessionId).toMatch(/^login-/);
    expect(liveSessionId).toBe(started.sessionId);
  });

  it("linearizes startLogin after an in-flight shutdown", async () => {
    const events: string[] = [];
    const oldCookies = deferred<WikiCookie[]>();
    const closeGate = deferred<void>();
    const oldSession = new ControlledSession(events, () => oldCookies.promise, { closeGate });
    const newCookies = deferred<WikiCookie[]>();
    const newSession = new ControlledSession(events, () => newCookies.promise);
    const harness = createHarness({ events, sessions: [oldSession, newSession] });

    const oldStart = await harness.auth.startLogin();
    await waitUntil(() => oldSession.cookiesCalls === 1);
    const shutdown = harness.auth.shutdown();
    await waitUntil(() => oldSession.closeCalls === 1);
    let startSettled = false;
    const start = harness.auth.startLogin().then((snapshot) => {
      startSettled = true;
      return snapshot;
    });
    await new Promise<void>((resolve) => setTimeout(resolve, 5));
    const settledDuringShutdown = startSettled;
    const opensDuringShutdown = harness.openCalls.length;

    closeGate.resolve();
    oldCookies.reject(new Error("closed during shutdown"));
    await shutdown;
    const started = await start;
    await new Promise<void>((resolve) => setTimeout(resolve, 5));
    const openedFreshSession = newSession.cookiesCalls === 1;
    const liveSessionId = harness.auth.statusNow().sessionId;
    if (openedFreshSession) {
      newSession.closeFromBrowser();
      newCookies.reject(new Error("closed"));
      await harness.auth.waitForTerminalState();
    }

    expect(settledDuringShutdown).toBe(false);
    expect(opensDuringShutdown).toBe(1);
    expect(openedFreshSession).toBe(true);
    expect(started.sessionId).not.toBe(oldStart.sessionId);
    expect(liveSessionId).toBe(started.sessionId);
  });

  it("orders an in-flight resolve before logout deletion without a stale write", async () => {
    const events: string[] = [];
    const validation = controlledValidation();
    const session = new ControlledSession(events, async () => [WIKI_COOKIE]);
    const harness = createHarness({ events, sessions: [session], validate: validation.validate });

    const resolve = harness.auth.resolveCookie();
    await waitUntil(() => validation.calls === 1);
    const logout = harness.auth.logout(true);

    await expect(resolve).rejects.toThrow(AuthRequiredError);
    await expect(logout).resolves.toEqual({ status: "logged_out" });
    const drained = { aborted: validation.aborted, settled: validation.settled };
    validation.release(false);
    expect(events.indexOf("close:end")).toBeLessThan(events.indexOf("remove"));
    expect(harness.auth.statusNow()).toMatchObject({ status: "missing", cookieNames: [] });
    expect(drained).toEqual({ aborted: true, settled: true });
  });

  it("shutdown drains headless validation and prevents late cache writes", async () => {
    const events: string[] = [];
    const validation = controlledValidation();
    const session = new ControlledSession(events, async () => [WIKI_COOKIE]);
    const harness = createHarness({ events, sessions: [session], validate: validation.validate });

    const resolve = harness.auth.resolveCookie();
    await waitUntil(() => validation.calls === 1);
    await harness.auth.shutdown();
    await expect(resolve).rejects.toThrow(AuthRequiredError);
    const drained = { aborted: validation.aborted, settled: validation.settled };
    validation.release(false);

    expect(session.closeCalls).toBe(1);
    expect(harness.auth.statusNow()).toMatchObject({
      status: "missing", authenticated: false, cookieNames: [],
    });
    expect(drained).toEqual({ aborted: true, settled: true });
  });

  it("invalidate during resolve prevents a stale cache write", async () => {
    const events: string[] = [];
    const validation = deferred<boolean>();
    const session = new ControlledSession(events, async () => [WIKI_COOKIE]);
    const harness = createHarness({ events, sessions: [session], validate: () => validation.promise });

    const resolve = harness.auth.resolveCookie();
    await waitUntil(() => session.cookiesCalls === 1);
    harness.auth.invalidate();
    validation.resolve(true);

    await expect(resolve).rejects.toThrow(AuthRequiredError);
    await waitUntil(() => harness.auth.statusNow().status === "auth_required");
    expect(harness.auth.statusNow().cookieNames).toEqual([]);
    expect(session.closeCalls).toBe(1);
  });

  it("removes the cached secret synchronously while the browser mutex is gated", async () => {
    const events: string[] = [];
    const cachedSession = new ControlledSession(events, async () => [WIKI_COOKIE]);
    const visibleCookies = deferred<WikiCookie[]>();
    const visible = new ControlledSession(events, () => visibleCookies.promise);
    const harness = createHarness({ events, sessions: [cachedSession, visible] });

    await harness.auth.resolveCookie();
    await harness.auth.startLogin();
    await waitUntil(() => visible.cookiesCalls === 1);
    harness.auth.invalidate();
    const cachedHeader = (harness.auth as unknown as {
      _cachedHeader?: string;
    })._cachedHeader;

    visible.closeFromBrowser();
    visibleCookies.reject(new Error("closed by invalidation"));
    await harness.auth.waitForTerminalState();
    expect(cachedHeader).toBeUndefined();
    expect(JSON.stringify(harness.auth.statusNow())).not.toContain("secret");
  });

  it("times out a delayed validator and ignores its late success", async () => {
    const events: string[] = [];
    const validation = controlledValidation();
    const session = new ControlledSession(events, async () => [WIKI_COOKIE]);
    const harness = createHarness({
      events, sessions: [session], validate: validation.validate, timeout: 20,
    });

    await harness.auth.startLogin();
    await waitUntil(() => validation.calls === 1);
    await harness.auth.waitForTerminalState();
    const drained = { aborted: validation.aborted, settled: validation.settled };
    validation.release(true);
    expect(harness.auth.statusNow()).toMatchObject({
      status: "timed_out", authenticated: false, cookieNames: [],
    });
    expect(drained).toEqual({ aborted: true, settled: true });
    expect(harness.auth.statusNow().status).toBe("timed_out");
    expect(session.closeCalls).toBe(1);
  });

  it("uses the original deadline while waiting for the visible lifecycle mutex", async () => {
    const events: string[] = [];
    let now = 1000;
    const visibleCookies = deferred<WikiCookie[]>();
    const visible = new ControlledSession(events, () => visibleCookies.promise);
    const unusedHeadless = new ControlledSession(events, async () => [WIKI_COOKIE]);
    const harness = createHarness({
      events,
      sessions: [visible, unusedHeadless],
      timeout: 1000,
      now: () => now,
    });

    await harness.auth.startLogin();
    await waitUntil(() => visible.cookiesCalls === 1);
    const resolve = harness.auth.resolveCookie();
    now = 3000;
    visible.closeFromBrowser();
    visibleCookies.reject(new Error("context closed"));

    await harness.auth.waitForTerminalState();
    await expect(resolve).rejects.toThrow(AuthRequiredError);
    expect(harness.openCalls.map((call) => call.headless)).toEqual([false]);
    expect(visible.closeCalls).toBe(1);
    expect(unusedHeadless.closeCalls).toBe(0);
  });

  it("does not settle a timed-out resolve until late open has closed", async () => {
    const events: string[] = [];
    const lateOpen = deferred<ControlledSession>();
    const lateSession = new ControlledSession(events, async () => [WIKI_COOKIE]);
    const harness = createHarness({ timeout: 20 });
    const backend = (harness.auth as unknown as {
      _backend: { open: () => Promise<ControlledSession> };
    })._backend;
    backend.open = () => {
      events.push("custom-open");
      return lateOpen.promise;
    };

    let settled = false;
    const resolve = harness.auth.resolveCookie();
    void resolve.then(
      () => { settled = true; },
      () => { settled = true; }
    );
    await new Promise<void>((done) => setTimeout(done, 30));
    const settledBeforeOpen = settled;

    lateOpen.resolve(lateSession);
    await expect(resolve).rejects.toThrow(AuthRequiredError);
    expect(settledBeforeOpen).toBe(false);
    expect(lateSession.closeCalls).toBe(1);
    expect(harness.auth.statusNow().status).toBe("timed_out");
  });

  it("does not settle timed-out login until late open has closed", async () => {
    const events: string[] = [];
    const lateOpen = deferred<ControlledSession>();
    const lateSession = new ControlledSession(events, async () => [WIKI_COOKIE]);
    const harness = createHarness({ timeout: 20 });
    const backend = (harness.auth as unknown as {
      _backend: { open: () => Promise<ControlledSession> };
    })._backend;
    backend.open = () => lateOpen.promise;

    await harness.auth.startLogin();
    let settled = false;
    const terminal = harness.auth.waitForTerminalState().finally(() => { settled = true; });
    await new Promise<void>((done) => setTimeout(done, 30));
    const settledBeforeOpen = settled;

    lateOpen.resolve(lateSession);
    await terminal;
    expect(settledBeforeOpen).toBe(false);
    expect(lateSession.closeCalls).toBe(1);
    expect(harness.auth.statusNow().status).toBe("timed_out");
  });

  it("closes then drains an interrupted cookie read before terminal return", async () => {
    const events: string[] = [];
    const cookies = deferred<WikiCookie[]>();
    const session = new ControlledSession(events, () => cookies.promise);
    const harness = createHarness({ events, sessions: [session], timeout: 20 });

    await harness.auth.startLogin();
    await waitUntil(() => session.cookiesCalls === 1);
    let settled = false;
    const terminal = harness.auth.waitForTerminalState().finally(() => { settled = true; });
    await new Promise<void>((done) => setTimeout(done, 30));
    const settledBeforeCookie = settled;
    const closeCallsBeforeCookie = session.closeCalls;

    cookies.reject(new Error("context closed after close"));
    await terminal;
    expect(settledBeforeCookie).toBe(false);
    expect(closeCallsBeforeCookie).toBeGreaterThanOrEqual(1);
    expect(harness.auth.statusNow().status).toBe("timed_out");
  });

  it("classifies a rejected cookie read from a closed window as cancelled", async () => {
    const events: string[] = [];
    const cookies = deferred<WikiCookie[]>();
    const session = new ControlledSession(events, () => cookies.promise);
    const harness = createHarness({ events, sessions: [session] });

    await harness.auth.startLogin();
    await waitUntil(() => session.cookiesCalls === 1);
    session.closeFromBrowser();
    cookies.reject(new Error("context closed"));
    await harness.auth.waitForTerminalState();

    expect(harness.auth.statusNow().status).toBe("cancelled");
    expect(session.closeCalls).toBe(1);
  });

  it("blocks logout deletion when the exact login run cannot close", async () => {
    const events: string[] = [];
    const cookies = deferred<WikiCookie[]>();
    const session = new ControlledSession(events, () => cookies.promise, {
      closeError: new Error("private close detail"),
    });
    const harness = createHarness({ events, sessions: [session] });

    await harness.auth.startLogin();
    await waitUntil(() => session.cookiesCalls === 1);
    const logout = harness.auth.logout(true);
    await waitUntil(() => session.closeCalls === 1);
    cookies.reject(new Error("cookie read drained after failed close"));
    await expect(logout).rejects.toThrow(/^Authentication command failed\.$/);
    expect(harness.removeCalls).toBe(0);
    expect(harness.auth.statusNow()).toMatchObject({
      status: "failed", message: "Authentication command failed.",
    });
    await session.close();
  });

  it("headless close failure overrides authentication with a safe failure", async () => {
    const events: string[] = [];
    const session = new ControlledSession(events, async () => [WIKI_COOKIE], {
      closeError: new Error("private close detail"),
    });
    const harness = createHarness({ events, sessions: [session] });

    await expect(harness.auth.resolveCookie()).rejects.toThrow(/^Authentication command failed\.$/);
    expect(harness.auth.statusNow()).toMatchObject({
      status: "failed", authenticated: false, cookieNames: [],
      message: "Authentication command failed.",
    });
    await session.close();
  });

  it("does not delete the Profile after headless cleanup has failed", async () => {
    const events: string[] = [];
    const session = new ControlledSession(events, async () => [WIKI_COOKIE], {
      closeError: new Error("private close detail"),
    });
    const harness = createHarness({ events, sessions: [session] });

    await expect(harness.auth.resolveCookie()).rejects.toThrow(/^Authentication command failed\.$/);
    await expect(harness.auth.logout(true)).rejects.toThrow(/^Authentication command failed\.$/);
    expect(harness.removeCalls).toBe(0);
    expect(harness.auth.statusNow().status).toBe("failed");
    await session.close();
  });

  it("does not overwrite login cleanup failure during shutdown", async () => {
    const events: string[] = [];
    const cookies = deferred<WikiCookie[]>();
    const session = new ControlledSession(events, () => cookies.promise, {
      closeError: new Error("private close detail"),
    });
    const harness = createHarness({ events, sessions: [session] });

    await harness.auth.startLogin();
    await waitUntil(() => session.cookiesCalls === 1);
    const shutdown = harness.auth.shutdown();
    await waitUntil(() => session.closeCalls === 1);
    cookies.reject(new Error("cookie read drained after failed close"));
    await expect(shutdown).rejects.toThrow(/^Authentication command failed\.$/);
    expect(harness.auth.statusNow().status).toBe("failed");
    await session.close();
  });

  it("keeps the tracked login Promise rejecting on close failure", async () => {
    const events: string[] = [];
    const session = new ControlledSession(events, async () => [WIKI_COOKIE], {
      closeError: new Error("private close detail"),
    });
    const harness = createHarness({ events, sessions: [session] });

    await harness.auth.startLogin();
    await expect(harness.auth.waitForTerminalState()).rejects.toThrow(
      /^Authentication command failed\.$/
    );
    expect(harness.auth.statusNow().status).toBe("failed");
    await session.close();
  });

  it("drained late AuthCleanupError takes priority over timeout and blocks subsequent resolve", async () => {
    // Regression: timeout/abort wins Promise.race, then backend.open later
    // rejects with AuthCleanupError.  The cleanup failure must take priority
    // over the original timeout, persist the cleanup-failed flag, and block
    // further resolve attempts from opening the browser again.
    const events: string[] = [];
    const openGate = deferred<ControlledSession>();
    const harness = createHarness({ events, timeout: 20 });

    let openCount = 0;
    const backend = (harness.auth as unknown as {
      _backend: { open: () => Promise<ControlledSession> };
    })._backend;
    backend.open = async () => {
      openCount++;
      events.push("open");
      return openGate.promise;
    };

    const first = harness.auth.resolveCookie();
    // Wait for the timeout to fire and the code to reach await operationResult.
    await new Promise<void>((resolve) => setTimeout(resolve, 50));

    // Late open rejects with AuthCleanupError — must take priority.
    openGate.reject(new AuthCleanupError("Browser cleanup failed after navigation error."));

    // First call: safe failure, not timeout.
    await expect(first).rejects.toThrow(/^Authentication command failed\.$/);
    expect(harness.auth.statusNow()).toMatchObject({
      status: "failed",
      authenticated: false,
      message: "Authentication command failed.",
    });
    expect(openCount).toBe(1);

    // Second resolveCookie must be blocked — no additional open.
    await expect(harness.auth.resolveCookie()).rejects.toThrow(
      /^Authentication command failed\.$/
    );
    expect(openCount).toBe(1); // No second open.
  });

  it("visible open cleanup error fails safe and blocks subsequent resolve/open/profile mutations", async () => {
    const events: string[] = [];
    const harness = createHarness({ events, sessions: [] });

    // Override backend.open to throw AuthCleanupError on every call.
    let openCount = 0;
    const backend = (harness.auth as unknown as {
      _backend: { open: () => Promise<any> };
    })._backend;
    backend.open = async (_profileDir: string, options: { headless: boolean }) => {
      openCount++;
      events.push(`open:${options.headless ? "headless" : "visible"}`);
      throw new AuthCleanupError("Browser cleanup failed after navigation error.");
    };

    // First login: startLogin always resolves with a snapshot.
    const startSnap = await harness.auth.startLogin();
    expect(startSnap.status).toBe("pending");

    // The run rejects through waitForTerminalState.
    await expect(harness.auth.waitForTerminalState()).rejects.toThrow(
      /^Authentication command failed\.$/
    );
    expect(harness.auth.statusNow()).toMatchObject({
      status: "failed",
      authenticated: false,
      message: "Authentication command failed.",
    });
    expect(openCount).toBe(1); // Only the first visible open was attempted.

    // Subsequent resolveCookie must be blocked.
    await expect(harness.auth.resolveCookie()).rejects.toThrow(
      /^Authentication command failed\.$/
    );
    expect(openCount).toBe(1); // No additional open.

    // Subsequent startLogin creates a new pending run that fails immediately
    // (blocked by _cleanupFailed check inside _browserMutex).
    const secondSnap = await harness.auth.startLogin();
    expect(secondSnap.status).toBe("pending");
    await expect(harness.auth.waitForTerminalState()).rejects.toThrow(
      /^Authentication command failed\.$/
    );
    expect(harness.auth.statusNow().status).toBe("failed");
    expect(openCount).toBe(1); // Still no additional open.

    // Logout must be blocked.
    await expect(harness.auth.logout(true)).rejects.toThrow(
      /^Authentication command failed\.$/
    );
    expect(harness.removeCalls).toBe(0);
  });
});

describe("ManagedBrowserAuth state and safety", () => {
  it("maps a Darwin Profile resolver failure safely during startLogin", async () => {
    const privateDetail = "HOME=/Users/private-start/Profile";
    const harness = createHarness({
      profileDir: null,
      defaultProfileDir: () => { throw new Error(privateDetail); },
    });

    const rejection = harness.auth.startLogin();
    await expect(rejection).rejects.toThrow(/^Authentication command failed\.$/);
    await expect(rejection).rejects.not.toThrow(/private-start/);
    expect(harness.auth.statusNow()).toMatchObject({
      status: "failed", message: "Authentication command failed.",
    });
    expect(harness.openCalls).toHaveLength(0);
  });

  it("maps a Darwin Profile resolver failure safely during resolveCookie", async () => {
    const privateDetail = "HOME=/Users/private-resolve/Profile";
    const harness = createHarness({
      profileDir: null,
      defaultProfileDir: () => { throw new Error(privateDetail); },
    });

    const rejection = harness.auth.resolveCookie();
    await expect(rejection).rejects.toThrow(/^Authentication command failed\.$/);
    await expect(rejection).rejects.not.toThrow(/private-resolve/);
    expect(harness.auth.statusNow()).toMatchObject({
      status: "failed", message: "Authentication command failed.",
    });
    expect(harness.openCalls).toHaveLength(0);
  });

  it("maps a Darwin Profile resolver failure safely during confirmed logout", async () => {
    const privateDetail = "HOME=/Users/private-logout/Profile";
    const harness = createHarness({
      profileDir: null,
      defaultProfileDir: () => { throw new Error(privateDetail); },
    });

    const rejection = harness.auth.logout(true);
    await expect(rejection).rejects.toThrow(/^Authentication command failed\.$/);
    await expect(rejection).rejects.not.toThrow(/private-logout/);
    expect(harness.auth.statusNow()).toMatchObject({
      status: "failed", message: "Authentication command failed.",
    });
    expect(harness.removeCalls).toBe(0);
  });

  it("fails safely for an unowned Profile removal", async () => {
    const harness = createHarness({ removeError: new UnsafeProfileError("private path") });
    await expect(harness.auth.logout(true)).rejects.toThrow(/^Authentication command failed\.$/);
    expect(harness.auth.statusNow()).toMatchObject({
      status: "failed", message: "Authentication command failed.",
    });
  });

  it("maps an unexpected removal error to only the generic safe failure", async () => {
    const harness = createHarness({
      removeError: new Error("ENOENT /private/secret-profile"),
    });
    await expect(harness.auth.logout(true)).rejects.toThrow(/^Authentication command failed\.$/);
    expect(harness.auth.statusNow()).toMatchObject({
      status: "failed", message: "Authentication command failed.",
    });
  });

  it("ignores only ProfileNotFoundError during confirmed logout", async () => {
    const harness = createHarness({ removeError: new ProfileNotFoundError("missing") });
    await expect(harness.auth.logout(true)).resolves.toEqual({ status: "logged_out" });
    expect(harness.auth.statusNow().status).toBe("missing");
  });

  it("reprobes from auth_required to authenticated without an active run", async () => {
    const events: string[] = [];
    const session = new ControlledSession(events, async () => [WIKI_COOKIE]);
    const harness = createHarness({ events, sessions: [session], profilePresent: false });
    await expect(harness.auth.resolveCookie()).rejects.toThrow(AuthRequiredError);
    harness.profilePresent = true;

    expect(await harness.auth.status(undefined, true)).toMatchObject({
      status: "authenticated", authenticated: true, cookieNames: ["JSESSIONID"],
    });
  });

  it("waitForTerminalState stays pending until its validation gate releases", async () => {
    const events: string[] = [];
    const validation = deferred<boolean>();
    const session = new ControlledSession(events, async () => [WIKI_COOKIE]);
    const harness = createHarness({ events, sessions: [session], validate: () => validation.promise });
    await harness.auth.startLogin();
    await waitUntil(() => session.cookiesCalls === 1);

    let settled = false;
    const terminal = harness.auth.waitForTerminalState().then(() => { settled = true; });
    await Promise.resolve();
    expect(settled).toBe(false);
    validation.resolve(true);
    await terminal;
    expect(harness.auth.statusNow().status).toBe("authenticated");
    expect(session.closeCalls).toBe(1);
  });

  it("keeps login starts idempotent while the exact run is active", async () => {
    const events: string[] = [];
    const cookies = deferred<WikiCookie[]>();
    const session = new ControlledSession(events, () => cookies.promise);
    const harness = createHarness({ events, sessions: [session] });
    const first = await harness.auth.startLogin();
    const second = await harness.auth.startLogin();
    expect(second.sessionId).toBe(first.sessionId);
    await waitUntil(() => session.cookiesCalls === 1);
    expect(harness.openCalls).toHaveLength(1);
    session.closeFromBrowser();
    cookies.reject(new Error("closed"));
    await harness.auth.waitForTerminalState();
  });

  it("returns the exact independent literal for a mismatched session", async () => {
    const events: string[] = [];
    const cookies = deferred<WikiCookie[]>();
    const session = new ControlledSession(events, () => cookies.promise);
    const harness = createHarness({ events, sessions: [session] });
    await harness.auth.startLogin();
    expect(await harness.auth.status("different-session")).toEqual({
      status: "missing", authenticated: false, source: "missing",
      cookieNames: [], sessionId: "different-session",
    });
    await harness.auth.shutdown();
  });

  it("uses the correct Wiki login guidance", async () => {
    const harness = createHarness({ profilePresent: false });
    await expect(harness.auth.resolveCookie()).rejects.toThrow("confluence-wiki-mcp auth login");
  });

  it.each([
    [
      new AuthDependencyError("private dependency detail"),
      "dependency_missing",
      "Automatic login dependencies are not available. Install with: npm install playwright-core",
    ],
    [
      new AuthProfileLockedError("private lock detail"),
      "profile_locked",
      "The managed browser profile is locked by another process.",
    ],
  ])("maps a known browser error safely", async (browserError, status, safeMessage) => {
    const harness = createHarness();
    const backend = (harness.auth as unknown as {
      _backend: { open: () => Promise<never> };
    })._backend;
    backend.open = async () => { throw browserError; };
    const rejection = harness.auth.resolveCookie();
    await expect(rejection).rejects.toBeInstanceOf(browserError.constructor);
    await expect(rejection).rejects.toThrow(safeMessage);
    await expect(rejection).rejects.not.toThrow(/private/);
    expect(harness.auth.statusNow().status).toBe(status);
  });

  it("reports unsupported platforms without opening a browser", async () => {
    const harness = createHarness({ system: "Linux" });
    expect((await harness.auth.startLogin()).status).toBe("unsupported_platform");
    await expect(harness.auth.resolveCookie()).rejects.toThrow(UnsupportedPlatformError);
    expect(harness.openCalls).toHaveLength(0);
  });

  it("does not resolve the default Profile path for injected Linux", async () => {
    let profileCalls = 0;
    let backendCalls = 0;
    const auth = new ManagedBrowserAuth({
      system: "Linux",
      defaultProfileDir: () => {
        profileCalls += 1;
        throw new Error("default Profile must stay lazy");
      },
      backend: {
        open: async () => {
          backendCalls += 1;
          throw new Error("backend must not open");
        },
      },
      validator: { validate: async () => false },
    });

    expect((await auth.startLogin()).status).toBe("unsupported_platform");
    await expect(auth.resolveCookie()).rejects.toThrow(
      "Managed login is supported on macOS only."
    );
    expect(profileCalls).toBe(0);
    expect(backendCalls).toBe(0);
  });
});

describe("ManagedBrowserAuth production defaults", () => {
  it("constructs a complete zero-argument production object", () => {
    const auth = new ManagedBrowserAuth();
    const dependencies = auth as unknown as {
      _backend: unknown; _validator: unknown; _profileDir?: string;
      _defaultProfileDir: () => string; _system: string; _uuid: () => string;
    };
    expect(dependencies._backend).toBeInstanceOf(PlaywrightBrowserBackend);
    expect(dependencies._validator).toBeInstanceOf(HttpSessionValidator);
    expect(dependencies._profileDir).toBeUndefined();
    expect(dependencies._defaultProfileDir()).toBe(defaultProfileDir());
    expect(dependencies._system).toBe(osType());
    expect(dependencies._uuid()).toMatch(/^[0-9a-f]{8}-[0-9a-f-]{27}$/i);
  });

  it("creates a usable singleton on the first zero-argument call", () => {
    const first = getManagedAuth();
    expect(getManagedAuth()).toBe(first);
    expect(first.statusNow()).toMatchObject({
      status: "missing", authenticated: false, cookieNames: [],
    });
  });

  it("creates a zero-argument singleton on Linux without resolving a Profile", async () => {
    vi.resetModules();
    vi.doMock("node:os", async (importOriginal) => {
      const actual = await importOriginal<typeof import("node:os")>();
      return { ...actual, type: () => "Linux" };
    });
    try {
      const linuxManager = await import("../../src/auth/manager.js");
      const auth = linuxManager.getManagedAuth();
      expect(auth.statusNow().status).toBe("missing");
      expect((await auth.startLogin()).status).toBe("unsupported_platform");
    } finally {
      vi.doUnmock("node:os");
      vi.resetModules();
    }
  });
});

describe("abortableSleep", () => {
  it("rejects immediately for an already-aborted signal", async () => {
    const controller = new AbortController();
    controller.abort();
    const timerSpy = vi.spyOn(globalThis, "setTimeout");
    await expect(abortableSleep(60_000, controller.signal)).rejects.toThrow();
    expect(timerSpy).not.toHaveBeenCalled();
    timerSpy.mockRestore();
  });

  it("removes its abort listener after timer success", async () => {
    const controller = new AbortController();
    const removeSpy = vi.spyOn(controller.signal, "removeEventListener");
    await abortableSleep(1, controller.signal);
    expect(removeSpy).toHaveBeenCalledWith("abort", expect.any(Function));
    removeSpy.mockRestore();
  });

  it("clears its timer and listener when aborted", async () => {
    const controller = new AbortController();
    const removeSpy = vi.spyOn(controller.signal, "removeEventListener");
    const clearSpy = vi.spyOn(globalThis, "clearTimeout");
    const sleep = abortableSleep(60_000, controller.signal);
    controller.abort();
    await expect(sleep).rejects.toThrow();
    expect(clearSpy).toHaveBeenCalled();
    expect(removeSpy).toHaveBeenCalledWith("abort", expect.any(Function));
    removeSpy.mockRestore();
    clearSpy.mockRestore();
  });
});
