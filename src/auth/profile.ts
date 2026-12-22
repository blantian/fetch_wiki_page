/**
 * Profile 路径解析、Cookie 过滤与格式化、Profile 生命周期保护。
 * 仅支持 macOS——其他平台在 defaultProfileDir 中抛出 UnsupportedPlatformError。
 */

import { chmod, lstat, mkdir, rm, writeFile } from "node:fs/promises";
import { homedir, type } from "node:os";
import { join } from "node:path";
import {
  ProfileNotFoundError,
  UnsafeProfileError,
  UnsupportedPlatformError,
} from "./models.js";

/** 合法的 Wiki Cookie 域名白名单。 */
import { WIKI_BASE_URL } from "../wikiUrl.js";

/** 托管 Profile 的包标记文件名。 */
export const PROFILE_MARKER = ".confluence-wiki-mcp-profile";

/**
 * 返回 macOS 专用托管 Profile 目录路径。
 * 生产环境零参数调用，自动从 node:os 获取 type() 和 homedir()；
 * 测试可注入显式参数（如 "Darwin"）。
 * node:os.type() 返回 "Darwin"，platform() 返回 "darwin"（小写），
 * 因此零参数回退使用 type() 以匹配既有的 "Darwin" 约定。
 * 非 Darwin 平台抛出 UnsupportedPlatformError。
 */
export function defaultProfileDir(system?: string, home?: string): string {
  const resolvedSystem = system ?? type();
  if (resolvedSystem !== "Darwin") {
    throw new UnsupportedPlatformError(
      "Managed profile is supported on macOS only."
    );
  }
  const resolvedHome = home ?? homedir();
  return join(
    resolvedHome,
    "Library",
    "Application Support",
    "confluence-wiki-mcp",
    "browser-profile"
  );
}

/** Returns false only when the Profile path is absent; other I/O errors surface. */
export async function profileExists(profileDir: string): Promise<boolean> {
  try {
    await lstat(profileDir);
    return true;
  } catch (error: any) {
    if (error?.code === "ENOENT") return false;
    throw error;
  }
}

/**
 * 判断路径是否为 Chrome 默认 Profile 目录。
 * 拒绝操作默认 Chrome 数据目录以防误删。
 */
function isDefaultChromeProfile(path: string): boolean {
  const parts = path.replace(/\/+$/, "").split("/");
  const len = parts.length;
  if (len >= 1 && parts[len - 1] === "Default") {
    for (let i = 0; i < len - 2; i++) {
      if (parts[i] === "Google" && parts[i + 1] === "Chrome" && parts[i + 2] === "Default") {
        return true;
      }
    }
    if (path.includes("Chrome") && path.includes("Default")) {
      return true;
    }
  }
  return false;
}

/**
 * 创建带包标记的 Profile 目录，设置 POSIX 0700 权限。
 * 拒绝操作 Chrome 默认 Profile 路径。
 * 在变更前先 lstat：
 * - 已存在的符号链接 → 拒绝
 * - 已存在但无常规标记文件的目录 → 拒绝（不修改权限、不写入标记）
 * - 已存在且有常规标记文件的目录 → 强制绑定 0700 后幂等返回
 * - 路径不存在 → 正常创建
 */
export async function ensureOwnedProfile(profileDir: string): Promise<void> {
  if (isDefaultChromeProfile(profileDir)) {
    throw new UnsafeProfileError(
      `Refusing to use the default Chrome profile: ${profileDir}`
    );
  }

  // lstat before any mutation — detect symlinks and existing state
  let existingStat;
  try {
    existingStat = await lstat(profileDir);
  } catch (error: any) {
    if (error?.code !== "ENOENT") throw error;
    // 路径不存在——正常进入创建流程
  }

  if (existingStat) {
    if (existingStat.isSymbolicLink()) {
      throw new UnsafeProfileError(
        `Refusing to use a symlink as profile: ${profileDir}`
      );
    }
    if (existingStat.isDirectory()) {
      const markerPath = join(profileDir, PROFILE_MARKER);
      let markerOk = false;
      try {
        const ms = await lstat(markerPath);
        // 标记必须是直接常规文件，不能是符号链接或其他类型
        markerOk = ms.isFile();
      } catch {
        // 标记不存在
      }
      if (!markerOk) {
        throw new UnsafeProfileError(
          `Directory exists but is not an owned profile: ${profileDir}`
        );
      }
      // 已拥有目录，标记存在——强制绑定 0700 后幂等返回
      await chmod(profileDir, 0o700);
      return;
    }
    // 路径存在但不是目录（如普通文件）——拒绝
    throw new UnsafeProfileError(
      `Path exists but is not a directory: ${profileDir}`
    );
  }

  await mkdir(profileDir, { recursive: true, mode: 0o700 });

  // 确保目录权限为 0700——umask 可能影响 mkdir 的 mode
  await chmod(profileDir, 0o700);

  const markerPath = join(profileDir, PROFILE_MARKER);
  await writeFile(markerPath, "", { mode: 0o600 });
}

/**
 * 仅当包标记为直接常规文件时删除 Profile。
 * 拒绝条件：目录为符号链接、标记不存在、标记为符号链接或非文件类型。
 */
export async function removeOwnedProfile(profileDir: string): Promise<void> {
  let stat;
  try {
    stat = await lstat(profileDir);
  } catch (e: any) {
    // Only absence has a distinct type that logout may safely ignore.
    if (e?.code === "ENOENT") {
      throw new ProfileNotFoundError(
        `Profile directory does not exist: ${profileDir}`
      );
    }
    throw e;
  }
  if (stat.isSymbolicLink()) {
    throw new UnsafeProfileError(
      `Refusing to follow symlink for profile removal: ${profileDir}`
    );
  }

  const markerPath = join(profileDir, PROFILE_MARKER);
  let markerStat;
  try {
    markerStat = await lstat(markerPath);
  } catch {
    throw new UnsafeProfileError(
      `Profile directory is not owned by this package: ${profileDir}`
    );
  }

  // 标记必须为直接常规文件——拒绝符号链接或其他非文件类型
  if (!markerStat.isFile()) {
    throw new UnsafeProfileError(
      `Profile marker is not a regular file: ${profileDir}`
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
 * 仅返回域名在 当前站点 白名单中的 Cookie。
 * 外部域名（如 example.com）被过滤，防止凭据泄露。
 */
export function filterWikiCookies(
  cookies: Array<{ name: string; value: string; domain: string }>, hostname = new URL(WIKI_BASE_URL).hostname
): Array<{ name: string; value: string; domain: string }> {
  return cookies.filter((c) => {
    const domain = (c.domain ?? "").trim();
    if (!domain) return false;
    return [hostname, "." + hostname].includes(normalizeDomain(domain));
  });
}

/**
 * 将已过滤的 Cookie 列表格式化为标准 Cookie 请求头。
 * 按名称稳定代码点序排列后拼接为 "name=value; name=value" 格式。
 * 使用 `<` / `>` 比较而非 localeCompare，保证跨区域确定性。
 */
export function formatCookieHeader(
  cookies: Array<{ name: string; value: string }>
): string {
  if (cookies.length === 0) return "";
  const sorted = [...cookies].sort((a, b) =>
    a.name < b.name ? -1 : a.name > b.name ? 1 : 0
  );
  return sorted.map((c) => `${c.name}=${c.value}`).join("; ");
}
