import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";

function readJson(path: string): Record<string, any> {
  return JSON.parse(readFileSync(path, "utf8")) as Record<string, any>;
}

describe("published product contract", () => {
  test("keeps npm, lockfile, and MCP Registry identity at version 0.3.0", () => {
    const pkg = readJson("package.json");
    const lock = readJson("package-lock.json");
    const server = readJson("server.json");

    expect(pkg.name).toBe("confluence-wiki-mcp-server");
    expect(pkg.version).toBe("0.3.0");
    expect(lock.name).toBe(pkg.name);
    expect(lock.version).toBe(pkg.version);
    expect(lock.packages[""].name).toBe(pkg.name);
    expect(lock.packages[""].version).toBe(pkg.version);

    expect(server.$schema).toBe(
      "https://static.modelcontextprotocol.io/schemas/2025-12-11/server.schema.json",
    );
    expect(server.name).toBe("io.github.blantian/confluence-wiki-mcp");
    expect(server.version).toBe(pkg.version);
    expect(server.repository).toEqual({
      url: "https://github.com/blantian/fetch_wiki_page",
      source: "github",
    });
    expect(server.packages).toHaveLength(1);
    expect(server.packages[0]).toMatchObject({
      identifier: "confluence-wiki-mcp-server",
      registryType: "npm",
      version: pkg.version,
      transport: { type: "stdio" },
    });
  });

  test("publishes only runtime files with MIT and macOS metadata", () => {
    const pkg = readJson("package.json");
    const license = readFileSync("LICENSE", "utf8");
    const gitignore = readFileSync(".gitignore", "utf8").split(/\r?\n/);

    expect(pkg.engines.node).toBe(">=18.17");
    expect(pkg.devDependencies.yaml).toMatch(/^\^2\./);
    expect(pkg.license).toBe("MIT");
    expect(pkg.repository).toEqual({
      type: "git",
      url: "git+https://github.com/blantian/fetch_wiki_page.git",
    });
    expect(pkg.homepage).toBe("https://github.com/blantian/fetch_wiki_page#readme");
    expect(pkg.bugs).toEqual({
      url: "https://github.com/blantian/fetch_wiki_page/issues",
    });
    expect(pkg.os).toEqual(["darwin"]);
    expect(pkg.files).toEqual([
      "dist/**/*.js",
      "dist/**/*.d.ts",
      "chrome-extension/manifest.json",
      "chrome-extension/worker.js",
      "scripts/install-chrome-host.mjs",
      "README.md",
      "LICENSE",
      "server.json",
    ]);
    expect(pkg.scripts.build).toBe("npm run clean && tsc -p tsconfig.json");
    expect(pkg.scripts.clean).toContain("rmSync('dist'");

    expect(license).toContain("MIT License");
    expect(license).toContain("Copyright (c) 2026 buluesky");
    expect(gitignore).toEqual(expect.arrayContaining([".ccb/", ".claude/", ".superpowers/"]));
  });

  test("vitest config scopes test discovery to project test tree only", () => {
    const config = readFileSync("vitest.config.ts", "utf8");
    // fail-closed: must use include (whitelist), not rely on exclude alone
    expect(config).toMatch(/include:\s*\[/);
    // exact project test tree pattern
    expect(config).toMatch(/test\/\*\*\/\*\.test\.ts/);
  });
});
