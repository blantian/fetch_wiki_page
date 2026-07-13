import * as cheerio from "cheerio";
import TurndownService from "turndown";
import { gfm } from "turndown-plugin-gfm";

import { WIKI_BASE_URL, wikiAbsoluteUrl } from "./wikiUrl.js";

export interface WikiHeading {
  level: number;
  text: string;
}

export interface WikiTextSignal {
  text: string;
  tagName?: string;
}

export interface WikiKeywordSignal {
  keyword: string;
  text: string;
}

export interface WikiLink {
  text: string;
  href: string;
  pageId?: string;
}

export interface WikiInlineImage {
  url: string;
  alt?: string;
  sectionTitle?: string;
}

export interface WikiTable {
  headers: string[];
  rows: string[][];
}

export interface WikiEvidence {
  headings: WikiHeading[];
  duplicateHeadings: string[];
  strikethrough: WikiTextSignal[];
  uncertainKeywords: WikiKeywordSignal[];
  links: WikiLink[];
  inlineImages: WikiInlineImage[];
  tables: WikiTable[];
}

const UNCERTAIN_KEYWORDS = ["待定", "需技术评估", "考虑", "暂定", "后续", "是否", "确认", "评估", "去掉", "无该需求"];

function normalizeText(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

export function extractWikiEvidence(html: string, sourceUrl = WIKI_BASE_URL): WikiEvidence {
  const $ = cheerio.load(normalizeWikiHtml(html, sourceUrl));
  const headings: WikiHeading[] = [];
  const headingCounts = new Map<string, number>();

  $("h1,h2,h3,h4,h5,h6").each((_, element) => {
    const text = normalizeText($(element).text());
    if (!text) {
      return;
    }
    headings.push({ level: Number(element.tagName.slice(1)), text });
    headingCounts.set(text, (headingCounts.get(text) ?? 0) + 1);
  });

  const strikethrough: WikiTextSignal[] = [];
  $("del,s,strike,[style*='line-through']").each((_, element) => {
    const text = normalizeText($(element).text());
    if (text) {
      strikethrough.push({ text, tagName: element.tagName });
    }
  });

  const pageText = normalizeText($.text());
  const uncertainKeywords: WikiKeywordSignal[] = [];
  for (const keyword of UNCERTAIN_KEYWORDS) {
    let index = pageText.indexOf(keyword);
    while (index >= 0) {
      const start = Math.max(0, index - 30);
      const end = Math.min(pageText.length, index + keyword.length + 30);
      uncertainKeywords.push({ keyword, text: pageText.slice(start, end) });
      index = pageText.indexOf(keyword, index + keyword.length);
    }
  }

  const links: WikiLink[] = [];
  $("a[href]").each((_, element) => {
    const href = $(element).attr("href");
    if (!href) {
      return;
    }
    const absoluteHref = wikiAbsoluteUrl(href, sourceUrl);
    links.push({
      text: normalizeText($(element).text()),
      href: absoluteHref,
      pageId: absoluteHref.match(/[?&]pageId=(\d+)/)?.[1]
    });
  });

  const inlineImages: WikiInlineImage[] = [];
  let currentSection = "";
  $("h1,h2,h3,h4,h5,h6,img").each((_, element) => {
    if (element.tagName.toLowerCase() === "img") {
      const src = $(element).attr("src");
      if (src) {
        inlineImages.push({
          url: wikiAbsoluteUrl(src, sourceUrl),
          alt: $(element).attr("alt"),
          sectionTitle: currentSection || undefined
        });
      }
      return;
    }
    currentSection = normalizeText($(element).text());
  });

  const tables: WikiTable[] = [];
  $("table").each((_, table) => {
    const rows: string[][] = [];
    $(table)
      .find("tr")
      .each((__, row) => {
        const cells = $(row)
          .find("th,td")
          .map((___, cell) => normalizeText($(cell).text()))
          .get();
        if (cells.length > 0) {
          rows.push(cells);
        }
      });

    if (rows.length > 0) {
      tables.push({ headers: rows[0], rows: rows.slice(1) });
    }
  });

  return {
    headings,
    duplicateHeadings: [...headingCounts.entries()].filter(([, count]) => count > 1).map(([text]) => text),
    strikethrough,
    uncertainKeywords,
    links,
    inlineImages,
    tables
  };
}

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
