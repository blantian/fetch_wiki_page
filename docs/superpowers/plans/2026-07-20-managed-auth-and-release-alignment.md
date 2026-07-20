# Managed Authentication and Release Alignment Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Release version 0.2.0 with managed macOS Chrome Profile authentication, matching CLI and MCP auth operations, and npm Trusted Publishing plus MCP Registry metadata.

**Architecture:** A focused `src/auth/` package owns Profile safety, Playwright browser access, validation, and the authentication state machine. The HTTP client consumes an injected asynchronous auth resolver; CLI and MCP tools share the same manager. Contract tests lock down the npm artifact, public versions, documentation, and least-privilege release workflow.

**Tech Stack:** TypeScript 5, Node.js 18+, Vitest, MCP TypeScript SDK, `playwright-core` with installed Google Chrome, undici, npm Trusted Publishing, MCP Registry `server.json`.

## Global Constraints

- Production authentication supports macOS and installed Google Chrome only.
- The managed Profile is `~/Library/Application Support/confluence-wiki-mcp/browser-profile`, mode `0700`, with a package ownership marker.
- Only `wiki.imgo.tv` and `.wiki.imgo.tv` Cookie domains are allowed; Cookie values never enter status, logs, errors, or MCP responses.
- Remove `WIKI_COOKIE`, `WIKI_COOKIE_FILE`, CAgent cookie files, and Cookie-Editor onboarding without fallback compatibility.
- Retain `WIKI_REQUEST_TIMEOUT_MS`; retain stdio transport and all existing Wiki content tool success contracts.
- Public version is `0.2.0`; npm package is `confluence-wiki-mcp-server`; binary is `confluence-wiki-mcp`; Registry name is `io.github.buluesky/confluence-wiki-mcp`.
- Add an MIT `LICENSE`; do not publish tests, local agent state, secrets, or source maps.
- Do not modify `/Users/buluesky/mcp/lanhu-design-mcp`.
- Preserve unrelated existing workspace changes and stage only task-owned files.

## File Structure

**Create:**

- `src/auth/models.ts` — auth states, safe snapshots, cookie info, protocols, typed errors.
- `src/auth/profile.ts` — Profile path/ownership, domain filtering, header formatting, safe removal.
- `src/auth/browser.ts` — Playwright system-Chrome adapter and browser session cleanup.
- `src/auth/validator.ts` — authenticated-session probe.
- `src/auth/manager.ts` — state machine, cache, locks, login worker, logout, singleton.
- `src/auth/index.ts` — stable auth exports.
- `src/cli.ts` — server/auth command dispatch and safe JSON exit behavior.
- `test/auth/profile.test.ts`, `browser.test.ts`, `validator.test.ts`, `manager.test.ts` — auth unit coverage.
- `test/cli.test.ts` — CLI contract coverage.
- `test/httpClient.test.ts` — resolver and invalidation coverage.
- `test/mcpAuth.test.ts` — auth MCP registration and behavior.
- `test/contracts/product.test.ts`, `releaseWorkflow.test.ts` — public package and workflow contracts.
- `server.json`, `.github/workflows/release.yml`, `LICENSE` — distribution contract.

**Modify:**

- `src/httpClient.ts` — replace global Cookie reads with injected async auth resolution.
- `src/confluence.ts` — keep client injection and map managed-auth failures safely.
- `src/mcpServer.ts` — wire resolver and expose three auth tools.
- `src/index.ts` — delegate argument handling to CLI.
- `src/cookie.ts` — remove after consumers/tests migrate.
- `test/confluence.test.ts` — remove legacy Cookie tests and update health expectations.
- `package.json`, `package-lock.json`, `tsconfig.json`, `.gitignore`, `README.md` — dependencies, release files, onboarding, and local-state ignores.

---

### Task 1: Safe Authentication Models and Managed Profile

**Files:**
- Create: `src/auth/models.ts`
- Create: `src/auth/profile.ts`
- Create: `src/auth/index.ts`
- Test: `test/auth/profile.test.ts`

