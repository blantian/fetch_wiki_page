import {
  CallToolRequestSchema,
  ListToolsRequestSchema
} from "@modelcontextprotocol/sdk/types.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { Readable, Writable } from "node:stream";
import { z } from "zod";

import { getManagedAuth, type ManagedBrowserAuth } from "./auth/manager.js";
import type { AuthResolver, AuthSnapshot } from "./auth/models.js";
import { createShutdownCoordinator, type ShutdownCoordinator } from "./cli.js";
import { ConfluenceClient, toStructuredError, WIKI_BASE_URL } from "./confluence.js";
import { WikiHttpClient } from "./httpClient.js";

const TOOL_NAMES = [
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
  "wiki_auth_logout"
] as const;

export type McpAuth = Pick<
  ManagedBrowserAuth,
  "startLogin" | "status" | "statusNow" | "logout"
>;

export type McpContentClient = Pick<
  ConfluenceClient,
  | "fetchWikiPage"
  | "searchWiki"
  | "getWikiAttachments"
  | "getWikiPageContext"
  | "getWikiComments"
  | "getWikiReferences"
  | "getWikiAssets"
  | "downloadWikiAsset"
  | "getWikiRequirementBundle"
>;

export interface McpServerDeps {
  auth: McpAuth;
  contentClient: McpContentClient;
}

export interface ProductionMcpFactories {
  getAuth(): ManagedBrowserAuth;
  createHttpClient(auth: AuthResolver): WikiHttpClient;
  createContentClient(http: WikiHttpClient): ConfluenceClient;
}

export interface ProductionMcpRuntime {
  auth: ManagedBrowserAuth;
  server: Server;
  shutdown: ShutdownCoordinator;
}

const SAFE_STDIO_ERROR = "Stdio runtime failed.";

/** Connect stdio and translate input EOF into the shared runtime shutdown. */
export async function connectStdioRuntime(
  runtime: Pick<ProductionMcpRuntime, "server" | "shutdown">,
  input: Readable = process.stdin,
  output: Writable = process.stdout
): Promise<void> {
  const transport = new StdioServerTransport(input, output);
  const previousOnClose = runtime.server.onclose;
  let inputListenersAttached = true;

  const removeInputListeners = (): void => {
    if (!inputListenersAttached) return;
    inputListenersAttached = false;
    input.off("end", onInputClosed);
    input.off("close", onInputClosed);
  };
  const restoreServerOnClose = (): void => {
    if (runtime.server.onclose === onServerClose) {
      runtime.server.onclose = previousOnClose;
    }
  };
  const onInputClosed = (): void => {
    removeInputListeners();
    void runtime.shutdown.shutdown()
      .catch(() => {
        // EOF has no response channel; never expose cleanup details on stdout.
      })
      .finally(restoreServerOnClose);
  };
  const onServerClose = (): void => {
    removeInputListeners();
    restoreServerOnClose();
    previousOnClose?.();
  };

  input.once("end", onInputClosed);
  input.once("close", onInputClosed);
  runtime.server.onclose = onServerClose;

  try {
    await runtime.server.connect(transport);
    if (input.readableEnded || input.destroyed) onInputClosed();
  } catch {
    removeInputListeners();
    restoreServerOnClose();
    try {
      await runtime.shutdown.shutdown();
    } catch {
      // The public failure below is fixed regardless of connect/cleanup cause.
    }
    throw new Error(SAFE_STDIO_ERROR);
  }
}

/** Compose production dependencies once so CLI and MCP requests share one auth lifecycle. */
export function createProductionMcpRuntime(
  overrides: Partial<ProductionMcpFactories> = {}
): ProductionMcpRuntime {
  const auth = (overrides.getAuth ?? getManagedAuth)();
  const http = (overrides.createHttpClient ?? ((resolver) => new WikiHttpClient(resolver)))(auth);
  const contentClient = (
    overrides.createContentClient ?? ((client) => new ConfluenceClient(client))
  )(http);
  const server = createMcpServer({ auth, contentClient });
  const shutdown = createShutdownCoordinator({
    stopIngress: () => server.close(),
    shutdownAuth: () => auth.shutdown(),
  });
  const previousOnClose = server.onclose;
  server.onclose = () => {
    void shutdown.shutdown().catch(() => {
      // Normal transport closure has no response channel for cleanup failures.
    });
    previousOnClose?.();
  };
  return { auth, server, shutdown };
}

