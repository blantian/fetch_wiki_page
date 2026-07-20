import { describe, expect, it } from "vitest";

import { extractWikiEvidence, htmlToMarkdown, htmlToText, referencedPageIds } from "../src/markdown.js";
import { buildSearchCql, extractPageIdFromUrl, wikiAbsoluteUrl } from "../src/confluence.js";

describe("confluence search CQL", () => {
  it("searches text by default with type=page as first clause", () => {
    expect(buildSearchCql({ keyword: "绘本" })).toBe('type=page AND text~"绘本"');
  });

  it("supports title-only search with type=page as first clause", () => {
    expect(buildSearchCql({ keyword: "绘本", titleOnly: true })).toBe('type=page AND title~"绘本"');
  });

  it("supports space restriction with type=page as first clause", () => {
    expect(buildSearchCql({ keyword: "绘本", space: "ATAP" })).toBe('type=page AND text~"绘本" AND space="ATAP"');
  });

  it("escapes quotes in keyword and space with type=page as first clause", () => {
    expect(buildSearchCql({ keyword: 'a"b', space: 'A"T' })).toBe('type=page AND text~"a\\"b" AND space="A\\"T"');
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
