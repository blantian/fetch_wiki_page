# Claude Code Prompt: MCP Server Standardization

## Mission

Implement the MCP standardization plan for `/Users/buluesky/mcp/fetch_wiki_page` so the Confluence Wiki MCP server is easier to validate locally and ready to deploy for Codex use.

## Mandatory Reading

Read these files before editing code:

- `README.md`
- `docs/superpowers/specs/2026-07-13-mcp-standardization-design.md`
- `docs/superpowers/plans/2026-07-13-mcp-standardization.md`
- `src/index.ts`
- `src/mcpServer.ts`
- `src/confluence.ts`
- `src/httpClient.ts`
- `src/cookie.ts`
- `test/confluence.test.ts`

## Scope Limits

- Follow the plan exactly.
- Do not change existing public tool names: `fetch_wiki_page`, `search_wiki`, `get_wiki_attachments`.
- Do not change existing response shapes except for the documented optional `search_wiki` inputs and the new `wiki_health_check` tool.
- Do not add OAuth, browser cookie import, token refresh, HTTP/SSE transport, or credential persistence.
- Do not commit real Cookie values.
- Do not modify unrelated dirty files.
- Keep changes small and idiomatic for this repository.

## Required Execution Order

1. Add safe Cookie name inspection.
2. Add HTTP request timeout support.
3. Extend `search_wiki` with `space` and `titleOnly`.
4. Add `wiki_health_check`.
5. Update README with Codex local deployment instructions.
6. Run final scope check, tests, and build.

Use TDD per task: write the focused failing test first, run it to see the expected failure, implement the smallest code change, then rerun the test.

## Verification Commands

Run these before completion:

```bash
npm test
npm run build
git diff -- src test README.md package.json package-lock.json tsconfig.json vitest.config.ts
```

Expected:

- `npm test` passes.
- `npm run build` passes.
- Diff only includes planned source, test, and README changes.
- No Cookie values appear in the diff.

## Commit And Push

Create one scoped commit if the repository state allows it:

```bash
git add src/cookie.ts src/httpClient.ts src/confluence.ts src/mcpServer.ts test/confluence.test.ts README.md
git commit -m "feat(mcp): standardize local wiki server"
```

Do not push unless explicitly instructed by the user.

If the repository has unrelated untracked or dirty files, do not stage them. Report that commit was skipped or limited if necessary.

## Completion Summary File

Write the completion summary to:

`prompt/2026-07-13-mcp-standardization-claude-code-summary.md`

The summary must include:

- Changed files
- Behavior implemented
- Verification commands and exact results
- Scope checks, including whether any Cookie values appeared in diff
- Commit hash, branch, and push status
- Any deviations from the plan and why

Also provide a short chat summary after writing the file.

