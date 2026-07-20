# Managed Authentication and Release Alignment Design

**Date:** 2026-07-20

## Objective

Align this MCP server's authentication and release model with
`/Users/buluesky/mcp/lanhu-design-mcp`, adapted to the existing TypeScript and
npm stack. Version 0.2.0 will use managed Chrome Profile authentication only,
provide matching CLI and MCP authentication operations, and publish through
npm Trusted Publishing with MCP Registry metadata.

This is intentionally a breaking release. The `WIKI_COOKIE`,
`WIKI_COOKIE_FILE`, and CAgent cookie-file flows will be removed rather than
deprecated or retained as fallbacks.

## Product Contract

The package name remains `confluence-wiki-mcp-server`. The installed command
remains `confluence-wiki-mcp`. The MCP Registry server name will be
`io.github.buluesky/confluence-wiki-mcp`. All public version fields will move
to `0.2.0` and remain identical across `package.json`, `package-lock.json`,
`server.json`, and the MCP server identity.

The supported production platform will be macOS with Google Chrome installed.
Node.js 18 or later remains required. The only retained environment setting is
the non-secret request timeout, `WIKI_REQUEST_TIMEOUT_MS`.

The package will declare the MIT license and add the corresponding `LICENSE`
file so npm metadata and the published artifact match the baseline project's
public licensing contract.

## Authentication Architecture

Authentication will be split into focused modules under `src/auth/`:

- `models.ts` defines safe status snapshots, cookie information, state names,
  browser interfaces, and typed authentication errors.
- `profile.ts` resolves the managed Profile path, enforces ownership and file
  permissions, filters Wiki-domain cookies, formats request headers, and
  safely removes owned Profiles.
- `browser.ts` adapts Playwright to an installed system Chrome and owns browser
  resource cleanup.
- `validator.ts` verifies a candidate Cookie header against a Wiki endpoint
  that reliably distinguishes authenticated and unauthenticated sessions.
- `manager.ts` owns the state machine, concurrency controls, login worker,
  credential cache, status probing, invalidation, logout, shutdown, and the
  process singleton.

The default Profile directory will be:

`~/Library/Application Support/confluence-wiki-mcp/browser-profile`

The directory must contain a package-specific ownership marker and use mode
`0700`. The implementation must refuse the user's default Chrome Profile,
symbolic-link removal, or deletion of an unmarked directory. Logout requires
explicit confirmation and can delete only an owned managed Profile.

Only cookies whose normalized domain is `wiki.imgo.tv` or
`.wiki.imgo.tv` may enter the request header. Cookie values must never appear
in status output, MCP responses, logs, or error messages. Safe status output
may include cookie names.

## Authentication State and Flow

The externally visible states are:

- `missing`
- `pending`
- `authenticated`
- `auth_required`
- `cancelled`
- `timed_out`
- `unsupported_platform`
- `dependency_missing`
- `profile_locked`
- `failed`

`auth login` starts one idempotent visible-browser login worker and returns a
session identifier. The worker opens the managed Profile at
`https://wiki.imgo.tv`, polls for Wiki-domain cookies, validates the resulting
header, caches only the in-memory header and cookie names, and closes browser
resources on every terminal path. A five-minute timeout matches the baseline
project.

`auth status` probes the managed Profile and reports a safe snapshot. Normal
Wiki requests resolve authentication through the same manager before sending
HTTP traffic. They may reuse a short-lived in-memory header, but authentication
never falls back to an environment variable or standalone cookie file.

When Wiki returns HTTP 401 or 403, the request layer invalidates the cached
header and returns an `auth_required` error instructing the user to run
`confluence-wiki-mcp auth login`. It does not silently retry with another
credential source.

## CLI and MCP Surface

Running `confluence-wiki-mcp` without arguments continues to start the stdio
MCP server. The executable gains these commands:

```text
confluence-wiki-mcp auth login
confluence-wiki-mcp auth status
confluence-wiki-mcp auth logout --confirm
```

Invalid commands and invalid argument combinations return exit code 2.
Authentication operations return safe JSON. Login and status return 0 only
when authenticated; failures return 1. Logout without `--confirm` returns 1.

The MCP server adds:

- `wiki_auth_login`
- `wiki_auth_status`
- `wiki_auth_logout`

`wiki_auth_logout` requires `confirm: true`. `wiki_health_check` remains a
local, non-networking tool and reports server capabilities plus the manager's
current safe in-memory snapshot. `wiki_auth_status` is the operation that may
probe the managed Profile.

