import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export type EnvLike = Record<string, string | undefined>;

export type CookieSource = "file" | "env" | "missing";

export interface CookieSourceInfo {
  configured: boolean;
  cookieSource: CookieSource;
  cookieFile?: string;
  cookieNames: string[];
}

function readCookieFile(path: string): string | undefined {
  try {
    const cookie = readFileSync(path, "utf8").trim();
    return cookie.length > 0 ? cookie : undefined;
  } catch {
    return undefined;
  }
}

export function defaultWikiCookieFile(): string {
  return join(homedir(), ".config", "cagent", "wiki", "cookie.txt");
}

export function resolveWikiCookie(
  env: EnvLike = process.env,
  defaultCookieFile: string = defaultWikiCookieFile()
): string | undefined {
  const explicitCookieFile = env.WIKI_COOKIE_FILE?.trim();
  if (explicitCookieFile) {
    return readCookieFile(explicitCookieFile);
  }

  const defaultCookie = readCookieFile(defaultCookieFile);
  if (defaultCookie) {
    return defaultCookie;
  }

  const cookie = env.WIKI_COOKIE?.trim();
  return cookie ? cookie : undefined;
}

export function requireWikiCookie(
  env: EnvLike = process.env,
  defaultCookieFile?: string
): string {
  const cookie = resolveWikiCookie(env, defaultCookieFile);

  if (!cookie) {
    throw new Error(
      "WIKI_COOKIE is not configured. Set WIKI_COOKIE_FILE or WIKI_COOKIE to a standard Cookie header string, for example: JSESSIONID=xxx; PHPSESSID=xxx; ULPTOKEN=xxx; think_language=zh"
    );
  }

  return cookie;
}

export function cookieSourceInfo(
  env: EnvLike = process.env,
  defaultCookieFile: string = defaultWikiCookieFile()
): CookieSourceInfo {
  const explicitCookieFile = env.WIKI_COOKIE_FILE?.trim();
  const explicitCookie = explicitCookieFile ? readCookieFile(explicitCookieFile) : undefined;
  const defaultCookie = explicitCookieFile ? undefined : readCookieFile(defaultCookieFile);
  const envCookie = explicitCookieFile || defaultCookie ? undefined : env.WIKI_COOKIE?.trim();
  const cookie = explicitCookie ?? defaultCookie ?? envCookie;

  if (cookie) {
    return {
      configured: true,
      cookieSource: explicitCookie || defaultCookie ? "file" : "env",
      cookieFile: explicitCookieFile || (defaultCookie ? defaultCookieFile : undefined),
      cookieNames: cookieNamesFromHeader(cookie)
    };
  }

  return {
    configured: false,
    cookieSource: "missing",
    cookieFile: explicitCookieFile || undefined,
    cookieNames: []
  };
}

export function browserUserAgent(): string {
  return [
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)",
    "AppleWebKit/537.36 (KHTML, like Gecko)",
    "Chrome/126.0.0.0 Safari/537.36"
  ].join(" ");
}

export function cookieNamesFromHeader(cookie: string): string[] {
  return cookie
    .split(";")
    .map((segment) => segment.trim())
    .filter((segment) => segment.includes("="))
    .map((segment) => segment.slice(0, segment.indexOf("=")).trim())
    .filter((name) => name.length > 0);
}

export function wikiHeaders(cookie: string, accept: "json" | "html"): Record<string, string> {
  return {
    Accept: accept === "json" ? "application/json, text/plain, */*" : "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
    Cookie: cookie,
    "User-Agent": browserUserAgent()
  };
}
