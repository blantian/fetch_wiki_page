import {wikiTools,runWikiTool} from "./wikiWrite.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema
} from "@modelcontextprotocol/sdk/types.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { Readable, Writable } from "node:stream";
import { z } from "zod";

import { MainChrome, ChromeError } from "./mainChrome.js";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { SiteRegistry, siteKey, probeSite } from "./sites.js";
import { normalizeSite } from "./wikiUrl.js";
import { defaultProfileDir } from "./auth/profile.js";
import { HttpSessionValidator } from "./auth/validator.js";
import { TokenAuth } from "./auth/token.js";
import { getManagedAuth, ManagedBrowserAuth } from "./auth/manager.js";
import type { AuthResolver, AuthSnapshot } from "./auth/models.js";
import { createShutdownCoordinator, type ShutdownCoordinator } from "./cli.js";
import { ConfluenceClient, toStructuredError, WIKI_BASE_URL } from "./confluence.js";
import { AuthRequiredError } from "./auth/models.js";
import { WikiHttpClient, WikiHttpError } from "./httpClient.js";

const TOOL_NAMES = [
  ...wikiTools.map(t=>t.name),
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
  "wiki_auth_logout", "wiki_list_sites", "wiki_set_default_site", "wiki_probe_site"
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
  const sites = new SiteRegistry();
  const ownsLegacy = (url: URL) => sites.owns(WIKI_BASE_URL, url);
  const auth = overrides.getAuth ? overrides.getAuth() : getManagedAuth({
    validator: new HttpSessionValidator(undefined, 10000, 5, WIKI_BASE_URL, undefined, ownsLegacy)
  });
  const http = (overrides.createHttpClient ?? ((resolver) => new WikiHttpClient(resolver, { owns: ownsLegacy })))(auth);
  const contentClient = (
    overrides.createContentClient ?? ((client) => new ConfluenceClient(client))
  )(http);
  const mainChrome = !overrides.getAuth && process.env.CONFLUENCE_BROWSER !== "managed" &&
    (process.env.CONFLUENCE_BROWSER === "main" || existsSync(join(homedir(),
      "Library/Application Support/Google/Chrome/NativeMessagingHosts/cn.illjj.confluence_mcp.json")));
  const chromeSessions = new Map<string,MainChrome>();
  const sessions = new Map<string, ManagedBrowserAuth | TokenAuth>();
  const tokens = JSON.parse(process.env.CONFLUENCE_AUTH_HEADERS ?? "{}") as Record<string,string>;
  const server = createMcpServer({ auth, contentClient }, base => {
    if (mainChrome && !tokens[base]) {
      const browser = chromeSessions.get(base) ?? new MainChrome(base);
      chromeSessions.set(base,browser);
      return {auth:browser,contentClient:new ConfluenceClient(browser)};
    }
    if (base === WIKI_BASE_URL && !tokens[base]) return { auth, contentClient };
    const owns = (url: URL) => sites.owns(base, url);
    let session = sessions.get(base);
    if (!session) {
      session = tokens[base] ? new TokenAuth(base, tokens[base], owns) : new ManagedBrowserAuth({
        baseUrl: base, validator: new HttpSessionValidator(undefined, 10000, 5, base, undefined, owns),
        profileDir: defaultProfileDir() + "-" + siteKey(base)
      });
      sessions.set(base, session);
    }
    const http = new WikiHttpClient(session, { baseUrl: base, owns });
    return { auth: session, contentClient: new ConfluenceClient(http) };
  }, sites, mainChrome);
  const shutdown = createShutdownCoordinator({
    stopIngress: () => server.close(),
    shutdownAuth: async () => { await Promise.all([auth, ...sessions.values()].map(s => s.shutdown())); },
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

export function createMcpServer(defaults: McpServerDeps, resolve?: (base: string) => McpServerDeps, sites = new SiteRegistry(), mainChrome = false): Server {

  const server = new Server(
    {
      name: "confluence-wiki-mcp-server",
      version: "0.4.0"
    },
    {
      capabilities: {
        tools: {}
      }
    }
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: [
      ...wikiTools,
      { name: "wiki_list_sites", description: "列出已登记站点和默认地址", inputSchema: { type: "object", properties: {} } },
      { name: "wiki_probe_site", description: "匿名检测用户指定的 Confluence 部署根地址。register=true 时登记已识别站点，探测不使用浏览器凭据。",
        inputSchema: { type: "object", properties: { register: { type: "boolean" } }, required: ["baseUrl"] } },
      { name: "wiki_set_default_site", description: "选择已登记站点作为默认地址", inputSchema: { type: "object", properties: {}, required: ["baseUrl"] } },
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
        description: "下载 Wiki 附件或图片到本地目录。仅支持当前站点。",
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
        description: "传入部署根地址，主 Chrome 模式优先复用已授权标签，匿名时打开登录页。HTTP 会由浏览器明文传输会话。",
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
        description: "主 Chrome 模式解除来源授权，托管模式删除托管 Profile。需要 confirm=true。",
        inputSchema: {
          type: "object",
          properties: {
            confirm: { type: "boolean", default: false }
          },
          additionalProperties: false
        }
      }
    ].map(tool => ({
      ...tool, inputSchema: { ...tool.inputSchema, type: "object" as const,
        properties: { ...tool.inputSchema.properties, ...(tool.name === "wiki_list_sites" ? {} : {
          baseUrl: { type: "string", description: "Confluence 部署根地址（含子路径）。写入必填，读取时可按 URL 或默认站点选择。" }
        }) }
      }
    }))
  }));

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const { name, arguments: params } = request.params;
    const { baseUrl, ...args } = params ?? {};
    let base: string;
    try {
      if (name === "wiki_list_sites") return jsonToolResult({ sites: sites.list(), defaultSite: sites.select() });
      const explicit = baseUrl === undefined ? undefined : normalizeSite(z.string().parse(baseUrl));
      if (name === "wiki_probe_site") {
        if (!explicit) throw new Error();
        const result = await probeSite(explicit).catch(() => undefined);
        if (!result) return jsonToolResult({
          baseUrl: explicit, error: "匿名探测失败，请检查网络、部署路径及 TLS 连接。未发送任何认证信息。"
        }, true);
        if (args.register === true && result.confluence) sites.add(explicit);
        return jsonToolResult(result);
      }
      if (name === "wiki_set_default_site") {
        if (!explicit) throw new Error();
        sites.setDefault(explicit);
        return jsonToolResult({ defaultSite: explicit });
      }
      if (name === "wiki_auth_login" && explicit) {
        authLoginSchema.parse(args);
        if (mainChrome || explicit.startsWith("https://")) sites.add(explicit);
        base = explicit;
      } else {
        base = sites.select(explicit, z.string().optional().parse(args.url));
      }
    } catch {
      return jsonToolResult({error: "请检查站点地址、网络和参数，先用 wiki_probe_site 探测并登记，确保 URL 与站点一致。"}, true);
    }
    if (!mainChrome && base.startsWith("http:") && AUTH_TOOL_NAMES.has(name)) {
      return jsonToolResult({ baseUrl: base, authenticated: false, status: "anonymous_only",
        message: "HTTP 仅支持匿名访问，登录请提供 HTTPS 地址。" }, name === "wiki_auth_login");
    }

    try {
      if (!resolve && base !== WIKI_BASE_URL) throw new Error("Site unavailable");
      const { auth, contentClient } = resolve ? resolve(base) : defaults;
      if (wikiTools.some(t=>t.name===name)) {
        if (!(auth instanceof MainChrome)) throw new ChromeError("此工具要求主 Chrome 模式。");
        if (/^(create|update|append|upload)_/.test(name) && !baseUrl) throw new ChromeError("写操作必须指定 baseUrl。");
        return jsonToolResult(await runWikiTool(auth,name,args));
      }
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
        return jsonToolResult({ ...wikiHealthPayload(auth.statusNow()), baseUrl: base });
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
      if (error instanceof ChromeError) return jsonToolResult({baseUrl:base,error:error.message},true);
      if (mainChrome && error instanceof WikiHttpError && error.status===403) {
        return jsonToolResult({baseUrl:base,error:"当前账号无权读取该资源。"},true);
      }
      if (wikiTools.some(t=>t.name===name) && error instanceof WikiHttpError) {
        return jsonToolResult({baseUrl:base,status:error.status,error:error.status===409?"版本或名称冲突，请重新读取。":"Wiki 请求失败，请检查目标是否存在、登录状态和权限。"},true);
      }
      if (AUTH_TOOL_NAMES.has(name)) {
        return jsonToolResult(
          error instanceof z.ZodError
            ? { error: "参数错误" }
            : { error: "Authentication operation failed." },
          true
        );
      }
      if (error instanceof AuthRequiredError || (error instanceof WikiHttpError && [401,403].includes(error.status))) {
        if (base.startsWith("http:")) return jsonToolResult({ error: "该资源不允许匿名访问。HTTP 禁止发送凭据，请提供 HTTPS 部署地址。", baseUrl: base }, true);
        if (base !== WIKI_BASE_URL) return jsonToolResult({ error: "请检查访问权限，或使用此 baseUrl 调用 wiki_auth_login。", baseUrl: base }, true);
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
