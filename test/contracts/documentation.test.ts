import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";

const EXPECTED_HEADINGS = [
  "项目简介",
  "功能",
  "系统要求",
  "安装",
  "首次登录",
  "MCP 配置",
  "工具",
  "使用规范",
  "常见错误",
  "开发验证",
  "许可证",
] as const;

const ALL_TOOLS = [
  "get_wiki_current_user",
  "get_wiki_personal_space",
  "list_wiki_spaces",
  "get_wiki_page_versions",
  "create_wiki_page",
  "update_wiki_page",
  "append_wiki_page",
  "upload_wiki_attachment",

  "wiki_list_sites", "wiki_probe_site", "wiki_set_default_site",
  "fetch_wiki_page",
  "search_wiki",
  "get_wiki_attachments",
  "wiki_health_check",
  "get_wiki_page_context",
  "get_wiki_comments",
  "get_wiki_references",
  "get_wiki_assets",
  "download_wiki_asset",
  "get_wiki_requirement_bundle",
  "wiki_auth_login",
  "wiki_auth_status",
  "wiki_auth_logout",
] as const;

/** All 10 AuthState values in production order (src/auth/models.ts). */
const ALL_AUTH_STATES = [
  "missing",
  "pending",
  "authenticated",
  "auth_required",
  "cancelled",
  "timed_out",
  "unsupported_platform",
  "dependency_missing",
  "profile_locked",
  "failed",
] as const;

function readme(): string {
  return readFileSync("README.md", "utf8");
}

// ---------------------------------------------------------------------------
// Structured parsers
// ---------------------------------------------------------------------------

