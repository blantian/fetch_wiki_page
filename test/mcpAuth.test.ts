import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it, vi } from "vitest";

import { ManagedBrowserAuth } from "../src/auth/manager.js";
import type { AuthSnapshot } from "../src/auth/models.js";
import { registerAuthShutdown } from "../src/cli.js";
import { ConfluenceClient } from "../src/confluence.js";
import { WikiHttpClient } from "../src/httpClient.js";
import { createMcpServer, createProductionMcpRuntime } from "../src/mcpServer.js";

function snapshot(overrides: Partial<AuthSnapshot> = {}): AuthSnapshot {
  return {
    status: "missing",
    authenticated: false,
    source: "missing",
    cookieNames: [],
    ...overrides,
  };
}

function fakeDependencies() {
  const auth = {
    startLogin: vi.fn(async () => snapshot({
      status: "pending",
      source: "pending",
      sessionId: "login-1",
    })),
    status: vi.fn(async () => snapshot()),
    statusNow: vi.fn(() => snapshot()),
    logout: vi.fn(async () => ({
      status: "confirmation_required",
      message: "Confirmation required.",
    })),
  };
  const contentClient = {
    fetchWikiPage: vi.fn(async () => ({
      title: "Page",
      format: "markdown" as const,
      body: "body",
      referencedPageIds: [],
      source: "rest" as const,
    })),
    searchWiki: vi.fn(),
    getWikiAttachments: vi.fn(),
    getWikiPageContext: vi.fn(),
    getWikiComments: vi.fn(),
    getWikiReferences: vi.fn(),
    getWikiAssets: vi.fn(),
    downloadWikiAsset: vi.fn(),
    getWikiRequirementBundle: vi.fn(),
  };
  return { auth, contentClient };
}

