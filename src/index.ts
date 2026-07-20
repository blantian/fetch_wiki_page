#!/usr/bin/env node
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";

import { getManagedAuth } from "./auth/index.js";
import { runCli } from "./cli.js";
import { createMcpServer } from "./mcpServer.js";

async function startServer(): Promise<void> {
  const server = createMcpServer();
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

async function main(): Promise<void> {
  const result = await runCli(process.argv.slice(2), {
    startServer,
    auth: getManagedAuth(),
    stdout: (value) => { process.stdout.write(value); },
    stderr: (value) => { process.stderr.write(value); },
  });
  if (result !== undefined) process.exitCode = result;
}

main().catch(() => {
  console.error(JSON.stringify({ status: "failed", message: "Command failed." }));
  process.exitCode = 1;
});
