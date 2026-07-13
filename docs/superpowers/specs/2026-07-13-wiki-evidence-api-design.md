# Wiki Evidence API Design

## Background

`fetch_wiki_page` is used with `lanhu-mcp` in a coding-agent workflow:

- `fetch_wiki_page` provides Confluence Wiki requirement evidence.
- `lanhu-mcp` provides Lanhu design evidence.
- Codex, Claude Code, or another coding agent performs reasoning, conflict handling, planning, implementation, and verification.

This project must remain a pure MCP data interface. It must not decide which requirement is active, which comment overrides body text, or how to implement a feature.

## Design Principle

The server is an Evidence API, not a requirement-analysis engine.

The MCP server may perform deterministic extraction:

- Parse headings, sections, tables, links, images, comments, attachments, and referenced page IDs.
- Preserve source location and raw text.
- Extract objective signals such as strikethrough nodes and matched uncertainty keywords.
- Report access status for referenced pages.
- Download assets to a local path when explicitly requested.

The MCP server must not perform business reasoning:

- Do not classify requirements as final implementation scope.
- Do not decide whether comments override page content.
- Do not resolve conflicts between Wiki and Lanhu.
- Do not infer implementation plans.
- Do not silently drop permission-denied references.

## Real Wiki Evidence Observed

The sample pages used to shape this design were:

- `121149503` / `绘本播放记录`
- `121145359` / `少儿模式（乐学版）`

Observed document shapes:

- Short pages with one embedded image and uncertain phrases such as `需技术评估` and `待定`.
- Long pages with dozens of embedded prototype images.
- Strikethrough content representing removed or superseded requirements.
- Comments containing supplemental facts, such as `m_open_cartoon_pianku` and `m_open_cartoon_play`.
- Repeated headings.
- Referenced Wiki pages that return permission-denied pages even though they are linked from an accessible page.

These are evidence shapes, not implementation decisions.

## Public Contract

Existing tools remain compatible:

- `fetch_wiki_page`
- `search_wiki`
- `get_wiki_attachments`
- `wiki_health_check`

New tools:

- `get_wiki_page_context`
- `get_wiki_comments`
- `get_wiki_references`
- `get_wiki_assets`
- `download_wiki_asset`
- `get_wiki_requirement_bundle`

All tool responses remain JSON serialized in MCP text content, matching the current project pattern.

## Credential Contract

Add support for dynamic Cookie files.

Environment variables:

- `WIKI_COOKIE_FILE`: optional path to a file containing the standard Cookie header string.
- `WIKI_COOKIE`: existing fallback.

Read order:

1. If `WIKI_COOKIE_FILE` is configured, read and trim that file for every Wiki request.
2. Otherwise use `WIKI_COOKIE`.
3. If neither is available, return the existing missing-cookie error shape.

`wiki_health_check` must include:

```json
{
  "configured": true,
  "cookieSource": "file",
  "cookieNames": ["JSESSIONID", "PHPSESSID", "ULPTOKEN"],
  "cookieFile": "/Users/buluesky/.config/wiki-imgo/cookie.txt"
}
```

Rules:

- Never return Cookie values.
- Never log Cookie values.
- If `WIKI_COOKIE_FILE` is configured but unreadable, `configured` is false and `cookieSource` is `missing`.

## Data Types

### WikiPageContext

```ts
interface WikiPageContext {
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
    headings: WikiHeading[];
    sections: WikiSection[];
    tables: WikiTable[];
  };
  signals: WikiSignals;
  inlineImages: WikiInlineImage[];
  links: WikiLink[];
  referencedPageIds: string[];
}
```

### WikiSignals

```ts
interface WikiSignals {
  strikethrough: WikiTextSignal[];
  uncertainKeywords: WikiKeywordSignal[];
  duplicateHeadings: string[];
}
```

`uncertainKeywords` is deterministic keyword matching only. Suggested keywords:

- `待定`
- `需技术评估`
- `考虑`
- `暂定`
- `后续`
- `是否`
- `确认`
- `评估`
- `去掉`
- `无该需求`

### WikiComment

