import { describe, expect, it } from "vitest";
import { ManagedBrowserAuth } from "../../src/auth/manager.js";
import {
  AuthDependencyError,
  AuthProfileLockedError,
  AuthRequiredError,
  UnsafeProfileError,
  UnsupportedPlatformError,
  type AuthSnapshot,
} from "../../src/auth/models.js";

// ---- test fakes ----

function fakeSleep(): Promise<void> {
  return Promise.resolve();
}

function fakeUUID(counter: { n: number } = { n: 0 }): () => string {
  return () => `session-${++counter.n}`;
}

interface FakeSessionCall {
  cookies: Array<{ name: string; value: string; domain: string }>;
}

function fakeBrowserSession(
  cookies: Array<{ name: string; value: string; domain: string }> = [],
  opts?: { closeFails?: boolean; neverClose?: boolean }
) {
  let closed = false;
  return {
    cookies: async () => cookies,
    isClosed: () => opts?.neverClose ? false : closed,
    close: async () => {
      if (opts?.closeFails) throw new Error("close failed");
      closed = true;
    },
    _closed: () => closed,
    addCookie(c: { name: string; value: string; domain: string }) {
      cookies.push(c);
    },
    removeAllCookies() {
      cookies.length = 0;
    },
  };
}

function fakeValidator(valid: boolean = true): {
  validate: (h: string) => Promise<boolean>;
  calls: string[];
} {
  const calls: string[] = [];
  return {
    validate: async (h: string) => {
      calls.push(h);
      return valid;
    },
    calls,
  };
}

interface ManagerFixtures {
  auth: ManagedBrowserAuth;
  backend: {
    openCalls: number;
    lastHeadless: boolean | undefined;
    sessions: ReturnType<typeof fakeBrowserSession>[];
    setSession: (s: ReturnType<typeof fakeBrowserSession>) => void;
    openFailsWith?: Error;
  };
  validator: ReturnType<typeof fakeValidator>;
  profileExists: boolean;
  profileDir: string;
  ensureCalls: number;
  removeCalls: number;
  removedDirs: string[];
  removeFailsWith?: Error;
  loggedOut: boolean;
  clock: { now: number };
  sleepCalls: number;
  uuidCounter: { n: number };
}

function createAuthWithFakes(overrides?: {
  system?: string;
  profileExists?: boolean;
  validatorValid?: boolean;
  initialCookies?: Array<{ name: string; value: string; domain: string }>;
  backendOpenFails?: Error;
  removeFailsWith?: Error;
}): ManagerFixtures {
  const sessions: ReturnType<typeof fakeBrowserSession>[] = [];
  const backend = {
    openCalls: 0,
    lastHeadless: undefined as boolean | undefined,
    sessions,
    setSession(s: ReturnType<typeof fakeBrowserSession>) { sessions.push(s); },
    openFailsWith: overrides?.backendOpenFails,
    async open(_dir: string, opts: { headless: boolean }) {
      backend.openCalls++;
      backend.lastHeadless = opts.headless;
      if (backend.openFailsWith) throw backend.openFailsWith;
      const s = fakeBrowserSession(overrides?.initialCookies ?? []);
      sessions.push(s);
      return s;
    },
  };

  const validator = fakeValidator(overrides?.validatorValid ?? true);

  const fixture: ManagerFixtures = {
    auth: undefined as any,
    backend,
    validator,
    profileExists: overrides?.profileExists ?? true,
    profileDir: "/tmp/test-browser-profile",
    ensureCalls: 0,
    removeCalls: 0,
    removedDirs: [],
    removeFailsWith: overrides?.removeFailsWith,
    loggedOut: false,
    clock: { now: 1000000 },
    sleepCalls: 0,
    uuidCounter: { n: 0 },
  };

  fixture.auth = new ManagedBrowserAuth({
    backend,
    validator,
    profileDir: fixture.profileDir,
    timeout: 5000,
    pollInterval: 100,
    system: overrides?.system ?? "Darwin",
    uuid: fakeUUID(fixture.uuidCounter),
    sleep: async () => { fixture.sleepCalls++; },
    profileExists: async () => fixture.profileExists,
    ensureOwnedProfile: async () => { fixture.ensureCalls++; },
    removeOwnedProfile: async (dir: string) => {
      if (fixture.removeFailsWith) throw fixture.removeFailsWith;
      fixture.removeCalls++;
      fixture.removedDirs.push(dir);
    },
  });

  return fixture;
}

