# MCP Server Standardization Design

## Background

This repository is a TypeScript MCP server for reading internal Confluence pages from `https://wiki.imgo.tv` with cookie authentication. It already exposes tools over stdio and can be used by MCP clients, but it needs a small standardization pass before being treated as a reliable local Codex dependency.

## Current Assessment

The project is a valid MCP stdio server in the practical sense:

- `src/index.ts` starts a `StdioServerTransport`.
- `src/mcpServer.ts` registers MCP `tools/list` and `tools/call` handlers through `@modelcontextprotocol/sdk`.
- Tools are described with JSON schemas and validated with `zod`.
- Tool calls return MCP text content and preserve process stability on most user-facing errors.
- `package.json` exposes a `bin` entry and build/test scripts.

It is not yet polished as a local production MCP server:

- Tool results are JSON string blobs instead of reusable result helpers with consistent metadata.
- There is no health/config inspection tool for quick Codex-side diagnosis.
- Search cannot be scoped by space or title, making broad wiki search noisier than needed.
- HTTP requests have no timeout, so a hung Wiki request can stall a tool call.
- README does not include an end-to-end local Codex deployment workflow with verification.
- Generated build output is present in the working tree even though `dist/` is ignored, which can confuse handoff and review.

## Goals

- Keep existing tool names and response shapes compatible.
- Make local deployment into Codex straightforward and verifiable.
- Add lightweight operational tools and options without changing the core Confluence fetching behavior.
- Improve HTTP resilience with timeout handling.
- Expand tests around MCP tool registration, new options, and timeout/error behavior.

## Non-Goals

- Do not add OAuth, token refresh, browser cookie import, or any credential persistence feature.
- Do not change the Wiki base URL unless explicitly configured in a later task.
- Do not replace stdio transport with SSE or HTTP.
- Do not change existing public tool names: `fetch_wiki_page`, `search_wiki`, `get_wiki_attachments`.
- Do not change current default output format, Markdown conversion behavior, or existing error message wording unless required for new timeout handling.

## Public Contract

### Existing Tools

`fetch_wiki_page`

- Inputs remain `url?: string`, `pageId?: string`, `format?: "markdown" | "html" | "text"`.
- At least one of `url` or `pageId` is still required.
- Output remains a JSON text payload containing title, pageId, space, version, format, body, referencedPageIds, and source.

`search_wiki`

- Existing inputs remain `keyword: string` and `limit?: number`.
- Add optional `space?: string` to restrict CQL with `space="<SPACE>"`.
- Add optional `titleOnly?: boolean`; when true, use `title~"<keyword>"` instead of `text~"<keyword>"`.
- Output remains an array of `{ title, pageId, url, space? }`.

`get_wiki_attachments`

- Inputs and output remain unchanged.

### New Tool

`wiki_health_check`

- Inputs: none.
- Output JSON text payload:

```json
{
  "configured": true,
  "baseUrl": "https://wiki.imgo.tv",
  "cookieNames": ["JSESSIONID", "PHPSESSID", "ULPTOKEN", "think_language", "**URL**"],
  "sdk": "stdio",
  "tools": ["fetch_wiki_page", "search_wiki", "get_wiki_attachments", "wiki_health_check"]
}
```

- `configured` is false when `WIKI_COOKIE` is missing or blank.
- `cookieNames` contains only cookie names, never cookie values.
- This tool must not perform a network request. It is a local configuration sanity check.

## Configuration

Continue using `WIKI_COOKIE` as the only required environment variable. Real Cookie values must remain outside source files.

Add optional `WIKI_REQUEST_TIMEOUT_MS`:

- Default: `15000`.
- Must be parsed as a positive integer.
- Invalid or non-positive values fall back to the default.
- Timeout failures should return a structured user-facing error through the existing MCP error path.

## Error Behavior

- Missing `WIKI_COOKIE` still returns the existing user-facing configuration error.
- HTTP 401/403 still maps to Cookie invalid/no permission.
- HTTP 404 still maps to page not found.
- Network exceptions continue to be wrapped as user-facing network errors.
- Timeout should map to a clear network error, for example `网络异常：Wiki 请求超时`.

## Local Codex Deployment Contract

README must include a Codex MCP configuration that points to the built `dist/index.js`:

```json
{
  "mcpServers": {
    "wiki-imgo": {
      "command": "node",
      "args": ["/Users/buluesky/mcp/fetch_wiki_page/dist/index.js"],
      "env": {
        "WIKI_COOKIE": "JSESSIONID=xxx; PHPSESSID=xxx; ULPTOKEN=xxx; think_language=zh; **URL**=xxx"
      }
    }
  }
}
```

README must also include a verification workflow:

1. `npm install`
2. `npm test`
3. `npm run build`
4. Configure Codex MCP.
5. Restart/reload Codex MCP clients.
6. Call `wiki_health_check`.
7. Call `search_wiki` with `keyword: "绘本"` and `limit: 3`.

## Compatibility Constraints

- Existing tests must continue to pass.
- Existing consumers parsing JSON text payloads must keep working.
- No tool should log Cookie values to stdout or stderr.
- No real Cookie values should be committed.
- Build output under `dist/` should remain generated output and should not be relied on as source of truth.

