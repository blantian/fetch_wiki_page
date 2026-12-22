/** Managed browser authentication state, credential cache, and lifecycle. */

import { WIKI_BASE_URL } from "../wikiUrl.js";
import { randomUUID } from "node:crypto";
import { type as osType } from "node:os";
import {
  PlaywrightBrowserBackend,
  type BrowserBackend,
  type BrowserSession,
} from "./browser.js";
import {
  defaultProfileDir,
  ensureOwnedProfile,
  filterWikiCookies,
  formatCookieHeader,
  profileExists,
  removeOwnedProfile,
} from "./profile.js";
import {
  AuthCleanupError,
  AuthDependencyError,
  AuthProfileLockedError,
  AuthRequiredError,
  ProfileNotFoundError,
  UnsupportedPlatformError,
  type AuthSnapshot,
  type AuthState,
  type CookieInfo,
} from "./models.js";
import { HttpSessionValidator, type SessionValidator } from "./validator.js";

interface LoginRun {
  token: string;
  controller: AbortController;
  promise: Promise<void>;
}

type Settled<T> =
  | { status: "fulfilled"; value: T }
  | { status: "rejected"; reason: unknown };

interface InterruptHooks<T> {
  onInterrupt?: () => Promise<void>;
  onDrained?: (result: Settled<T>) => Promise<void>;
}

export interface ManagedAuthDeps {
  baseUrl?: string;
  backend?: BrowserBackend;
  validator?: SessionValidator;
  profileDir?: string;
  defaultProfileDir?: () => string;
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

const MSG_UNSUPPORTED = "Managed login is supported on macOS only.";
const MSG_DEPENDENCY = "Automatic login dependencies are not available. Install with: npm install playwright-core";
const MSG_PROFILE_LOCKED = "The managed browser profile is locked by another process.";
const MSG_FAILURE = "Authentication command failed.";
const MSG_AUTH_REQUIRED = "Authentication is required. Run confluence-wiki-mcp auth login to sign in.";
const MSG_CONFIRM = "Set confirm=true to delete the managed profile.";
const MSG_TIMED_OUT = "Login timed out.";
const MSG_CANCELLED = "Browser window was closed before login.";

class OperationAbortedError extends Error {}
class OperationStaleError extends Error {}
class OperationTimedOutError extends Error {}
class CleanupFailedError extends Error {}

class AsyncMutex {
  private tail: Promise<void> = Promise.resolve();

  async run<T>(operation: () => Promise<T>): Promise<T> {
    const previous = this.tail;
    let release: () => void = () => {};
    this.tail = new Promise<void>((resolve) => { release = resolve; });
    await previous;
    try {
      return await operation();
    } finally {
      release();
    }
  }
}

/** A timer that owns exactly one abort listener and removes it on every exit. */
export function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(new OperationAbortedError());

  return new Promise<void>((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const cleanup = (): void => {
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      signal?.removeEventListener("abort", onAbort);
    };
    const onAbort = (): void => {
      cleanup();
      reject(new OperationAbortedError());
    };

    signal?.addEventListener("abort", onAbort, { once: true });
    timer = setTimeout(() => {
      cleanup();
      resolve();
    }, ms);
  });
}

export class ManagedBrowserAuth {
  private hostname: string;
  private readonly _backend: BrowserBackend;
  private readonly _validator: SessionValidator;
  private _profileDir: string | undefined;
  private readonly _defaultProfileDir: () => string;
  private readonly _timeout: number;
  private readonly _pollInterval: number;
  private readonly _system: string;
  private readonly _now: () => number;
  private readonly _uuid: () => string;
  private readonly _sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  private readonly _profileExists: (dir: string) => Promise<boolean>;
  private readonly _ensureOwnedProfile: (dir: string) => Promise<void>;
  private readonly _removeOwnedProfile: (dir: string) => Promise<void>;
  private readonly _lifecycleMutex = new AsyncMutex();
  private readonly _browserMutex = new AsyncMutex();
  private readonly _resolveControllers = new Set<AbortController>();
  private _cleanupFailed = false;

  private _state: AuthState = "missing";
  private _message: string | undefined;
  private _sessionId: string | undefined;
  private _cachedHeader: string | undefined;
  private _cachedNames: string[] = [];
  private _cacheEpoch = -1;
  private _credentialEpoch = 0;
  private _activeRun: LoginRun | null = null;

