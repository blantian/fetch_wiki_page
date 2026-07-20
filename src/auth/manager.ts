/**
 * 托管浏览器认证：状态机、凭据缓存与登录工作协程。
 * 通过 AbortController + token 实现安全取消；异步互斥锁序列化浏览器操作。
 */

import type { BrowserBackend, BrowserSession } from "./browser.js";
import { filterWikiCookies, formatCookieHeader } from "./profile.js";
import {
  AuthDependencyError,
  AuthProfileLockedError,
  AuthRequiredError,
  UnsafeProfileError,
  UnsupportedPlatformError,
  type AuthSnapshot,
  type AuthState,
  type CookieInfo,
} from "./models.js";
import type { SessionValidator } from "./validator.js";

// ---- types ----

interface LoginRun {
  token: string;
  controller: AbortController;
  promise: Promise<void>;
}

export interface ManagedAuthDeps {
  backend?: BrowserBackend;
  validator?: SessionValidator;
  profileDir?: string;
  timeout?: number;
  pollInterval?: number;
  system?: string;
  now?: () => number;
  uuid?: () => string;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  profileExists?: (dir: string) => Promise<boolean>;
  ensureOwnedProfile?: (dir: string) => Promise<void>;
  removeOwnedProfile?: (dir: string) => Promise<void>;
}

const DEFAULT_TIMEOUT = 300_000;
const DEFAULT_POLL_INTERVAL = 1000;

// ---- safe messages ----

const MSG_UNSUPPORTED = "Managed login is supported on macOS only.";
const MSG_DEPENDENCY = "Automatic login dependencies are not available. Install with: npm install playwright-core";
const MSG_PROFILE_LOCKED = "The managed browser profile is locked by another process.";
const MSG_FAILURE = "Authentication command failed.";
const MSG_AUTH_REQUIRED = "Authentication is required. Run confluence-wiki-mcp auth login to sign in.";
const MSG_CONFIRM = "Set confirm=true to delete the managed profile.";
const MSG_TIMED_OUT = "Login timed out.";
const MSG_CANCELLED = "Browser window was closed before login.";

// ---- async mutex ----

class AsyncMutex {
  private _tail: Promise<void> = Promise.resolve();
  async run<T>(fn: () => Promise<T>): Promise<T> {
    const prev = this._tail;
    let release!: () => void;
    this._tail = new Promise<void>((r) => { release = r; });
    await prev;
    try {
      return await fn();
    } finally {
      release();
    }
  }
}

// ---- ManagedBrowserAuth ----

export class ManagedBrowserAuth {
  private readonly _backend: BrowserBackend;
  private readonly _validator: SessionValidator;
  private readonly _profileDir: string;
  private readonly _timeout: number;
  private readonly _pollInterval: number;
  private readonly _system: string;
  private readonly _now: () => number;
  private readonly _uuid: () => string;
  private readonly _sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  private readonly _profileExists: (dir: string) => Promise<boolean>;
  private readonly _ensureOwnedProfile: (dir: string) => Promise<void>;
  private readonly _removeOwnedProfile: (dir: string) => Promise<void>;
  private readonly _browserMutex = new AsyncMutex();

  private _state: AuthState = "missing";
  private _message: string | undefined;
  private _sessionId: string | undefined;
  private _cachedHeader: string | undefined;
  private _cachedNames: string[] = [];
  private _activeRun: LoginRun | null = null;

  constructor(deps: ManagedAuthDeps) {
    // system defaults to "Darwin" (macOS-only); tests inject via deps
    this._system = deps.system ?? "Darwin";

    this._backend = deps.backend!;
    this._validator = deps.validator!;
    this._profileDir = deps.profileDir ?? "";
    this._timeout = deps.timeout ?? DEFAULT_TIMEOUT;
    this._pollInterval = deps.pollInterval ?? DEFAULT_POLL_INTERVAL;
    this._now = deps.now ?? (() => Date.now());
    this._uuid = deps.uuid ?? (() => crypto.randomUUID());
    this._sleep = deps.sleep ?? ((ms: number, signal?: AbortSignal) =>
      new Promise<void>((resolve, reject) => {
        const id = setTimeout(resolve, ms);
        if (signal) {
          signal.addEventListener("abort", () => {
            clearTimeout(id);
            reject(new Error("aborted"));
          }, { once: true });
        }
      })
    );
    this._profileExists = deps.profileExists ??
      (async (dir: string) => {
        const { readFile } = await import("node:fs/promises");
        const { join } = await import("node:path");
        try { await readFile(join(dir, ".confluence-wiki-mcp-profile")); return true; }
        catch { return false; }
      });
    this._ensureOwnedProfile = deps.ensureOwnedProfile ??
      (async () => {
        const { ensureOwnedProfile } = await import("./profile.js");
        await ensureOwnedProfile(this._profileDir);
      });
    this._removeOwnedProfile = deps.removeOwnedProfile ??
      (async (dir: string) => {
        const { removeOwnedProfile } = await import("./profile.js");
        await removeOwnedProfile(dir);
      });
  }