Existing Wiki content tools retain their input and success-result contracts.
Their authentication failures change from legacy Cookie configuration text to
the structured managed-authentication guidance described above.

## Request Integration

`WikiHttpClient` will receive an authentication resolver rather than reading
global credential configuration. This preserves dependency injection for unit
tests and keeps the HTTP layer independent of browser lifecycle details.

Before a request, the client asynchronously resolves a validated Cookie
header. On HTTP 401 or 403 it calls the resolver's invalidation hook before
raising the safe user-facing authentication error. Other HTTP status and
timeout behavior remains unchanged.

`ConfluenceClient` continues to depend on `WikiHttpClient`; it does not import
the authentication singleton. Production wiring happens at the server/CLI
composition boundary.

## Publishing and Registry

`server.json` will use the MCP Registry schema dated 2025-12-11 and declare:

- server name `io.github.buluesky/confluence-wiki-mcp`;
- npm package identifier `confluence-wiki-mcp-server`;
- stdio transport;
- repository `https://github.com/buluesky/fetch_wiki_page`;
- version `0.2.0`.

The npm package will declare an explicit `files` allowlist so published
artifacts contain only the runtime build, documentation, license, and Registry
metadata required by consumers. The package must not contain local agent state,
source maps unless deliberately included by the allowlist, tests, or secrets.

`.github/workflows/release.yml` will run only when a GitHub Release is
published. Its build job will:

1. check out the immutable release tag with credentials disabled;
2. verify that the tag and all public versions match;
3. install with `npm ci`;
4. run the complete tests and TypeScript build;
5. inspect and create the npm package artifact;
6. upload the package artifact for the publish job.

The publish job will depend on the build job, use the GitHub `npm` environment,
download only the prepared artifact, request `id-token: write` only within that
job, and publish through npm Trusted Publishing with provenance. No long-lived
npm token or repository secret is permitted. All GitHub Actions must be pinned
to reviewed full commit SHAs.

Publishing requires one external repository setup step: configure this GitHub
workflow as a Trusted Publisher for `confluence-wiki-mcp-server` in npm. The
workflow and documentation will state this prerequisite but will not attempt to
mutate npm account settings.

## Documentation

README onboarding will follow the baseline project's concise order: project
introduction, features, system requirements, installation, first login, MCP
configuration, tools, usage rules, common errors, development verification,
and license.

All legacy Cookie-file, Cookie-Editor, CAgent, `WIKI_COOKIE`, and
`WIKI_COOKIE_FILE` instructions will be removed. The README will show the
installed command rather than a repository-local `dist/index.js` path.

## Error Handling and Safety

Authentication dependency and browser errors are mapped to stable safe states.
Unexpected internal exceptions return a generic authentication failure and do
not include browser diagnostics that could expose Profile paths or credentials.
Detailed debugging remains local to development and must still redact Cookie
values.

Browser sessions, Playwright drivers, timers, and background tasks are closed
or cancelled on success, timeout, cancellation, logout, and process shutdown.
Only one browser operation may use the managed Profile at a time. Concurrent
login calls are idempotent and resolve to the same active session.

## Test Strategy

Implementation will use red-green-refactor cycles. Unit and contract coverage
will include:

- Profile path platform checks, ownership marker, `0700` permissions, default
  Profile refusal, symlink protection, and safe removal;
- Wiki-domain cookie filtering, deterministic header formatting, and value
  redaction;
- validator responses for authenticated, redirected, unauthorized, and network
  failure cases;
- state transitions, concurrent login idempotency, polling, timeout,
  cancellation, cache reuse, invalidation, logout confirmation, and cleanup;
- CLI commands, JSON output, exit codes, and stdio startup without arguments;
- MCP authentication tool schemas and safe responses;
- request resolution and 401/403 cache invalidation without legacy fallback;
- absence of legacy credential configuration from production code and README;
- version consistency, npm package contents, Registry metadata, release trigger,
  pinned Actions, OIDC permission scope, and absence of long-lived secrets.

Final verification will run:

```bash
npm test
npm run build
npm pack --dry-run
node dist/index.js --help
printf '%s\n' '{"jsonrpc":"2.0","id":1,"method":"tools/list"}' | node dist/index.js
```

Real interactive login and npm publication are external verification gates.
They will be reported separately and will not be claimed complete based only on
unit tests.

## Scope Boundaries

This change does not alter Wiki content extraction, Markdown conversion,
evidence semantics, tool inputs, successful content-tool responses, or the
stdio transport. It does not publish a package, create a GitHub Release, change
npm account settings, or modify `lanhu-design-mcp`.
