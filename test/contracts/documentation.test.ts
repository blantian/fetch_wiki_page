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

const STABLE_STATES = [
  "auth_required",
  "unsupported_platform",
  "dependency_missing",
  "profile_locked",
  "cancelled",
  "timed_out",
  "failed",
] as const;

function readme(): string {
  return readFileSync("README.md", "utf8");
}

function h2Headings(text: string): string[] {
  const lines = text.split(/\r?\n/);
  return lines
    .filter((line) => /^## /.test(line))
    .map((line) => line.replace(/^## /, "").trim());
}

describe("README contract", () => {
  const readmeText = readme();

  test("has the exact ordered H2 headings", () => {
    const headings = h2Headings(readmeText);
    expect(headings).toEqual([...EXPECTED_HEADINGS]);
  });

  test("documents global npm install as the only onboarding path", () => {
    expect(readmeText).toMatch(/npm install -g confluence-wiki-mcp-server/);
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

  test("shows cc-switch-compatible MCP config with installed command", () => {
    // Must use the installed binary, not node/dist/tsx paths.
    expect(readmeText).toMatch(/"command":\s*"confluence-wiki-mcp"/);
    expect(readmeText).toMatch(/"type":\s*"stdio"/);
    expect(readmeText).toMatch(/"args":\s*\[\]/);
  });

  test("includes every tool exactly once in the tool table", () => {
    // Scope to the tool table section only.
    const toolSectionStart = readmeText.indexOf("## 工具");
    const toolSectionEnd = readmeText.indexOf("## 使用规范");
    const toolSection = readmeText.slice(toolSectionStart, toolSectionEnd);
    for (const tool of ALL_TOOLS) {
      const escaped = tool.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const regex = new RegExp(escaped, "g");
      const matches = toolSection.match(regex);
      expect(matches?.length ?? 0).toBe(1);
    }
  });

  test("documents security and safe-error semantics", () => {
    // Managed local Chrome Profile
    expect(readmeText).toMatch(/Chrome Profile/);
    // Health is local, does not probe network
    expect(readmeText).toMatch(/本地/);
    // No credential values in logs/errors/MCP responses
    expect(readmeText).toMatch(/凭据/);
    // Confirmed logout
    expect(readmeText).toMatch(/confirm/);
    // Exact-origin Wiki access
    expect(readmeText).toMatch(/wiki\.imgo\.tv/);
    // 401/403 invalidates session
    expect(readmeText).toMatch(/401/);
    expect(readmeText).toMatch(/403/);
  });

  test("documents all stable auth states", () => {
    for (const state of STABLE_STATES) {
      expect(readmeText).toContain(state);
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
    // The installed-command MCP config must not reference dist/index.js or src/index.ts as the primary path.
    // Check that the MCP configuration section does not use node with a local path or tsx.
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

  test("documents Trusted Publishing prerequisite accurately", () => {
    // Must mention GitHub Release, release.yml, npm environment, provenance.
    expect(readmeText).toMatch(/Trusted Publisher|信任发布|trusted publish/i);
    expect(readmeText).toMatch(/release\.yml/);
    expect(readmeText).toMatch(/provenance/);
    // Must warn against adding tokens/secrets — Trusted Publishing uses OIDC.
    expect(readmeText).toMatch(/请勿.*token/);
    // Must NOT claim bootstrap is already complete.
    expect(readmeText).not.toMatch(/NPM_TOKEN/);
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