**Interfaces:**
- Produces: `AuthState`, `AuthSnapshot`, `CookieInfo`, `AuthResolver`, auth error classes.
- Produces: `defaultProfileDir(system?, home?)`, `ensureOwnedProfile(path)`, `removeOwnedProfile(path)`, `filterWikiCookies(cookies)`, `formatCookieHeader(cookies)`.

- [ ] **Step 1: Write failing Profile and redaction tests**

```ts
import { mkdtemp, lstat, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  PROFILE_MARKER,
  defaultProfileDir,
  ensureOwnedProfile,
  filterWikiCookies,
  formatCookieHeader,
  removeOwnedProfile
} from "../../src/auth/profile.js";

it("uses the dedicated macOS Application Support profile", () => {
  expect(defaultProfileDir("Darwin", "/Users/tester")).toBe(
    "/Users/tester/Library/Application Support/confluence-wiki-mcp/browser-profile"
  );
  expect(() => defaultProfileDir("Linux", "/home/tester")).toThrow(/macOS only/);
});

it("owns the directory, applies 0700, and removes only marked profiles", async () => {
  const root = await mkdtemp(join(tmpdir(), "wiki-auth-"));
  const profile = join(root, "profile");
  await ensureOwnedProfile(profile);
  expect((await lstat(profile)).mode & 0o777).toBe(0o700);
  expect(await readFile(join(profile, PROFILE_MARKER), "utf8")).toBe("");
  await removeOwnedProfile(profile);
  await expect(lstat(profile)).rejects.toThrow();
});

it("filters foreign domains and formats deterministically without status values", () => {
  const allowed = filterWikiCookies([
    { name: "B", value: "secret-b", domain: ".wiki.imgo.tv" },
    { name: "A", value: "secret-a", domain: "wiki.imgo.tv" },
    { name: "foreign", value: "leak", domain: ".example.com" }
  ]);
  expect(allowed.map((cookie) => cookie.name)).toEqual(["B", "A"]);
  expect(formatCookieHeader(allowed)).toBe("A=secret-a; B=secret-b");
});
```

- [ ] **Step 2: Run the test and verify RED**

Run: `npx vitest run test/auth/profile.test.ts`

Expected: FAIL because `src/auth/profile.ts` does not exist.

- [ ] **Step 3: Implement models and Profile safety**

Define the exact shared contracts:

```ts
export type AuthState =
  | "missing" | "pending" | "authenticated" | "auth_required"
  | "cancelled" | "timed_out" | "unsupported_platform"
  | "dependency_missing" | "profile_locked" | "failed";

export interface AuthSnapshot {
  status: AuthState;
  authenticated: boolean;
  source: "managed_browser" | AuthState;
  cookieNames: string[];
  sessionId?: string;
  message?: string;
}

export interface CookieInfo {
  cookie: string;
  source: "managed_browser";
  cookieNames: string[];
}

export interface AuthResolver {
  resolveCookie(): Promise<CookieInfo>;
  invalidate(): void;
}
```

Implement Profile operations with `mkdir({recursive:true, mode:0o700})`,
`chmod(0o700)`, a `.confluence-wiki-mcp-profile` marker, `lstat` symlink checks,
default-Chrome-Profile refusal, exact Wiki-domain filtering, and alphabetic
header formatting. Export typed `UnsupportedPlatformError` and
`UnsafeProfileError` from `models.ts`.

- [ ] **Step 4: Run the Profile tests and verify GREEN**

Run: `npx vitest run test/auth/profile.test.ts`

Expected: all Profile tests PASS.

- [ ] **Step 5: Commit Task 1**

```bash
git add src/auth/models.ts src/auth/profile.ts src/auth/index.ts test/auth/profile.test.ts
git commit -m "feat(auth): add safe managed profile primitives"
```

### Task 2: Browser Adapter and Session Validator

**Files:**
- Create: `src/auth/browser.ts`
- Create: `src/auth/validator.ts`
- Test: `test/auth/browser.test.ts`
- Test: `test/auth/validator.test.ts`
- Modify: `package.json`
- Modify: `package-lock.json`

