/** 托管浏览器认证：模型、错误与 Profile 操作。 */

export {
  AuthCleanupError,
  AuthDependencyError,
  AuthProfileLockedError,
  AuthRequiredError,
  ProfileNotFoundError,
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
  profileExists,
  removeOwnedProfile,
} from "./profile.js";

export { ManagedBrowserAuth, getManagedAuth } from "./manager.js";
