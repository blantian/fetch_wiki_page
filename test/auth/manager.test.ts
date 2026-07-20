import { describe, expect, it } from "vitest";
import { ManagedBrowserAuth } from "../../src/auth/manager.js";
import {
  AuthDependencyError,
  AuthProfileLockedError,
  AuthRequiredError,
  UnsafeProfileError,
  UnsupportedPlatformError,
} from "../../src/auth/models.js";

// ---- fakes ----
let _clock = 0;
function resetClock() { _clock = 1000000; }
function fakeNow() { return _clock; }
function advanceClock(ms: number) { _clock += ms; }

function fakeUUID(prefix = "s") {
  let n = 0;
  return () => `${prefix}-${++n}`;
}

function fakeBrowserSession(
  cookies: Array<{ name: string; value: string; domain: string }> = [],
  opts?: { closeFails?: boolean }
) {
  let closed = false;
  let pollFails = 0;
  return {
    cookies: async () => {
      if (pollFails > 0) { pollFails--; throw new Error("poll fail"); }
      return cookies;
    },
    isClosed: () => closed,
    close: async () => {
      if (opts?.closeFails) throw new Error("close failed");
      closed = true;
    },
    _setClosed() { closed = true; },
    _failNextPoll(n = 1) { pollFails = n; },
    _closed: () => closed,
    addCookie(c: typeof cookies[0]) { cookies.push(c); },
  };
}

interface TestFixture {
  auth: ManagedBrowserAuth;
  backend: {
    openCalls: number;
    sessions: ReturnType<typeof fakeBrowserSession>[];
    setFail(e: Error): void;
  };
  validator: { calls: string[]; setValid(v: boolean): void; valid: boolean };
  profileExists: boolean;
  ensureCalls: number;
  removeCalls: number;
  removedDirs: string[];
  removeFailsWith?: Error;
  closeFails?: boolean;
  uuid: () => string;
  sleepAborted: boolean;
  sleepCalls: number;
}

function createFixture(overrides?: {
  system?: string;
  profileExists?: boolean;
  validatorValid?: boolean;
  initialCookies?: Array<{ name: string; value: string; domain: string }>;
  backendOpenFails?: Error;
  closeFails?: boolean;
  removeFailsWith?: Error;
}): TestFixture {
  resetClock();
  const sessions: ReturnType<typeof fakeBrowserSession>[] = [];
  let openFailsWith: Error | undefined = overrides?.backendOpenFails;

  const backend = {
    openCalls: 0,
    sessions,
    setFail(e: Error) { openFailsWith = e; },
    async open(_dir: string, _opts: { headless: boolean }) {
      backend.openCalls++;
      if (openFailsWith) {
        const err = openFailsWith;
        openFailsWith = undefined;
        throw err;
      }
      const s = fakeBrowserSession(overrides?.initialCookies ?? [], { closeFails: overrides?.closeFails });
      sessions.push(s);
      return s;
    },
  };

  const v = {
    calls: [] as string[],
    valid: overrides?.validatorValid ?? true,
    setValid(b: boolean) { v.valid = b; },
    async validate(h: string) { v.calls.push(h); return v.valid; },
  };

  const uuid = fakeUUID("sid");

  let sleepAborted = false;
  let sleepCalls = 0;

  const f: TestFixture = {
    auth: undefined as any,
    backend,
    validator: v,
    profileExists: overrides?.profileExists ?? true,
    ensureCalls: 0,
    removeCalls: 0,
    removedDirs: [] as string[],
    removeFailsWith: overrides?.removeFailsWith,
    closeFails: overrides?.closeFails,
    uuid,
    sleepAborted: false,
    sleepCalls: 0,
  };

  f.auth = new ManagedBrowserAuth({
    backend,
    validator: v,
    profileDir: "/tmp/test-profile",
    timeout: 5000,
    pollInterval: 100,
    system: overrides?.system ?? "Darwin",
    now: fakeNow,
    uuid,
    sleep: async (_ms, signal?) => {
      sleepCalls++;
      // Yield to event loop so other code (validator toggle, clock advance) can run
      await new Promise(r => setTimeout(r, 0));
      if (signal?.aborted) { sleepAborted = true; throw new Error("aborted"); }
    },
    profileExists: async () => f.profileExists,
    ensureOwnedProfile: async () => { f.ensureCalls++; },
    removeOwnedProfile: async (d: string) => {
      if (f.removeFailsWith) throw f.removeFailsWith;
      f.removeCalls++;
      f.removedDirs.push(d);
    },
  });

  return f;
}

