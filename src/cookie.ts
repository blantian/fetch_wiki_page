import { readFileSync } from "node:fs";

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

export function resolveWikiCookie(env: EnvLike = process.env): string | undefined {
  const cookieFile = env.WIKI_COOKIE_FILE?.trim();
  if (cookieFile) {
    return readCookieFile(cookieFile);
  }

  const cookie = env.WIKI_COOKIE?.trim();
  return cookie ? cookie : undefined;
}

export function requireWikiCookie(env: EnvLike = process.env): string {
  const cookie = resolveWikiCookie(env);

  if (!cookie) {
    throw new Error(
      "WIKI_COOKIE is not configured. Set WIKI_COOKIE_FILE or WIKI_COOKIE to a standard Cookie header string, for example: JSESSIONID=xxx; PHPSESSID=xxx; ULPTOKEN=xxx; think_language=zh"
    );
  }

  return cookie;
}

export function cookieSourceInfo(env: EnvLike = process.env): CookieSourceInfo {
  const cookieFile = env.WIKI_COOKIE_FILE?.trim();
  const cookie = resolveWikiCookie(env);

  if (cookie) {
    return {
      configured: true,
      cookieSource: cookieFile ? "file" : "env",
      cookieFile: cookieFile || undefined,
      cookieNames: cookieNamesFromHeader(cookie)
    };
  }

  return {
    configured: false,
    cookieSource: "missing",
    cookieFile: cookieFile || undefined,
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
