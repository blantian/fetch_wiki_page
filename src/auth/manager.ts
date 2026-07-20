/**
 * 托管浏览器认证：状态机、凭据缓存与登录工作协程。
 * 仅支持 macOS——通过 PlatformBackend / SessionValidator 与 Profile 操作注入依赖。
 */

import type { BrowserBackend, BrowserSession } from "./browser.js";
import { filterWikiCookies, formatCookieHeader, PROFILE_MARKER } from "./profile.js";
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

export interface ManagedAuthDeps {
  backend: BrowserBackend;
  validator: SessionValidator;
  profileDir: string;
  timeout?: number;
  pollInterval?: number;
  system?: string;
  uuid?: () => string;
  sleep?: (ms: number) => Promise<void>;
  profileExists?: (dir: string) => Promise<boolean>;
  ensureOwnedProfile?: (dir: string) => Promise<void>;
  removeOwnedProfile?: (dir: string) => Promise<void>;
}

const DEFAULT_TIMEOUT = 300_000; // 5 minutes
const DEFAULT_POLL_INTERVAL = 1000;

// ---- safe messages ----

function safeUnsupportedMessage(): string {
  return "Managed login is supported on macOS only.";
}

function safeDependencyMessage(): string {
  return "Automatic login dependencies are not available. Install with: npm install playwright-core";
}

function safeProfileLockedMessage(): string {
  return "The managed browser profile is locked by another process.";
}

function safeFailureMessage(): string {
  return "Authentication command failed.";
}

// ---- ManagedBrowserAuth ----

export class ManagedBrowserAuth {
  // Injected dependencies
  private readonly backend: BrowserBackend;
  private readonly validator: SessionValidator;
  private readonly profileDir: string;
  private readonly timeout: number;
  private readonly pollInterval: number;
  private readonly _system: string;
  private readonly _uuid: () => string;
  private readonly _sleep: (ms: number) => Promise<void>;
  private readonly _profileExists: (dir: string) => Promise<boolean>;
  private readonly _ensureOwnedProfile: (dir: string) => Promise<void>;
  private readonly _removeOwnedProfile: (dir: string) => Promise<void>;

  // Mutable state
  private _state: AuthState = "missing";
  private _message: string | undefined;
  private _sessionId: string | undefined;
  private _cachedHeader: string | undefined;
  private _cachedNames: string[] = [];
  private _loginTask: Promise<void> | null = null;

  constructor(deps: ManagedAuthDeps) {
    this.backend = deps.backend;
    this.validator = deps.validator;
    this.profileDir = deps.profileDir;
    this.timeout = deps.timeout ?? DEFAULT_TIMEOUT;
    this.pollInterval = deps.pollInterval ?? DEFAULT_POLL_INTERVAL;
    this._system = deps.system ?? "Darwin";
    this._uuid = deps.uuid ?? (() => crypto.randomUUID());
    this._sleep = deps.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
    this._profileExists =
      deps.profileExists ??
      (async (dir: string) => {
        const { readFile } = await import("node:fs/promises");
        const { join } = await import("node:path");
        try {
          await readFile(join(dir, PROFILE_MARKER));
          return true;
        } catch {
          return false;
        }
      });
    this._ensureOwnedProfile =
      deps.ensureOwnedProfile ??
      (async () => {
        const { ensureOwnedProfile } = await import("./profile.js");
        await ensureOwnedProfile(this.profileDir);
      });
    this._removeOwnedProfile =
      deps.removeOwnedProfile ??
      (async (dir: string) => {
        const { removeOwnedProfile } = await import("./profile.js");
        await removeOwnedProfile(dir);
      });
  }

  // ---- public API ----

  statusNow(): AuthSnapshot {
    return this._snapshot();
  }

  async status(
    sessionId?: string,
    probeProfile: boolean = false
  ): Promise<AuthSnapshot> {
    if (sessionId !== undefined && sessionId !== this._sessionId) {
      // Mismatched session ID — return missing with the requested ID
      const snap = this._snapshot();
      return { ...snap, status: "missing", authenticated: false, sessionId };
    }
    if (probeProfile && this._state === "missing" && !this._cachedHeader) {
      try {
        await this.resolveCookie();
      } catch {
        // Probe errors are caught — return current snapshot
      }
    }
    return this._snapshot();
  }

  async startLogin(): Promise<AuthSnapshot> {
    if (this._isUnsupportedPlatform()) {
      return this._snapshot();
    }

    // Idempotent — if login worker already running, return current snapshot
    if (this._loginTask !== null) {
      return this._snapshot();
    }

    this._sessionId = this._uuid();
    this._state = "pending";
    this._message = undefined;

    const task = this._loginWorker();
    this._loginTask = task;
    task.finally(() => {
      this._loginTask = null;
    }).catch(() => {
      // Prevent unhandled rejection — errors handled inside worker
    });

    return this._snapshot();
  }

