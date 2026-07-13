# Wiki Evidence API Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add deterministic Wiki evidence APIs to `fetch_wiki_page` so coding agents can retrieve structured Wiki data and reason outside the MCP server.

**Architecture:** Keep the existing TypeScript stdio MCP server. Add small extraction helpers for page structure, signals, comments, references, assets, and Cookie file loading; expose them through new MCP tools while preserving all existing tools.

**Tech Stack:** TypeScript, Node.js ESM, `@modelcontextprotocol/sdk`, `zod`, `undici`, `cheerio`, `turndown`, `vitest`.

---

## Boundaries

This project only maintains `/Users/buluesky/mcp/fetch_wiki_page`.

Do not modify `/Users/buluesky/mcp/lanhu-mcp`.

The new code must not perform requirement reasoning. It must return evidence only:

- It may return strikethrough text.
- It may return uncertainty keyword matches.
- It may return comment text.
- It may return permission-denied references.
- It must not decide whether a requirement is active, deprecated, or should be implemented.

## Files And Responsibilities

- Modify `src/cookie.ts`: add `WIKI_COOKIE_FILE` support and safe Cookie source metadata.
- Modify `src/httpClient.ts`: keep request behavior, use dynamic Cookie resolution on every request.
- Modify `src/markdown.ts`: add deterministic HTML extraction helpers for headings, sections, tables, links, images, strikethrough, uncertainty keywords, and duplicate headings.
- Modify `src/confluence.ts`: add evidence API methods for page context, comments, references, assets, and downloads.
- Modify `src/mcpServer.ts`: expose new MCP tools and schemas.
- Modify `test/confluence.test.ts`: add focused unit tests for helper behavior and MCP payload helpers.
- Modify `README.md`: document Evidence API tools, dynamic Cookie files, and Lanhu collaboration workflow.
- Create `prompt/2026-07-13-wiki-evidence-api-claude-code-summary.md` during implementation completion.

## Task 1: Add Dynamic Cookie File Support

**Files:**
- Modify: `src/cookie.ts`
- Modify: `src/httpClient.ts`
- Modify: `src/mcpServer.ts`
- Test: `test/confluence.test.ts`

- [ ] **Step 1: Write Cookie source tests**

Add imports:

```ts
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cookieSourceInfo, requireWikiCookie } from "../src/cookie.js";
```

Add tests under `describe("cookie handling", ...)`:

```ts
it("reads WIKI_COOKIE_FILE before WIKI_COOKIE", () => {
  const dir = mkdtempSync(join(tmpdir(), "wiki-cookie-"));
  const file = join(dir, "cookie.txt");
  writeFileSync(file, "JSESSIONID=file; PHPSESSID=file2\n");

  try {
    expect(
      requireWikiCookie({
        WIKI_COOKIE_FILE: file,
        WIKI_COOKIE: "JSESSIONID=env"
      })
    ).toBe("JSESSIONID=file; PHPSESSID=file2");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it("reports cookie source metadata without values", () => {
  expect(
    cookieSourceInfo({
      WIKI_COOKIE: "JSESSIONID=abc; PHPSESSID=def"
    })
  ).toEqual({
    configured: true,
    cookieSource: "env",
    cookieFile: undefined,
    cookieNames: ["JSESSIONID", "PHPSESSID"]
  });
});

it("reports unreadable cookie files as missing", () => {
  expect(
    cookieSourceInfo({
      WIKI_COOKIE_FILE: "/path/that/does/not/exist"
    })
  ).toEqual({
    configured: false,
    cookieSource: "missing",
    cookieFile: "/path/that/does/not/exist",
    cookieNames: []
  });
});
```

- [ ] **Step 2: Run tests to verify failure**

Run: `npm test`

Expected: fails because `cookieSourceInfo` and file loading are not implemented.

- [ ] **Step 3: Implement Cookie source helpers**

In `src/cookie.ts`, add Node imports:

```ts
import { readFileSync } from "node:fs";
```

Add:

```ts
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
```

Change `requireWikiCookie`:

