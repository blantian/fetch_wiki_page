import { mkdir, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import * as cheerio from "cheerio";

import { WikiHttpClient, WikiHttpError, userFacingHttpError } from "./httpClient.js";
import {
  extractWikiEvidence,
  htmlToMarkdown,
  htmlToText,
  normalizeWikiHtml,
  referencedPageIds,
  type WikiEvidence,
  type WikiInlineImage,
  type WikiLink
} from "./markdown.js";
import { inSite, restLink, WIKI_BASE_URL, wikiAbsoluteUrl } from "./wikiUrl.js";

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
  // type=page is always the first clause so Confluence excludes attachments (PDF, DOCX, etc.)
  // from search results; search_wiki must only return pages usable by fetch_wiki_page.
  const parts = ["type=page", `${field}~"${escapeCqlValue(input.keyword)}"`];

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

export interface WikiPageContext {
  page: {
    title: string;
    pageId?: string;
    space?: string;
    version?: number;
    url: string;
    source: "rest" | "html";
  };
  content: {
    markdown: string;
    text: string;
    html?: string;
  };
  structure: {
    headings: WikiEvidence["headings"];
    tables: WikiEvidence["tables"];
  };
  signals: {
    strikethrough: WikiEvidence["strikethrough"];
    uncertainKeywords: WikiEvidence["uncertainKeywords"];
    duplicateHeadings: string[];
  };
  inlineImages: WikiInlineImage[];
  links: WikiLink[];
  referencedPageIds: string[];
}

export interface WikiComment {
  commentId: string;
  author?: string;
  createdDate?: string;
  version?: number;
  markdown: string;
  text: string;
  html?: string;
  signals: WikiPageContext["signals"];
  inlineImages: WikiInlineImage[];
  links: WikiLink[];
}

export interface WikiReference {
  pageId?: string;
  url: string;
  text: string;
  status: "linked" | "fetched" | "permission_denied" | "not_found" | "error";
  title?: string;
  snippet?: string;
  error?: string;
}

export interface WikiAsset {
  kind: "inline_image" | "attachment";
  title?: string;
  id?: string;
  mediaType?: string;
  fileSize?: number;
  url: string;
  sectionTitle?: string;
  alt?: string;
}

interface RawPageResult {
  title: string;
  pageId?: string;
  space?: string;
  version?: number;
  html: string;
  url: string;
  source: "rest" | "html";
}

interface ConfluenceCommentResponse {
  results?: Array<{
    id: string;
    body?: { view?: { value?: string }; storage?: { value?: string } };
    version?: { number?: number };
    history?: {
      createdDate?: string;
      createdBy?: { displayName?: string };
    };
  }>;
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
  constructor(private readonly http: Pick<WikiHttpClient, "baseUrl" | "getJson" | "getText" | "getBinary">, private base = http.baseUrl ?? WIKI_BASE_URL) {}

  async fetchWikiPage(input: FetchWikiPageInput): Promise<FetchWikiPageResult> {
    const raw = await this.fetchRawPage(input);
    const format = input.format ?? "markdown";

    return {
      title: raw.title,
      pageId: raw.pageId,
      space: raw.space,
      version: raw.version,
      format,
      body: convertBody(raw.html, format, raw.url),
      referencedPageIds: referencedPageIds(raw.html),
      source: raw.source
    };
  }

  async searchWiki(keywordOrInput: string | SearchWikiInput, limit = 10): Promise<SearchWikiResult[]> {
    const input =
      typeof keywordOrInput === "string" ? { keyword: keywordOrInput, limit } : keywordOrInput;
    const cql = buildSearchCql(input);
    const resolvedLimit = input.limit ?? limit;
    const url = `${this.base}/rest/api/content/search?cql=${encodeURIComponent(cql)}&limit=${resolvedLimit}`;
    const data = await this.http.getJson<ConfluenceSearchResponse>(url);

    return (data.results ?? []).map((item) => ({
      title: item.title,
      pageId: item.id,
      space: item.space?.key,
      url: restLink(item._links?.webui ?? `/pages/viewpage.action?pageId=${item.id}`, this.base)
    }));
  }

  async getWikiAttachments(pageId: string): Promise<WikiAttachment[]> {
    const url = `${this.base}/rest/api/content/${encodeURIComponent(pageId)}/child/attachment`;
    const data = await this.http.getJson<ConfluenceAttachmentResponse>(url);

    return (data.results ?? []).map((item) => ({
      title: item.title,
      id: item.id,
      mediaType: item.metadata?.mediaType,
      fileSize: item.extensions?.fileSize,
      downloadUrl: item._links?.download ? restLink(item._links.download, this.base) : undefined
    }));
  }

  async getWikiPageContext(input: FetchWikiPageInput & { includeHtml?: boolean }): Promise<WikiPageContext> {
    const raw = await this.fetchRawPage(input);
    const evidence = extractWikiEvidence(raw.html, raw.url);

    return {
      page: {
        title: raw.title,
        pageId: raw.pageId,
        space: raw.space,
        version: raw.version,
        url: raw.url,
        source: raw.source
      },
      content: {
        markdown: htmlToMarkdown(raw.html, raw.url),
        text: htmlToText(raw.html),
        ...(input.includeHtml ? { html: normalizeWikiHtml(raw.html, raw.url) } : {})
      },
      structure: {
        headings: evidence.headings,
        tables: evidence.tables
      },
      signals: {
        strikethrough: evidence.strikethrough,
        uncertainKeywords: evidence.uncertainKeywords,
        duplicateHeadings: evidence.duplicateHeadings
      },
      inlineImages: evidence.inlineImages,
      links: evidence.links,
      referencedPageIds: referencedPageIds(raw.html)
    };
  }

  async getWikiComments(pageId: string, options: { limit?: number; includeHtml?: boolean } = {}): Promise<WikiComment[]> {
    const limit = options.limit ?? 100;
    const url = `${this.base}/rest/api/content/${encodeURIComponent(pageId)}/child/comment?expand=body.storage,body.view,version,history&limit=${limit}`;
    const data = await this.http.getJson<ConfluenceCommentResponse>(url);

    return (data.results ?? []).map((comment) => {
      const html = comment.body?.view?.value ?? comment.body?.storage?.value ?? "";
      const evidence = extractWikiEvidence(html, `${this.base}/pages/viewpage.action?pageId=${pageId}`);
      return {
        commentId: comment.id,
        author: comment.history?.createdBy?.displayName,
        createdDate: comment.history?.createdDate,
        version: comment.version?.number,
        markdown: htmlToMarkdown(html, this.base + "/"),
        text: htmlToText(html),
        ...(options.includeHtml ? { html: normalizeWikiHtml(html, this.base + "/") } : {}),
        signals: {
          strikethrough: evidence.strikethrough,
          uncertainKeywords: evidence.uncertainKeywords,
          duplicateHeadings: evidence.duplicateHeadings
        },
        inlineImages: evidence.inlineImages,
        links: evidence.links
      };
    });
  }

  async getWikiReferences(pageId: string, options: { fetch?: boolean; depth?: number } = {}): Promise<WikiReference[]> {
    const context = await this.getWikiPageContext({ pageId });
    const references = context.links
      .filter((link) => link.pageId)
      .map((link) => ({
        pageId: link.pageId,
        url: link.href,
        text: link.text,
        status: "linked" as const
      }));

    if (!options.fetch) {
      return references;
    }

    return Promise.all(
      references.map(async (reference) => {
        try {
          if (!inSite(new URL(reference.url), this.base)) return reference;
          const referenced = await this.getWikiPageContext({ pageId: reference.pageId });
          if (referenced.page.title === "没有权限" || referenced.content.text.includes("您没有查看此页面的权限")) {
            return { ...reference, status: "permission_denied" as const, title: referenced.page.title };
          }
          return {
            ...reference,
            status: "fetched" as const,
            title: referenced.page.title,
            snippet: referenced.content.text.slice(0, 500)
          };
        } catch (error) {
          if (error instanceof WikiHttpError && error.status === 404) {
            try {
              const htmlUrl = `${this.base}/pages/viewpage.action?pageId=${reference.pageId}`;
              const html = await this.http.getText(htmlUrl);
              const $ = cheerio.load(html);
              const title =
                $("#title-text").text().trim() ||
                $("h1").first().text().trim() ||
                $("title").text().replace(/\s+-\s+.*$/, "").trim() ||
                "";
              const bodyText = $.text();
              if (title === "没有权限" || bodyText.includes("您没有查看此页面的权限")) {
                return {
                  ...reference,
                  status: "permission_denied" as const,
                  title: "没有权限",
                  snippet: bodyText.slice(0, 500)
                };
              }
            } catch {
              // HTML fallback failed, fall through to not_found
            }
            return { ...reference, status: "not_found" as const, error: userFacingHttpError(error) };
          }
          return { ...reference, status: "error" as const, error: userFacingHttpError(error) };
        }
      })
    );
  }

  async getWikiAssets(
    pageId: string,
    options: { includeInlineImages?: boolean; includeAttachments?: boolean } = {}
  ): Promise<WikiAsset[]> {
    const includeInlineImages = options.includeInlineImages ?? true;
    const includeAttachments = options.includeAttachments ?? true;
    const assets: WikiAsset[] = [];

    if (includeInlineImages) {
      const context = await this.getWikiPageContext({ pageId });
      assets.push(
        ...context.inlineImages.map((image) => ({
          kind: "inline_image" as const,
          url: image.url,
          sectionTitle: image.sectionTitle,
          alt: image.alt
        }))
      );
    }

    if (includeAttachments) {
      const attachments = await this.getWikiAttachments(pageId);
      assets.push(
        ...attachments
          .filter((attachment) => attachment.downloadUrl)
          .map((attachment) => ({
            kind: "attachment" as const,
            title: attachment.title,
            id: attachment.id,
            mediaType: attachment.mediaType,
            fileSize: attachment.fileSize,
            url: attachment.downloadUrl!
          }))
      );
    }

    return assets;
  }

  async downloadWikiAsset(input: { url: string; outputDir: string }) {
    const parsed = new URL(input.url);
    if (!inSite(parsed, this.base)) {
      throw new Error("Only current site asset URLs are supported");
    }

    const { bytes, mediaType } = await this.http.getBinary(input.url);
    await mkdir(input.outputDir, { recursive: true });
    const filename = sanitizeFilename(decodeURIComponent(basename(parsed.pathname)) || "wiki-asset");
    const localPath = join(input.outputDir, filename);
    await writeFile(localPath, bytes);

    return {
      localPath,
      sourceUrl: input.url,
      mediaType,
      bytes: bytes.length
    };
  }

  async getWikiRequirementBundle(input: {
    pageId: string;
    includeComments?: boolean;
    includeReferences?: boolean;
    includeAssets?: boolean;
    referenceDepth?: number;
  }) {
    const pageContext = await this.getWikiPageContext({ pageId: input.pageId });
    const comments = input.includeComments ? await this.getWikiComments(input.pageId) : undefined;
    const references = input.includeReferences
      ? await this.getWikiReferences(input.pageId, { fetch: true, depth: input.referenceDepth ?? 1 })
      : undefined;
    const assets = input.includeAssets ? await this.getWikiAssets(input.pageId) : undefined;
    const permissionIssues = references?.filter((reference) => reference.status === "permission_denied") ?? [];

    return {
      pageContext,
      comments,
      references,
      assets,
      permissionIssues,
      evidenceSignals: pageContext.signals
    };
  }

  private async fetchRawPage(input: FetchWikiPageInput): Promise<RawPageResult> {
    if (input.url && !inSite(new URL(input.url), this.base)) throw new Error("Site mismatch");
    const pageId = input.pageId ?? (input.url ? extractPageIdFromUrl(input.url) : undefined);

    if (!pageId && !input.url) {
      throw new Error("url 与 pageId 至少提供一个");
    }

    if (pageId) {
      try {
        return await this.fetchByRest(pageId);
      } catch (error) {
        if (error instanceof WikiHttpError && (error.status === 401 || error.status === 403 || error.status === 404)) {
          throw error;
        }
        return this.fetchByHtml(input.url ?? `${this.base}/pages/viewpage.action?pageId=${pageId}`, pageId);
      }
    }

    return this.fetchByHtml(input.url!);
  }

  private async fetchByRest(pageId: string): Promise<RawPageResult> {
    const url = `${this.base}/rest/api/content/${encodeURIComponent(
      pageId
    )}?expand=body.storage,body.view,version,space`;
    const data = await this.http.getJson<ConfluenceContentResponse>(url);
    const html = data.body?.view?.value ?? data.body?.storage?.value ?? "";
    const sourceUrl = restLink(data._links?.webui ?? `/pages/viewpage.action?pageId=${pageId}`, this.base);

    return {
      title: data.title,
      pageId: data.id,
      space: data.space?.key ?? data.space?.name,
      version: data.version?.number,
      html,
      url: sourceUrl,
      source: "rest"
    };
  }

  private async fetchByHtml(url: string, knownPageId?: string): Promise<RawPageResult> {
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
      html,
      url,
      source: "html"
    };
  }
}

function sanitizeFilename(value: string): string {
  return value.replace(/[\\/:"*?<>|]+/g, "_").trim() || "wiki-asset";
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
