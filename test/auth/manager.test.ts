import { type as osType } from "node:os";
import { describe, expect, it, vi } from "vitest";
import {
  ManagedBrowserAuth,
  abortableSleep,
  getManagedAuth,
} from "../../src/auth/manager.js";
import { PlaywrightBrowserBackend } from "../../src/auth/browser.js";
import {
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
  validate?: (header: string) => Promise<boolean>;
  profilePresent?: boolean;
  removeError?: Error;
  timeout?: number;
  pollInterval?: number;
  system?: string;
  now?: () => number;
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
    profileDir: "/tmp/managed-auth-test-profile",
    profileExists: async () => profilePresent,
    ensureOwnedProfile: async () => { events.push("ensure"); },
    removeOwnedProfile: async () => {
      events.push("remove");
      removeCalls += 1;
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
    await expect(logout).resolves.toEqual({ status: "logged_out" });
    expect(events.indexOf("close:end")).toBeLessThan(events.indexOf("remove"));
    expect(harness.auth.statusNow()).toMatchObject({ status: "missing", cookieNames: [] });
  });

  it("orders an in-flight resolve before logout deletion without a stale write", async () => {
    const events: string[] = [];
    const validation = deferred<boolean>();
    const session = new ControlledSession(events, async () => [WIKI_COOKIE]);
    const harness = createHarness({ events, sessions: [session], validate: () => validation.promise });

    const resolve = harness.auth.resolveCookie();
    await waitUntil(() => session.cookiesCalls === 1);
    const logout = harness.auth.logout(true);

    await expect(resolve).rejects.toThrow(AuthRequiredError);
    await expect(logout).resolves.toEqual({ status: "logged_out" });
    validation.resolve(true);
    await Promise.resolve();
    expect(events.indexOf("close:end")).toBeLessThan(events.indexOf("remove"));
    expect(harness.auth.statusNow()).toMatchObject({ status: "missing", cookieNames: [] });
  });

  it("shutdown drains headless validation and prevents late cache writes", async () => {
    const events: string[] = [];
    const validation = deferred<boolean>();
    const session = new ControlledSession(events, async () => [WIKI_COOKIE]);
    const harness = createHarness({ events, sessions: [session], validate: () => validation.promise });

    const resolve = harness.auth.resolveCookie();
    await waitUntil(() => session.cookiesCalls === 1);
    await harness.auth.shutdown();
    await expect(resolve).rejects.toThrow(AuthRequiredError);
    validation.resolve(true);
    await Promise.resolve();

    expect(session.closeCalls).toBe(1);
    expect(harness.auth.statusNow()).toMatchObject({
      status: "missing", authenticated: false, cookieNames: [],
    });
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

  it("times out a delayed validator and ignores its late success", async () => {
    const events: string[] = [];
    const validation = deferred<boolean>();
    const session = new ControlledSession(events, async () => [WIKI_COOKIE]);
    const harness = createHarness({
      events, sessions: [session], validate: () => validation.promise, timeout: 20,
    });

    await harness.auth.startLogin();
    await waitUntil(() => session.cookiesCalls === 1);
    await harness.auth.waitForTerminalState();
    expect(harness.auth.statusNow()).toMatchObject({
      status: "timed_out", authenticated: false, cookieNames: [],
    });
    validation.resolve(true);
    await Promise.resolve();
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

  it("drains a late-open session before permitting another Profile context", async () => {
    const events: string[] = [];
    const lateOpen = deferred<ControlledSession>();
    const lateSession = new ControlledSession(events, async () => [WIKI_COOKIE]);
    const nextSession = new ControlledSession(events, async () => [WIKI_COOKIE]);
    const harness = createHarness({ timeout: 50 });
    const backend = (harness.auth as unknown as {
      _backend: { open: () => Promise<ControlledSession> };
    })._backend;
    let opens = 0;
    backend.open = () => {
      opens += 1;
      events.push(`custom-open:${opens}`);
      return opens === 1 ? lateOpen.promise : Promise.resolve(nextSession);
    };

    await expect(harness.auth.resolveCookie()).rejects.toThrow(AuthRequiredError);
    expect(harness.auth.statusNow().status).toBe("timed_out");

    const nextResolve = harness.auth.resolveCookie();
    await new Promise<void>((resolve) => setTimeout(resolve, 5));
    expect(opens).toBe(1);

    lateOpen.resolve(lateSession);
    await expect(nextResolve).resolves.toMatchObject({ cookieNames: ["JSESSIONID"] });
    expect(lateSession.closeCalls).toBe(1);
    expect(events.indexOf("close:end")).toBeLessThan(events.indexOf("custom-open:2"));
    expect(nextSession.closeCalls).toBe(1);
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
    await expect(harness.auth.logout(true)).rejects.toThrow(/^Authentication command failed\.$/);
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
    await expect(harness.auth.shutdown()).rejects.toThrow(/^Authentication command failed\.$/);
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
});

describe("ManagedBrowserAuth state and safety", () => {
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
    [new AuthDependencyError("private dependency detail"), "dependency_missing"],
    [new AuthProfileLockedError("private lock detail"), "profile_locked"],
  ])("maps a known browser error safely", async (browserError, status) => {
    const harness = createHarness();
    const backend = (harness.auth as unknown as {
      _backend: { open: () => Promise<never> };
    })._backend;
    backend.open = async () => { throw browserError; };
    await expect(harness.auth.resolveCookie()).rejects.toBeInstanceOf(browserError.constructor);
    expect(harness.auth.statusNow().status).toBe(status);
  });

  it("reports unsupported platforms without opening a browser", async () => {
    const harness = createHarness({ system: "Linux" });
    expect((await harness.auth.startLogin()).status).toBe("unsupported_platform");
    await expect(harness.auth.resolveCookie()).rejects.toThrow(UnsupportedPlatformError);
    expect(harness.openCalls).toHaveLength(0);
  });
});

describe("ManagedBrowserAuth production defaults", () => {
  it("constructs a complete zero-argument production object", () => {
    const auth = new ManagedBrowserAuth();
    const dependencies = auth as unknown as {
      _backend: unknown; _validator: unknown; _profileDir: string;
      _system: string; _uuid: () => string;
    };
    expect(dependencies._backend).toBeInstanceOf(PlaywrightBrowserBackend);
    expect(dependencies._validator).toBeInstanceOf(HttpSessionValidator);
    expect(dependencies._profileDir).toBe(defaultProfileDir());
    expect(dependencies._profileDir).not.toBe("");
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