  constructor(deps: ManagedAuthDeps = {}) {
    this._system = deps.system ?? osType();
    const base = deps.baseUrl ?? WIKI_BASE_URL;
    this.hostname = new URL(base).hostname;
    this._backend = deps.backend ?? new PlaywrightBrowserBackend(undefined, base);
    this._validator = deps.validator ?? new HttpSessionValidator(undefined, 10000, 5, base);
    this._profileDir = deps.profileDir;
    this._defaultProfileDir = deps.defaultProfileDir ?? defaultProfileDir;
    this._timeout = deps.timeout ?? DEFAULT_TIMEOUT;
    this._pollInterval = deps.pollInterval ?? DEFAULT_POLL_INTERVAL;
    this._now = deps.now ?? Date.now;
    this._uuid = deps.uuid ?? randomUUID;
    this._sleep = deps.sleep ?? abortableSleep;
    this._profileExists = deps.profileExists ?? profileExists;
    this._ensureOwnedProfile = deps.ensureOwnedProfile ?? ensureOwnedProfile;
    this._removeOwnedProfile = deps.removeOwnedProfile ?? removeOwnedProfile;
  }

  statusNow(): AuthSnapshot {
    return this._snapshot();
  }

  async status(sessionId?: string, probeProfile = false): Promise<AuthSnapshot> {
    if (sessionId !== undefined && sessionId !== this._sessionId) {
      return {
        status: "missing",
        authenticated: false,
        source: "missing",
        cookieNames: [],
        sessionId,
      };
    }

    if (probeProfile && !this._hasCurrentCache() && this._activeRun === null) {
      try {
        await this.resolveCookie();
      } catch {
        // A status probe reports the resulting safe state instead of throwing.
      }
    }
    return this._snapshot();
  }

  async startLogin(): Promise<AuthSnapshot> {
    return this._lifecycleMutex.run(async () => {
      if (!this._isDarwin()) return this._snapshot();
      if (this._activeRun) return this._snapshot();

      const profileDir = this._getProfileDir();
      const token = this._uuid();
      const epoch = this._credentialEpoch;
      const deadline = this._now() + this._timeout;
      const controller = new AbortController();
      this._sessionId = token;
      this._state = "pending";
      this._message = undefined;

      const promise = Promise.resolve().then(() =>
        this._loginWorker(profileDir, token, epoch, deadline, controller)
      );
      const run: LoginRun = { token, controller, promise };
      this._activeRun = run;

      const finalize = (): void => {
        if (this._activeRun?.token === token) this._activeRun = null;
      };
      void promise.then(finalize, finalize);
      void promise.catch(() => {
        // Keep the exact rejecting Promise while preventing process warnings.
      });
      return this._snapshot();
    });
  }

  async resolveCookie(): Promise<CookieInfo> {
    if (!this._isDarwin()) throw new UnsupportedPlatformError(MSG_UNSUPPORTED);
    const profileDir = this._getProfileDir();
    const epoch = this._credentialEpoch;
    const deadline = this._now() + this._timeout;
    const controller = new AbortController();
    this._resolveControllers.add(controller);

    try {
      this._assertCurrent(epoch, deadline, controller.signal);
      const cached = this._cachedCookie(epoch);
      if (cached) return cached;

      return await this._browserMutex.run(async () => {
        this._assertCurrent(epoch, deadline, controller.signal);
        if (this._cleanupFailed) throw new CleanupFailedError();
        const insideCache = this._cachedCookie(epoch);
        if (insideCache) return insideCache;

        const exists = await this._profileExists(profileDir);
        this._assertCurrent(epoch, deadline, controller.signal);
        if (!exists) {
          this._setStateIfCurrent(epoch, "auth_required");
          throw new AuthRequiredError(MSG_AUTH_REQUIRED);
        }

        await this._ensureOwnedProfile(profileDir);
        this._assertCurrent(epoch, deadline, controller.signal);

        let session: BrowserSession | undefined;
        let header = "";
        let names: string[] = [];
        try {
          session = await this._openWithinDeadline(
            profileDir, true, epoch, deadline, controller
          );
          this._assertCurrent(epoch, deadline, controller.signal);

          const rawCookies = await this._readCookiesWithinDeadline(
            session, epoch, deadline, controller
          );
          this._assertCurrent(epoch, deadline, controller.signal);
          const allowed = filterWikiCookies(rawCookies, this.hostname);
          if (allowed.length === 0) {
            this._setStateIfCurrent(epoch, "auth_required");
            throw new AuthRequiredError(MSG_AUTH_REQUIRED);
          }

          header = formatCookieHeader(allowed);
          const valid = await this._awaitDrained(
            this._validator.validate(header, controller.signal),
            deadline,
            controller
          );
          this._assertCurrent(epoch, deadline, controller.signal);
          if (!valid) {
            this._setStateIfCurrent(epoch, "auth_required");
            throw new AuthRequiredError(MSG_AUTH_REQUIRED);
          }
          names = allowed.map((cookie) => cookie.name);
        } finally {
          if (session) {
            try {
              await session.close();
            } catch {
              this._setCleanupFailure(epoch);
              throw new CleanupFailedError();
            }
            if (!controller.signal.aborted) {
              this._assertCurrent(epoch, deadline, controller.signal);
            }
          }
        }

        this._assertCurrent(epoch, deadline, controller.signal);
        this._cachedHeader = header;
        this._cachedNames = names;
        this._cacheEpoch = epoch;
        this._state = "authenticated";
        this._message = undefined;
        return { cookie: header, source: "managed_browser", cookieNames: [...names] };
      });
    } catch (error) {
      throw this._mapResolveError(error, epoch, controller.signal);
    } finally {
      this._resolveControllers.delete(controller);
    }
  }

