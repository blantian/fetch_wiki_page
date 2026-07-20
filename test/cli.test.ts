import { describe, expect, it, vi } from "vitest";

import {
  createShutdownCoordinator,
  registerShutdownSignals,
  runCli,
  type CliDeps,
} from "../src/cli.js";
import type { AuthSnapshot } from "../src/auth/models.js";

function authSnapshot(overrides: Partial<AuthSnapshot> = {}): AuthSnapshot {
  return {
    status: "missing",
    authenticated: false,
    source: "missing",
    cookieNames: [],
    ...overrides,
  };
}

function fakeCliDeps(overrides: Partial<CliDeps> = {}) {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const auth = {
    startLogin: vi.fn(async () => authSnapshot({ status: "pending", source: "pending" })),
    waitForTerminalState: vi.fn(async () => {}),
    status: vi.fn(async () => authSnapshot()),
    logout: vi.fn(async () => ({ status: "confirmation_required" })),
  };
  const shutdown = { shutdown: vi.fn(async () => {}) };
  const deps: CliDeps = {
    startServer: vi.fn(async () => {}),
    auth,
    shutdown,
    stdout: (value) => { stdout.push(value); },
    stderr: (value) => { stderr.push(value); },
    ...overrides,
  };
  return { deps, auth, shutdown, stdout, stderr };
}

