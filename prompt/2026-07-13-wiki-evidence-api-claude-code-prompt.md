# Claude Code Prompt: Wiki Evidence API

## Mission

Implement the Wiki Evidence API in `/Users/buluesky/mcp/fetch_wiki_page`.

The project must remain a pure MCP data provider. Do not implement heavy requirement reasoning. Codex, Claude Code, and other coding agents will reason over the evidence returned by this MCP server.

## Mandatory Reading

Read these files before editing:

- `README.md`
- `docs/superpowers/specs/2026-07-13-wiki-evidence-api-design.md`
- `docs/superpowers/plans/2026-07-13-wiki-evidence-api.md`
- `src/cookie.ts`
- `src/httpClient.ts`
- `src/markdown.ts`
- `src/confluence.ts`
- `src/mcpServer.ts`
- `test/confluence.test.ts`

## Scope Limits

- Modify only `/Users/buluesky/mcp/fetch_wiki_page`.
- Do not modify `/Users/buluesky/mcp/lanhu-mcp`.
- Do not add model calls, LLM prompts, AI classification, or business-reasoning code inside MCP tools.
- Do not decide whether a requirement is active, deprecated, or implementable.
- Do not change existing public tool names or remove existing fields.
- Do not commit real Cookie values.
- Do not stage `.DS_Store`, `.env`, `dist/`, or `node_modules/`.

## Required Implementation

Implement, in order:

1. `WIKI_COOKIE_FILE` support with safe `wiki_health_check` metadata.
2. Deterministic Wiki evidence extraction helpers.
3. New client methods:
   - `getWikiPageContext`
   - `getWikiComments`
   - `getWikiReferences`
   - `getWikiAssets`
   - `downloadWikiAsset`
   - `getWikiRequirementBundle`
4. New MCP tools:
   - `get_wiki_page_context`
   - `get_wiki_comments`
   - `get_wiki_references`
   - `get_wiki_assets`
   - `download_wiki_asset`
   - `get_wiki_requirement_bundle`
5. README updates for Evidence API, dynamic Cookie files, and lanhu-mcp collaboration.
6. `prompt/wiki-lanhu-feature-implementation-prompt.md`.

Use TDD for each task in `docs/superpowers/plans/2026-07-13-wiki-evidence-api.md`.

## Evidence Boundary

MCP tools may return:

- Raw Markdown/text/HTML.
- Headings, sections, tables, links, images.
- Strikethrough text.
- Uncertainty keyword matches.
- Comments and comment metadata.
- Attachments and inline image metadata.
- Reference page status, including permission denial.

MCP tools must not return:

- `activeRequirements`.
- `deprecatedRequirements`.
- Final implementation scope.
- Requirement priority.
- Conflict resolution decisions.
- Lanhu design judgments.

## Verification Commands

Run before completion:

```bash
npm test
npm run build
git diff -- src test README.md prompt package.json package-lock.json tsconfig.json vitest.config.ts
```

Expected:

- Tests pass.
- Build passes.
- Diff is limited to planned files.
- No real Cookie values appear.
- No lanhu-mcp files changed.

## Commit

Create one scoped commit:

```bash
git add src/cookie.ts src/httpClient.ts src/markdown.ts src/confluence.ts src/mcpServer.ts test/confluence.test.ts README.md prompt/wiki-lanhu-feature-implementation-prompt.md
git commit -m "feat(wiki): expose requirement evidence APIs"
```

Do not push unless explicitly instructed.

## Completion Summary File

Write:

`prompt/2026-07-13-wiki-evidence-api-claude-code-summary.md`

Include:

- Changed files.
- New tools implemented.
- Verification commands and exact results.
- Confirmation that no lanhu-mcp files were changed.
- Cookie safety check.
- Commit hash, branch, and push status.
- Any deviations from the plan.

Then provide a short chat summary.