**Interfaces:**
- Consumes: auth errors and Cookie shapes from Task 1.
- Produces: `BrowserSession`, `BrowserBackend`, `PlaywrightBrowserBackend.open(profile, {headless})`.
- Produces: `SessionValidator`, `HttpSessionValidator.validate(cookieHeader): Promise<boolean>`.

- [ ] **Step 1: Write failing browser lifecycle and validator tests**

Use injected factories/fetch functions so tests never open real Chrome or call Wiki:

```ts
it("navigates visible login sessions to Wiki and closes context plus driver", async () => {
  const fake = createFakePlaywright();
  const backend = new PlaywrightBrowserBackend(() => fake.playwright);
  const session = await backend.open("/tmp/profile", { headless: false });
  expect(fake.launchOptions).toMatchObject({ channel: "chrome", headless: false });
  expect(fake.gotoUrl).toBe("https://wiki.imgo.tv");
  await session.close();
  expect(fake.contextClosed).toBe(true);
  expect(fake.driverStopped).toBe(true);
});

it("classifies authenticated and redirected sessions", async () => {
  const authenticated = new HttpSessionValidator(async () =>
    new Response('{"username":"tester"}', { status: 200 })
  );
  const redirected = new HttpSessionValidator(async () =>
    new Response("", { status: 302, headers: { location: "/login.action" } })
  );
  expect(await authenticated.validate("JSESSIONID=secret")).toBe(true);
  expect(await redirected.validate("JSESSIONID=secret")).toBe(false);
});
```

- [ ] **Step 2: Run targeted tests and verify RED**

Run: `npx vitest run test/auth/browser.test.ts test/auth/validator.test.ts`

Expected: FAIL because browser and validator modules do not exist.

- [ ] **Step 3: Add `playwright-core` and implement adapters**

Run: `npm install playwright-core@^1.50.0`

Implement `launchPersistentContext(profileDir, {channel:"chrome", headless})`,
visible navigation to `https://wiki.imgo.tv`, `context.cookies()`, closure event
tracking, and idempotent context/driver cleanup. Map missing package/Chrome and
Profile-lock failures to `AuthDependencyError` and `AuthProfileLockedError`.

Implement the validator against `GET https://wiki.imgo.tv/rest/api/user/current`
with Cookie/User-Agent headers, manual redirect handling, and a bounded timeout.
Return false for 401/403, login redirects, invalid JSON identity, or network
failure; never include the Cookie header in errors.

- [ ] **Step 4: Run targeted tests and verify GREEN**

Run: `npx vitest run test/auth/browser.test.ts test/auth/validator.test.ts`

Expected: all browser and validator tests PASS.

- [ ] **Step 5: Commit Task 2**

```bash
git add package.json package-lock.json src/auth/browser.ts src/auth/validator.ts test/auth/browser.test.ts test/auth/validator.test.ts
git commit -m "feat(auth): add Chrome adapter and session validator"
```

### Task 3: Managed Authentication State Machine

**Files:**
- Create: `src/auth/manager.ts`
- Modify: `src/auth/index.ts`
- Test: `test/auth/manager.test.ts`

**Interfaces:**
- Consumes: `BrowserBackend`, `SessionValidator`, Profile helpers, auth models.
- Produces: `ManagedBrowserAuth.startLogin()`, `status(sessionId?, probeProfile?)`, `statusNow()`, `resolveCookie()`, `invalidate()`, `logout(confirm)`, `waitForTerminalState()`, `shutdown()`.
- Produces: `getManagedAuth()` singleton.

- [ ] **Step 1: Write failing state-machine tests**

Cover one behavior per test with fake backend/session/validator:

```ts
it("makes concurrent login starts idempotent", async () => {
  const auth = createAuthWithFakes();
  const first = await auth.startLogin();
  const second = await auth.startLogin();
  expect(second.sessionId).toBe(first.sessionId);
  expect(auth.backend.openCalls).toBe(1);
});

it("resolves, validates, caches, and redacts managed cookies", async () => {
  const auth = createAuthenticatedAuth();
  const info = await auth.resolveCookie();
  expect(info.source).toBe("managed_browser");
  expect(info.cookieNames).toContain("JSESSIONID");
  expect(auth.statusNow()).not.toHaveProperty("cookie");
});

it("requires confirmation and deletes only the owned profile", async () => {
  const auth = createAuthWithFakes();
  expect(await auth.logout(false)).toEqual({ status: "confirmation_required" });
  expect(auth.profileRemoved).toBe(false);
  expect(await auth.logout(true)).toEqual({ status: "logged_out" });
  expect(auth.profileRemoved).toBe(true);
});
```

Also test timeout, window cancellation, unsupported platform, dependency missing,
Profile lock, invalid session, cache invalidation, session-ID mismatch, and
resource cleanup.

- [ ] **Step 2: Run manager tests and verify RED**

Run: `npx vitest run test/auth/manager.test.ts`

Expected: FAIL because `ManagedBrowserAuth` is missing.

- [ ] **Step 3: Implement the minimal state machine**

Use constructor dependencies for backend, validator, Profile resolver/remover,
clock/UUID, five-minute timeout, and poll interval. Use a single login Promise
and a serialized browser critical section. Cache only header plus names in
memory. Map known typed failures to stable states; map all other failures to
`failed` with `Authentication command failed.`. Ensure all sessions and timers
close in `finally`.

- [ ] **Step 4: Run manager tests and complete refactor**

Run: `npx vitest run test/auth/manager.test.ts test/auth/profile.test.ts test/auth/browser.test.ts test/auth/validator.test.ts`

Expected: all auth tests PASS with no unhandled rejection warnings.

- [ ] **Step 5: Commit Task 3**

```bash
git add src/auth/index.ts src/auth/manager.ts test/auth/manager.test.ts
git commit -m "feat(auth): add managed authentication state machine"
```

### Task 4: Authentication CLI and Stdio Dispatch

**Files:**
- Create: `src/cli.ts`
- Modify: `src/index.ts`
- Test: `test/cli.test.ts`

**Interfaces:**
- Consumes: `ManagedBrowserAuth` public methods.
- Produces: `runCli(argv, deps): Promise<number | undefined>` and unchanged no-argument stdio startup.

- [ ] **Step 1: Write failing CLI tests**

```ts
it("starts stdio only when no arguments are supplied", async () => {
  const deps = fakeCliDeps();
  expect(await runCli([], deps)).toBeUndefined();
  expect(deps.startServer).toHaveBeenCalledOnce();
});

it("runs auth login and returns safe JSON", async () => {
  const deps = authenticatedCliDeps();
  expect(await runCli(["auth", "login"], deps)).toBe(0);
  expect(deps.stdout.join("")).not.toContain("secret-cookie");
});

it("rejects logout without confirmation", async () => {
  const deps = fakeCliDeps();
  expect(await runCli(["auth", "logout"], deps)).toBe(1);
});
```

- [ ] **Step 2: Run CLI tests and verify RED**

Run: `npx vitest run test/cli.test.ts`

Expected: FAIL because `runCli` is missing.

- [ ] **Step 3: Implement CLI dispatch**

Support exactly no arguments, `auth login`, `auth status`,
`auth logout [--confirm]`, and `-h|--help`. Return 2 for malformed commands,
1 for unauthenticated/failed commands, and 0 for success. Inject stdout/stderr
writers and server start for tests. `src/index.ts` passes `process.argv.slice(2)`
and assigns a defined return value to `process.exitCode`.

- [ ] **Step 4: Run CLI tests and build**

Run: `npx vitest run test/cli.test.ts && npm run build`

Expected: CLI tests PASS and TypeScript exits 0.

- [ ] **Step 5: Commit Task 4**

```bash
git add src/cli.ts src/index.ts test/cli.test.ts
git commit -m "feat(cli): add managed authentication commands"
```

### Task 5: Request-Layer Authentication Integration

**Files:**
- Modify: `src/httpClient.ts`
- Modify: `src/confluence.ts`
- Delete: `src/cookie.ts`
- Test: `test/httpClient.test.ts`
- Modify: `test/confluence.test.ts`

