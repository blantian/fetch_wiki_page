import * as cheerio from "cheerio";

import { WikiHttpClient, WikiHttpError, userFacingHttpError } from "./httpClient.js";
import { htmlToMarkdown, htmlToText, normalizeWikiHtml, referencedPageIds } from "./markdown.js";
import { WIKI_BASE_URL, wikiAbsoluteUrl } from "./wikiUrl.js";

export { WIKI_BASE_URL, wikiAbsoluteUrl };

export type OutputFormat = "markdown" | "html" | "text";

export interface FetchWikiPageInput {
  url?: string;
  pageId?: string;
  format?: OutputFormat;
}

export interface FetchWikiPageResult {
  title: string;
  pageId?: string;
  space?: string;
  version?: number;
  format: OutputFormat;
  body: string;
  referencedPageIds: string[];
  source: "rest" | "html";
}

export interface SearchWikiInput {
  keyword: string;
  limit?: number;
  space?: string;
  titleOnly?: boolean;
}

function escapeCqlValue(value: string): string {
  return value.replaceAll('"', '\\"');
}

export function buildSearchCql(input: SearchWikiInput): string {
  const field = input.titleOnly ? "title" : "text";
  const parts = [`${field}~"${escapeCqlValue(input.keyword)}"`];

  if (input.space?.trim()) {
    parts.push(`space="${escapeCqlValue(input.space.trim())}"`);
  }

  return parts.join(" AND ");
}

export interface SearchWikiResult {
  title: string;
  pageId: string;
  url: string;
  space?: string;
}

export interface WikiAttachment {
  title: string;
  id: string;
  mediaType?: string;
  fileSize?: number;
  downloadUrl?: string;
}

interface ConfluenceContentResponse {
  id: string;
  title: string;
  space?: {
    key?: string;
    name?: string;
  };
  version?: {
    number?: number;
  };
  body?: {
    view?: {
      value?: string;
    };
    storage?: {
      value?: string;
    };
  };
  _links?: {
    webui?: string;
    base?: string;
  };
}

interface ConfluenceSearchResponse {
  results?: Array<{
    id: string;
    title: string;
    space?: {
      key?: string;
    };
    _links?: {
      webui?: string;
    };
  }>;
}

interface ConfluenceAttachmentResponse {
  results?: Array<{
    id: string;
    title: string;
    metadata?: {
      mediaType?: string;
    };
    extensions?: {
      fileSize?: number;
    };
    _links?: {
      download?: string;
    };
  }>;
}

export function extractPageIdFromUrl(url: string): string | undefined {
  try {
    const parsed = new URL(url);
    return parsed.searchParams.get("pageId") ?? undefined;
  } catch {
    const match = url.match(/[?&]pageId=(\d+)/);
    return match?.[1];
  }
}

export class ConfluenceClient {
  constructor(private readonly http = new WikiHttpClient()) {}

  async fetchWikiPage(input: FetchWikiPageInput): Promise<FetchWikiPageResult> {
    const pageId = input.pageId ?? (input.url ? extractPageIdFromUrl(input.url) : undefined);
    const format = input.format ?? "markdown";

    if (!pageId && !input.url) {
      throw new Error("url 与 pageId 至少提供一个");
    }

    if (pageId) {
      try {
        return await this.fetchByRest(pageId, format);
      } catch (error) {
        if (error instanceof WikiHttpError && (error.status === 401 || error.status === 403 || error.status === 404)) {
          throw error;
        }
        return this.fetchByHtml(input.url ?? `${WIKI_BASE_URL}/pages/viewpage.action?pageId=${pageId}`, format, pageId);
      }
    }

    return this.fetchByHtml(input.url!, format);
  }

  async searchWiki(keywordOrInput: string | SearchWikiInput, limit = 10): Promise<SearchWikiResult[]> {
    const input =
      typeof keywordOrInput === "string" ? { keyword: keywordOrInput, limit } : keywordOrInput;
    const cql = buildSearchCql(input);
    const resolvedLimit = input.limit ?? limit;
    const url = `${WIKI_BASE_URL}/rest/api/content/search?cql=${encodeURIComponent(cql)}&limit=${resolvedLimit}`;
    const data = await this.http.getJson<ConfluenceSearchResponse>(url);

    return (data.results ?? []).map((item) => ({
      title: item.title,
      pageId: item.id,
      space: item.space?.key,
      url: wikiAbsoluteUrl(item._links?.webui ?? `/pages/viewpage.action?pageId=${item.id}`)
    }));
  }

  async getWikiAttachments(pageId: string): Promise<WikiAttachment[]> {
    const url = `${WIKI_BASE_URL}/rest/api/content/${encodeURIComponent(pageId)}/child/attachment`;
    const data = await this.http.getJson<ConfluenceAttachmentResponse>(url);

    return (data.results ?? []).map((item) => ({
      title: item.title,
      id: item.id,
      mediaType: item.metadata?.mediaType,
      fileSize: item.extensions?.fileSize,
      downloadUrl: item._links?.download ? wikiAbsoluteUrl(item._links.download) : undefined
    }));
  }

  private async fetchByRest(pageId: string, format: OutputFormat): Promise<FetchWikiPageResult> {
    const url = `${WIKI_BASE_URL}/rest/api/content/${encodeURIComponent(
      pageId
    )}?expand=body.storage,body.view,version,space`;
    const data = await this.http.getJson<ConfluenceContentResponse>(url);
    const html = data.body?.view?.value ?? data.body?.storage?.value ?? "";
    const sourceUrl = wikiAbsoluteUrl(data._links?.webui ?? `/pages/viewpage.action?pageId=${pageId}`);

    return {
      title: data.title,
      pageId: data.id,
      space: data.space?.key ?? data.space?.name,
      version: data.version?.number,
      format,
      body: convertBody(html, format, sourceUrl),
      referencedPageIds: referencedPageIds(html),
      source: "rest"
    };
  }

  private async fetchByHtml(url: string, format: OutputFormat, knownPageId?: string): Promise<FetchWikiPageResult> {
    const html = await this.http.getText(url);
    const $ = cheerio.load(html);
    const title =
      $("#title-text").text().trim() ||
      $("h1").first().text().trim() ||
      $("title").text().replace(/\s+-\s+.*$/, "").trim() ||
      "Untitled Confluence Page";

    return {
      title,
      pageId: knownPageId ?? extractPageIdFromUrl(url),
      format,
      body: convertBody(html, format, url),
      referencedPageIds: referencedPageIds(html),
      source: "html"
    };
  }
}

export function convertBody(html: string, format: OutputFormat, sourceUrl: string): string {
  if (format === "html") {
    return normalizeWikiHtml(html, sourceUrl).trim();
  }

  if (format === "text") {
    return htmlToText(html);
  }

  return htmlToMarkdown(html, sourceUrl);
}

export function toStructuredError(error: unknown): { error: string } {
  return { error: userFacingHttpError(error) };
}