function safeSnapshot(snapshot: AuthSnapshot): Record<string, unknown> {
  const safe: Record<string, unknown> = {
    status: snapshot.status,
    authenticated: snapshot.authenticated,
    source: snapshot.source,
    cookieNames: [...snapshot.cookieNames],
  };
  if (snapshot.sessionId !== undefined) safe.sessionId = snapshot.sessionId;
  if (snapshot.message !== undefined) safe.message = snapshot.message;
  return safe;
}

function safeLogoutResult(result: { status: string; message?: string }): Record<string, unknown> {
  const safe: Record<string, unknown> = { status: result.status };
  if (result.message !== undefined) safe.message = result.message;
  return safe;
}

export function wikiHealthPayload(snapshot: AuthSnapshot) {
  return {
    baseUrl: WIKI_BASE_URL,
    sdk: "stdio",
    tools: [...TOOL_NAMES],
    managedAuth: safeSnapshot(snapshot),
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

const getWikiPageContextSchema = z
  .object({
    url: z.string().url().optional(),
    pageId: z.string().min(1).optional(),
    includeHtml: z.boolean().default(false)
  })
  .refine((input) => input.url || input.pageId, "url 与 pageId 至少提供一个");

const getWikiCommentsSchema = z.object({
  pageId: z.string().min(1),
  limit: z.number().int().min(1).max(100).default(100),
  includeHtml: z.boolean().default(false)
});

const getWikiReferencesSchema = z.object({
  pageId: z.string().min(1),
  fetch: z.boolean().default(false),
  depth: z.number().int().min(1).max(2).default(1)
});

const getWikiAssetsSchema = z.object({
  pageId: z.string().min(1),
  includeInlineImages: z.boolean().default(true),
  includeAttachments: z.boolean().default(true)
});

const downloadWikiAssetSchema = z.object({
  url: z.string().url(),
  outputDir: z.string().min(1)
});

const getWikiRequirementBundleSchema = z.object({
  pageId: z.string().min(1),
  includeComments: z.boolean().default(true),
  includeReferences: z.boolean().default(true),
  includeAssets: z.boolean().default(true),
  referenceDepth: z.number().int().min(1).max(2).default(1)
});

const authLoginSchema = z.object({}).strict();
const authStatusSchema = z.object({}).strict();
const authLogoutSchema = z.object({ confirm: z.boolean().default(false) }).strict();
const AUTH_TOOL_NAMES = new Set(["wiki_auth_login", "wiki_auth_status", "wiki_auth_logout"]);

export function createMcpServer({ auth, contentClient }: McpServerDeps): Server {

  const server = new Server(
    {
      name: "confluence-wiki-mcp-server",
      version: "0.2.0"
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
        description: "返回本地托管认证状态并列出可用工具，不访问网络。",
        inputSchema: {
          type: "object",
          properties: {}
        }
      },
      {
        name: "get_wiki_page_context",
        description: "获取 Wiki 页面证据上下文：正文、标题结构、表格、链接、图片、删除线和不确定关键词信号。不做需求裁决。",
        inputSchema: {
          type: "object",
          properties: {
            url: { type: "string" },
            pageId: { type: "string" },
            includeHtml: { type: "boolean", default: false }
          },
          anyOf: [{ required: ["url"] }, { required: ["pageId"] }]
        }
      },
      {
        name: "get_wiki_comments",
        description: "获取 Confluence 页面评论列表，返回评论正文、作者、时间和 evidence signals。",
        inputSchema: {
          type: "object",
          properties: {
            pageId: { type: "string" },
            limit: { type: "number", default: 100, minimum: 1, maximum: 100 },
            includeHtml: { type: "boolean", default: false }
          },
          required: ["pageId"]
        }
      },
      {
        name: "get_wiki_references",
        description: "获取 Wiki 页面引用的其他页面链接，可选抓取被引用页面的标题和摘要。",
        inputSchema: {
          type: "object",
          properties: {
            pageId: { type: "string" },
            fetch: { type: "boolean", default: false },
            depth: { type: "number", default: 1, minimum: 1, maximum: 2 }
          },
          required: ["pageId"]
        }
      },
      {
        name: "get_wiki_assets",
        description: "列出 Wiki 页面的内嵌图片和附件，返回 URL、媒体类型和文件大小。",
        inputSchema: {
          type: "object",
          properties: {
            pageId: { type: "string" },
            includeInlineImages: { type: "boolean", default: true },
            includeAttachments: { type: "boolean", default: true }
          },
          required: ["pageId"]
        }
      },
      {
        name: "download_wiki_asset",
        description: "下载 Wiki 附件或图片到本地目录。仅支持 wiki.imgo.tv 域名。",
        inputSchema: {
          type: "object",
          properties: {
            url: { type: "string" },
            outputDir: { type: "string" }
          },
          required: ["url", "outputDir"]
        }
      },
      {
        name: "get_wiki_requirement_bundle",
        description: "聚合获取 Wiki 页面的完整 evidence bundle：上下文、评论、引用、资产和权限问题。不做需求裁决。",
        inputSchema: {
          type: "object",
          properties: {
            pageId: { type: "string" },
            includeComments: { type: "boolean", default: true },
            includeReferences: { type: "boolean", default: true },
            includeAssets: { type: "boolean", default: true },
            referenceDepth: { type: "number", default: 1, minimum: 1, maximum: 2 }
          },
          required: ["pageId"]
        }
      },
      {
        name: "wiki_auth_login",
        description: "打开专属 Chrome Profile 进行交互式 Wiki 登录。",
        inputSchema: {
          type: "object",
          properties: {},
          additionalProperties: false
        }
      },
      {
        name: "wiki_auth_status",
        description: "探测并报告托管认证状态，不返回凭据值。",
        inputSchema: {
          type: "object",
          properties: {},
          additionalProperties: false
        }
      },
      {
        name: "wiki_auth_logout",
        description: "登出并删除托管 Profile，需要 confirm=true 确认。",
        inputSchema: {
          type: "object",
          properties: {
            confirm: { type: "boolean", default: false }
          },
          additionalProperties: false
        }
      }
    ]
  }));

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const { name, arguments: args } = request.params;

    try {
      if (name === "fetch_wiki_page") {
        const input = fetchWikiPageSchema.parse(args ?? {});
        return jsonToolResult(await contentClient.fetchWikiPage(input));
      }

      if (name === "search_wiki") {
        const input = searchWikiSchema.parse(args ?? {});
        return jsonToolResult(await contentClient.searchWiki(input));
      }

      if (name === "get_wiki_attachments") {
        const input = getWikiAttachmentsSchema.parse(args ?? {});
        return jsonToolResult(await contentClient.getWikiAttachments(input.pageId));
      }

      if (name === "wiki_health_check") {
        return jsonToolResult(wikiHealthPayload(auth.statusNow()));
      }

      if (name === "get_wiki_page_context") {
        const input = getWikiPageContextSchema.parse(args ?? {});
        return jsonToolResult(await contentClient.getWikiPageContext(input));
      }

      if (name === "get_wiki_comments") {
        const input = getWikiCommentsSchema.parse(args ?? {});
        return jsonToolResult(await contentClient.getWikiComments(input.pageId, input));
      }

      if (name === "get_wiki_references") {
        const input = getWikiReferencesSchema.parse(args ?? {});
        return jsonToolResult(await contentClient.getWikiReferences(input.pageId, input));
      }

      if (name === "get_wiki_assets") {
        const input = getWikiAssetsSchema.parse(args ?? {});
        return jsonToolResult(await contentClient.getWikiAssets(input.pageId, input));
      }

      if (name === "download_wiki_asset") {
        const input = downloadWikiAssetSchema.parse(args ?? {});
        return jsonToolResult(await contentClient.downloadWikiAsset(input));
      }

      if (name === "get_wiki_requirement_bundle") {
        const input = getWikiRequirementBundleSchema.parse(args ?? {});
        return jsonToolResult(await contentClient.getWikiRequirementBundle(input));
      }

      if (name === "wiki_auth_login") {
        authLoginSchema.parse(args ?? {});
        return jsonToolResult(safeSnapshot(await auth.startLogin()));
      }

      if (name === "wiki_auth_status") {
        authStatusSchema.parse(args ?? {});
        return jsonToolResult(safeSnapshot(await auth.status(undefined, true)));
      }

      if (name === "wiki_auth_logout") {
        const input = authLogoutSchema.parse(args ?? {});
        return jsonToolResult(safeLogoutResult(await auth.logout(input.confirm)));
      }

      return jsonToolResult({ error: `未知工具：${name}` }, true);
    } catch (error) {
      if (AUTH_TOOL_NAMES.has(name)) {
        return jsonToolResult(
          error instanceof z.ZodError
            ? { error: "参数错误" }
            : { error: "Authentication operation failed." },
          true
        );
      }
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