**Interfaces:**
- Consumes: `AuthResolver.resolveCookie()` and `invalidate()`.
- Produces: `WikiHttpClient(authResolver, options)` with no global credential lookup.

- [ ] **Step 1: Write failing resolver and invalidation tests**

```ts
it("resolves managed authentication for each request", async () => {
  const auth = fakeResolver("JSESSIONID=secret");
  const client = new WikiHttpClient(auth, { fetch: successfulFetch });
  await client.getJson("https://wiki.imgo.tv/rest/api/content/1");
  expect(auth.resolveCookie).toHaveBeenCalledOnce();
  expect(successfulFetch.mock.calls[0][1].headers.Cookie).toBe("JSESSIONID=secret");
});

it.each([401, 403])("invalidates managed auth after HTTP %s", async (status) => {
  const auth = fakeResolver("JSESSIONID=secret");
  const client = new WikiHttpClient(auth, { fetch: statusFetch(status) });
  await expect(client.getText("https://wiki.imgo.tv/pages/1")).rejects.toMatchObject({ status });
  expect(auth.invalidate).toHaveBeenCalledOnce();
});
```

- [ ] **Step 2: Run request tests and verify RED**

Run: `npx vitest run test/httpClient.test.ts`

Expected: FAIL because the current constructor accepts a raw Cookie string.

- [ ] **Step 3: Implement resolver injection and remove legacy credentials**

Add an injectable fetch function to `WikiHttpClientOptions`, await
`resolveCookie()` before each request, and call `invalidate()` for 401/403.
Update safe error text to `认证失效，请运行 confluence-wiki-mcp auth login`.
Wire `ConfluenceClient` through `WikiHttpClient` without importing the manager.
Remove all migrated legacy Cookie tests, then delete `src/cookie.ts`.

- [ ] **Step 4: Run request and existing content tests**

Run: `npx vitest run test/httpClient.test.ts test/confluence.test.ts`

Expected: all request and content tests PASS; repository search finds no
production `WIKI_COOKIE`, `WIKI_COOKIE_FILE`, or CAgent cookie path.

- [ ] **Step 5: Commit Task 5**

```bash
git add src/httpClient.ts src/confluence.ts test/httpClient.test.ts test/confluence.test.ts
git rm src/cookie.ts
git commit -m "refactor(auth): resolve managed sessions in HTTP client"
```

### Task 6: MCP Authentication Tools and Production Wiring

**Files:**
- Modify: `src/mcpServer.ts`
- Modify: `src/cli.ts`
- Test: `test/mcpAuth.test.ts`
- Modify: `test/confluence.test.ts`

**Interfaces:**
- Consumes: singleton `getManagedAuth()` and resolver-aware `WikiHttpClient`.
- Produces: `wiki_auth_login`, `wiki_auth_status`, `wiki_auth_logout`.
- Produces: local-only `wiki_health_check` safe snapshot.

- [ ] **Step 1: Write failing MCP contract tests**

Create an MCP server with injected fake auth and content client, invoke
`tools/list`, and assert the three exact schemas. Invoke calls and assert:

```ts
expect(toolNames).toEqual(expect.arrayContaining([
  "wiki_auth_login", "wiki_auth_status", "wiki_auth_logout"
]));
expect(logoutTool.inputSchema).toMatchObject({
  properties: { confirm: { type: "boolean", default: false } }
});
expect(JSON.stringify(statusResult)).not.toContain("secret-cookie");
expect(await callTool("wiki_auth_logout", { confirm: false })).toContain("confirmation_required");
```

- [ ] **Step 2: Run MCP auth tests and verify RED**

Run: `npx vitest run test/mcpAuth.test.ts`

Expected: FAIL because the tools are not registered.

- [ ] **Step 3: Register tools and wire production dependencies**