describe("runCli", () => {
  it("starts stdio only when no arguments are supplied", async () => {
    const { deps, auth, shutdown, stdout, stderr } = fakeCliDeps();

    expect(await runCli([], deps)).toBeUndefined();
    expect(deps.startServer).toHaveBeenCalledOnce();
    expect(auth.startLogin).not.toHaveBeenCalled();
    expect(shutdown.shutdown).not.toHaveBeenCalled();
    expect(stdout).toEqual([]);
    expect(stderr).toEqual([]);
  });

  it.each(["-h", "--help"])("prints help for %s", async (flag) => {
    const { deps, auth, shutdown, stdout, stderr } = fakeCliDeps();

    expect(await runCli([flag], deps)).toBe(0);
    expect(stdout.join("")).toContain("Usage: confluence-wiki-mcp");
    expect(stderr).toEqual([]);
    expect(auth.status).not.toHaveBeenCalled();
    expect(shutdown.shutdown).not.toHaveBeenCalled();
  });

  it("runs auth login, waits for its terminal state, and returns safe JSON", async () => {
    const events: string[] = [];
    const { deps, auth, shutdown, stdout, stderr } = fakeCliDeps();
    auth.startLogin.mockImplementation(async () => {
      events.push("start");
      return authSnapshot({ status: "pending", source: "pending", sessionId: "login-1" });
    });
    auth.waitForTerminalState.mockImplementation(async () => { events.push("wait"); });
    auth.status.mockImplementation(async () => {
      events.push("status");
      return {
        ...authSnapshot({
          status: "authenticated",
          authenticated: true,
          source: "managed_browser",
          cookieNames: ["JSESSIONID"],
          sessionId: "login-1",
        }),
        cookie: "secret-cookie",
      } as AuthSnapshot;
    });
    shutdown.shutdown.mockImplementation(async () => { events.push("shutdown"); });

    expect(await runCli(["auth", "login"], deps)).toBe(0);
    expect(events).toEqual(["start", "wait", "status", "shutdown"]);
    expect(JSON.parse(stdout.join(""))).toEqual({
      status: "authenticated",
      authenticated: true,
      source: "managed_browser",
      cookieNames: ["JSESSIONID"],
      sessionId: "login-1",
    });
    expect(stdout.join("")).not.toContain("secret-cookie");
    expect(stderr).toEqual([]);
  });

  it("returns 1 after a login ends without authentication", async () => {
    const { deps, auth, shutdown, stdout } = fakeCliDeps();
    auth.status.mockResolvedValue(authSnapshot({
      status: "cancelled",
      source: "cancelled",
      message: "Browser window was closed before login.",
    }));

    expect(await runCli(["auth", "login"], deps)).toBe(1);
    expect(JSON.parse(stdout.join(""))).toMatchObject({ status: "cancelled" });
    expect(shutdown.shutdown).toHaveBeenCalledOnce();
  });

  it("probes auth status and returns 0 only when authenticated", async () => {
    const { deps, auth, shutdown, stdout } = fakeCliDeps();
    auth.status.mockResolvedValue(authSnapshot({
      status: "authenticated",
      authenticated: true,
      source: "managed_browser",
      cookieNames: ["JSESSIONID"],
    }));

    expect(await runCli(["auth", "status"], deps)).toBe(0);
    expect(auth.status).toHaveBeenCalledWith(undefined, true);
    expect(JSON.parse(stdout.join(""))).toMatchObject({ authenticated: true });
    expect(shutdown.shutdown).toHaveBeenCalledOnce();
  });

  it("returns 1 for an unauthenticated status", async () => {
    const { deps, shutdown, stdout } = fakeCliDeps();

    expect(await runCli(["auth", "status"], deps)).toBe(1);
    expect(JSON.parse(stdout.join(""))).toMatchObject({ authenticated: false });
    expect(shutdown.shutdown).toHaveBeenCalledOnce();
  });

  it("rejects logout without confirmation", async () => {
    const { deps, auth, shutdown, stdout } = fakeCliDeps();

    expect(await runCli(["auth", "logout"], deps)).toBe(1);
    expect(auth.logout).toHaveBeenCalledWith(false);
    expect(JSON.parse(stdout.join(""))).toEqual({ status: "confirmation_required" });
    expect(shutdown.shutdown).toHaveBeenCalledOnce();
  });

  it("logs out only with a single confirmation flag", async () => {
    const { deps, auth, shutdown, stdout } = fakeCliDeps();
    auth.logout.mockResolvedValue({ status: "logged_out" });

    expect(await runCli(["auth", "logout", "--confirm"], deps)).toBe(0);
    expect(auth.logout).toHaveBeenCalledWith(true);
    expect(JSON.parse(stdout.join(""))).toEqual({ status: "logged_out" });
    expect(shutdown.shutdown).toHaveBeenCalledOnce();
  });

  it.each([
    { argv: ["invalid"] },
    { argv: ["auth"] },
    { argv: ["auth", "unknown"] },
    { argv: ["auth", "login", "extra"] },
    { argv: ["auth", "status", "extra"] },
    { argv: ["auth", "logout", "--confirm", "--confirm"] },
    { argv: ["auth", "logout", "--unknown"] },
    { argv: ["--help", "extra"] },
  ])("returns 2 without invoking auth for malformed argv $argv", async ({ argv }) => {
    const { deps, auth, shutdown, stdout, stderr } = fakeCliDeps();

    expect(await runCli(argv, deps)).toBe(2);
    expect(stdout).toEqual([]);
    expect(stderr.join("")).toContain("Usage:");
    expect(auth.startLogin).not.toHaveBeenCalled();
    expect(auth.status).not.toHaveBeenCalled();
    expect(auth.logout).not.toHaveBeenCalled();
    expect(shutdown.shutdown).not.toHaveBeenCalled();
  });

  it("redacts underlying failures and still shuts authentication down", async () => {
    const { deps, auth, shutdown, stdout, stderr } = fakeCliDeps();
    auth.status.mockRejectedValue(new Error("Cookie=secret-cookie"));

    expect(await runCli(["auth", "status"], deps)).toBe(1);
    expect(shutdown.shutdown).toHaveBeenCalledOnce();
    expect(stdout).toEqual([]);
    expect(JSON.parse(stderr.join(""))).toEqual({
      status: "failed",
      message: "Authentication command failed.",
    });
    expect(stderr.join("")).not.toContain("secret-cookie");
  });

  it("reports shutdown failures safely without printing a success payload", async () => {
    const { deps, auth, shutdown, stdout, stderr } = fakeCliDeps();
    auth.status.mockResolvedValue(authSnapshot({
      status: "authenticated",
      authenticated: true,
      source: "managed_browser",
    }));
    shutdown.shutdown.mockRejectedValue(new Error("secret cleanup path"));

    expect(await runCli(["auth", "status"], deps)).toBe(1);
    expect(shutdown.shutdown).toHaveBeenCalledOnce();
    expect(stdout).toEqual([]);
    expect(stderr.join("")).not.toContain("secret cleanup path");
  });

  it("shares one coordinated cleanup when an auth command races a signal", async () => {
    let releaseStop!: () => void;
    const stopGate = new Promise<void>((resolve) => { releaseStop = resolve; });
    const events: string[] = [];
    const stopIngress = vi.fn(async () => {
      events.push("stop-start");
      await stopGate;
      events.push("stop-end");
    });
    const shutdownAuth = vi.fn(async () => { events.push("auth"); });
    const coordinator = createShutdownCoordinator({ stopIngress, shutdownAuth });
    const listeners = new Map<NodeJS.Signals, () => void>();
    const registrar = {
      once: vi.fn((signal: NodeJS.Signals, listener: () => void) => {
        listeners.set(signal, listener);
      }),
      off: vi.fn(),
      exit: vi.fn(),
    };
    registerShutdownSignals(coordinator, registrar);
    const { deps, auth } = fakeCliDeps({ shutdown: coordinator });
    auth.status.mockResolvedValue(authSnapshot({
      status: "authenticated",
      authenticated: true,
      source: "managed_browser",
    }));

    const command = runCli(["auth", "status"], deps);
    await vi.waitFor(() => expect(stopIngress).toHaveBeenCalledOnce());
    listeners.get("SIGINT")?.();
    releaseStop();

    expect(await command).toBe(0);
    await vi.waitFor(() => expect(registrar.exit).toHaveBeenCalledWith(130));
    expect(stopIngress).toHaveBeenCalledOnce();
    expect(shutdownAuth).toHaveBeenCalledOnce();
    expect(events).toEqual(["stop-start", "stop-end", "auth"]);
  });
});