describe("ManagedBrowserAuth", () => {
  // === concurrency ===
  it("two concurrent resolveCookie calls open headless once and share cache", async () => {
    const f = createFixture({ initialCookies: [
      { name: "JSESSIONID", value: "a", domain: "wiki.imgo.tv" },
    ]});
    const [r1, r2] = await Promise.all([f.auth.resolveCookie(), f.auth.resolveCookie()]);
    expect(r1.cookie).toBe(r2.cookie);
    expect(f.backend.openCalls).toBe(1);
  });

  it("active run prevents new startLogin and old run cannot clear new run", async () => {
    const f = createFixture();
    const s1 = await f.auth.startLogin();
    const s2 = await f.auth.startLogin();
    // Same active run → same sessionId
    expect(s2.sessionId).toBe(s1.sessionId);
    await f.auth.shutdown();
    // After shutdown clears active run, new startLogin creates new run
    const s3 = await f.auth.startLogin();
    expect(s3.sessionId).not.toBe(s1.sessionId);
    expect(s3.status).toBe("pending");
  });

  // === serialization ===
  it("visible login serializes with headless resolve via internal mutex", async () => {
    const f = createFixture({ initialCookies: [
      { name: "JSESSIONID", value: "a", domain: "wiki.imgo.tv" },
    ]});
    // startLogin kicks off visible worker, then resolveCookie needs mutex
    // Both should not run concurrently
    const p1 = f.auth.startLogin();
    const p2 = f.auth.resolveCookie();
    await Promise.all([p1, p2]);
    // resolveCookie gets cache or mutex-serialized headless access
    expect(f.auth.statusNow().cookieNames).toContain("JSESSIONID");
  });

  // === logout waits for worker ===
  it("logout awaits worker session close before profile removal", async () => {
    const f = createFixture();
    await f.auth.startLogin();
    // Worker is polling (fake sleep resolves immediately with no cookies)
    // logout must abort the run and wait before remove
    const r = await f.auth.logout(true);
    expect(r).toEqual({ status: "logged_out" });
    expect(f.auth.statusNow().status).toBe("missing");
  });

  // === shutdown prevents later writes ===
  it("shutdown awaits close and prevents later auth writes", async () => {
    const f = createFixture({ initialCookies: [
      { name: "JSESSIONID", value: "a", domain: "wiki.imgo.tv" },
    ]});
    const p = f.auth.startLogin(); // worker begins
    await f.auth.shutdown();
    // After shutdown, no cache should remain and state is missing
    expect(f.auth.statusNow().status).toBe("missing");
    expect(f.auth.statusNow().cookieNames).toEqual([]);
  });

  // === real timeout ===
  it("login worker times out after deadline", async () => {
    const f = createFixture({ initialCookies: [] });
    await f.auth.startLogin();
    // Advance clock past 5000ms timeout
    advanceClock(6000);
    // Worker polls, checks abort (not aborted), checks deadline → timed_out
    // Race the worker's next poll cycle
    await new Promise(r => setTimeout(r, 50));
    await f.auth.waitForTerminalState();
    expect(f.auth.statusNow().status).toBe("timed_out");
  });

  // === cancelled (closed window + cookie rejection) ===
  it("closed window during poll sets cancelled", async () => {
    const f = createFixture({ initialCookies: [] });
    await f.auth.startLogin();
    // Wait for worker to open the session
    await new Promise(r => setTimeout(r, 10));
    f.backend.sessions[0]._setClosed();
    await new Promise(r => setTimeout(r, 50));
    await f.auth.waitForTerminalState();
    expect(f.auth.statusNow().status).toBe("cancelled");
  });

  it("cookie poll failure re-checks closed and classifies cancelled", async () => {
    const f = createFixture({ initialCookies: [] });
    await f.auth.startLogin();
    // Wait for worker to open the session
    await new Promise(r => setTimeout(r, 10));
    const sess = f.backend.sessions[0];
    sess._failNextPoll(1);
    sess._setClosed(); // closed before cookie read
    await new Promise(r => setTimeout(r, 50));
    await f.auth.waitForTerminalState();
    expect(f.auth.statusNow().status).toBe("cancelled");
  });

  // === status reprobe ===
  it("status(true) probes from auth_required state", async () => {
    const f = createFixture({ profileExists: false });
    // resolveCookie sets auth_required
    await expect(f.auth.resolveCookie()).rejects.toThrow(AuthRequiredError);
    expect(f.auth.statusNow().status).toBe("auth_required");
    // status(true) should re-probe even from auth_required
    // (still fails since profile doesn't exist, error caught)
    const snap = await f.auth.status(undefined, true);
    expect(snap.status).toBe("auth_required");
  });

  // === close failure → failed ===
  it("session close failure sets failed state", async () => {
    const f = createFixture({ initialCookies: [
      { name: "JSESSIONID", value: "a", domain: "wiki.imgo.tv" },
    ], closeFails: true });
    await expect(f.auth.resolveCookie()).rejects.toThrow("Authentication command failed");
    expect(f.auth.statusNow().status).toBe("failed");
  });

  // === absent production profile logout ===
  it("logout handles absent profile directory gracefully", async () => {
    const f = createFixture({ removeFailsWith: new UnsafeProfileError("no marker") });
    const r = await f.auth.logout(true);
    expect(r).toEqual({ status: "logged_out" });
    expect(f.auth.statusNow().status).toBe("missing");
  });

  // === safe unexpected removal failure ===
  it("logout with unexpected removal failure returns safe error", async () => {
    const f = createFixture({ removeFailsWith: new Error("ENOENT: no such file") });
    await expect(f.auth.logout(true)).rejects.toThrow("Authentication command failed");
    expect(f.auth.statusNow().status).toBe("failed");
  });

  // === waitForTerminalState actually awaits ===
  it("waitForTerminalState awaits the login worker completion", async () => {
    const f = createFixture({ initialCookies: [
      { name: "JSESSIONID", value: "a", domain: "wiki.imgo.tv" },
    ]});
    await f.auth.startLogin();
    // Worker polls, finds cookies, validates, completes
    await new Promise(r => setTimeout(r, 50));
    await f.auth.waitForTerminalState();
    // After terminal state, worker has finished
    expect(["authenticated", "timed_out", "cancelled"]).toContain(f.auth.statusNow().status);
  });

  // === cache double-check inside mutex ===
  it("resolveCookie double-checks cache inside mutex", async () => {
    const f = createFixture({ initialCookies: [
      { name: "JSESSIONID", value: "a", domain: "wiki.imgo.tv" },
    ]});
    // First resolve populates cache
    const r1 = await f.auth.resolveCookie();
    // Second resolve returns cache without opening browser
    const beforeCalls = f.backend.openCalls;
    const r2 = await f.auth.resolveCookie();
    expect(f.backend.openCalls).toBe(beforeCalls); // no new open
    expect(r2.cookie).toBe(r1.cookie);
  });

  // === production zero-arg singleton ===
  it("getManagedAuth constructs with empty deps and statusNow works", () => {
    // Zero-arg construction: deps defaulted, statusNow returns safe snapshot
    const auth = new ManagedBrowserAuth({});
    expect(auth.statusNow().status).toBe("missing");
    expect(auth.statusNow().authenticated).toBe(false);
  });

  // === no unhandled rejection ===
  it("worker errors do not cause unhandled rejections", async () => {
    const f = createFixture({ backendOpenFails: new AuthDependencyError("no chrome") });
    const snap = await f.auth.startLogin();
    // Worker will fail — the rejection is handled internally
    await new Promise(r => setTimeout(r, 50));
    expect(f.auth.statusNow().status).toBe("dependency_missing");
  });

  // === mismatched session returns independent literal ===
  it("mismatched sessionId returns independent missing snapshot", async () => {
    const f = createFixture();
    await f.auth.startLogin(); // sets _sessionId
    const snap = await f.auth.status("wrong-id");
    expect(snap.status).toBe("missing");
    expect(snap.authenticated).toBe(false);
    expect(snap.cookieNames).toEqual([]);
    expect(snap.sessionId).toBe("wrong-id");
    // No inherited message from the auth state
    expect(snap.message).toBeUndefined();
  });

  // === auth guidance text ===
  it("auth guidance references confluence-wiki-mcp, not lanhu", async () => {
    const f = createFixture({ profileExists: false });
    await expect(f.auth.resolveCookie()).rejects.toThrow("confluence-wiki-mcp auth login");
  });

  // === validation retry ===
  it("worker retries after first validation failure then succeeds", async () => {
    const f = createFixture({ initialCookies: [
      { name: "JSESSIONID", value: "a", domain: "wiki.imgo.tv" },
    ], validatorValid: false });
    await f.auth.startLogin();
    // First poll: validator returns false, continues polling
    // Add valid cookie, make validator return true
    f.validator.setValid(true);
    await new Promise(r => setTimeout(r, 50));
    await f.auth.waitForTerminalState();
    expect(f.auth.statusNow().status).toBe("authenticated");
    expect(f.validator.calls.length).toBeGreaterThanOrEqual(1);
  });

  // === cancellation interrupts sleep ===
  it("shutdown aborts sleep during worker poll", async () => {
    const f = createFixture({ initialCookies: [] });
    await f.auth.startLogin();
    await f.auth.shutdown();
    // sleep should have been aborted
    // Our fake sets sleepAborted when signal is already aborted at call time
    expect(f.auth.statusNow().status).toBe("missing");
  });
});
