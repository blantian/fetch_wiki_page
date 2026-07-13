import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { cookieNamesFromHeader, cookieSourceInfo, defaultWikiCookieFile, requireWikiCookie } from "../src/cookie.js";
import { extractWikiEvidence, htmlToMarkdown, htmlToText, referencedPageIds } from "../src/markdown.js";
import { buildSearchCql, extractPageIdFromUrl, wikiAbsoluteUrl } from "../src/confluence.js";
import { WikiHttpClient, userFacingHttpError } from "../src/httpClient.js";
import { wikiHealthPayload } from "../src/mcpServer.js";

// Fake default cookie path that does not exist, so cookie-handling tests
// never depend on the real ~/.config/cagent/wiki/cookie.txt.
const noDefaultCookie = join(tmpdir(), "fetchwiki-no-default-cookie");

describe("cookie handling", () => {
  it("requires WIKI_COOKIE to be configured", () => {
    expect(() => requireWikiCookie({}, noDefaultCookie)).toThrow(/WIKI_COOKIE/);
  });

  it("accepts a standard cookie string from the environment", () => {
    expect(
      requireWikiCookie(
        { WIKI_COOKIE: "JSESSIONID=abc; PHPSESSID=def; ULPTOKEN=ghi; think_language=zh" },
        noDefaultCookie
      )
    ).toContain("JSESSIONID=abc");
  });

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

  it("reads WIKI_COOKIE_FILE before WIKI_COOKIE", () => {
    const dir = mkdtempSync(join(tmpdir(), "wiki-cookie-"));
    const file = join(dir, "cookie.txt");
    writeFileSync(file, "JSESSIONID=file; PHPSESSID=file2\n");

    try {
      expect(
        requireWikiCookie(
          { WIKI_COOKIE_FILE: file, WIKI_COOKIE: "JSESSIONID=env" },
          noDefaultCookie
        )
      ).toBe("JSESSIONID=file; PHPSESSID=file2");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("uses the default cagent cookie file before WIKI_COOKIE when it exists", () => {
    const dir = mkdtempSync(join(tmpdir(), "wiki-cookie-"));
    const defaultPath = join(dir, "cookie.txt");
    mkdirSync(join(defaultPath, ".."), { recursive: true });
    writeFileSync(defaultPath, "JSESSIONID=default; PHPSESSID=def\n");

    try {
      expect(
        requireWikiCookie(
          { WIKI_COOKIE: "JSESSIONID=env" },
          defaultPath
        )
      ).toBe("JSESSIONID=default; PHPSESSID=def");

      const info = cookieSourceInfo({ WIKI_COOKIE: "JSESSIONID=env" }, defaultPath);
      expect(info.configured).toBe(true);
      expect(info.cookieSource).toBe("file");
      expect(info.cookieFile).toBe(defaultPath);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reports cookie source metadata with explicit WIKI_COOKIE_FILE", () => {
    const dir = mkdtempSync(join(tmpdir(), "wiki-cookie-"));
    const file = join(dir, "cookie.txt");
    writeFileSync(file, "JSESSIONID=abc; PHPSESSID=def\n");

    try {
      expect(
        cookieSourceInfo(
          { WIKI_COOKIE_FILE: file, WIKI_COOKIE: "JSESSIONID=env" },
          noDefaultCookie
        )
      ).toEqual({
        configured: true,
        cookieSource: "file",
        cookieFile: file,
        cookieNames: ["JSESSIONID", "PHPSESSID"]
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reports unreadable cookie files as missing", () => {
    expect(
      cookieSourceInfo({ WIKI_COOKIE_FILE: "/path/that/does/not/exist" }, noDefaultCookie)
    ).toEqual({
      configured: false,
      cookieSource: "missing",
      cookieFile: "/path/that/does/not/exist",
      cookieNames: []
    });
  });

  it("returns the standard cagent default cookie path", () => {
    expect(defaultWikiCookieFile()).toContain(".config/cagent/wiki/cookie.txt");
  });
});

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

describe("MCP health payload", () => {
  it("reports configured cookie names without values", () => {
    expect(
      wikiHealthPayload({ WIKI_COOKIE: "JSESSIONID=abc; PHPSESSID=def; ULPTOKEN=ghi" }, noDefaultCookie)
    ).toEqual({
      configured: true,
      baseUrl: "https://wiki.imgo.tv",
      cookieSource: "env",
      cookieFile: undefined,
      cookieNames: ["JSESSIONID", "PHPSESSID", "ULPTOKEN"],
      sdk: "stdio",
      tools: ["fetch_wiki_page", "search_wiki", "get_wiki_attachments", "wiki_health_check", "get_wiki_page_context", "get_wiki_comments", "get_wiki_references", "get_wiki_assets", "download_wiki_asset", "get_wiki_requirement_bundle"]
    });
  });

  it("reports missing cookie without throwing", () => {
    expect(wikiHealthPayload({}, noDefaultCookie)).toEqual({
      configured: false,
      baseUrl: "https://wiki.imgo.tv",
      cookieSource: "missing",
      cookieFile: undefined,
      cookieNames: [],
      sdk: "stdio",
      tools: ["fetch_wiki_page", "search_wiki", "get_wiki_attachments", "wiki_health_check", "get_wiki_page_context", "get_wiki_comments", "get_wiki_references", "get_wiki_assets", "download_wiki_asset", "get_wiki_requirement_bundle"]
    });
  });
});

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

describe("confluence URL helpers", () => {
  it("extracts pageId from viewpage URLs", () => {
    expect(extractPageIdFromUrl("https://wiki.imgo.tv/pages/viewpage.action?pageId=121145359")).toBe(
      "121145359"
    );
  });

  it("turns relative wiki links into absolute URLs", () => {
    expect(wikiAbsoluteUrl("/download/attachments/121145359/image.png")).toBe(
      "https://wiki.imgo.tv/download/attachments/121145359/image.png"
    );
  });
});

describe("markdown conversion", () => {
  it("extracts headings, duplicate headings, links, images, strikethrough, and uncertainty keywords", () => {
    const evidence = extractWikiEvidence(
      `
      <div id="main-content">
        <h1>绘本</h1>
        <h2>接口定义</h2>
        <h2>接口定义</h2>
        <p><s>旧广告跳过逻辑</s></p>
        <p>获取接口是否支持，暂定方案，终端识别待定。</p>
        <p><img src="/download/attachments/1/a.png" alt="原型图"></p>
        <p><a href="/pages/viewpage.action?pageId=123">引用页</a></p>
      </div>`,
      "https://wiki.imgo.tv/pages/viewpage.action?pageId=1"
    );

    expect(evidence.headings.map((heading) => heading.text)).toEqual(["绘本", "接口定义", "接口定义"]);
    expect(evidence.duplicateHeadings).toEqual(["接口定义"]);
    expect(evidence.strikethrough.map((item) => item.text)).toEqual(["旧广告跳过逻辑"]);
    expect(evidence.uncertainKeywords.map((item) => item.keyword)).toEqual(["待定", "暂定", "是否"]);
    expect(evidence.inlineImages[0].url).toBe("https://wiki.imgo.tv/download/attachments/1/a.png");
    expect(evidence.links[0].pageId).toBe("123");
  });

  const html = `
    <div id="main-content">
      <h1>少儿模式（乐学版）</h1>
      <table>
        <tr><th>坑位</th><th>名称</th></tr>
        <tr><td>position1</td><td>推荐</td></tr>
        <tr><td>position3_a</td><td>专题</td></tr>
      </table>
      <p><img src="/download/attachments/121145359/demo.png" alt="原型图"></p>
      <p><a href="/pages/viewpage.action?pageId=999">引用页</a></p>
    </div>`;

  it("preserves GFM tables and absolute image URLs", () => {
    const markdown = htmlToMarkdown(html, "https://wiki.imgo.tv/pages/viewpage.action?pageId=121145359");

    expect(markdown).toContain("| position1 | 推荐 |");
    expect(markdown).toContain("| position3_a | 专题 |");
    expect(markdown).toContain("![原型图](https://wiki.imgo.tv/download/attachments/121145359/demo.png)");
  });

  it("converts Confluence tables with layout attributes to GFM tables", () => {
    const markdown = htmlToMarkdown(`
      <div class="wiki-content">
        <table class="wrapped confluenceTable">
          <colgroup><col style="width: 50%"><col style="width: 50%"></colgroup>
          <tbody>
            <tr><th class="confluenceTh">模块名称</th><th class="confluenceTh">原型</th></tr>
            <tr>
              <td colspan="1" class="confluenceTd"><strong>position3_a</strong></td>
              <td rowspan="1" class="confluenceTd"><img src="/download/attachments/121145359/demo.png"></td>
            </tr>
          </tbody>
        </table>
      </div>`);

    expect(markdown).toContain("| 模块名称 | 原型 |");
    expect(markdown).toContain("| --- | --- |");
    expect(markdown).toContain("| **position3_a** | ![](https://wiki.imgo.tv/download/attachments/121145359/demo.png) |");
    expect(markdown).not.toContain("<table");
  });

  it("keeps paragraph-wrapped table cell content on one GFM row", () => {
    const markdown = htmlToMarkdown(`
      <table>
        <tbody>
          <tr><th>模块名称</th><th>原型</th></tr>
          <tr>
            <td><p><strong>position1</strong></p></td>
            <td><div><p><img src="/download/attachments/121145359/demo.png"></p></div></td>
          </tr>
        </tbody>
      </table>`);

    expect(markdown).toContain("| **position1** | ![](https://wiki.imgo.tv/download/attachments/121145359/demo.png) |");
    expect(markdown).not.toContain("| \n");
  });

  it("extracts referenced page ids", () => {
    expect(referencedPageIds(html)).toEqual(["999"]);
  });

  it("converts html to readable text", () => {
    expect(htmlToText(html)).toContain("少儿模式（乐学版）");
    expect(htmlToText(html)).toContain("position3_a");
  });
});
