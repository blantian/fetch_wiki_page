/** 托管浏览器认证：模型、错误与 Profile 操作。 */

export {
  AuthDependencyError,
  AuthProfileLockedError,
  AuthRequiredError,
  UnsafeProfileError,
  UnsupportedPlatformError,
  type AuthResolver,
  type AuthSnapshot,
  type AuthState,
  type CookieInfo,
} from "./models.js";

export {
  PROFILE_MARKER,
  defaultProfileDir,
  ensureOwnedProfile,
  filterWikiCookies,
  formatCookieHeader,
  removeOwnedProfile,
} from "./profile.js";

export { ManagedBrowserAuth, getManagedAuth } from "./manager.js";