  async resolveCookie(): Promise<CookieInfo> {
    if (this._isUnsupportedPlatform()) {
      throw new UnsupportedPlatformError(safeUnsupportedMessage());
    }

    // Memory cache hit
    if (this._cachedHeader) {
      return {
        cookie: this._cachedHeader,
        source: "managed_browser",
        cookieNames: [...this._cachedNames],
      };
    }

    // Check profile exists
    if (!(await this._profileExists(this.profileDir))) {
      this._state = "auth_required";
      throw new AuthRequiredError(
        "Authentication is required. Run lanhu_auth_login to sign in."
      );
    }

    let session: BrowserSession | undefined;
    try {
      await this._ensureOwnedProfile(this.profileDir);
      session = await this.backend.open(this.profileDir, { headless: true });
      const rawCookies = await session.cookies();
      const allowed = filterWikiCookies(rawCookies);

      if (allowed.length === 0) {
        this._state = "auth_required";
        throw new AuthRequiredError(
          "Authentication is required. Run lanhu_auth_login to sign in."
        );
      }

      const header = formatCookieHeader(allowed);
      let valid = false;
      try {
        valid = await this.validator.validate(header);
      } catch {
        // validator error — treat as invalid
      }

      if (!valid) {
        this._state = "auth_required";
        throw new AuthRequiredError(
          "Authentication is required. Run lanhu_auth_login to sign in."
        );
      }

      this._cachedHeader = header;
      this._cachedNames = allowed.map((c) => c.name);
      this._state = "authenticated";
      this._message = undefined;

      return {
        cookie: header,
        source: "managed_browser",
        cookieNames: [...this._cachedNames],
      };
    } catch (e) {
      if (
        e instanceof AuthRequiredError ||
        e instanceof UnsupportedPlatformError
      ) {
        throw e;
      }
      if (e instanceof AuthDependencyError) {
        this._state = "dependency_missing";
        this._message = safeDependencyMessage();
        throw e;
      }
      if (e instanceof AuthProfileLockedError) {
        this._state = "profile_locked";
        this._message = safeProfileLockedMessage();
        throw e;
      }
      // Unexpected failure
      this._state = "failed";
      this._message = safeFailureMessage();
      throw new Error(safeFailureMessage());
    } finally {
      if (session) {
        try {
          await session.close();
        } catch {
          // best-effort cleanup
        }
      }
    }
  }

  invalidate(): void {
    this._cachedHeader = undefined;
    this._cachedNames = [];
    if (this._state === "authenticated") {
      this._state = "auth_required";
    }
  }

  async logout(
    confirm: boolean = false
  ): Promise<{ status: string; message?: string }> {
    if (!confirm) {
      return {
        status: "confirmation_required",
        message: "Set confirm=true to delete the managed profile.",
      };
    }

    // Cancel running login worker
    if (this._loginTask !== null) {
      this._loginTask = null;
    }

    this._cachedHeader = undefined;
    this._cachedNames = [];

    try {
      await this._removeOwnedProfile(this.profileDir);
    } catch (e) {
      // Only UnsafeProfileError (absent/unowned profile) is safe to ignore
      if (e instanceof UnsafeProfileError) {
        // profile already gone or not owned — fine
      } else {
        throw e;
      }
    }

    this._state = "missing";
    this._sessionId = undefined;
    this._message = undefined;

    return { status: "logged_out" };
  }

  async waitForTerminalState(): Promise<void> {
    if (this._loginTask !== null) {
      try {
        await this._loginTask;
      } catch {
        // task may have rejected — terminal state still reached
      }
    }
  }

  async shutdown(): Promise<void> {
    // Cancel login worker
    this._loginTask = null;
    this._state = "missing";
  }

  // ---- internals ----

  private _isUnsupportedPlatform(): boolean {
    if (this._system === "Darwin") return false;
    this._state = "unsupported_platform";
    this._message = safeUnsupportedMessage();
    return true;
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

  private async _loginWorker(): Promise<void> {
    let session: BrowserSession | undefined;
    try {
      await this._ensureOwnedProfile(this.profileDir);
      session = await this.backend.open(this.profileDir, { headless: false });

      const deadline = Date.now() + this.timeout;

      while (true) {
        // Check if cancelled by shutdown/logout — return without modifying state
        if (this._loginTask === null) {
          return;
        }

        const remaining = deadline - Date.now();
        if (remaining <= 0) {
          this._state = "timed_out";
          this._message = "Login timed out.";
          return;
        }

        let cookies;
        try {
          cookies = await session.cookies();
        } catch {
          await this._sleep(this.pollInterval);
          continue;
        }

        if (session.isClosed()) {
          this._state = "cancelled";
          this._message = "Browser window was closed before login.";
          return;
        }

        const allowed = filterWikiCookies(cookies);
        if (allowed.length > 0) {
          const header = formatCookieHeader(allowed);
          try {
            if (await this.validator.validate(header)) {
              this._cachedHeader = header;
              this._cachedNames = allowed.map((c) => c.name);
              this._state = "authenticated";
              this._message = undefined;
              return;
            }
          } catch {
            // validator error — continue polling
          }
        }

        await this._sleep(this.pollInterval);
      }
    } catch (e) {
      if (e instanceof AuthDependencyError) {
        this._state = "dependency_missing";
        this._message = safeDependencyMessage();
      } else if (e instanceof AuthProfileLockedError) {
        this._state = "profile_locked";
        this._message = safeProfileLockedMessage();
      } else {
        this._state = "failed";
        this._message = safeFailureMessage();
      }
    } finally {
      if (session) {
        try {
          await session.close();
        } catch {
          // best-effort cleanup
        }
      }
    }
  }
}

// ---- singleton ----

let _managedAuth: ManagedBrowserAuth | undefined;

export function getManagedAuth(deps?: ManagedAuthDeps): ManagedBrowserAuth {
  if (!_managedAuth) {
    if (!deps) {
      throw new Error("ManagedBrowserAuth not initialized — provide deps on first call");
    }
    _managedAuth = new ManagedBrowserAuth(deps);
  }
  return _managedAuth;
}
