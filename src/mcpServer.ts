import {
  CallToolRequestSchema,
  ListToolsRequestSchema
} from "@modelcontextprotocol/sdk/types.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { z } from "zod";

import { ConfluenceClient, toStructuredError, WIKI_BASE_URL } from "./confluence.js";
import { cookieNamesFromHeader, type EnvLike } from "./cookie.js";

const TOOL_NAMES = ["fetch_wiki_page", "search_wiki", "get_wiki_attachments", "wiki_health_check"] as const;

export function wikiHealthPayload(env: EnvLike = process.env) {
  const cookie = env.WIKI_COOKIE?.trim();

  return {
    configured: Boolean(cookie),
    baseUrl: WIKI_BASE_URL,
    cookieNames: cookie ? cookieNamesFromHeader(cookie) : [],
    sdk: "stdio",
    tools: [...TOOL_NAMES]
  };
}

const fetchWikiPageSchema = z
  .object({
    url: z.string().url().optional(),
    pageId: z.string().min(1).optional(),
    format: z.enum(["markdown", "html", "text"]).default("markdown")
  })
  .refine((input) => input.url || input.pageId, "url 与 pageId 至少提供一个");

const searchWikiSchema = z.object({
  keyword: z.string().min(1),
  limit: z.number().int().min(1).max(50).default(10),
  space: z.string().min(1).optional(),
  titleOnly: z.boolean().default(false)
});

const getWikiAttachmentsSchema = z.object({
  pageId: z.string().min(1)
});

export function createMcpServer(client = new ConfluenceClient()): Server {
  const server = new Server(
    {
      name: "confluence-wiki-mcp-server",
      version: "0.1.0"
    },
    {
      capabilities: {
        tools: {}
      }
    }
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: [
      {
        name: "fetch_wiki_page",
        description: "获取指定 Confluence Wiki 页面并返回 Markdown、HTML 或纯文本正文。",
        inputSchema: {
          type: "object",
          properties: {
            url: {
              type: "string",
              description: "完整页面 URL，支持 viewpage.action?pageId=... 或 /display/{space}/{title}"
            },
            pageId: {
              type: "string",
              description: "Confluence 页面 ID。有 pageId 时优先走 REST API。"
            },
            format: {
              type: "string",
              enum: ["markdown", "html", "text"],
              default: "markdown"
            }
          },
          anyOf: [{ required: ["url"] }, { required: ["pageId"] }]
        }
      },
      {
        name: "search_wiki",
        description: "按关键词检索 Confluence Wiki，返回标题、pageId 和页面 URL。",
        inputSchema: {
          type: "object",
          properties: {
            keyword: {
              type: "string"
            },
            limit: {
              type: "number",
              default: 10,
              minimum: 1,
              maximum: 50
            },
            space: {
              type: "string",
              description: "限定搜索的 Confluence Space Key"
            },
            titleOnly: {
              type: "boolean",
              default: false,
              description: "仅按标题搜索（默认搜索全文）"
            }
          },
          required: ["keyword"]
        }
      },
      {
        name: "get_wiki_attachments",
        description: "列出指定 Confluence 页面附件，适合查找原型图、截图等文件。",
        inputSchema: {
          type: "object",
          properties: {
            pageId: {
              type: "string"
            }
          },
          required: ["pageId"]
        }
      },
      {
        name: "wiki_health_check",
        description: "本地配置检查工具，验证 Wiki Cookie 是否已配置并列出可用的工具，不访问网络。",
        inputSchema: {
          type: "object",
          properties: {}
        }
      }
    ]
  }));

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const { name, arguments: args } = request.params;

    try {
      if (name === "fetch_wiki_page") {
        const input = fetchWikiPageSchema.parse(args ?? {});
        return jsonToolResult(await client.fetchWikiPage(input));
      }

      if (name === "search_wiki") {
        const input = searchWikiSchema.parse(args ?? {});
        return jsonToolResult(await client.searchWiki(input));
      }

      if (name === "get_wiki_attachments") {
        const input = getWikiAttachmentsSchema.parse(args ?? {});
        return jsonToolResult(await client.getWikiAttachments(input.pageId));
      }

      if (name === "wiki_health_check") {
        return jsonToolResult(wikiHealthPayload());
      }

      return jsonToolResult({ error: `未知工具：${name}` }, true);
    } catch (error) {
      const payload =
        error instanceof z.ZodError
          ? { error: "参数错误", details: error.errors.map((issue) => issue.message) }
          : toStructuredError(error);

      return jsonToolResult(payload, true);
    }
  });

  return server;
}

function jsonToolResult(payload: unknown, isError = false) {
  return {
    isError,
    content: [
      {
        type: "text" as const,
        text: JSON.stringify(payload, null, 2)
      }
    ]
  };
}
