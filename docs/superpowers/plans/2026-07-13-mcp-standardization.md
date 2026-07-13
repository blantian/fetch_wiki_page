# MCP Server Standardization Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make the Confluence Wiki MCP server easier to validate, safer under network stalls, and ready for local Codex deployment without changing existing tool names or core response shapes.

**Architecture:** Keep the current stdio MCP architecture and the existing `ConfluenceClient` boundary. Add small helpers for tool metadata, health output, cookie-name inspection, search CQL options, and request timeout behavior.

**Tech Stack:** TypeScript, Node.js ESM, `@modelcontextprotocol/sdk`, `zod`, `undici`, `vitest`.

---

## Files And Responsibilities

- `src/cookie.ts`: continue owning Cookie environment reading and header construction; add a safe cookie-name parser.
- `src/httpClient.ts`: continue owning HTTP requests; add request timeout support through `AbortController`.
- `src/confluence.ts`: continue owning Confluence REST/HTML behavior; extend search options while preserving existing call behavior.
- `src/mcpServer.ts`: continue owning MCP tool schemas and dispatch; add `wiki_health_check`, centralize tool names for health output, and wire extended search input.
- `test/confluence.test.ts`: keep existing unit coverage and add focused tests for cookie-name parsing, search CQL options, timeout behavior, and health tool behavior.
- `README.md`: document standard MCP status, local Codex deployment, health check, and verification workflow.

## Task 1: Add Safe Cookie Name Inspection

**Files:**
- Modify: `src/cookie.ts`
- Modify: `test/confluence.test.ts`

- [ ] **Step 1: Write cookie-name tests**

Add tests to `test/confluence.test.ts` under `describe("cookie handling", ...)`:

```ts
it("extracts cookie names without exposing values", () => {
  expect(
    cookieNamesFromHeader("JSESSIONID=abc; PHPSESSID=def; ULPTOKEN=ghi; think_language=zh; **URL**=%2FAdmin")
  ).toEqual(["JSESSIONID", "PHPSESSID", "ULPTOKEN", "think_language", "**URL**"]);
});

it("ignores malformed cookie header segments when extracting names", () => {
  expect(cookieNamesFromHeader("JSESSIONID=abc; malformed; PHPSESSID=def; =empty")).toEqual([
    "JSESSIONID",
    "PHPSESSID"
  ]);
});
```

Update the import:

```ts
import { cookieNamesFromHeader, requireWikiCookie } from "../src/cookie.js";
```

- [ ] **Step 2: Run tests to confirm failure**

Run: `npm test`

Expected: fails because `cookieNamesFromHeader` is not exported.

- [ ] **Step 3: Implement cookie-name parser**

Add to `src/cookie.ts`:

```ts
export function cookieNamesFromHeader(cookie: string): string[] {
  return cookie
    .split(";")
    .map((segment) => segment.trim())
    .filter((segment) => segment.includes("="))
    .map((segment) => segment.slice(0, segment.indexOf("=")).trim())
    .filter((name) => name.length > 0);
}
```

- [ ] **Step 4: Verify tests pass**

Run: `npm test`

Expected: all tests pass.

## Task 2: Add Request Timeout Support

**Files:**
- Modify: `src/httpClient.ts`
- Modify: `test/confluence.test.ts`

- [ ] **Step 1: Write timeout parsing and error tests**

Add imports in `test/confluence.test.ts`:

```ts
import { WikiHttpClient, userFacingHttpError } from "../src/httpClient.js";
```

Add tests:

```ts
describe("wiki HTTP client", () => {
  it("maps abort errors to a clear timeout message", () => {
    expect(userFacingHttpError(new Error("The operation was aborted"))).toBe("网络异常：Wiki 请求超时");
  });

  it("uses a positive custom timeout from constructor options", () => {
    const client = new WikiHttpClient("JSESSIONID=abc", { timeoutMs: 1234 });
    expect(client.timeoutMs).toBe(1234);
  });

  it("falls back to the default timeout for invalid constructor options", () => {
    const client = new WikiHttpClient("JSESSIONID=abc", { timeoutMs: 0 });
    expect(client.timeoutMs).toBe(15000);
  });
});
```

- [ ] **Step 2: Run tests to confirm failure**

Run: `npm test`

Expected: fails because `WikiHttpClient` has no options or public timeout property and abort mapping is absent.

- [ ] **Step 3: Implement timeout options**

Modify `src/httpClient.ts`:

```ts
const DEFAULT_TIMEOUT_MS = 15000;

export interface WikiHttpClientOptions {
  timeoutMs?: number;
}

function normalizeTimeoutMs(value: number | undefined): number {
  return Number.isInteger(value) && value > 0 ? value : DEFAULT_TIMEOUT_MS;
}
```