```ts
export function requireWikiCookie(env: EnvLike = process.env): string {
  const cookie = resolveWikiCookie(env);

  if (!cookie) {
    throw new Error(
      "WIKI_COOKIE is not configured. Set WIKI_COOKIE_FILE or WIKI_COOKIE to a standard Cookie header string, for example: JSESSIONID=xxx; PHPSESSID=xxx; ULPTOKEN=xxx; think_language=zh"
    );
  }

  return cookie;
}
```

- [ ] **Step 4: Update health payload**

In `src/mcpServer.ts`, import `cookieSourceInfo` and use it:

```ts
import { cookieSourceInfo, type EnvLike } from "./cookie.js";
```

Change `wikiHealthPayload`:

```ts
export function wikiHealthPayload(env: EnvLike = process.env) {
  const cookieInfo = cookieSourceInfo(env);

  return {
    configured: cookieInfo.configured,
    baseUrl: WIKI_BASE_URL,
    cookieSource: cookieInfo.cookieSource,
    cookieFile: cookieInfo.cookieFile,
    cookieNames: cookieInfo.cookieNames,
    sdk: "stdio",
    tools: [...TOOL_NAMES]
  };
}
```

- [ ] **Step 5: Verify tests**

Run: `npm test`

Expected: all tests pass after updating existing health tests to expect `cookieSource` and `cookieFile`.

## Task 2: Add Deterministic Evidence Extraction Helpers

**Files:**
- Modify: `src/markdown.ts`
- Test: `test/confluence.test.ts`

- [ ] **Step 1: Write extraction tests**

Add imports:

```ts
import {
  extractWikiEvidence,
  htmlToMarkdown,
  htmlToText,
  referencedPageIds
} from "../src/markdown.js";
```

Add tests:

```ts
it("extracts headings, duplicate headings, links, images, strikethrough, and uncertainty keywords", () => {
  const evidence = extractWikiEvidence(`
    <div id="main-content">
      <h1>绘本</h1>
      <h2>接口定义</h2>
      <h2>接口定义</h2>
      <p><s>旧广告跳过逻辑</s></p>
      <p>获取接口是否支持分页需技术评估，终端识别待定。</p>
      <p><img src="/download/attachments/1/a.png" alt="原型图"></p>
      <p><a href="/pages/viewpage.action?pageId=123">引用页</a></p>
    </div>`,
    "https://wiki.imgo.tv/pages/viewpage.action?pageId=1"
  );

  expect(evidence.headings.map((heading) => heading.text)).toEqual(["绘本", "接口定义", "接口定义"]);
  expect(evidence.duplicateHeadings).toEqual(["接口定义"]);
  expect(evidence.strikethrough.map((item) => item.text)).toEqual(["旧广告跳过逻辑"]);
  expect(evidence.uncertainKeywords.map((item) => item.keyword)).toEqual(["是否", "需技术评估", "待定"]);
  expect(evidence.inlineImages[0].url).toBe("https://wiki.imgo.tv/download/attachments/1/a.png");
  expect(evidence.links[0].pageId).toBe("123");
});
```

- [ ] **Step 2: Run tests to verify failure**

Run: `npm test`

Expected: fails because `extractWikiEvidence` is missing.

- [ ] **Step 3: Implement evidence extraction**

In `src/markdown.ts`, add exported interfaces:

```ts
export interface WikiHeading {
  level: number;
  text: string;
}

export interface WikiTextSignal {
  text: string;
  tagName?: string;
}

export interface WikiKeywordSignal {
  keyword: string;
  text: string;
}

export interface WikiLink {
  text: string;
  href: string;
  pageId?: string;
}

export interface WikiInlineImage {
  url: string;
  alt?: string;
  sectionTitle?: string;
}

export interface WikiTable {
  headers: string[];
  rows: string[][];
}

export interface WikiEvidence {
  headings: WikiHeading[];
  duplicateHeadings: string[];
  strikethrough: WikiTextSignal[];
  uncertainKeywords: WikiKeywordSignal[];
  links: WikiLink[];
  inlineImages: WikiInlineImage[];
  tables: WikiTable[];
}
```

Add implementation:

```ts
const UNCERTAIN_KEYWORDS = ["待定", "需技术评估", "考虑", "暂定", "后续", "是否", "确认", "评估", "去掉", "无该需求"];

function normalizeText(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

export function extractWikiEvidence(html: string, sourceUrl = WIKI_BASE_URL): WikiEvidence {
  const $ = cheerio.load(normalizeWikiHtml(html, sourceUrl));
  const headings: WikiHeading[] = [];
  const headingCounts = new Map<string, number>();

  $("h1,h2,h3,h4,h5,h6").each((_, element) => {
    const text = normalizeText($(element).text());
    if (!text) {
      return;
    }
    headings.push({ level: Number(element.tagName.slice(1)), text });
    headingCounts.set(text, (headingCounts.get(text) ?? 0) + 1);
  });

  const strikethrough: WikiTextSignal[] = [];
  $("del,s,strike,[style*='line-through']").each((_, element) => {
    const text = normalizeText($(element).text());
    if (text) {
      strikethrough.push({ text, tagName: element.tagName });
    }
  });

  const pageText = normalizeText($.text());
  const uncertainKeywords: WikiKeywordSignal[] = [];
  for (const keyword of UNCERTAIN_KEYWORDS) {
    let index = pageText.indexOf(keyword);
    while (index >= 0) {
      const start = Math.max(0, index - 30);
      const end = Math.min(pageText.length, index + keyword.length + 30);
      uncertainKeywords.push({ keyword, text: pageText.slice(start, end) });
      index = pageText.indexOf(keyword, index + keyword.length);
    }
  }

  const links: WikiLink[] = [];
  $("a[href]").each((_, element) => {
    const href = $(element).attr("href");
    if (!href) {
      return;
    }
    const absoluteHref = wikiAbsoluteUrl(href, sourceUrl);
    links.push({
      text: normalizeText($(element).text()),
      href: absoluteHref,
      pageId: absoluteHref.match(/[?&]pageId=(\d+)/)?.[1]
    });
  });

  const inlineImages: WikiInlineImage[] = [];
  let currentSection = "";
  $("h1,h2,h3,h4,h5,h6,img").each((_, element) => {
    if (element.tagName.toLowerCase() === "img") {
      const src = $(element).attr("src");
      if (src) {
        inlineImages.push({
          url: wikiAbsoluteUrl(src, sourceUrl),
          alt: $(element).attr("alt"),
          sectionTitle: currentSection || undefined
        });
      }
      return;
    }
    currentSection = normalizeText($(element).text());
  });

  const tables: WikiTable[] = [];
  $("table").each((_, table) => {
    const rows: string[][] = [];
    $(table)
      .find("tr")
      .each((__, row) => {
        const cells = $(row)
          .find("th,td")
          .map((___, cell) => normalizeText($(cell).text()))
          .get();
        if (cells.length > 0) {
          rows.push(cells);
        }
      });

    if (rows.length > 0) {
      tables.push({ headers: rows[0], rows: rows.slice(1) });
    }
  });

  return {
    headings,
    duplicateHeadings: [...headingCounts.entries()].filter(([, count]) => count > 1).map(([text]) => text),
    strikethrough,
    uncertainKeywords,
    links,
    inlineImages,
    tables
  };
}
```

- [ ] **Step 4: Verify tests**

Run: `npm test`

Expected: all tests pass.

## Task 3: Add Page Context, Comments, References, Assets, and Bundle Methods

**Files:**
- Modify: `src/confluence.ts`
- Test: `test/confluence.test.ts`

- [ ] **Step 1: Add public types**

In `src/confluence.ts`, import evidence types:

```ts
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
```

Add interfaces:

```ts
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
```

- [ ] **Step 2: Add page context method**

Implement:

```ts
async getWikiPageContext(input: FetchWikiPageInput & { includeHtml?: boolean }): Promise<WikiPageContext> {
  const pageId = input.pageId ?? (input.url ? extractPageIdFromUrl(input.url) : undefined);
  const sourceUrl = input.url ?? `${WIKI_BASE_URL}/pages/viewpage.action?pageId=${pageId}`;
  const result = await this.fetchRawPage(input);
  const evidence = extractWikiEvidence(result.html, sourceUrl);

  return {
    page: {
      title: result.title,
      pageId: result.pageId,
      space: result.space,
      version: result.version,
      url: result.url,
      source: result.source
    },
    content: {
      markdown: htmlToMarkdown(result.html, result.url),
      text: htmlToText(result.html),
      ...(input.includeHtml ? { html: normalizeWikiHtml(result.html, result.url) } : {})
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
    referencedPageIds: referencedPageIds(result.html)
  };
}
```