async function connectedMcp(deps = fakeDependencies()) {
  const server = createMcpServer(deps);
  const client = new Client({ name: "mcp-auth-test", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return {
    ...deps,
    client,
    async close() {
      await client.close();
      await server.close();
    },
  };
}

function jsonPayload(result: Awaited<ReturnType<Client["callTool"]>>): Record<string, unknown> {
  const block = result.content[0];
  if (!block || block.type !== "text") throw new Error("Expected a text tool result");
  return JSON.parse(block.text) as Record<string, unknown>;
}

describe("MCP managed authentication tools", () => {
  it("lists the three exact authentication schemas", async () => {
    const mcp = await connectedMcp();
    try {
      const { tools } = await mcp.client.listTools();
      const authTools = tools.filter((tool) => tool.name.startsWith("wiki_auth_"));

      expect(authTools.map((tool) => tool.name)).toEqual([
        "wiki_auth_login",
        "wiki_auth_status",
        "wiki_auth_logout",
      ]);
      expect(authTools.map((tool) => tool.inputSchema)).toEqual([
        { type: "object", properties: {}, additionalProperties: false },
        { type: "object", properties: {}, additionalProperties: false },
        {
          type: "object",
          properties: { confirm: { type: "boolean", default: false } },
          additionalProperties: false,
        },
      ]);
    } finally {
      await mcp.close();
    }
  });

  it("starts login and immediately returns only the pending safe snapshot", async () => {
    const mcp = await connectedMcp();
    mcp.auth.startLogin.mockResolvedValue({
      ...snapshot({ status: "pending", source: "pending", sessionId: "login-1" }),
      cookie: "secret-cookie",
      extension: "not-allowed",
    } as AuthSnapshot);
    try {
      const result = await mcp.client.callTool({ name: "wiki_auth_login", arguments: {} });

      expect(mcp.auth.startLogin).toHaveBeenCalledOnce();
      expect(jsonPayload(result)).toEqual({
        status: "pending",
        authenticated: false,
        source: "pending",
        cookieNames: [],
        sessionId: "login-1",
      });
      expect(JSON.stringify(result)).not.toContain("secret-cookie");
      expect(JSON.stringify(result)).not.toContain("not-allowed");
    } finally {
      await mcp.close();
    }
  });

  it("probes status and projects only safe fields", async () => {
    const mcp = await connectedMcp();
    mcp.auth.status.mockResolvedValue({
      ...snapshot({
        status: "authenticated",
        authenticated: true,
        source: "managed_browser",
        cookieNames: ["JSESSIONID"],
      }),
      cookie: "secret-cookie",
      extension: "not-allowed",
    } as AuthSnapshot);
    try {
      const result = await mcp.client.callTool({
        name: "wiki_auth_status",
        arguments: {},
      });

      expect(mcp.auth.status).toHaveBeenCalledWith(undefined, true);
      expect(jsonPayload(result)).toEqual({
        status: "authenticated",
        authenticated: true,
        source: "managed_browser",
        cookieNames: ["JSESSIONID"],
      });
      expect(JSON.stringify(result)).not.toContain("secret-cookie");
      expect(JSON.stringify(result)).not.toContain("not-allowed");
    } finally {
      await mcp.close();
    }
  });

  it("defaults logout confirmation to false and returns a safe result", async () => {
    const mcp = await connectedMcp();
    try {
      const result = await mcp.client.callTool({ name: "wiki_auth_logout", arguments: {} });

      expect(mcp.auth.logout).toHaveBeenCalledWith(false);
      expect(jsonPayload(result)).toEqual({
        status: "confirmation_required",
        message: "Confirmation required.",
      });
    } finally {
      await mcp.close();
    }
  });

  it("uses only statusNow for health and redacts arbitrary snapshot fields", async () => {
    const mcp = await connectedMcp();
    mcp.auth.statusNow.mockReturnValue({
      ...snapshot({ status: "authenticated", authenticated: true, source: "managed_browser" }),
      cookie: "secret-cookie",
      extension: "not-allowed",
    } as AuthSnapshot);
    try {
      const result = await mcp.client.callTool({ name: "wiki_health_check", arguments: {} });
      const payload = jsonPayload(result);

      expect(mcp.auth.statusNow).toHaveBeenCalledOnce();
      expect(mcp.auth.startLogin).not.toHaveBeenCalled();
      expect(mcp.auth.status).not.toHaveBeenCalled();
      expect(mcp.auth.logout).not.toHaveBeenCalled();
      expect(payload.managedAuth).toEqual({
        status: "authenticated",
        authenticated: true,
        source: "managed_browser",
        cookieNames: [],
      });
      expect(JSON.stringify(payload)).not.toContain("secret-cookie");
      expect(JSON.stringify(payload)).not.toContain("not-allowed");
    } finally {
      await mcp.close();
    }
  });

  it.each(["wiki_auth_login", "wiki_auth_status", "wiki_auth_logout"])(
    "sanitizes %s failures",
    async (name) => {
      const deps = fakeDependencies();
      if (name === "wiki_auth_login") deps.auth.startLogin.mockRejectedValue(new Error("secret-cookie"));
      if (name === "wiki_auth_status") deps.auth.status.mockRejectedValue(new Error("secret-cookie"));
      if (name === "wiki_auth_logout") deps.auth.logout.mockRejectedValue(new Error("secret-cookie"));
      const mcp = await connectedMcp(deps);
      try {
        const result = await mcp.client.callTool({ name, arguments: {} });

        expect(result.isError).toBe(true);
        expect(jsonPayload(result)).toEqual({ error: "Authentication operation failed." });
        expect(JSON.stringify(result)).not.toContain("secret-cookie");
      } finally {
        await mcp.close();
      }
    }
  );

  it("uses the injected content client for content tools", async () => {
    const mcp = await connectedMcp();
    try {
      const result = await mcp.client.callTool({
        name: "fetch_wiki_page",
        arguments: { pageId: "123" },
      });

      expect(mcp.contentClient.fetchWikiPage).toHaveBeenCalledWith({
        pageId: "123",
        format: "markdown",
      });
      expect(jsonPayload(result)).toMatchObject({ title: "Page", body: "body" });
    } finally {
      await mcp.close();
    }
  });
});

describe("production MCP composition", () => {
  it("shares one auth identity across the HTTP client, MCP server, and CLI runtime", async () => {
    const auth = new ManagedBrowserAuth({ system: "Linux" });
    const statusNow = vi.spyOn(auth, "statusNow");
    const httpClient = new WikiHttpClient(auth);
    const contentClient = new ConfluenceClient(httpClient);
    const getAuth = vi.fn(() => auth);
    const createHttpClient = vi.fn(() => httpClient);
    const createContentClient = vi.fn(() => contentClient);

    const runtime = createProductionMcpRuntime({
      getAuth,
      createHttpClient,
      createContentClient,
    });

    expect(getAuth).toHaveBeenCalledOnce();
    expect(createHttpClient).toHaveBeenCalledWith(auth);
    expect(createContentClient).toHaveBeenCalledWith(httpClient);
    expect(runtime.auth).toBe(auth);

    const client = new Client({ name: "runtime-test", version: "1.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([runtime.server.connect(serverTransport), client.connect(clientTransport)]);
    try {
      await client.callTool({ name: "wiki_health_check", arguments: {} });
      expect(statusNow).toHaveBeenCalledOnce();
    } finally {
      await client.close();
      await runtime.server.close();
    }
  });

  it("registers both termination signals once, drains shutdown once, and removes listeners", async () => {
    const listeners = new Map<NodeJS.Signals, () => void>();
    const registrar = {
      once: vi.fn((signal: NodeJS.Signals, listener: () => void) => {
        listeners.set(signal, listener);
      }),
      off: vi.fn((signal: NodeJS.Signals) => {
        listeners.delete(signal);
      }),
      exit: vi.fn(),
    };
    const auth = { shutdown: vi.fn(async () => {}) };

    const dispose = registerAuthShutdown(auth, registrar);
    const sigint = listeners.get("SIGINT");
    const sigterm = listeners.get("SIGTERM");

    expect(registrar.once.mock.calls.map(([signal]) => signal)).toEqual(["SIGINT", "SIGTERM"]);
    sigint?.();
    sigterm?.();
    await vi.waitFor(() => expect(auth.shutdown).toHaveBeenCalledOnce());
    await vi.waitFor(() => expect(registrar.exit).toHaveBeenCalledWith(130));
    expect(registrar.off).toHaveBeenCalledWith("SIGINT", expect.any(Function));
    expect(registrar.off).toHaveBeenCalledWith("SIGTERM", expect.any(Function));

    dispose();
    expect(auth.shutdown).toHaveBeenCalledOnce();
  });
});
