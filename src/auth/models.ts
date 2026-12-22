/**
 * 托管浏览器认证：共享类型、错误类与合约接口。
 * 所有类型不含凭据值——CookieInfo.cookie 为内部使用，不对外序列化。
 */

/** 认证生命周期状态机。 */
export type AuthState =
  | "missing"
  | "pending"
  | "authenticated"
  | "auth_required"
  | "cancelled"
  | "timed_out"
  | "unsupported_platform"
  | "dependency_missing"
  | "profile_locked"
  | "failed";

/**
 * 可安全序列化的认证状态快照。
 * 不含任何 Cookie 值——仅保留名称用于诊断。
 */
export interface AuthSnapshot {
  status: AuthState;
  authenticated: boolean;
  source: "main_chrome" | "token" | "managed_browser" | AuthState;
  cookieNames: string[];
  sessionId?: string;
  message?: string;
}

/**
 * 已验证的托管浏览器 Cookie 信息。
 * cookie 字段为内部使用，不得在日志或 MCP 响应中输出。
 */
export interface CookieInfo {
  cookie: string;
  authorization?: string;
  source: "token" | "managed_browser";
  cookieNames: string[];
}

/** 认证凭据解析合约——未来 ManagedBrowserAuth 实现此接口。 */
export interface AuthResolver {
  resolveCookie(): Promise<CookieInfo>;
  invalidate(): void;
}

/** 对不安全目录操作抛出的错误，防止误删非托管 Profile。 */
export class UnsafeProfileError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UnsafeProfileError";
  }
}

/** The only safe-to-ignore Profile removal error: the directory is absent. */
export class ProfileNotFoundError extends UnsafeProfileError {
  constructor(message: string) {
    super(message);
    this.name = "ProfileNotFoundError";
  }
}

/** 非 macOS 平台运行时抛出的错误。 */
export class UnsupportedPlatformError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UnsupportedPlatformError";
  }
}

/** 所需可选依赖缺失时抛出的错误，附带安装指引。 */
export class AuthDependencyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AuthDependencyError";
  }
}

/** 托管浏览器 Profile 被其他进程锁定时抛出的错误。 */
export class AuthProfileLockedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AuthProfileLockedError";
  }
}

/** 认证缺失或无效时抛出的错误，含安全登录指引，不暴露凭据路径。 */
export class AuthRequiredError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AuthRequiredError";
  }
}

/**
 * Browser cleanup failure that must propagate without exposing navigation
 * or close secret details.  Manager treats this as terminal: it sets the
 * persistent cleanup-failed flag and blocks further profile/browser work.
 */
export class AuthCleanupError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AuthCleanupError";
  }
}