  invalidate(): void {
    const run = this._activeRun;
    const epoch = this._advanceCredentialEpoch();
    this._clearCache();
    this._state = "auth_required";
    this._message = undefined;
    if (run) {
      void run.promise.catch(() => {
        if (epoch === this._credentialEpoch) this._setFailed();
      });
    }
    void this._browserMutex.run(async () => {
      if (this._cleanupFailed) throw new CleanupFailedError();
      this._clearCache();
    }).catch(() => {
      if (epoch === this._credentialEpoch) this._setFailed();
    });
  }

  async logout(confirm = false): Promise<{ status: string; message?: string }> {
    if (!confirm) return { status: "confirmation_required", message: MSG_CONFIRM };

    return this._lifecycleMutex.run(async () => {
      const epoch = this._advanceCredentialEpoch();
      const run = this._activeRun;
      run?.controller.abort();
      if (run) {
        try {
          await run.promise;
        } catch {
          this._setFailed();
          throw new Error(MSG_FAILURE);
        }
      }

      return this._browserMutex.run(async () => {
        if (this._cleanupFailed) {
          this._setFailed();
          throw new Error(MSG_FAILURE);
        }
        this._clearCache();
        const profileDir = this._profileDir ?? (
          this._system === "Darwin" ? this._getProfileDir() : undefined
        );
        if (profileDir !== undefined) {
          try {
            await this._removeOwnedProfile(profileDir);
          } catch (error) {
            if (!(error instanceof ProfileNotFoundError)) {
              if (epoch === this._credentialEpoch) this._setFailed();
              throw new Error(MSG_FAILURE);
            }
          }
        }

        if (epoch === this._credentialEpoch) {
          this._state = "missing";
          this._sessionId = undefined;
          this._message = undefined;
        }
        return { status: "logged_out" };
      });
    });
  }

  async waitForTerminalState(): Promise<void> {
    const run = this._activeRun;
    if (run) await run.promise;
  }

  async shutdown(): Promise<void> {
    await this._lifecycleMutex.run(async () => {
      const epoch = this._advanceCredentialEpoch();
      const run = this._activeRun;
      run?.controller.abort();
      if (run) {
        try {
          await run.promise;
        } catch {
          this._setFailed();
          throw new Error(MSG_FAILURE);
        }
      }

      await this._browserMutex.run(async () => {
        if (this._cleanupFailed) {
          this._setFailed();
          throw new Error(MSG_FAILURE);
        }
        this._clearCache();
        if (epoch === this._credentialEpoch) {
          this._state = "missing";
          this._sessionId = undefined;
          this._message = undefined;
        }
      });
    });
  }