  // ---- public API ----

  statusNow(): AuthSnapshot {
    return this._snapshot();
  }

  async status(sessionId?: string, probeProfile = false): Promise<AuthSnapshot> {
    if (sessionId !== undefined && sessionId !== this._sessionId) {
      // Mismatched sessionId — independent literal missing snapshot
      return {
        status: "missing",
        authenticated: false,
        source: "missing",
        cookieNames: [],
        sessionId,
      };
    }
    // Probe whenever there's no cache and no active pending login
    if (probeProfile && !this._cachedHeader && this._state !== "pending") {
      try { await this.resolveCookie(); } catch {}
    }
    return this._snapshot();
  }

  async startLogin(): Promise<AuthSnapshot> {
    if (!this._isDarwin()) return this._snapshot();
    if (this._activeRun) return this._snapshot();

    const token = this._uuid();
    const controller = new AbortController();
    this._sessionId = token;
    this._state = "pending";
    this._message = undefined;

    const promise = this._loginWorker(token, controller);
    this._activeRun = { token, controller, promise };
    promise.finally(() => {
      // Only clear if it's still the same run (no replacement)
      if (this._activeRun?.token === token) {
        this._activeRun = null;
      }
    }).catch(() => {});

    return this._snapshot();
  }

  async resolveCookie(): Promise<CookieInfo> {
    if (!this._isDarwin()) throw new UnsupportedPlatformError(MSG_UNSUPPORTED);

    // Fast path: cache hit outside mutex
    if (this._cachedHeader) {
      return { cookie: this._cachedHeader, source: "managed_browser", cookieNames: [...this._cachedNames] };
    }

    return this._browserMutex.run(async () => {
      // Double-check cache inside mutex
      if (this._cachedHeader) {
        return { cookie: this._cachedHeader, source: "managed_browser", cookieNames: [...this._cachedNames] };
      }

      if (!(await this._profileExists(this._profileDir))) {
        this._state = "auth_required";
        throw new AuthRequiredError(MSG_AUTH_REQUIRED);
      }

      let session: BrowserSession | undefined;
      try {
        await this._ensureOwnedProfile(this._profileDir);
        session = await this._backend.open(this._profileDir, { headless: true });

        const rawCookies = await session.cookies();
        const allowed = filterWikiCookies(rawCookies);
        if (allowed.length === 0) {
          this._state = "auth_required";
          throw new AuthRequiredError(MSG_AUTH_REQUIRED);
        }

        const header = formatCookieHeader(allowed);
        let valid = false;
        try { valid = await this._validator.validate(header); } catch {}

        if (!valid) {
          this._state = "auth_required";
          throw new AuthRequiredError(MSG_AUTH_REQUIRED);
        }

        // Close session before caching — close failure must be detected
        try { await session.close(); session = undefined; } catch {
          this._state = "failed";
          this._message = MSG_FAILURE;
          throw new Error(MSG_FAILURE);
        }

        this._cachedHeader = header;
        this._cachedNames = allowed.map((c) => c.name);
        this._state = "authenticated";
        this._message = undefined;
        return { cookie: header, source: "managed_browser", cookieNames: [...this._cachedNames] };
      } catch (e) {
        if (e instanceof AuthRequiredError || e instanceof UnsupportedPlatformError) throw e;
        if (e instanceof AuthDependencyError) { this._state = "dependency_missing"; this._message = MSG_DEPENDENCY; throw e; }
        if (e instanceof AuthProfileLockedError) { this._state = "profile_locked"; this._message = MSG_PROFILE_LOCKED; throw e; }
        if (e instanceof Error && e.message === MSG_FAILURE) throw e; // already mapped close failure
        this._state = "failed";
        this._message = MSG_FAILURE;
        throw new Error(MSG_FAILURE);
      } finally {
        if (session) {
          try { await session.close(); } catch {}
        }
      }
    });
  }

  invalidate(): void {
    this._cachedHeader = undefined;
    this._cachedNames = [];
    if (this._state === "authenticated") this._state = "auth_required";
  }

