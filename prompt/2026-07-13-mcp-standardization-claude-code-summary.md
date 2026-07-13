# Completion Summary: MCP Server Standardization

## Changed Files

- `src/cookie.ts` — Added `cookieNamesFromHeader()` for safe cookie-name extraction
- `src/httpClient.ts` — Added timeout support (`WIKI_REQUEST_TIMEOUT_MS`, `AbortController`, `WikiHttpClientOptions`)
- `src/confluence.ts` — Added `SearchWikiInput`, `escapeCqlValue()`, `buildSearchCql()`, extended `searchWiki()` signature
- `src/mcpServer.ts` — Added `TOOL_NAMES` constant, `wikiHealthPayload()` helper, `wiki_health_check` tool, extended `search_wiki` schema with `space` and `titleOnly`
- `test/confluence.test.ts` — Added 9 new tests covering cookie-name parsing, timeout behavior, search CQL building, and health payload
- `README.md` — Added standard MCP status section, documented new tools/options, added local Codex deployment workflow

## Behavior Implemented

1. **Safe Cookie Name Inspection** — `cookieNamesFromHeader()` extracts cookie names without exposing values. Handles malformed segments gracefully.
2. **HTTP Request Timeout** — All wiki HTTP requests now use `AbortController` with configurable timeout (default 15000ms via `WIKI_REQUEST_TIMEOUT_MS`). Timeout errors map to user-facing message "网络异常：Wiki 请求超时".
3. **Extended Search** — `search_wiki` now accepts optional `space` (CQL `space=`) and `titleOnly` (CQL `title~` instead of `text~`). Backward compatible — string argument still works.
4. **Health Check Tool** — `wiki_health_check` returns `{ configured, baseUrl, cookieNames, sdk, tools }` without network access. Safe for Codex-side diagnosis.

## Verification Commands and Results

```
npm test  →  20 tests passed (1 test file)
npm run build  →  TypeScript build passed, no errors
```

## Scope Checks

- **No Cookie values in diff** — Only placeholder values (`abc`, `def`, `xxx`) appear in test fixtures and docs
- **Existing tool names unchanged** — `fetch_wiki_page`, `search_wiki`, `get_wiki_attachments` preserved
- **No OAuth, browser cookie import, token refresh, HTTP/SSE transport, or credential persistence added**
- **Only planned files changed** — 6 files modified as specified
- **Unrelated untracked files not staged** — The following files remain untracked and were intentionally excluded from the commit: `package.json`, `package-lock.json`, `tsconfig.json`, `vitest.config.ts`, `src/index.ts`, `src/markdown.ts`, `src/wikiUrl.ts`, `src/types/turndown-plugin-gfm.d.ts`, `.env.example`, `.gitignore`, `.DS_Store`, `docs/` directory

## Commit

- **Hash:** `6c8af2a`
- **Branch:** `main`
- **Push status:** Not pushed (as instructed)
- **Message:** `feat(mcp): standardize local wiki server`

## Deviations from Plan

None. All 6 tasks implemented in order per TDD approach. The only notable observation is that the repository had no prior commits — all files were untracked. The commit includes only the 6 planned files; other project scaffolding files (package.json, tsconfig.json, vitest.config.ts, remaining src files) remain untracked and should be committed separately.
