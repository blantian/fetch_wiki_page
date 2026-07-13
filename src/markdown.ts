import * as cheerio from "cheerio";
import TurndownService from "turndown";
import { gfm } from "turndown-plugin-gfm";

import { WIKI_BASE_URL, wikiAbsoluteUrl } from "./wikiUrl.js";

export function extractContentHtml(html: string): string {
  const $ = cheerio.load(html);
  const content = $("#main-content").first();

  if (content.length > 0) {
    return content.html() ?? "";
  }

  const wikiContent = $(".wiki-content").first();
  if (wikiContent.length > 0) {
    return wikiContent.html() ?? "";
  }

  return $("body").html() ?? html;
}

export function normalizeWikiHtml(html: string, sourceUrl = WIKI_BASE_URL): string {
  const $ = cheerio.load(extractContentHtml(html));

  $("img").each((_, element) => {
    const src = $(element).attr("src");
    if (src) {
      $(element).attr("src", wikiAbsoluteUrl(src, sourceUrl));
    }
  });

  $("a").each((_, element) => {
    const href = $(element).attr("href");
    if (href) {
      $(element).attr("href", wikiAbsoluteUrl(href, sourceUrl));
    }
  });

  // Confluence view HTML often includes chrome-only controls inside the body.
  $(".confluence-information-macro .icon, .plugin-tabmeta-details, .hidden, script, style").remove();
  $("colgroup").remove();
  $("table, tr, th, td").removeAttr("style").removeAttr("class").removeAttr("colspan").removeAttr("rowspan");
  $("td, th").each((_, cell) => {
    const $cell = $(cell);
    $cell.find("br").replaceWith(" ");
    $cell.find("p, div, span").each((__, wrapper) => {
      $(wrapper).replaceWith($(wrapper).contents());
    });
  });

  return $.root().html() ?? "";
}

export function htmlToMarkdown(html: string, sourceUrl = WIKI_BASE_URL): string {
  const service = new TurndownService({
    bulletListMarker: "-",
    codeBlockStyle: "fenced",
    headingStyle: "atx",
    linkStyle: "inlined"
  });

  service.use(gfm);

  return unescapeIdentifierUnderscores(service.turndown(normalizeWikiHtml(html, sourceUrl))).trim();
}

export function htmlToText(html: string): string {
  const $ = cheerio.load(extractContentHtml(html));
  $("script, style").remove();

  return $.text().replace(/\n{3,}/g, "\n\n").replace(/[ \t]{2,}/g, " ").trim();
}

export function referencedPageIds(html: string): string[] {
  const $ = cheerio.load(html);
  const ids = new Set<string>();

  $("a[href]").each((_, element) => {
    const href = $(element).attr("href") ?? "";
    const pageId = href.match(/[?&]pageId=(\d+)/)?.[1];
    if (pageId) {
      ids.add(pageId);
    }
  });

  return [...ids];
}

function unescapeIdentifierUnderscores(markdown: string): string {
  return markdown.replace(/([A-Za-z0-9])\\_([A-Za-z0-9])/g, "$1_$2");
}
