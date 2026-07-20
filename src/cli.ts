import type { ManagedBrowserAuth } from "./auth/manager.js";
import type { AuthSnapshot } from "./auth/models.js";

export type CliAuth = Pick<
  ManagedBrowserAuth,
  "startLogin" | "waitForTerminalState" | "status" | "logout" | "shutdown"
>;

export interface CliDeps {
  startServer(): Promise<void>;
  auth: CliAuth;
  stdout(value: string): void;
  stderr(value: string): void;
}

export interface SignalRegistrar {
  once(signal: NodeJS.Signals, listener: () => void): void;
  off(signal: NodeJS.Signals, listener: () => void): void;
  exit(code: number): void;
}

const processSignalRegistrar: SignalRegistrar = {
  once: (signal, listener) => { process.once(signal, listener); },
  off: (signal, listener) => { process.off(signal, listener); },
  exit: (code) => { process.exit(code); },
};

/** Register process cleanup without writing to stdio or retaining stale signal listeners. */
export function registerAuthShutdown(
  auth: Pick<ManagedBrowserAuth, "shutdown">,
  registrar: SignalRegistrar = processSignalRegistrar
): () => void {
  let active = true;
  let shutdownStarted = false;
  const onSigint = (): void => { onSignal("SIGINT"); };
  const onSigterm = (): void => { onSignal("SIGTERM"); };
  const dispose = (): void => {
    if (!active) return;
    active = false;
    registrar.off("SIGINT", onSigint);
    registrar.off("SIGTERM", onSigterm);
  };
  const onSignal = (signal: NodeJS.Signals): void => {
    if (!active || shutdownStarted) return;
    shutdownStarted = true;
    dispose();
    void auth.shutdown()
      .catch(() => {
        // Signal cleanup failures must never leak internal details to stdio.
      })
      .finally(() => {
        registrar.exit(signal === "SIGINT" ? 130 : 143);
      });
  };

  registrar.once("SIGINT", onSigint);
  registrar.once("SIGTERM", onSigterm);
  return dispose;
}

interface CommandResult {
  code: number;
  payload: Record<string, unknown>;
}

const HELP = "Usage: confluence-wiki-mcp [auth login|status|logout [--confirm]]";
const AUTH_HELP = "Usage: confluence-wiki-mcp auth [login|status|logout]";
const LOGIN_HELP = "Usage: confluence-wiki-mcp auth login";
const STATUS_HELP = "Usage: confluence-wiki-mcp auth status";
const LOGOUT_HELP = "Usage: confluence-wiki-mcp auth logout [--confirm]";
const SAFE_FAILURE = {
  status: "failed",
  message: "Authentication command failed.",
};

function writeJson(writer: (value: string) => void, value: unknown): void {
  writer(`${JSON.stringify(value)}\n`);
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

async function runAuth(
  deps: CliDeps,
  operation: () => Promise<CommandResult>
): Promise<number> {
  let shutdownStarted = false;
  try {
    const result = await operation();
    shutdownStarted = true;
    await deps.auth.shutdown();
    writeJson(deps.stdout, result.payload);
    return result.code;
  } catch {
    if (!shutdownStarted) {
      try {
        shutdownStarted = true;
        await deps.auth.shutdown();
      } catch {
        // Authentication errors and cleanup errors share one fixed safe response.
      }
    }
    writeJson(deps.stderr, SAFE_FAILURE);
    return 1;
  }
}

function malformed(deps: CliDeps, usage: string): number {
  deps.stderr(`${usage}\n`);
  return 2;
}

/** Dispatch stdio startup or the managed authentication CLI. */
export async function runCli(
  argv: readonly string[],
  deps: CliDeps
): Promise<number | undefined> {
  if (argv.length === 0) {
    await deps.startServer();
    return undefined;
  }

  if (argv[0] === "-h" || argv[0] === "--help") {
    if (argv.length !== 1) return malformed(deps, HELP);
    deps.stdout(`${HELP}\n`);
    return 0;
  }

  if (argv[0] !== "auth") return malformed(deps, HELP);
  if (argv.length < 2) return malformed(deps, AUTH_HELP);

  const subcommand = argv[1];
  const rest = argv.slice(2);

  if (subcommand === "login") {
    if (rest.length !== 0) return malformed(deps, LOGIN_HELP);
    return runAuth(deps, async () => {
      await deps.auth.startLogin();
      await deps.auth.waitForTerminalState();
      const snapshot = await deps.auth.status();
      return {
        code: snapshot.authenticated ? 0 : 1,
        payload: safeSnapshot(snapshot),
      };
    });
  }

  if (subcommand === "status") {
    if (rest.length !== 0) return malformed(deps, STATUS_HELP);
    return runAuth(deps, async () => {
      const snapshot = await deps.auth.status(undefined, true);
      return {
        code: snapshot.authenticated ? 0 : 1,
        payload: safeSnapshot(snapshot),
      };
    });
  }

  if (subcommand === "logout") {
    const confirmed = rest.length === 1 && rest[0] === "--confirm";
    if (rest.length !== 0 && !confirmed) return malformed(deps, LOGOUT_HELP);
    return runAuth(deps, async () => {
      const result = await deps.auth.logout(confirmed);
      return {
        code: confirmed && result.status === "logged_out" ? 0 : 1,
        payload: safeLogoutResult(result),
      };
    });
  }

  return malformed(deps, AUTH_HELP);
}
