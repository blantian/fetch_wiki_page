#!/usr/bin/env node
import { registerShutdownSignals, runCli } from "./cli.js";
import { connectStdioRuntime, createProductionMcpRuntime } from "./mcpServer.js";

const runtime = createProductionMcpRuntime();

async function startServer(): Promise<void> {
  await connectStdioRuntime(runtime);
}

async function main(): Promise<void> {
  const unregisterSignals = registerShutdownSignals(runtime.shutdown);
  const result = await runCli(process.argv.slice(2), {
    startServer,
    auth: runtime.auth,
    shutdown: runtime.shutdown,
    stdout: (value) => { process.stdout.write(value); },
    stderr: (value) => { process.stderr.write(value); },
  });
  if (result !== undefined) {
    unregisterSignals();
    process.exitCode = result;
  }
}

main().catch(() => {
  console.error(JSON.stringify({ status: "failed", message: "Command failed." }));
  process.exitCode = 1;
});