Change constructor:

```ts
export class WikiHttpClient {
  readonly timeoutMs: number;

  constructor(
    private readonly cookie?: string,
    options: WikiHttpClientOptions = {}
  ) {
    this.timeoutMs = normalizeTimeoutMs(options.timeoutMs ?? timeoutFromEnv());
  }
```

Add:

```ts
function timeoutFromEnv(): number | undefined {
  const raw = process.env.WIKI_REQUEST_TIMEOUT_MS;
  if (!raw) {
    return undefined;
  }

  const parsed = Number(raw);
  return Number.isInteger(parsed) ? parsed : undefined;
}
```

Wrap `fetch` in `request` with `AbortController`:

```ts
const controller = new AbortController();
const timeout = setTimeout(() => controller.abort(), this.timeoutMs);

try {
  response = await fetch(url, {
    method: "GET",
    headers: wikiHeaders(this.cookie ?? requireWikiCookie(), accept),
    redirect: "follow",
    signal: controller.signal
  });
} catch (error) {
  throw new Error(error instanceof Error ? error.message : String(error));
} finally {
  clearTimeout(timeout);
}
```

Update `userFacingHttpError` before the generic network return:

```ts
if (error.message.includes("aborted") || error.message.includes("AbortError")) {
  return "网络异常：Wiki 请求超时";
}
```

- [ ] **Step 4: Verify tests pass**

Run: `npm test`

Expected: all tests pass.

## Task 3: Extend Search Options

**Files:**
- Modify: `src/confluence.ts`
- Modify: `src/mcpServer.ts`
- Modify: `test/confluence.test.ts`

- [ ] **Step 1: Write CQL-building tests**

Add tests in `test/confluence.test.ts`:

```ts
import { buildSearchCql } from "../src/confluence.js";
```

```ts
describe("confluence search CQL", () => {
  it("searches text by default", () => {
    expect(buildSearchCql({ keyword: "绘本" })).toBe('text~"绘本"');
  });

  it("supports title-only search", () => {
    expect(buildSearchCql({ keyword: "绘本", titleOnly: true })).toBe('title~"绘本"');
  });

  it("supports space restriction", () => {
    expect(buildSearchCql({ keyword: "绘本", space: "ATAP" })).toBe('text~"绘本" AND space="ATAP"');
  });

  it("escapes quotes in keyword and space", () => {
    expect(buildSearchCql({ keyword: 'a"b', space: 'A"T' })).toBe('text~"a\\"b" AND space="A\\"T"');
  });
});
```

- [ ] **Step 2: Run tests to confirm failure**

Run: `npm test`

Expected: fails because `buildSearchCql` is not exported.

- [ ] **Step 3: Add search option types and CQL builder**

In `src/confluence.ts`, add:

```ts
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
```

Change `searchWiki` to accept both the existing call shape and the new object shape:

```ts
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
```

- [ ] **Step 4: Wire MCP schema**

In `src/mcpServer.ts`, extend `searchWikiSchema`:

```ts
const searchWikiSchema = z.object({
  keyword: z.string().min(1),
  limit: z.number().int().min(1).max(50).default(10),
  space: z.string().min(1).optional(),
  titleOnly: z.boolean().default(false)
});
```

Extend the `search_wiki` tool input schema with `space` and `titleOnly` descriptions.

Change dispatch:

```ts
return jsonToolResult(await client.searchWiki(input));
```

- [ ] **Step 5: Verify tests and build**

Run: `npm test`

Expected: all tests pass.

Run: `npm run build`

Expected: TypeScript build passes.

## Task 4: Add `wiki_health_check`

**Files:**
- Modify: `src/mcpServer.ts`
- Modify: `test/confluence.test.ts`

- [ ] **Step 1: Write MCP health tests**

Test the pure `wikiHealthPayload` helper. Do not spend time wiring a full stdio transport integration test for this task.

Add helper tests:

```ts
import { wikiHealthPayload } from "../src/mcpServer.js";
```

```ts
describe("MCP health payload", () => {
  it("reports configured cookie names without values", () => {
    expect(
      wikiHealthPayload({
        WIKI_COOKIE: "JSESSIONID=abc; PHPSESSID=def; ULPTOKEN=ghi"
      })
    ).toEqual({
      configured: true,
      baseUrl: "https://wiki.imgo.tv",
      cookieNames: ["JSESSIONID", "PHPSESSID", "ULPTOKEN"],
      sdk: "stdio",
      tools: ["fetch_wiki_page", "search_wiki", "get_wiki_attachments", "wiki_health_check"]
    });
  });

  it("reports missing cookie without throwing", () => {
    expect(wikiHealthPayload({})).toEqual({
      configured: false,
      baseUrl: "https://wiki.imgo.tv",
      cookieNames: [],
      sdk: "stdio",
      tools: ["fetch_wiki_page", "search_wiki", "get_wiki_attachments", "wiki_health_check"]
    });
  });
});
```