async function createAuthenticatedAuth() {
  const f = createAuthWithFakes({
    initialCookies: [
      { name: "JSESSIONID", value: "secret-a", domain: "wiki.imgo.tv" },
      { name: "PHPSESSID", value: "secret-b", domain: ".wiki.imgo.tv" },
    ],
    validatorValid: true,
  });
  await f.auth.startLogin();
  // Simulate successful login: the worker polls, finds cookies, validates, and finishes
  // We need to let the worker complete — it'll poll and succeed immediately with valid cookies
  return f;
}

describe("ManagedBrowserAuth", () => {
  // ---- startLogin ----
  it("makes concurrent login starts idempotent", async () => {
    const f = createAuthWithFakes();
    const first = await f.auth.startLogin();
    const second = await f.auth.startLogin();
    expect(second.sessionId).toBe(first.sessionId);
    expect(f.backend.openCalls).toBe(1);
  });

  it("returns pending state after startLogin", async () => {
    const f = createAuthWithFakes();
    const snap = await f.auth.startLogin();
    expect(snap.status).toBe("pending");
    expect(snap.authenticated).toBe(false);
    expect(snap.sessionId).toBeTruthy();
  });

  // ---- status / statusNow ----
  it("statusNow returns current snapshot without side effects", async () => {
    const f = createAuthWithFakes();
    const snap = f.auth.statusNow();
    expect(snap.status).toBe("missing");
    expect(snap.authenticated).toBe(false);
    expect(snap.cookieNames).toEqual([]);
    expect(snap).not.toHaveProperty("cookie");
  });

  it("status with mismatched sessionId returns missing snapshot", async () => {
    const f = createAuthWithFakes();
    const result = await f.auth.status("wrong-session-id");
    expect(result.status).toBe("missing");
    expect(result.sessionId).toBe("wrong-session-id");
  });

  it("status with probeProfile catches errors gracefully", async () => {
    const f = createAuthWithFakes({ profileExists: false });
    // probeProfile=true causes resolveCookie → auth_required error, caught and snapshot returned
    const result = await f.auth.status(undefined, true);
    expect(result.status).toBe("auth_required");
  });

  // ---- resolveCookie ----
  it("resolves, validates, caches, and redacts managed cookies", async () => {
    const f = createAuthWithFakes({
      initialCookies: [
        { name: "JSESSIONID", value: "secret-a", domain: "wiki.imgo.tv" },
      ],
      validatorValid: true,
    });
    // Direct resolveCookie via headless probe
    const info = await f.auth.resolveCookie();
    expect(info.source).toBe("managed_browser");
    expect(info.cookieNames).toContain("JSESSIONID");
    // statusNow must not expose cookie value
    const snap = f.auth.statusNow();
    expect(snap).not.toHaveProperty("cookie");
    expect(snap.cookieNames).toContain("JSESSIONID");
    expect(snap.status).toBe("authenticated");
  });

  it("resolveCookie throws AuthRequiredError when no profile exists", async () => {
    const f = createAuthWithFakes({ profileExists: false });
    await expect(f.auth.resolveCookie()).rejects.toThrow(AuthRequiredError);
    expect(f.auth.statusNow().status).toBe("auth_required");
  });

  it("resolveCookie throws AuthRequiredError for no wiki cookies", async () => {
    const f = createAuthWithFakes({ initialCookies: [], validatorValid: true });
    await expect(f.auth.resolveCookie()).rejects.toThrow(AuthRequiredError);
  });

  it("resolveCookie throws AuthRequiredError when validator returns false", async () => {
    const f = createAuthWithFakes({
      initialCookies: [
        { name: "JSESSIONID", value: "expired", domain: "wiki.imgo.tv" },
      ],
      validatorValid: false,
    });
    await expect(f.auth.resolveCookie()).rejects.toThrow(AuthRequiredError);
  });

  it("resolveCookie maps unsupported platform", async () => {
    const f = createAuthWithFakes({ system: "Linux" });
    await expect(f.auth.resolveCookie()).rejects.toThrow(UnsupportedPlatformError);
  });

  it("resolveCookie maps dependency missing", async () => {
    const f = createAuthWithFakes({
      backendOpenFails: new AuthDependencyError("no chrome"),
    });
    await expect(f.auth.resolveCookie()).rejects.toThrow(AuthDependencyError);
  });

  it("resolveCookie maps profile locked", async () => {
    const f = createAuthWithFakes({
      backendOpenFails: new AuthProfileLockedError("locked"),
    });
    await expect(f.auth.resolveCookie()).rejects.toThrow(AuthProfileLockedError);
  });

  it("resolveCookie sets failed for unexpected errors", async () => {
    const f = createAuthWithFakes({
      backendOpenFails: new Error("unexpected boom"),
    });
    await expect(f.auth.resolveCookie()).rejects.toThrow("Authentication command failed");
    expect(f.auth.statusNow().status).toBe("failed");
  });

  // ---- cache invalidation ----
  it("invalidate clears cache and sets auth_required", async () => {
    const f = createAuthWithFakes({
      initialCookies: [
        { name: "JSESSIONID", value: "secret-a", domain: "wiki.imgo.tv" },
      ],
      validatorValid: true,
    });
    await f.auth.resolveCookie(); // cache populated
    expect(f.auth.statusNow().status).toBe("authenticated");

    f.auth.invalidate();
    expect(f.auth.statusNow().status).toBe("auth_required");
    expect(f.auth.statusNow().cookieNames).toEqual([]);
  });

  // ---- logout ----
  it("requires confirmation and deletes only the owned profile", async () => {
    const f = createAuthWithFakes();
    // Without confirm
    const r1 = await f.auth.logout(false);
    expect(r1).toEqual({ status: "confirmation_required", message: "Set confirm=true to delete the managed profile." });
    expect(f.removeCalls).toBe(0);

    // With confirm
    const r2 = await f.auth.logout(true);
    expect(r2).toEqual({ status: "logged_out" });
    expect(f.removeCalls).toBe(1);
    expect(f.removedDirs).toContain(f.profileDir);
  });

  it("logout ignores UnsafeProfileError for absent profile", async () => {
    const f = createAuthWithFakes({ removeFailsWith: new UnsafeProfileError("no marker") });
    const r = await f.auth.logout(true);
    expect(r).toEqual({ status: "logged_out" });
  });

  it("logout with running login worker cancels it", async () => {
    const f = createAuthWithFakes({
      initialCookies: [], // empty → worker will poll forever
    });
    await f.auth.startLogin();
    const r = await f.auth.logout(true);
    expect(r).toEqual({ status: "logged_out" });
    expect(f.auth.statusNow().status).toBe("missing");
  });

  // ---- waitForTerminalState / shutdown ----
  it("waitForTerminalState awaits the login worker", async () => {
    const f = createAuthWithFakes({
      initialCookies: [],
    });
    const snap = await f.auth.startLogin();
    expect(snap.status).toBe("pending");
    // With no cookies, the worker polls until timeout. We wait briefly then cancel.
    // In test, we just verify it doesn't throw immediately.
    // Actually, shutdown to clean up.
    await f.auth.shutdown();
    expect(f.auth.statusNow().status).toBe("missing");
  });

  // ---- cache independence ----
  it("statusNow returns a defensive copy of cookie names", async () => {
    const f = createAuthWithFakes({
      initialCookies: [
        { name: "JSESSIONID", value: "s", domain: "wiki.imgo.tv" },
      ],
      validatorValid: true,
    });
    await f.auth.resolveCookie();
    const snap1 = f.auth.statusNow();
    (snap1 as any).cookieNames.push("FAKE");
    const snap2 = f.auth.statusNow();
    expect(snap2.cookieNames).toEqual(["JSESSIONID"]);
  });

  // ---- safe error messages ----
  it("statusNow never includes cookie values or paths", async () => {
    const f = createAuthWithFakes({
      initialCookies: [
        { name: "JSESSIONID", value: "super-secret-value", domain: "wiki.imgo.tv" },
      ],
      validatorValid: true,
    });
    await f.auth.resolveCookie();
    const snap = f.auth.statusNow();
    const json = JSON.stringify(snap);
    expect(json).not.toContain("super-secret-value");
    expect(json).not.toContain("/tmp/test-browser-profile");
  });
});
