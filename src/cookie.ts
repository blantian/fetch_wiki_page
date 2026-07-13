export type EnvLike = Record<string, string | undefined>;

export function requireWikiCookie(env: EnvLike = process.env): string {
  const cookie = env.WIKI_COOKIE?.trim();

  if (!cookie) {
    throw new Error(
      "WIKI_COOKIE is not configured. Set it to a standard Cookie header string, for example: JSESSIONID=xxx; PHPSESSID=xxx; ULPTOKEN=xxx; think_language=zh"
    );
  }

  return cookie;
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