To support this, factor existing REST/HTML fetching into a private `fetchRawPage` that returns `{ title, pageId, space, version, html, url, source }`. Keep `fetchWikiPage` behavior unchanged by converting this raw result as it does today.

- [ ] **Step 3: Add comments method**

Add internal response type:

```ts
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
```

Add method:

```ts
async getWikiComments(pageId: string, options: { limit?: number; includeHtml?: boolean } = {}): Promise<WikiComment[]> {
  const limit = options.limit ?? 100;
  const url = `${WIKI_BASE_URL}/rest/api/content/${encodeURIComponent(pageId)}/child/comment?expand=body.storage,body.view,version,history&limit=${limit}`;
  const data = await this.http.getJson<ConfluenceCommentResponse>(url);

  return (data.results ?? []).map((comment) => {
    const html = comment.body?.view?.value ?? comment.body?.storage?.value ?? "";
    const evidence = extractWikiEvidence(html, `${WIKI_BASE_URL}/pages/viewpage.action?pageId=${pageId}`);
    return {
      commentId: comment.id,
      author: comment.history?.createdBy?.displayName,
      createdDate: comment.history?.createdDate,
      version: comment.version?.number,
      markdown: htmlToMarkdown(html),
      text: htmlToText(html),
      ...(options.includeHtml ? { html: normalizeWikiHtml(html) } : {}),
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
```

- [ ] **Step 4: Add references method**

Add:

```ts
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
          return { ...reference, status: "not_found" as const, error: userFacingHttpError(error) };
        }
        return { ...reference, status: "error" as const, error: userFacingHttpError(error) };
      }
    })
  );
}
```

Do not implement recursive depth beyond one hop in this first pass. Accept `depth` in schema but cap it to `1` internally and document that deeper traversal is reserved for a future change.

- [ ] **Step 5: Add assets and bundle methods**

Add:

```ts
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
```

- [ ] **Step 6: Add download method**

Add Node imports:

```ts
import { mkdir, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
```

Add method:

```ts
async downloadWikiAsset(input: { url: string; outputDir: string }) {
  const parsed = new URL(input.url);
  if (parsed.hostname !== "wiki.imgo.tv") {
    throw new Error("Only wiki.imgo.tv asset URLs are supported");
  }

  const response = await this.http.getBinary(input.url);
  await mkdir(input.outputDir, { recursive: true });
  const filename = sanitizeFilename(decodeURIComponent(basename(parsed.pathname)) || "wiki-asset");
  const localPath = join(input.outputDir, filename);
  await writeFile(localPath, response.bytes);

  return {
    localPath,
    sourceUrl: input.url,
    mediaType: response.mediaType,
    bytes: response.bytes.length
  };
}
```

Also add `getBinary` to `WikiHttpClient`:

```ts
async getBinary(url: string): Promise<{ bytes: Buffer; mediaType?: string }> {
  const response = await this.request(url, "html");
  return {
    bytes: Buffer.from(await response.arrayBuffer()),
    mediaType: response.headers.get("content-type") ?? undefined
  };
}
```

Add helper:

```ts
function sanitizeFilename(value: string): string {
  return value.replace(/[\\/:"*?<>|]+/g, "_").trim() || "wiki-asset";
}
```

- [ ] **Step 7: Verify build**

Run: `npm test`

Expected: all tests pass.

Run: `npm run build`

Expected: TypeScript build passes.

## Task 4: Expose MCP Tools

**Files:**
- Modify: `src/mcpServer.ts`
- Test: `test/confluence.test.ts`

- [ ] **Step 1: Add tool schemas**

Add:

```ts
const getWikiPageContextSchema = z
  .object({
    url: z.string().url().optional(),
    pageId: z.string().min(1).optional(),
    includeHtml: z.boolean().default(false)
  })
  .refine((input) => input.url || input.pageId, "url 与 pageId 至少提供一个");

const getWikiCommentsSchema = z.object({
  pageId: z.string().min(1),
  limit: z.number().int().min(1).max(100).default(100),
  includeHtml: z.boolean().default(false)
});

const getWikiReferencesSchema = z.object({
  pageId: z.string().min(1),
  fetch: z.boolean().default(false),
  depth: z.number().int().min(1).max(2).default(1)
});

const getWikiAssetsSchema = z.object({
  pageId: z.string().min(1),
  includeInlineImages: z.boolean().default(true),
  includeAttachments: z.boolean().default(true)
});

const downloadWikiAssetSchema = z.object({
  url: z.string().url(),
  outputDir: z.string().min(1)
});

const getWikiRequirementBundleSchema = z.object({
  pageId: z.string().min(1),
  includeComments: z.boolean().default(true),
  includeReferences: z.boolean().default(true),
  includeAssets: z.boolean().default(true),
  referenceDepth: z.number().int().min(1).max(2).default(1)
});
```

- [ ] **Step 2: Extend tool list**

Extend `TOOL_NAMES`:

```ts
const TOOL_NAMES = [
  "fetch_wiki_page",
  "search_wiki",
  "get_wiki_attachments",
  "wiki_health_check",
  "get_wiki_page_context",
  "get_wiki_comments",
  "get_wiki_references",
  "get_wiki_assets",
  "download_wiki_asset",
  "get_wiki_requirement_bundle"
] as const;
```

Add tool definitions in `ListToolsRequestSchema`. Descriptions must say evidence/data only. Example:

```ts
{
  name: "get_wiki_page_context",
  description: "获取 Wiki 页面证据上下文：正文、标题结构、表格、链接、图片、删除线和不确定关键词信号。不做需求裁决。",
  inputSchema: {
    type: "object",
    properties: {
      url: { type: "string" },
      pageId: { type: "string" },
      includeHtml: { type: "boolean", default: false }
    },
    anyOf: [{ required: ["url"] }, { required: ["pageId"] }]
  }
}
```

- [ ] **Step 3: Add dispatch**

Add branches:

```ts
if (name === "get_wiki_page_context") {
  const input = getWikiPageContextSchema.parse(args ?? {});
  return jsonToolResult(await client.getWikiPageContext(input));
}

if (name === "get_wiki_comments") {
  const input = getWikiCommentsSchema.parse(args ?? {});
  return jsonToolResult(await client.getWikiComments(input.pageId, input));
}

if (name === "get_wiki_references") {
  const input = getWikiReferencesSchema.parse(args ?? {});
  return jsonToolResult(await client.getWikiReferences(input.pageId, input));
}

if (name === "get_wiki_assets") {
  const input = getWikiAssetsSchema.parse(args ?? {});
  return jsonToolResult(await client.getWikiAssets(input.pageId, input));
}

if (name === "download_wiki_asset") {
  const input = downloadWikiAssetSchema.parse(args ?? {});
  return jsonToolResult(await client.downloadWikiAsset(input));
}

if (name === "get_wiki_requirement_bundle") {
  const input = getWikiRequirementBundleSchema.parse(args ?? {});
  return jsonToolResult(await client.getWikiRequirementBundle(input));
}
```

- [ ] **Step 4: Update tests**

Update health payload expected `tools` list to include all new tools. Add a test for `wikiHealthPayload` with `WIKI_COOKIE_FILE` metadata.

- [ ] **Step 5: Verify**

Run: `npm test`

Expected: all tests pass.

Run: `npm run build`

Expected: TypeScript build passes.

## Task 5: Update README and Add Agent Prompt Template

**Files:**
- Modify: `README.md`
- Create: `prompt/wiki-lanhu-feature-implementation-prompt.md`

- [ ] **Step 1: Update README Cookie section**

Add `WIKI_COOKIE_FILE` as recommended:

```md
推荐使用动态 Cookie 文件：

```bash
mkdir -p ~/.config/wiki-imgo
printf '%s\n' 'JSESSIONID=xxx; PHPSESSID=xxx; ULPTOKEN=xxx; think_language=zh; **URL**=xxx' > ~/.config/wiki-imgo/cookie.txt
chmod 600 ~/.config/wiki-imgo/cookie.txt
```

Codex MCP 配置中使用：

```json
"env": {
  "WIKI_COOKIE_FILE": "/Users/buluesky/.config/wiki-imgo/cookie.txt",
  "WIKI_REQUEST_TIMEOUT_MS": "15000"
}
```
```

- [ ] **Step 2: Document Evidence API tools**

Add a section:

```md
## Wiki Evidence API

这些工具只返回证据，不判断需求是否应该实现。需求取舍由 Codex、Claude Code 或其他 coding agent 完成。

- `get_wiki_page_context`
- `get_wiki_comments`
- `get_wiki_references`
- `get_wiki_assets`
- `download_wiki_asset`
- `get_wiki_requirement_bundle`
```

- [ ] **Step 3: Document Lanhu collaboration**

Add:

```md
## 与 lanhu-mcp 协同

本项目不调用也不修改 `lanhu-mcp`。推荐 coding agent 工作流：

1. 使用本 MCP 获取 Wiki evidence bundle。
2. 模型从证据中识别 Lanhu URL、设计名或页面关键词。
3. 使用 `lanhu-mcp` 获取设计图、HTML/CSS 和切图。
4. 模型生成 `implementation-context.md`。
5. coding agent 根据需求证据和设计证据实现。
```

- [ ] **Step 4: Create agent prompt template**

Create `prompt/wiki-lanhu-feature-implementation-prompt.md`:

```md
# Wiki + Lanhu Feature Implementation Prompt

## Role

You are a coding agent. Wiki MCP and Lanhu MCP are evidence providers only. You perform reasoning and implementation.

## Required Workflow

1. Call `wiki_health_check`.
2. Call `get_wiki_requirement_bundle`.
3. Inspect `signals.strikethrough`, `signals.uncertainKeywords`, `comments`, `references`, `permissionIssues`, and `assets`.
4. List open questions before implementation if evidence is uncertain or inaccessible.
5. Call Lanhu MCP tools only after Wiki evidence suggests relevant design sources or the user provides a Lanhu URL.
6. Generate `implementation-context.md`.
7. Implement only after the context separates active decisions from raw evidence.

## Evidence Rules

- Do not implement strikethrough evidence unless explicitly instructed.
- Do not treat uncertainty keywords as final requirements.
- Do not silently ignore permission-denied references.
- Do not let comments automatically override body text.
- Use Wiki for business logic evidence.
- Use Lanhu for visual design evidence.
- Do not keep remote Wiki or Lanhu asset URLs in production code unless the project explicitly allows that.

## Completion Report

Report changed files, evidence used, open questions, verification commands, and remaining risks.
```

- [ ] **Step 5: Verify docs and build**

Run: `npm test`

Expected: all tests pass.

Run: `npm run build`

Expected: build passes.

## Task 6: Final Verification and Commit

**Files:**
- Review all changed files.

- [ ] **Step 1: Scope check**

Run:

```bash
git diff -- src test README.md prompt package.json package-lock.json tsconfig.json vitest.config.ts
```

Expected:

- Only planned files changed.
- No real Cookie values appear.
- No files under `/Users/buluesky/mcp/lanhu-mcp` changed.
- Existing tool names remain compatible.

- [ ] **Step 2: Verification**

Run:

```bash
npm test
npm run build
```

Expected:

- `npm test` passes.
- `npm run build` passes.

- [ ] **Step 3: Commit**

Run:

```bash
git add src/cookie.ts src/httpClient.ts src/markdown.ts src/confluence.ts src/mcpServer.ts test/confluence.test.ts README.md prompt/wiki-lanhu-feature-implementation-prompt.md
git commit -m "feat(wiki): expose requirement evidence APIs"
```

Do not push unless explicitly instructed.

- [ ] **Step 4: Completion summary**

Write `prompt/2026-07-13-wiki-evidence-api-claude-code-summary.md` with:

- Changed files.
- Implemented tools.
- Verification command output.
- Confirmation that lanhu-mcp was not modified.
- Cookie safety check.
- Commit hash and push status.