  private async _loginWorker(
    profileDir: string,
    token: string,
    epoch: number,
    deadline: number,
    controller: AbortController
  ): Promise<void> {
    try {
      await this._browserMutex.run(async () => {
        this._assertLoginCurrent(token, epoch, deadline, controller.signal);
        if (this._cleanupFailed) throw new CleanupFailedError();
        await this._ensureOwnedProfile(profileDir);
        this._assertLoginCurrent(token, epoch, deadline, controller.signal);

        let session: BrowserSession | undefined;
        let authenticated: { header: string; names: string[] } | undefined;
        try {
          session = await this._openWithinDeadline(
            profileDir, false, epoch, deadline, controller
          );
          this._assertLoginCurrent(token, epoch, deadline, controller.signal);

          while (!authenticated) {
            this._assertLoginCurrent(token, epoch, deadline, controller.signal);
            if (session.isClosed()) {
              this._setLoginState(
                token, epoch, controller.signal, "cancelled", MSG_CANCELLED
              );
              return;
            }

            let rawCookies: Array<{ name: string; value: string; domain: string }>;
            try {
              rawCookies = await this._readCookiesWithinDeadline(
                session, epoch, deadline, controller
              );
              this._assertLoginCurrent(token, epoch, deadline, controller.signal);
            } catch (error) {
              if (this._isControlError(error) || error instanceof CleanupFailedError) throw error;
              this._assertLoginCurrent(token, epoch, deadline, controller.signal);
              if (session.isClosed()) {
                this._setLoginState(
                  token, epoch, controller.signal, "cancelled", MSG_CANCELLED
                );
                return;
              }
              await this._pollSleep(deadline, controller);
              this._assertLoginCurrent(token, epoch, deadline, controller.signal);
              continue;
            }

            const allowed = filterWikiCookies(rawCookies, this.hostname);
            if (allowed.length > 0) {
              const header = formatCookieHeader(allowed);
              let valid = false;
              try {
                valid = await this._awaitDrained(
                  this._validator.validate(header, controller.signal),
                  deadline,
                  controller
                );
                this._assertLoginCurrent(token, epoch, deadline, controller.signal);
              } catch (error) {
                if (this._isControlError(error)) throw error;
                this._assertLoginCurrent(token, epoch, deadline, controller.signal);
              }
              if (valid) {
                authenticated = {
                  header,
                  names: allowed.map((cookie) => cookie.name),
                };
                break;
              }
            }

            await this._pollSleep(deadline, controller);
            this._assertLoginCurrent(token, epoch, deadline, controller.signal);
          }
        } finally {
          if (session) {
            try {
              await session.close();
            } catch {
              this._setCleanupFailure(epoch);
              throw new CleanupFailedError();
            }
            if (!controller.signal.aborted) {
              this._assertLoginCurrent(token, epoch, deadline, controller.signal);
            }
          }
        }

        if (authenticated) {
          this._assertLoginCurrent(token, epoch, deadline, controller.signal);
          this._cachedHeader = authenticated.header;
          this._cachedNames = authenticated.names;
          this._cacheEpoch = epoch;
          this._state = "authenticated";
          this._message = undefined;
        }
      });
    } catch (error) {
      if (error instanceof CleanupFailedError || error instanceof AuthCleanupError) {
        if (error instanceof AuthCleanupError) this._setCleanupFailure(epoch);
        if (epoch === this._credentialEpoch) this._setFailed();
        throw new Error(MSG_FAILURE);
      }
      if (error instanceof OperationTimedOutError) {
        if (this._canWriteLoginAfterInterrupt(token, epoch)) {
          this._state = "timed_out";
          this._message = MSG_TIMED_OUT;
        }
        return;
      }
      if (error instanceof OperationAbortedError || error instanceof OperationStaleError) return;
      if (!this._canWriteLogin(token, epoch, controller.signal)) return;
      if (error instanceof AuthDependencyError) {
        this._state = "dependency_missing";
        this._message = MSG_DEPENDENCY;
      } else if (error instanceof AuthProfileLockedError) {
        this._state = "profile_locked";
        this._message = MSG_PROFILE_LOCKED;
      } else {
        this._setFailed();
      }
    }
  }

  private async _openWithinDeadline(
    profileDir: string,
    headless: boolean,
    epoch: number,
    deadline: number,
    controller: AbortController
  ): Promise<BrowserSession> {
    this._assertCurrent(epoch, deadline, controller.signal);
    const openPromise = this._backend.open(profileDir, {
      headless,
      timeoutMs: this._remaining(deadline),
    });
    try {
      return await this._awaitDrained(openPromise, deadline, controller, {
        onDrained: async (result) => {
          if (result.status === "fulfilled") await result.value.close();
        },
      });
    } catch (error) {
      if (error instanceof CleanupFailedError || error instanceof AuthCleanupError)
        this._setCleanupFailure(epoch);
      throw error;
    }
  }

