# Confluence Wiki MCP Server

一个基于 TypeScript、`@modelcontextprotocol/sdk` 和 stdio transport 的 MCP Server，用预置 Cookie 访问 `https://wiki.imgo.tv`，抓取 Confluence 需求文档并返回 Markdown、HTML 或纯文本。

## 标准 MCP 状态

这是一个 stdio transport 的 MCP Server，基于 `@modelcontextprotocol/sdk` 注册 `tools/list` 和 `tools/call`，适合本地 Codex、Claude Desktop 等 MCP Client 使用。当前不提供 HTTP/SSE transport。

## 功能

- `fetch_wiki_page`：通过 `pageId` 或页面 URL 获取正文，优先走 Confluence REST API，失败时降级抓 HTML。
- `search_wiki`：通过 CQL 关键词检索 Wiki。支持 `space` 和 `titleOnly` 可选参数，便于缩小搜索范围。
- `get_wiki_attachments`：列出页面附件，便于获取原型图、截图等资源。
- `wiki_health_check`：本地检查 Cookie 是否配置、列出 Cookie 名称和工具清单，不访问网络。
- Markdown 转换保留 GFM 表格，图片链接会转成完整 `https://wiki.imgo.tv/...` URL。
- 401/403/404 和网络异常会返回结构化错误文本，不会让 MCP 进程崩溃。
- 支持 `WIKI_REQUEST_TIMEOUT_MS` 配置 Wiki 请求超时时间，默认 15000ms。

## 安装

```bash
npm install
npm run build
```

Node.js 需要 18 或更高版本。

## 配置 Cookie

从已登录 `https://wiki.imgo.tv` 的浏览器会话复制 Cookie，配置为标准 Cookie 字符串：

```bash
export WIKI_COOKIE='JSESSIONID=xxx; PHPSESSID=xxx; ULPTOKEN=xxx; think_language=zh; **URL**=xxx'
```

关键 Cookie 包括：

- `JSESSIONID`
- `PHPSESSID`
- `ULPTOKEN`
- `think_language`
- `**URL**`

不要把真实 Cookie 写入源码或提交到仓库。

推荐使用动态 Cookie 文件：

```bash
mkdir -p ~/.config/wiki-imgo
printf '%s\n' 'JSESSIONID=xxx; PHPSESSID=xxx; ULPTOKEN=xxx; think_language=zh; **URL**=xxx' > ~/.config/wiki-imgo/cookie.txt
chmod 600 ~/.config/wiki-imgo/cookie.txt
```

Codex MCP 配置中使用 `WIKI_COOKIE_FILE`：

```json
"env": {
  "WIKI_COOKIE_FILE": "/Users/buluesky/.config/wiki-imgo/cookie.txt",
  "WIKI_REQUEST_TIMEOUT_MS": "15000"
}
```

`WIKI_COOKIE_FILE` 优先级高于 `WIKI_COOKIE`，每次 Wiki 请求前重新读取文件内容。

## Claude Desktop 配置示例

```json
{
  "mcpServers": {
    "wiki-imgo": {
      "command": "node",
      "args": ["/absolute/path/to/confluence-wiki-mcp-server/dist/index.js"],
      "env": {
        "WIKI_COOKIE": "JSESSIONID=xxx; PHPSESSID=xxx; ULPTOKEN=xxx; think_language=zh; **URL**=xxx"
      }
    }
  }
}
```

开发期也可以直接用 `tsx`：

```json
{
  "mcpServers": {
    "wiki-imgo-dev": {
      "command": "npx",
      "args": ["tsx", "/absolute/path/to/confluence-wiki-mcp-server/src/index.ts"],
      "env": {
        "WIKI_COOKIE": "JSESSIONID=xxx; PHPSESSID=xxx; ULPTOKEN=xxx; think_language=zh; **URL**=xxx"
      }
    }
  }
}
```

## Codex MCP 配置示例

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

## 本地部署给 Codex 使用

1. 安装依赖并验证：

```bash
npm install
npm test
npm run build
```

2. 在 Codex MCP 配置中添加（参考上方 Codex MCP 配置示例）。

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

## Wiki Evidence API

这些工具只返回证据，不判断需求是否应该实现。需求取舍由 Codex、Claude Code 或其他 coding agent 完成。

- `get_wiki_page_context` — 获取页面完整上下文：正文、标题结构、表格、链接、图片、删除线和不确定关键词信号。
- `get_wiki_comments` — 获取页面评论，每条评论包含正文、作者、时间和独立的 evidence signals。
- `get_wiki_references` — 获取页面引用的其他 Wiki 页面，可选抓取被引用页面的标题和摘要。权限拒绝的引用不会被静默丢弃。
- `get_wiki_assets` — 列出页面内嵌图片和附件资源。
- `download_wiki_asset` — 下载指定 Wiki 资源到本地目录。
- `get_wiki_requirement_bundle` — 聚合获取完整 evidence bundle，一次性拉取上下文、评论、引用、资产和权限问题列表。

## 与 lanhu-mcp 协同

本项目不调用也不修改 `lanhu-mcp`。推荐 coding agent 工作流：

1. 使用本 MCP 获取 Wiki evidence bundle。
2. 模型从证据中识别 Lanhu URL、设计名或页面关键词。
3. 使用 `lanhu-mcp` 获取设计图、HTML/CSS 和切图。
4. 模型生成 `implementation-context.md`。
5. coding agent 根据需求证据和设计证据实现。

## 工具示例

```json
{
  "pageId": "121145359",
  "format": "markdown"
}
```

`fetch_wiki_page` 返回结构：

```json
{
  "title": "少儿模式（乐学版）",
  "pageId": "121145359",
  "space": "...",
  "version": 1,
  "format": "markdown",
  "body": "...",
  "referencedPageIds": ["..."],
  "source": "rest"
}
```

## 开发

```bash
npm test
npm run build
```

测试覆盖 Cookie 读取、页面 ID/URL 处理、正文提取、GFM 表格转换、图片 URL 绝对化和引用页面 ID 提取。
