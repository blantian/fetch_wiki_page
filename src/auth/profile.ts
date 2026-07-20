/**
 * Profile 路径解析、Cookie 过滤与格式化、Profile 生命周期保护。
 * 仅支持 macOS——其他平台在 defaultProfileDir 中抛出 UnsupportedPlatformError。
 */

import { chmod, lstat, mkdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { UnsafeProfileError, UnsupportedPlatformError } from "./models.js";

/** 合法的 Wiki Cookie 域名白名单。 */
const WIKI_DOMAINS = new Set(["wiki.imgo.tv", ".wiki.imgo.tv"]);

/** 托管 Profile 的包标记文件名。 */
export const PROFILE_MARKER = ".confluence-wiki-mcp-profile";

/**
 * 返回 macOS 专用托管 Profile 目录路径。
 * 非 Darwin 平台抛出 UnsupportedPlatformError，不含本机细节。
 */
export function defaultProfileDir(
  system: string | undefined,
  home: string
): string {
  if (system !== "Darwin") {
    throw new UnsupportedPlatformError(
      "Managed profile is supported on macOS only."
    );
  }
  return join(
    home,
    "Library",
    "Application Support",
    "confluence-wiki-mcp",
    "browser-profile"
  );
}

/**
 * 判断路径是否为 Chrome 默认 Profile 目录。
 * 拒绝操作默认 Chrome 数据目录以防误删。
 */
function isDefaultChromeProfile(path: string): boolean {
  const parts = path.replace(/\/+$/, "").split("/");
  const len = parts.length;
  if (len >= 1 && parts[len - 1] === "Default") {
    // Check for .../Google/Chrome/Default pattern
    for (let i = 0; i < len - 2; i++) {
      if (parts[i] === "Google" && parts[i + 1] === "Chrome" && parts[i + 2] === "Default") {
        return true;
      }
    }
    // Also catch bare "Default" as a safety net for any Chrome-like path
    // but only if it looks like a system path (contains Library or Application Support)
    if (path.includes("Chrome") && path.includes("Default")) {
      return true;
    }
  }
  return false;
}

/**
 * 创建带包标记的 Profile 目录，设置 POSIX 0700 权限。
 * 拒绝操作 Chrome 默认 Profile 路径。
 * 幂等——已存在的已标记 Profile 不会报错。
 */
export async function ensureOwnedProfile(profileDir: string): Promise<void> {
  if (isDefaultChromeProfile(profileDir)) {
    throw new UnsafeProfileError(
      `Refusing to use the default Chrome profile: ${profileDir}`
    );
  }

  await mkdir(profileDir, { recursive: true, mode: 0o700 });

  // 确保目录权限为 0700——umask 可能影响 mkdir 的 mode
  await chmod(profileDir, 0o700);

  // 写入空标记文件——后续 removeOwnedProfile 以此校验所有权
  const { writeFile } = await import("node:fs/promises");
  const markerPath = join(profileDir, PROFILE_MARKER);
  await writeFile(markerPath, "", { mode: 0o600 });
}

/**
 * 仅当包标记直接存在时删除 Profile。
 * 拒绝符号链接——防止通过 symlink 删除非托管目录。
 */
export async function removeOwnedProfile(profileDir: string): Promise<void> {
  const stat = await lstat(profileDir);
  if (stat.isSymbolicLink()) {
    throw new UnsafeProfileError(
      `Refusing to follow symlink for profile removal: ${profileDir}`
    );
  }

  const markerPath = join(profileDir, PROFILE_MARKER);
  try {
    await readFile(markerPath);
  } catch {
    throw new UnsafeProfileError(
      `Profile directory is not owned by this package: ${profileDir}`
    );
  }

  await rm(profileDir, { recursive: true, force: true });
}

/**
 * 规范化 Cookie 域名字符串：去空格、小写、去除末尾点。
 */
function normalizeDomain(raw: string): string {
  let domain = raw.trim().toLowerCase();
  if (domain.endsWith(".") && !domain.startsWith(".")) {
    domain = domain.slice(0, -1);
  } else if (domain.startsWith(".") && domain.endsWith(".") && domain.length > 1) {
    domain = domain.slice(0, -1);
  }
  return domain;
}

/**
 * 仅返回域名在 WIKI_DOMAINS 白名单中的 Cookie。
 * 外部域名（如 example.com）被过滤，防止凭据泄露。
 */
export function filterWikiCookies(
  cookies: Array<{ name: string; value: string; domain: string }>
): Array<{ name: string; value: string; domain: string }> {
  return cookies.filter((c) => {
    const domain = (c.domain ?? "").trim();
    if (!domain) return false;
    return WIKI_DOMAINS.has(normalizeDomain(domain));
  });
}

/**
 * 将已过滤的 Cookie 列表格式化为标准 Cookie 请求头。
 * 按名称字典序排列后拼接为 "name=value; name=value" 格式。
 */
export function formatCookieHeader(
  cookies: Array<{ name: string; value: string }>
): string {
  if (cookies.length === 0) return "";
  const sorted = [...cookies].sort((a, b) => a.name.localeCompare(b.name));
  return sorted.map((c) => `${c.name}=${c.value}`).join("; ");
}