  private async _readCookiesWithinDeadline(
    session: BrowserSession,
    epoch: number,
    deadline: number,
    controller: AbortController
  ): Promise<Array<{ name: string; value: string; domain: string }>> {
    const cookiePromise = session.cookies();
    try {
      return await this._awaitDrained(cookiePromise, deadline, controller, {
        onInterrupt: async () => { await session.close(); },
      });
    } catch (error) {
      if (error instanceof CleanupFailedError || error instanceof AuthCleanupError)
        this._setCleanupFailure(epoch);
      throw error;
    }
  }

  private async _awaitDrained<T>(
    operation: Promise<T>,
    deadline: number,
    controller: AbortController,
    hooks: InterruptHooks<T> = {}
  ): Promise<T> {
    const operationResult = operation.then<Settled<T>, Settled<T>>(
      (value) => ({ status: "fulfilled", value }),
      (reason) => ({ status: "rejected", reason })
    );

    let timer: ReturnType<typeof setTimeout> | undefined;
    let removeAbortListener: () => void = () => {};
    const interrupt = new Promise<OperationAbortedError | OperationTimedOutError>((resolve) => {
      let interrupted = false;
      const finish = (error: OperationAbortedError | OperationTimedOutError): void => {
        if (interrupted) return;
        interrupted = true;
        resolve(error);
      };
      const onAbort = (): void => { finish(new OperationAbortedError()); };
      removeAbortListener = () => { controller.signal.removeEventListener("abort", onAbort); };

      if (controller.signal.aborted) {
        finish(new OperationAbortedError());
        return;
      }
      const remaining = this._remaining(deadline);
      if (remaining <= 0) {
        finish(new OperationTimedOutError());
        controller.abort();
        return;
      }
      controller.signal.addEventListener("abort", onAbort, { once: true });
      timer = setTimeout(() => {
        finish(new OperationTimedOutError());
        controller.abort();
      }, remaining);
    });

    const winner = await Promise.race([
      operationResult.then((result) => ({ kind: "operation" as const, result })),
      interrupt.then((error) => ({ kind: "interrupt" as const, error })),
    ]);
    if (timer !== undefined) clearTimeout(timer);
    removeAbortListener();

    if (winner.kind === "operation") {
      if (winner.result.status === "fulfilled") return winner.result.value;
      throw winner.result.reason;
    }

    let cleanupFailed = false;
    try {
      await hooks.onInterrupt?.();
    } catch {
      cleanupFailed = true;
    }
    const drained = await operationResult;
    // A late-settling cleanup-terminal rejection must take priority
    // over the original timeout/abort so the manager persists the
    // cleanup-failed flag and blocks further backend work.
    if (drained.status === "rejected" && drained.reason instanceof AuthCleanupError) {
      throw new CleanupFailedError();
    }
    try {
      await hooks.onDrained?.(drained);
    } catch {
      cleanupFailed = true;
    }
    if (cleanupFailed) throw new CleanupFailedError();
    throw winner.error;
  }

  private async _pollSleep(deadline: number, controller: AbortController): Promise<void> {
    const duration = Math.min(this._pollInterval, Math.max(0, this._remaining(deadline)));
    await this._awaitDrained(
      this._sleep(duration, controller.signal),
      deadline,
      controller
    );
  }

  private _mapResolveError(error: unknown, epoch: number, signal: AbortSignal): Error {
    if (error instanceof CleanupFailedError || error instanceof AuthCleanupError) {
      this._setCleanupFailure(epoch);
      return new Error(MSG_FAILURE);
    }
    if (error instanceof OperationTimedOutError) {
      if (epoch === this._credentialEpoch) {
        this._state = "timed_out";
        this._message = MSG_TIMED_OUT;
      }
      return new AuthRequiredError(MSG_TIMED_OUT);
    }
    if (error instanceof OperationAbortedError || error instanceof OperationStaleError) {
      return new AuthRequiredError(MSG_AUTH_REQUIRED);
    }
    if (error instanceof AuthRequiredError || error instanceof UnsupportedPlatformError) {
      return error;
    }
    if (error instanceof AuthDependencyError) {
      if (this._canWrite(epoch, signal)) {
        this._state = "dependency_missing";
        this._message = MSG_DEPENDENCY;
      }
      return new AuthDependencyError(MSG_DEPENDENCY);
    }
    if (error instanceof AuthProfileLockedError) {
      if (this._canWrite(epoch, signal)) {
        this._state = "profile_locked";
        this._message = MSG_PROFILE_LOCKED;
      }
      return new AuthProfileLockedError(MSG_PROFILE_LOCKED);
    }
    if (this._canWrite(epoch, signal)) this._setFailed();
    return new Error(MSG_FAILURE);
  }