  async logout(confirm = false): Promise<{ status: string; message?: string }> {
    if (!confirm) return { status: "confirmation_required", message: MSG_CONFIRM };

    // Abort and await running worker before profile removal
    const run = this._activeRun;
    if (run) {
      run.controller.abort();
      try { await run.promise; } catch {}
    }

    this._cachedHeader = undefined;
    this._cachedNames = [];

    return this._browserMutex.run(async () => {
      try {
        await this._removeOwnedProfile(this._profileDir);
      } catch (e) {
        if (e instanceof UnsafeProfileError) { /* absent profile — fine */ }
        else {
          this._state = "failed";
          this._message = MSG_FAILURE;
          throw new Error(MSG_FAILURE);
        }
      }
      this._state = "missing";
      this._sessionId = undefined;
      this._message = undefined;
      return { status: "logged_out" };
    });
  }

  async waitForTerminalState(): Promise<void> {
    const run = this._activeRun;
    if (run) {
      try { await run.promise; } catch {}
    }
  }

  async shutdown(): Promise<void> {
    const run = this._activeRun;
    if (run) {
      run.controller.abort();
      try { await run.promise; } catch {}
    }
    this._state = "missing";
  }

  // ---- internals ----

  private _isDarwin(): boolean {
    if (this._system === "Darwin") return true;
    this._state = "unsupported_platform";
    this._message = MSG_UNSUPPORTED;
    return false;
  }

  private _snapshot(): AuthSnapshot {
    return {
      status: this._state,
      authenticated: this._state === "authenticated",
      source: this._state === "authenticated" ? "managed_browser" : this._state,
      cookieNames: [...this._cachedNames],
      sessionId: this._sessionId,
      message: this._message,
    };
  }

  private async _loginWorker(token: string, controller: AbortController): Promise<void> {
    let session: BrowserSession | undefined;
    const deadline = this._now() + this._timeout;

    try {
      await this._ensureOwnedProfile(this._profileDir);

      // Check abort before opening browser
      if (controller.signal.aborted || this._activeRun?.token !== token) return;

      session = await this._browserMutex.run(async () => {
        // Re-check abort inside mutex
        if (controller.signal.aborted || this._activeRun?.token !== token) return undefined as any;
        return this._backend.open(this._profileDir, { headless: false });
      });
      if (!session) return; // aborted while waiting for mutex

      while (true) {
        if (controller.signal.aborted || this._activeRun?.token !== token) return;

        const remaining = deadline - this._now();
        if (remaining <= 0) {
          // Only current run may set state
          if (this._activeRun?.token !== token) return;
          this._state = "timed_out";
          this._message = MSG_TIMED_OUT;
          return;
        }

        // Check closed before cookies
        if (session.isClosed()) {
          if (this._activeRun?.token !== token) return;
          this._state = "cancelled";
          this._message = MSG_CANCELLED;
          return;
        }

        let cookies: Array<{ name: string; value: string; domain: string }>;
        try {
          cookies = await session.cookies();
        } catch {
          // Re-check closed after cookie read failure
          if (controller.signal.aborted || this._activeRun?.token !== token) return;
          if (session.isClosed()) {
            this._state = "cancelled";
            this._message = MSG_CANCELLED;
            return;
          }
          try { await this._sleep(this._pollInterval, controller.signal); } catch { return; }
          continue;
        }

        const allowed = filterWikiCookies(cookies);
        if (allowed.length > 0) {
          const header = formatCookieHeader(allowed);
          try {
            if (await this._validator.validate(header)) {
              if (this._activeRun?.token !== token) return;
              this._cachedHeader = header;
              this._cachedNames = allowed.map((c) => c.name);
              this._state = "authenticated";
              this._message = undefined;
              return;
            }
          } catch { /* validator error — continue polling */ }
        }

        // Sleep with abort support
        try {
          await this._sleep(this._pollInterval, controller.signal);
        } catch { return; }
      }
    } catch (e) {
      if (this._activeRun?.token !== token) return;
      if (e instanceof AuthDependencyError) {
        this._state = "dependency_missing";
        this._message = MSG_DEPENDENCY;
      } else if (e instanceof AuthProfileLockedError) {
        this._state = "profile_locked";
        this._message = MSG_PROFILE_LOCKED;
      } else {
        this._state = "failed";
        this._message = MSG_FAILURE;
      }
    } finally {
      if (session) {
        try { await session.close(); } catch {
          if (this._activeRun?.token === token) {
            this._state = "failed";
            this._message = MSG_FAILURE;
          }
        }
      }
    }
  }
}

// ---- singleton ----

let _managedAuth: ManagedBrowserAuth | undefined;

export function getManagedAuth(deps?: ManagedAuthDeps): ManagedBrowserAuth {
  if (!_managedAuth) {
    _managedAuth = new ManagedBrowserAuth(deps ?? {});
  }
  return _managedAuth;
}