/** Return all H2 headings in document order. */
function parseH2Headings(text: string): string[] {
  return text
    .split(/\r?\n/)
    .filter((line) => /^## /.test(line))
    .map((line) => line.replace(/^## /, "").trim());
}

/** Extract the content of the first fenced code block with the given language. */
function parseFencedBlock(text: string, language: string): string | null {
  const re = new RegExp("```" + language + "\\n([\\s\\S]*?)\\n```", "m");
  const m = text.match(re);
  return m ? m[1] : null;
}

/** Return every fenced bash/sh block body in document order. */
function parseShellBlocks(text: string): string[] {
  const re = /```(?:bash|sh)\n([\s\S]*?)\n```/g;
  const blocks: string[] = [];
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    blocks.push(m[1]);
  }
  return blocks;
}

/** Parse the tool table (## 工具 section). Returns first-column tool names in order. */
function parseToolTable(text: string): string[] {
  const start = text.indexOf("## 工具");
  const end = text.indexOf("## ", start + 4);
  const section = text.slice(start, end === -1 ? undefined : end);
  const lines = section.split(/\r?\n/);
  const tools: string[] = [];
  for (const line of lines) {
    const m = line.match(/^\|\s*`([^`]+)`\s*\|/);
    if (m) tools.push(m[1]);
  }
  return tools;
}

/** Parse the auth state table (## 常见错误 section). Returns first-column state names in order. */
function parseStateTable(text: string): string[] {
  const start = text.indexOf("## 常见错误");
  const end = text.indexOf("## ", start + 4);
  const section = text.slice(start, end === -1 ? undefined : end);
  const lines = section.split(/\r?\n/);
  const states: string[] = [];
  for (const line of lines) {
    const m = line.match(/^\|\s*`([^`]+)`\s*\|/);
    if (m) states.push(m[1]);
  }
  return states;
}

/** Parse the MCP config fenced JSON block and return the parsed object. */
function parseMCPConfig(text: string): Record<string, unknown> | null {
  const start = text.indexOf("## MCP 配置");
  const end = text.indexOf("## ", start + 4);
  const section = text.slice(start, end === -1 ? undefined : end);
  const json = parseFencedBlock(section, "json");
  if (!json) return null;
  return JSON.parse(json) as Record<string, unknown>;
}

// ---------------------------------------------------------------------------
// Contract tests
// ---------------------------------------------------------------------------

describe("README contract", () => {
  const readmeText = readme();

  test("has the exact ordered H2 headings", () => {
    const headings = parseH2Headings(readmeText);
    expect(headings).toEqual([...EXPECTED_HEADINGS]);
  });

  test("documents exactly one global npm install as the only onboarding path", () => {
    const blocks = parseShellBlocks(readmeText);
    const installLines = blocks.flatMap((b) =>
      b.split(/\r?\n/).filter((l) => l.trim().startsWith("npm install"))
    );

    // Exactly one install command.
    expect(installLines).toHaveLength(1);
    expect(installLines[0].trim()).toBe("npm install -g confluence-wiki-mcp-server");

    // Forbid alternative onboarding: npx, tsx, local node, src/dist paths.
    expect(readmeText).not.toMatch(/\bnpx\b/);
    expect(readmeText).not.toMatch(/\btsx\b/);
    expect(readmeText).not.toMatch(/\bsrc\/index\.ts\b/);
    expect(readmeText).not.toMatch(/\bdist\/index\.js\b/);

    // System requirements still documented.
    expect(readmeText).toMatch(/Node\.js.*18/);
    expect(readmeText).toMatch(/macOS/);
    expect(readmeText).toMatch(/Chrome/);
  });

  test("documents managed auth login, status, and confirmed logout", () => {
    expect(readmeText).toMatch(/confluence-wiki-mcp auth login/);
    expect(readmeText).toMatch(/confluence-wiki-mcp auth status/);
    expect(readmeText).toMatch(/confluence-wiki-mcp auth logout/);
    expect(readmeText).toMatch(/--confirm/);
  });

  test("MCP config JSON parses to the exact expected object", () => {
    const config = parseMCPConfig(readmeText);
    expect(config).not.toBeNull();
    expect(config!).toEqual({
      mcpServers: {
        "wiki-imgo": {
          type: "stdio",
          command: "confluence-wiki-mcp",
          args: [],
        },
      },
    });

    // Exactly one JSON config block in the MCP section.
    const start = readmeText.indexOf("## MCP 配置");
    const end = readmeText.indexOf("## ", start + 4);
    const section = readmeText.slice(start, end === -1 ? undefined : end);
    const jsonCount = (section.match(/```json/g) ?? []).length;
    expect(jsonCount).toBe(1);
  });

  test("tool table has exactly 24 tools in production order with no extras or duplicates", () => {
    const tools = parseToolTable(readmeText);
    expect(tools).toEqual([...ALL_TOOLS]);
    expect(tools).toHaveLength(24);
  });

  test("auth state table has exactly 10 states in AuthState order", () => {
    const states = parseStateTable(readmeText);
    expect(states).toEqual([...ALL_AUTH_STATES]);
    expect(states).toHaveLength(10);
  });

  test("documents exact security guarantees", () => {
    // Positive Cookie-header contract: credentials attached only as HTTPS Cookie
    // header to exact origin, never in logs/errors/status/MCP responses.
    expect(readmeText).toMatch(/Cookie.*请求头/);
    expect(readmeText).toMatch(/https:\/\/wiki\.imgo\.tv/);
    expect(readmeText).toMatch(/同源重定向/);
    expect(readmeText).toMatch(/永不进入日志.*错误.*认证状态.*快照.*MCP 响应/);
    // Not transported through MCP.
    expect(readmeText).toMatch(/不通过 MCP.*传输/);
    // Exact origin only (requests + redirects).
    expect(readmeText).toMatch(/所有请求.*含重定向.*仅允许.*https:\/\/wiki\.imgo\.tv.*精确源/);
    // Health check does not access network.
    expect(readmeText).toMatch(/不访问网络/);
    // 401/403 invalidates session.
    expect(readmeText).toMatch(/401/);
    expect(readmeText).toMatch(/403/);

    // Forbid the false "credentials never leave local" claim.
    expect(readmeText).not.toMatch(/凭据永不离开本地/);
    // Forbid subdomain-request language (.wiki.imgo.tv as request target).
    expect(readmeText).not.toMatch(/\.wiki\.imgo\.tv/);
  });

  test("missing state means unconfirmed, not absent Profile", () => {
    // Parse the missing row from the state table.
    const start = readmeText.indexOf("## 常见错误");
    const end = readmeText.indexOf("## ", start + 4);
    const section = readmeText.slice(start, end === -1 ? undefined : end);
    const lines = section.split(/\r?\n/);
    const missingRow = lines.find(
      (l) => l.includes("`missing`"),
    );
    expect(missingRow).toBeDefined();

    // MUST assert: no currently confirmed auth/cache state.
    expect(missingRow).toMatch(/未.*确认|无.*确认|尚未.*确认/);
    // MUST assert: Profile may be unprobed or absent — NOT assert absent.
    expect(missingRow).toMatch(/可能/);
    // FORBID: "Profile 不存在" as a standalone assertion.
    expect(missingRow).not.toMatch(/Profile 不存在/);
    // FORBID: absolute "不存在" claim about Profile without qualification.
    // Allow only if qualified with uncertainty ("可能").
    const afterMissing = section.slice(section.indexOf("`missing`"));
    const nextRowEnd = afterMissing.indexOf("\n", afterMissing.indexOf("\n") + 1);
    const missingSection = afterMissing.slice(0, nextRowEnd > 0 ? nextRowEnd : undefined);
    // "不存在" is only allowed when preceded by "可能" within the same cell.
    if (/不存在/.test(missingSection)) {
      expect(missingSection).toMatch(/可能.*不存在/);
    }
  });

  test("has no legacy cookie or manual credential guidance", () => {
    // Compose strings so the test source itself is not flagged by grep.
    const forbidden = [
      "WIKI_" + "COOKIE",
      "WIKI_" + "COOKIE" + "_FILE",
      "Cookie" + "-Editor",
      "CAgent",
      "cagent",
      "Cookie 解析顺序",
      "Cookie 字符串",
      "JSESSIONID=xxx",
      "printf.*cookie",
    ];
    for (const fragment of forbidden) {
      expect(readmeText).not.toMatch(new RegExp(fragment));
    }
  });

  test("has no local dist or tsx onboarding paths in MCP config", () => {
    const mcpSection = readmeText.slice(
      readmeText.indexOf("## MCP 配置"),
      readmeText.indexOf("## 工具"),
    );
    expect(mcpSection).not.toMatch(/dist\/index\.js/);
    expect(mcpSection).not.toMatch(/src\/index\.ts/);
    expect(mcpSection).not.toMatch(/"command":\s*"node"/);
    expect(mcpSection).not.toMatch(/"command":\s*"npx"/);
    expect(mcpSection).not.toMatch(/"command":\s*"tsx"/);
  });

  test("documents Trusted Publishing prerequisite with explicit incompleteness", () => {
    // Durable explicit statement: bootstrap is NOT complete.
    expect(readmeText).toMatch(/视为未完成/);

    // Must reference public repo, audited bootstrap without GitHub Release,
    // release.yml, npm environment, npm publish, then v0.2.0 release.
    expect(readmeText).toMatch(/公开.*仓库|public.*repo/i);
    expect(readmeText).toMatch(/受审计的启动包|audited.*bootstrap/i);
    expect(readmeText).toMatch(/不创建 GitHub Release/);
    expect(readmeText).toMatch(/release\.yml/);
    expect(readmeText).toMatch(/provenance/);
    expect(readmeText).toMatch(/npm publish/);
    expect(readmeText).toMatch(/v0\.2\.0/);

    // Must warn against tokens/secrets in workflow.
    expect(readmeText).toMatch(/请勿.*token/);

    // Must NOT claim bootstrap is already complete.
    expect(readmeText).not.toMatch(/NPM_TOKEN/);
    expect(readmeText).not.toMatch(/引导.*已完成|bootstrap.*complete|前置条件已全部完成/);
  });

  test("documents development verification", () => {
    expect(readmeText).toMatch(/npm ci/);
    expect(readmeText).toMatch(/npm test/);
    expect(readmeText).toMatch(/npm run build/);
    expect(readmeText).toMatch(/npm pack/);
  });

  test("declares MIT license", () => {
    expect(readmeText).toMatch(/MIT/);
  });
});

// ---------------------------------------------------------------------------
// Mutation / rejection tests — parsers must reject structurally invalid input
// ---------------------------------------------------------------------------

describe("README contract parsers reject invalid content", () => {
  test("parseToolTable rejects extra tool", () => {
    const extra = [...ALL_TOOLS, "extra_tool"];
    const fake = makeReadmeWithToolTable(extra);
    const tools = parseToolTable(fake);
    expect(tools).not.toEqual([...ALL_TOOLS]);
    expect(tools).toHaveLength(ALL_TOOLS.length + 1);
  });

  test("parseToolTable rejects duplicate tool", () => {
    const dup = [...ALL_TOOLS];
    dup.splice(3, 0, "fetch_wiki_page"); // insert duplicate at position 3
    const fake = makeReadmeWithToolTable(dup);
    const tools = parseToolTable(fake);
    expect(tools).not.toEqual([...ALL_TOOLS]);
  });

  test("parseToolTable rejects missing tool", () => {
    const missing = ALL_TOOLS.filter((t) => t !== "wiki_health_check");
    const fake = makeReadmeWithToolTable(missing);
    const tools = parseToolTable(fake);
    expect(tools).not.toEqual([...ALL_TOOLS]);
    expect(tools).toHaveLength(ALL_TOOLS.length - 1);
  });

  test("parseStateTable rejects missing state", () => {
    const missing = ALL_AUTH_STATES.filter((s) => s !== "authenticated");
    const fake = makeReadmeWithStateTable(missing);
    const states = parseStateTable(fake);
    expect(states).not.toEqual([...ALL_AUTH_STATES]);
    expect(states).toHaveLength(9);
  });

  test("parseStateTable rejects wrong order", () => {
    const reordered = [...ALL_AUTH_STATES];
    // swap positions 0 and 1
    [reordered[0], reordered[1]] = [reordered[1], reordered[0]];
    const fake = makeReadmeWithStateTable(reordered);
    const states = parseStateTable(fake);
    expect(states).not.toEqual([...ALL_AUTH_STATES]);
  });

  test("parseMCPConfig rejects scattered fields", () => {
    const fake = [
      "# README",
      "## MCP 配置",
      "```json",
      JSON.stringify({ mcpServers: { "wiki-imgo": { type: "stdio" } } }),
      "```",
      "## 工具",
    ].join("\n");
    const config = parseMCPConfig(fake);
    // Missing command and args — must not equal the expected object.
    expect(config).not.toEqual({
      mcpServers: {
        "wiki-imgo": {
          type: "stdio",
          command: "confluence-wiki-mcp",
          args: [],
        },
      },
    });
  });

  test("rejects second install block", () => {
    const fake = [
      "# README",
      "## 安装",
      "```bash",
      "npm install -g confluence-wiki-mcp-server",
      "```",
      "## Extra Install",
      "```bash",
      "npm install -g confluence-wiki-mcp-server",
      "```",
    ].join("\n");
    const blocks = parseShellBlocks(fake);
    const installLines = blocks.flatMap((b) =>
      b.split(/\r?\n/).filter((l) => l.trim().startsWith("npm install"))
    );
    expect(installLines.length).toBeGreaterThan(1);
  });

  test("rejects false completed-bootstrap sentence", () => {
    const fake = [
      "# README",
      "### npm Trusted Publishing 前置条件",
      "以上前置条件已全部完成，可以发布。",
    ].join("\n");
    expect(fake).toMatch(/前置条件已全部完成/);
    // The real README must NOT carry this claim.
    expect(readme()).not.toMatch(/前置条件已全部完成/);
    expect(readme()).not.toMatch(/引导.*已完成/);
  });

  test("rejects subdomain-request language", () => {
    const fake = "请求可发往 wiki.imgo.tv 及 .wiki.imgo.tv 子域名。";
    expect(fake).toMatch(/\.wiki\.imgo\.tv/);
    // The real README must NOT present .wiki.imgo.tv as a request target.
    expect(readme()).not.toMatch(/\.wiki\.imgo\.tv/);
  });
});

// ---------------------------------------------------------------------------
// Fake README builders
// ---------------------------------------------------------------------------

function makeReadmeWithToolTable(toolNames: readonly string[]): string {
  const rows = toolNames.map((t) => `| \`${t}\` | description |`).join("\n");
  return [
    "# README",
    "## 工具",
    "| 工具 | 说明 |",
    "|---|---|",
    rows,
    "## 使用规范",
  ].join("\n");
}

function makeReadmeWithStateTable(stateNames: readonly string[]): string {
  const rows = stateNames.map((s) => `| \`${s}\` | desc | action |`).join("\n");
  return [
    "# README",
    "## 常见错误",
    "| 状态 | 说明 | 处理 |",
    "|---|---|---|",
    rows,
    "## 开发验证",
  ].join("\n");
}