  private _getProfileDir(): string {
    if (this._profileDir !== undefined) return this._profileDir;
    try {
      const resolved = this._defaultProfileDir();
      this._profileDir = resolved;
      return resolved;
    } catch {
      this._setFailed();
      throw new Error(MSG_FAILURE);
    }
  }

  private _advanceCredentialEpoch(): number {
    this._credentialEpoch += 1;
    this._activeRun?.controller.abort();
    for (const controller of this._resolveControllers) controller.abort();
    return this._credentialEpoch;
  }

  private _assertCurrent(epoch: number, deadline: number, signal: AbortSignal): void {
    if (epoch !== this._credentialEpoch) throw new OperationStaleError();
    if (signal.aborted) throw new OperationAbortedError();
    if (this._remaining(deadline) <= 0) throw new OperationTimedOutError();
  }

  private _assertLoginCurrent(
    token: string,
    epoch: number,
    deadline: number,
    signal: AbortSignal
  ): void {
    this._assertCurrent(epoch, deadline, signal);
    if (this._activeRun?.token !== token) throw new OperationStaleError();
  }

  private _canWrite(epoch: number, signal: AbortSignal): boolean {
    return epoch === this._credentialEpoch && !signal.aborted;
  }

  private _canWriteLogin(token: string, epoch: number, signal: AbortSignal): boolean {
    return this._canWrite(epoch, signal) && this._activeRun?.token === token;
  }

  private _canWriteLoginAfterInterrupt(token: string, epoch: number): boolean {
    return epoch === this._credentialEpoch && this._activeRun?.token === token;
  }

  private _setLoginState(
    token: string,
    epoch: number,
    signal: AbortSignal,
    state: AuthState,
    message: string
  ): void {
    if (this._canWriteLogin(token, epoch, signal)) {
      this._state = state;
      this._message = message;
    }
  }

  private _setStateIfCurrent(epoch: number, state: AuthState): void {
    if (epoch === this._credentialEpoch) {
      this._state = state;
      this._message = undefined;
    }
  }

  private _setCleanupFailure(epoch: number): void {
    this._cleanupFailed = true;
    if (epoch === this._credentialEpoch) this._setFailed();
  }

  private _setFailed(): void {
    this._clearCache();
    this._state = "failed";
    this._message = MSG_FAILURE;
  }

  private _clearCache(): void {
    this._cachedHeader = undefined;
    this._cachedNames = [];
    this._cacheEpoch = -1;
  }

  private _cachedCookie(epoch: number): CookieInfo | undefined {
    if (this._cachedHeader === undefined || this._cacheEpoch !== epoch) return undefined;
    return {
      cookie: this._cachedHeader,
      source: "managed_browser",
      cookieNames: [...this._cachedNames],
    };
  }

  private _hasCurrentCache(): boolean {
    return this._cachedHeader !== undefined && this._cacheEpoch === this._credentialEpoch;
  }

  private _remaining(deadline: number): number {
    return Math.max(0, deadline - this._now());
  }

  private _isControlError(error: unknown): boolean {
    return error instanceof OperationAbortedError ||
      error instanceof OperationStaleError ||
      error instanceof OperationTimedOutError;
  }

  private _isDarwin(): boolean {
    if (this._system === "Darwin") return true;
    this._state = "unsupported_platform";
    this._message = MSG_UNSUPPORTED;
    return false;
  }

  private _snapshot(): AuthSnapshot {
    const names = this._hasCurrentCache() ? [...this._cachedNames] : [];
    return {
      status: this._state,
      authenticated: this._state === "authenticated" && this._hasCurrentCache(),
      source: this._state === "authenticated" && this._hasCurrentCache()
        ? "managed_browser"
        : this._state,
      cookieNames: names,
      sessionId: this._sessionId,
      message: this._message,
    };
  }
}

let managedAuth: ManagedBrowserAuth | undefined;

export function getManagedAuth(deps?: ManagedAuthDeps): ManagedBrowserAuth {
  if (!managedAuth) managedAuth = new ManagedBrowserAuth(deps);
  return managedAuth;
}
