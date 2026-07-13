export const WIKI_BASE_URL = "https://wiki.imgo.tv";

export function wikiAbsoluteUrl(value: string, sourceUrl = WIKI_BASE_URL): string {
  try {
    return new URL(value, sourceUrl).toString();
  } catch {
    return value;
  }
}