Extend `createMcpServer` dependencies with the auth manager. Register exact
tool names and schemas. `wiki_health_check` uses `statusNow()` only and performs
no browser/network work; `wiki_auth_status` calls `status(undefined, true)`.
Production composition builds one singleton manager, resolver-aware HTTP
client, Confluence client, and MCP server. Register shutdown cleanup for
`SIGINT`/`SIGTERM` without writing to stdout.

- [ ] **Step 4: Run MCP and complete suite**

Run: `npx vitest run test/mcpAuth.test.ts test/confluence.test.ts && npm test`

Expected: targeted tests and full suite PASS.

- [ ] **Step 5: Commit Task 6**

```bash
git add src/mcpServer.ts src/cli.ts test/mcpAuth.test.ts test/confluence.test.ts
git commit -m "feat(mcp): expose managed authentication tools"
```

### Task 7: Package, Registry, and Trusted Publishing Contracts

**Files:**
- Create: `test/contracts/product.test.ts`
- Create: `test/contracts/releaseWorkflow.test.ts`
- Create: `server.json`
- Create: `.github/workflows/release.yml`
- Create: `LICENSE`
- Modify: `package.json`
- Modify: `package-lock.json`
- Modify: `.gitignore`

**Interfaces:**
- Produces: version-consistent npm and MCP Registry metadata.
- Produces: release-only, two-job, OIDC publishing workflow.

- [ ] **Step 1: Write failing product and workflow contracts**

Tests must parse JSON/YAML text and assert:

```ts
expect(pkg.version).toBe("0.2.0");
expect(lock.version).toBe(pkg.version);
expect(server.name).toBe("io.github.buluesky/confluence-wiki-mcp");
expect(server.version).toBe(pkg.version);
expect(server.packages[0]).toMatchObject({
  identifier: "confluence-wiki-mcp-server",
  registryType: "npm",
  version: pkg.version,
  transport: { type: "stdio" }
});
expect(workflow).toContain("on:\n  release:\n    types: [published]");
expect(workflow.match(/id-token: write/g)).toHaveLength(1);
expect(workflow).not.toContain("secrets.");
expect(workflow).not.toContain("workflow_dispatch");
```

Also assert full-SHA Action pins, checkout of the release tag, version check
before build, separate build/publish jobs, the `npm` environment, provenance,
artifact transfer, explicit package `files`, MIT metadata, and ignored `.ccb/`,
`.claude/`, `.superpowers/`.

- [ ] **Step 2: Run contracts and verify RED**

Run: `npx vitest run test/contracts/product.test.ts test/contracts/releaseWorkflow.test.ts`

Expected: FAIL because release artifacts and version 0.2.0 are absent.

- [ ] **Step 3: Implement release metadata and workflow**

Use `npm version 0.2.0 --no-git-tag-version`, set `license: "MIT"`, repository
metadata, macOS OS constraint, and an explicit runtime `files` allowlist.
Disable declaration source maps or exclude `dist/**/*.map` from the package.
Add MCP Registry `server.json`, MIT license text, and the release workflow.
The workflow builds a `.tgz`, uploads it, then publishes that exact artifact
using npm Trusted Publishing and `--provenance`; all Actions use reviewed
40-character commit SHAs. Use these reviewed pins, matching the baseline where
the same Action is used:

```yaml
actions/checkout@df4cb1c069e1874edd31b4311f1884172cec0e10 # v6.0.3
actions/setup-node@48b55a011bda9f5d6aeb4c2d9c7362e8dae4041e # v6.4.0
actions/upload-artifact@330a01c490aca151604b8cf639adc76d48f6c5d4 # v5.0.0
actions/download-artifact@634f93cb2916e3fdff6788551b99b062d0335ce0 # v5.0.0
```

- [ ] **Step 4: Run contracts, build, and package inspection**

Run: `npx vitest run test/contracts/product.test.ts test/contracts/releaseWorkflow.test.ts && npm run build && npm pack --dry-run`

Expected: contracts/build PASS; dry-run contains runtime JS/declarations,
README, LICENSE, package metadata, and `server.json`, but no tests, `.ccb`,
source `.ts`, or `.map` files.

- [ ] **Step 5: Commit Task 7**