- [ ] **Step 2: Run tests to confirm failure**

Run: `npm test`

Expected: fails because `wikiHealthPayload` does not exist.

- [ ] **Step 3: Implement health helper and tool**

In `src/mcpServer.ts`, import:

```ts
import { cookieNamesFromHeader, type EnvLike } from "./cookie.js";
import { WIKI_BASE_URL } from "./confluence.js";
```

Add:

```ts
const TOOL_NAMES = ["fetch_wiki_page", "search_wiki", "get_wiki_attachments", "wiki_health_check"] as const;

export function wikiHealthPayload(env: EnvLike = process.env) {
  const cookie = env.WIKI_COOKIE?.trim();

  return {
    configured: Boolean(cookie),
    baseUrl: WIKI_BASE_URL,
    cookieNames: cookie ? cookieNamesFromHeader(cookie) : [],
    sdk: "stdio",
    tools: [...TOOL_NAMES]
  };
}
```

Add the `wiki_health_check` tool to `ListToolsRequestSchema` output.

Add dispatch before unknown-tool handling:

```ts
if (name === "wiki_health_check") {
  return jsonToolResult(wikiHealthPayload());
}
```

- [ ] **Step 4: Verify tests and build**

Run: `npm test`

Expected: all tests pass.

Run: `npm run build`

Expected: TypeScript build passes.

## Task 5: Update README For Local Codex Deployment

**Files:**
- Modify: `README.md`

- [ ] **Step 1: Add standard status section**

Add a short section after the title:

```md
## 标准 MCP 状态

这是一个 stdio transport 的 MCP Server，基于 `@modelcontextprotocol/sdk` 注册 `tools/list` 和 `tools/call`，适合本地 Codex、Claude Desktop 等 MCP Client 使用。当前不提供 HTTP/SSE transport。
```

- [ ] **Step 2: Document new tools and options**

Update the feature list:

```md
- `wiki_health_check`：本地检查 Cookie 是否配置、列出 Cookie 名称和工具清单，不访问网络。
- `search_wiki` 支持 `space` 和 `titleOnly` 可选参数，便于缩小搜索范围。
- 支持 `WIKI_REQUEST_TIMEOUT_MS` 配置 Wiki 请求超时时间，默认 15000ms。
```

- [ ] **Step 3: Add Codex deployment workflow**

Add:

````md
## 本地部署给 Codex 使用

1. 安装依赖并验证：

```bash
npm install
npm test
npm run build
```

2. 在 Codex MCP 配置中添加：

```json
{
  "mcpServers": {
    "wiki-imgo": {
      "command": "node",
      "args": ["/Users/buluesky/mcp/fetch_wiki_page/dist/index.js"],
      "env": {
        "WIKI_COOKIE": "JSESSIONID=xxx; PHPSESSID=xxx; ULPTOKEN=xxx; think_language=zh; **URL**=xxx",
        "WIKI_REQUEST_TIMEOUT_MS": "15000"
      }
    }
  }
}
```

3. 重启或刷新 Codex 的 MCP 连接。
4. 先调用 `wiki_health_check`，确认 `configured: true`。
5. 再调用 `search_wiki`：

```json
{
  "keyword": "绘本",
  "limit": 3,
  "space": "ATAP"
}
```
````

- [ ] **Step 4: Verify docs and build**

Run: `npm test`

Expected: all tests pass.

Run: `npm run build`

Expected: TypeScript build passes.

## Task 6: Final Scope Check And Commit

**Files:**
- Review all changed files.

- [ ] **Step 1: Check diff**

Run: `git diff -- src test README.md package.json package-lock.json tsconfig.json vitest.config.ts`

Expected:
- Only planned files changed.
- No Cookie values appear.
- Existing tool names are unchanged.
- No unrelated formatting churn.

- [ ] **Step 2: Run final verification**

Run: `npm test`

Expected: all tests pass.

Run: `npm run build`

Expected: build passes.

- [ ] **Step 3: Commit scoped changes**

```bash
git add src/cookie.ts src/httpClient.ts src/confluence.ts src/mcpServer.ts test/confluence.test.ts README.md
git commit -m "feat(mcp): standardize local wiki server"
```

Expected: one scoped commit. If the repository is intentionally uncommitted, report the staged/commit state instead of mixing unrelated files.