```ts
interface WikiComment {
  commentId: string;
  author?: string;
  createdDate?: string;
  version?: number;
  markdown: string;
  text: string;
  html?: string;
  signals: WikiSignals;
  inlineImages: WikiInlineImage[];
  links: WikiLink[];
}
```

### WikiReference

```ts
interface WikiReference {
  pageId?: string;
  url: string;
  text: string;
  status: "linked" | "fetched" | "permission_denied" | "not_found" | "error";
  title?: string;
  snippet?: string;
  error?: string;
}
```

### WikiAsset

```ts
interface WikiAsset {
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

## Tool Contracts

### get_wiki_page_context

Inputs:

```json
{
  "pageId": "121145359",
  "url": "https://wiki.imgo.tv/pages/viewpage.action?pageId=121145359",
  "includeHtml": false
}
```

`pageId` or `url` is required.

Output: `WikiPageContext`.

### get_wiki_comments

Inputs:

```json
{
  "pageId": "121145359",
  "limit": 100,
  "includeHtml": false
}
```

Output:

```ts
{
  pageId: string;
  comments: WikiComment[];
}
```

### get_wiki_references

Inputs:

```json
{
  "pageId": "121145359",
  "fetch": true,
  "depth": 1
}
```

Rules:

- Default `fetch` is false.
- Default `depth` is 1.
- Maximum `depth` is 2.
- When `fetch` is true, fetch referenced pages with REST first and HTML fallback.
- Permission-denied HTML pages must be returned as `permission_denied`, not as successful content.

Output:

```ts
{
  pageId: string;
  references: WikiReference[];
}
```

### get_wiki_assets

Inputs:

```json
{
  "pageId": "121145359",
  "includeInlineImages": true,
  "includeAttachments": true
}
```

Output:

```ts
{
  pageId: string;
  assets: WikiAsset[];
}
```

### download_wiki_asset

Inputs:

```json
{
  "url": "https://wiki.imgo.tv/download/attachments/121145359/image.png",
  "outputDir": "/tmp/wiki-assets/121145359"
}
```

Rules:

- Only allow `wiki.imgo.tv` URLs.
- Create `outputDir` if missing.
- Sanitize filenames.
- Return local path and source URL.

Output:

```ts
{
  localPath: string;
  sourceUrl: string;
  mediaType?: string;
  bytes: number;
}
```

### get_wiki_requirement_bundle

Inputs:

```json
{
  "pageId": "121145359",
  "includeComments": true,
  "includeReferences": true,
  "includeAssets": true,
  "referenceDepth": 1
}
```

Output:

```ts
{
  pageContext: WikiPageContext;
  comments?: WikiComment[];
  references?: WikiReference[];
  assets?: WikiAsset[];
  permissionIssues: WikiReference[];
  evidenceSignals: WikiSignals;
}
```

This is an aggregation endpoint only. It must not decide requirement status.

## Lanhu Collaboration Contract

This repository does not modify `lanhu-mcp`.

The intended agent workflow is:

1. Call Wiki MCP to retrieve requirement evidence.
2. Let the agent identify likely Lanhu URLs, design names, or design keywords from Wiki evidence.
3. Call `lanhu-mcp` tools, such as `lanhu_get_designs`, `lanhu_get_ai_analyze_design_result`, and `lanhu_get_design_slices`.
4. Let the agent write an `implementation-context.md` that separates requirement evidence and design evidence.

Wiki MCP should document this collaboration but should not call Lanhu MCP internally.

## Agent-Side Rules

These rules belong in prompts, not in MCP code:

- Strikethrough evidence must not be implemented unless the user explicitly restores it.
- Uncertain keyword evidence must become an open question.
- Comments are supplemental evidence and do not automatically override body text.
- Permission-denied references must be reported.
- Wiki is the source for business logic.
- Lanhu is the source for visual implementation.
- Wiki prototype images are explanatory evidence, not final visual specs when Lanhu evidence exists.

## Compatibility

- Existing tools and response shapes must remain usable.
- Existing tests must continue to pass.
- No real Cookie values may be committed.
- No change is required in `lanhu-mcp`.

