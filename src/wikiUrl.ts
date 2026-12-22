export const WIKI_BASE_URL = "https://wiki.imgo.tv";

export function wikiAbsoluteUrl(value: string, sourceUrl = WIKI_BASE_URL): string {
  try {
    return new URL(value, sourceUrl).toString();
  } catch {
    return value;
  }
}

export function inSite(url: URL, base: string): boolean {
  const root = new URL(base);
  const prefix = root.pathname.replace(/\/$/, "");
  return url.origin === root.origin && !url.username && !url.password &&
    !/%(?:2f|5c|25|00)|;/i.test(url.pathname) &&
    (url.pathname === prefix || url.pathname.startsWith(prefix + "/"));
}

export function normalizeSite(value: string): string {
  const url = new URL(value);
  if (!["https:", "http:"].includes(url.protocol) || url.search || url.hash ||
      !inSite(url, url.origin) || /[?#]/.test(value)) throw new Error("Invalid site");
  return url.origin + url.pathname.replace(/\/+$/, "");
}

export function restLink(value: string, base: string): string {
  if (/^\/(?!\/)/.test(value) && !inSite(new URL(value, base), base)) return base + value;
  return wikiAbsoluteUrl(value, base + "/");
}