```bash
git add package.json package-lock.json server.json LICENSE .github/workflows/release.yml .gitignore test/contracts/product.test.ts test/contracts/releaseWorkflow.test.ts
git commit -m "build: add trusted npm release contract"
```

### Task 8: Current Onboarding and Source Documentation

**Files:**
- Modify: `README.md`
- Create: `test/contracts/documentation.test.ts`

**Interfaces:**
- Consumes: installed CLI, MCP tools, stable auth errors, package metadata.
- Produces: one current macOS onboarding path with no legacy credential guidance.

- [ ] **Step 1: Write failing README contract tests**

Assert the exact ordered `##` headings:

```ts
expect(headings).toEqual([
  "项目简介", "功能", "系统要求", "安装", "首次登录", "MCP 配置",
  "工具", "使用规范", "常见错误", "开发验证", "许可证"
]);
```

Assert presence of `npm install -g confluence-wiki-mcp-server`, all thirteen
tool names, `confluence-wiki-mcp auth login`, macOS, Chrome, cc-switch JSON, and
trusted-publisher setup notes. Assert absence of `WIKI_COOKIE`,
`WIKI_COOKIE_FILE`, Cookie-Editor, CAgent, and local `dist/index.js` onboarding.

- [ ] **Step 2: Run documentation contract and verify RED**

Run: `npx vitest run test/contracts/documentation.test.ts`

Expected: FAIL because README still documents legacy Cookie configuration.

- [ ] **Step 3: Rewrite README to the approved public contract**

Document installation, one-time managed login, status/logout, installed-command
MCP config, ten existing content/health tools plus three auth tools, redaction
and confirmed-logout rules, stable auth states, development commands, npm
Trusted Publisher prerequisite, and MIT license. Keep the README concise and
remove all competing onboarding paths.

- [ ] **Step 4: Run documentation and complete contracts**

Run: `npx vitest run test/contracts/documentation.test.ts test/contracts/product.test.ts test/contracts/releaseWorkflow.test.ts`

Expected: all contract tests PASS.

- [ ] **Step 5: Commit Task 8**

```bash
git add README.md test/contracts/documentation.test.ts
git commit -m "docs: document managed authentication onboarding"
```

### Task 9: Full Verification and Release Readiness

**Files:**
- Modify only if verification exposes a scoped defect; use a new failing test before production fixes.

**Interfaces:**
- Verifies all prior task contracts together.

- [ ] **Step 1: Run the complete automated suite**

Run: `npm test`

Expected: all tests PASS with zero failures and no unhandled errors.

- [ ] **Step 2: Run a clean TypeScript build**

Run: `rm -rf dist && npm run build`

Expected: exit 0 and fresh runtime/declaration output only.

- [ ] **Step 3: Inspect the publish artifact**

Run: `npm pack --dry-run`

Expected: version `0.2.0`; required runtime/docs/license/Registry files present;
tests, source, maps, local state, and secrets absent.

- [ ] **Step 4: Run CLI and MCP smoke tests**

Run: `node dist/index.js --help`

Expected: exit 0 with installed command/auth usage.

Run: `printf '%s\n' '{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}' | node dist/index.js`

Expected: JSON-RPC response lists thirteen tools and prints no credentials.

- [ ] **Step 5: Validate no legacy credential surface remains**

Run: `grep -RInE 'WIKI_COOKIE|WIKI_COOKIE_FILE|cagent/wiki|Cookie-Editor' src README.md package.json server.json .github test || true`

Expected: no production/onboarding matches; test matches only where absence is
asserted by contract tests.

- [ ] **Step 6: Record external gates without claiming them complete**

Manually report that real Chrome login requires interactive macOS verification
and npm publication requires configuring the npm Trusted Publisher plus
publishing a GitHub Release. Do not publish, tag, push, or modify npm settings
without separate user authorization.

- [ ] **Step 7: Commit verification-only fixes if any**

If and only if Steps 1-5 required scoped fixes, stage only those files and use:

```bash
git commit -m "fix: address managed auth release verification"
```

Otherwise create no empty commit.
