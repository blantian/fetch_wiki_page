import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { beforeAll, describe, expect, test } from "vitest";
import { parseDocument, stringify } from "yaml";

import { validateSourceIdentity } from "../../scripts/verify-release-source.mjs";
import { validateArtifactMetadata } from "../../scripts/verify-release-artifact.mjs";

type JsonObject = Record<string, unknown>;
type WorkflowDocument = ReturnType<typeof parseDocument>;

const workflowText = readFileSync(".github/workflows/release.yml", "utf8");
const workflowDocument = parseDocument(workflowText);

const pins = {
  checkout: "actions/checkout@df4cb1c069e1874edd31b4311f1884172cec0e10",
  setupNode: "actions/setup-node@48b55a011bda9f5d6aeb4c2d9c7362e8dae4041e",
  upload: "actions/upload-artifact@330a01c490aca151604b8cf639adc76d48f6c5d4",
  download: "actions/download-artifact@634f93cb2916e3fdff6788551b99b062d0335ce0",
} as const;

const ROOT_KEYS = ["concurrency", "jobs", "name", "on", "permissions"];

// ---- helpers ----

function requireContract(condition: boolean, message: string): asserts condition {
  if (!condition) {
    throw new Error(`release workflow contract: ${message}`);
  }
}

function asObject(value: unknown, label: string): JsonObject {
  requireContract(value !== null && typeof value === "object" && !Array.isArray(value), label);
  return value as JsonObject;
}

function asArray(value: unknown, label: string): unknown[] {
  requireContract(Array.isArray(value), label);
  return value;
}

function requireExact(value: unknown, expected: unknown, label: string): void {
  requireContract(isDeepStrictEqual(value, expected), label);
}

function requireKeys(value: JsonObject, expected: string[], label: string): void {
  requireExact(Object.keys(value).sort(), [...expected].sort(), label);
}

/**
 * Structurally validate the publish-job inline verification+publish script.
 *
 * Guards against:
 *  - verification code hidden in comments or disabled heredocs
 *  - multiple npm publish commands
 *  - npm publish running before verification completes
 */
function validatePublishRun(run: unknown): void {
  requireContract(typeof run === "string", "publish run must be a string");
  const lines = run.split("\n");

  // ---- 1. NODE heredoc terminator must exist ----
  const nodeIdx = lines.findIndex((l) => l.trim() === "NODE");
  requireContract(nodeIdx !== -1, "publish script must contain NODE heredoc terminator");

  // ---- 2. npm publish must appear exactly once in the entire script ----
  const publishCount = lines.filter((l) => l.includes("npm publish")).length;
  requireContract(publishCount === 1, "exactly one npm publish command");

  // ---- 3. After NODE, only npm publish is allowed ----
  const afterNode = lines.slice(nodeIdx + 1);
  const afterNonEmpty = afterNode.filter((l) => l.trim() !== "");
  requireContract(
    afterNonEmpty.length === 1,
    "only npm publish allowed after verification heredoc",
  );
  requireContract(
    afterNonEmpty[0].trim() ===
      'npm publish "$PACKAGE_TARBALL" --provenance --access public',
    "npm publish must be the exact last command",
  );

  // ---- 4. Required verification commands must appear on non-comment lines ----
  const requiredCommands = [
    'tar -xOf "$PACKAGE_TARBALL" package/package.json',
    'tar -xOf "$PACKAGE_TARBALL" package/server.json',
  ];
  for (const cmd of requiredCommands) {
    const found = lines.some(
      (l) => l.includes(cmd) && !l.trim().startsWith("#"),
    );
    requireContract(found, `publish script must execute: ${cmd}`);
  }

  // ---- 5. The node heredoc invocation must exist ----
  requireContract(
    lines.some((l) => l.trim().startsWith("node --input-type=module <<'NODE'") && !l.trim().startsWith("#")),
    "publish script must invoke node verification heredoc",
  );

  // ---- 6. Core validation assertions must appear inside the node heredoc ----
  // These are between <<'NODE' and the NODE terminator line.
  const nodeStartIdx = lines.findIndex(
    (l) => l.trim().startsWith("node --input-type=module <<'NODE'") && !l.trim().startsWith("#"),
  );
  const heredocBody = lines.slice(nodeStartIdx + 1, nodeIdx);
  const heredocText = heredocBody.join("\n");

  const requiredAssertions = [
    'pkg.name === "confluence-wiki-mcp-server"',
    "process.env.RELEASE_TAG === `v${pkg.version}`",
    'server.name === "io.github.buluesky/confluence-wiki-mcp"',
    "server.version === pkg.version",
    "server.packages.length === 1",
    'server.packages[0].identifier === pkg.name',
    'server.packages[0].registryType === "npm"',
    "server.packages[0].version === pkg.version",
    'server.packages[0].transport.type === "stdio"',
    '"Release artifact verification failed."',
  ];
  for (const assertion of requiredAssertions) {
    requireContract(
      heredocText.includes(assertion),
      `publish verification must assert: ${assertion}`,
    );
  }
}

// ---- main validator ----

export function validateReleaseWorkflow(doc: WorkflowDocument): void {
  requireContract(doc.errors.length === 0, "YAML must parse without errors");
  const root = asObject(doc.toJS(), "root must be a mapping");

  // Root keys — no extra keys allowed
  requireKeys(root, ROOT_KEYS, "root keys");

  const trigger = asObject(root.on, "on must be a mapping");
  requireKeys(trigger, ["release"], "only the release trigger is allowed");
  const release = asObject(trigger.release, "release trigger must be a mapping");
  requireKeys(release, ["types"], "release trigger keys");
  requireExact(release.types, ["published"], "release types");
  requireExact(root.permissions, { contents: "read" }, "root permissions");
  requireExact(root.concurrency, {
    group: "npm-${{ github.event.release.tag_name }}",
    "cancel-in-progress": false,
  }, "release concurrency");

  const jobs = asObject(root.jobs, "jobs must be a mapping");
  requireKeys(jobs, ["build", "publish"], "job names");
  const build = asObject(jobs.build, "build job");
  const publish = asObject(jobs.publish, "publish job");
  requireKeys(build, ["name", "runs-on", "steps"], "build job keys");
  requireKeys(
    publish,
    ["name", "needs", "runs-on", "environment", "permissions", "steps"],
    "publish job keys",
  );
  requireExact(build["runs-on"], "macos-latest", "build runner");
  requireExact(publish["runs-on"], "ubuntu-latest", "publish runner");
  requireExact(publish.needs, "build", "publish dependency");
  requireExact(publish.environment, {
    name: "npm",
    url: "https://www.npmjs.com/package/confluence-wiki-mcp-server",
  }, "publish environment");
  requireExact(
    publish.permissions,
    { "id-token": "write", contents: "read" },
    "publish permissions",
  );

  const buildSteps = asArray(build.steps, "build steps").map((step) =>
    asObject(step, "build step"),
  );
  const publishSteps = asArray(publish.steps, "publish steps").map((step) =>
    asObject(step, "publish step"),
  );
  requireContract(buildSteps.length === 9, "build step count");
  requireContract(publishSteps.length === 3, "publish step count");

  const setupInputs = {
    "node-version": "24",
    "registry-url": "https://registry.npmjs.org",
    "package-manager-cache": false,
  };

  // build step 0 — checkout
  requireExact(buildSteps[0], {
    uses: pins.checkout,
    with: {
      ref: "${{ github.event.release.tag_name }}",
      "persist-credentials": false,
    },
  }, "checkout step");

  // build step 1 — setup-node
  requireExact(buildSteps[1], {
    uses: pins.setupNode,
    with: setupInputs,
  }, "build setup-node step");

  // build step 2 — source identity verification (was previously unvalidated)
  requireExact(buildSteps[2], {
    name: "Verify release identity and versions",
    env: { RELEASE_TAG: "${{ github.event.release.tag_name }}" },
    run: "node scripts/verify-release-source.mjs",
  }, "identity verification step");

  // build step 3 — npm ci
  requireExact(buildSteps[3], {
    name: "Install dependencies",
    run: "npm ci",
  }, "npm ci step");

  // build step 4 — test
  requireExact(buildSteps[4], { name: "Test", run: "npm test" }, "test step");

  // build step 5 — build
  requireExact(buildSteps[5], {
    name: "Build",
    run: "npm run build",
  }, "build step");

  // build step 6 — pack (was previously only name-checked)
  requireContract(
    buildSteps[6].name === "Pack one release artifact",
    "pack step name",
  );
  requireContract(
    typeof buildSteps[6].run === "string" &&
      buildSteps[6].run.includes("mkdir") &&
      buildSteps[6].run.includes("npm pack --pack-destination release-artifact") &&
      buildSteps[6].run.includes("release-artifact"),
    "pack step must create and pack exactly one artifact",
  );

  // build step 7 — verify packed artifact (uses extracted script)
  requireContract(
    buildSteps[7].name === "Verify packed release artifact",
    "packed verification name",
  );
  requireExact(buildSteps[7].env, {
    RELEASE_TAG: "${{ github.event.release.tag_name }}",
  }, "packed verification environment");
  requireContract(
    typeof buildSteps[7].run === "string" &&
      !buildSteps[7].run.includes("npm publish"),
    "build verification must not publish",
  );
  const buildVerLines = String(buildSteps[7].run).split("\n");
  const hasActiveInvocation = buildVerLines.some(
    (l) => !l.trim().startsWith("#") && l.trim() === "node scripts/verify-release-artifact.mjs",
  );
  requireContract(
    hasActiveInvocation,
    "build verification must invoke verify-release-artifact script on a non-comment line",
  );

  // build step 8 — upload
  requireExact(buildSteps[8], {
    uses: pins.upload,
    with: {
      name: "npm-package",
      path: "release-artifact/*.tgz",
      "if-no-files-found": "error",
      "retention-days": 7,
    },
  }, "artifact upload step");

  // ---- publish job steps ----
  requireExact(publishSteps[0], {
    uses: pins.setupNode,
    with: setupInputs,
  }, "publish setup-node step");

  requireExact(publishSteps[1], {
    uses: pins.download,
    with: { name: "npm-package", path: "release-artifact" },
  }, "artifact download step");

  requireExact(
    publishSteps[2].name,
    "Verify and publish exact package artifact",
    "publish step name",
  );
  requireExact(publishSteps[2].env, {
    RELEASE_TAG: "${{ github.event.release.tag_name }}",
  }, "publish verification environment");

  validatePublishRun(publishSteps[2].run);

  // No repository secrets allowed anywhere
  requireContract(
    !JSON.stringify(root).includes("secrets."),
    "workflow must not use repository secrets",
  );
}

// ---- mutation helper ----

function mutatedDocument(mutator: (root: JsonObject) => void): WorkflowDocument {
  const root = structuredClone(workflowDocument.toJS()) as JsonObject;
  mutator(root);
  return parseDocument(stringify(root));
}

// ===================================================================
// unit tests for extracted pure verification functions
// ===================================================================

describe("verify-release-source pure function", () => {
  const validPkg = {
    name: "confluence-wiki-mcp-server",
    version: "0.2.0",
  };
  const validLock = {
    name: "confluence-wiki-mcp-server",
    version: "0.2.0",
    packages: { "": { name: "confluence-wiki-mcp-server", version: "0.2.0" } },
  };
  const validServer = {
    name: "io.github.buluesky/confluence-wiki-mcp",
    version: "0.2.0",
    packages: [
      {
        identifier: "confluence-wiki-mcp-server",
        registryType: "npm",
        version: "0.2.0",
        transport: { type: "stdio" },
      },
    ],
  };
  const validTag = "v0.2.0";

  test("accepts valid metadata", () => {
    const result = validateSourceIdentity(validPkg, validLock, validServer, validTag);
    expect(result.valid).toBe(true);
    expect(result.errors).toEqual([]);
  });

  test("rejects version mismatch between tag and package", () => {
    const result = validateSourceIdentity(validPkg, validLock, validServer, "v0.3.0");
    expect(result.valid).toBe(false);
    expect(result.errors).toContain("RELEASE_TAG v0.3.0 must equal v0.2.0");
  });

  test("rejects wrong package name", () => {
    const result = validateSourceIdentity(
      { ...validPkg, name: "wrong-name" },
      validLock,
      validServer,
      validTag,
    );
    expect(result.valid).toBe(false);
    expect(result.errors).toContain("pkg.name must be confluence-wiki-mcp-server");
  });

  test("rejects wrong server name", () => {
    const result = validateSourceIdentity(
      validPkg,
      validLock,
      { ...validServer, name: "wrong/server" },
      validTag,
    );
    expect(result.valid).toBe(false);
    expect(result.errors).toContain("server.name must be io.github.buluesky/confluence-wiki-mcp");
  });

  test("rejects wrong transport type", () => {
    const badServer = {
      ...validServer,
      packages: [{ ...validServer.packages[0], transport: { type: "sse" } }],
    };
    const result = validateSourceIdentity(validPkg, validLock, badServer, validTag);
    expect(result.valid).toBe(false);
    expect(result.errors).toContain('server.packages[0].transport.type must be "stdio"');
  });

  test("rejects wrong registry type", () => {
    const badServer = {
      ...validServer,
      packages: [{ ...validServer.packages[0], registryType: "docker" }],
    };
    const result = validateSourceIdentity(validPkg, validLock, badServer, validTag);
    expect(result.valid).toBe(false);
    expect(result.errors).toContain('server.packages[0].registryType must be "npm"');
  });

  test("rejects lockfile version mismatch", () => {
    const badLock = { ...validLock, version: "0.9.0", packages: { "": { ...validLock.packages[""], version: "0.9.0" } } };
    const result = validateSourceIdentity(validPkg, badLock, validServer, validTag);
    expect(result.valid).toBe(false);
    expect(result.errors).toContain("lock.version must match pkg.version");
  });

  test("rejects missing server packages array", () => {
    const result = validateSourceIdentity(validPkg, validLock, { ...validServer, packages: [] }, validTag);
    expect(result.valid).toBe(false);
  });

  test("rejects empty package version", () => {
    const result = validateSourceIdentity(
      { ...validPkg, version: "" },
      validLock,
      validServer,
      validTag,
    );
    expect(result.valid).toBe(false);
    expect(result.errors).toContain("pkg.version must be a non-empty string");
  });
});

describe("verify-release-artifact pure function", () => {
  const validPkg = { name: "confluence-wiki-mcp-server", version: "0.2.0" };
  const validServer = {
    name: "io.github.buluesky/confluence-wiki-mcp",
    version: "0.2.0",
    packages: [
      {
        identifier: "confluence-wiki-mcp-server",
        registryType: "npm",
        version: "0.2.0",
        transport: { type: "stdio" },
      },
    ],
  };
  const validTag = "v0.2.0";

  test("accepts valid artifact metadata", () => {
    const result = validateArtifactMetadata(validPkg, validServer, validTag);
    expect(result.valid).toBe(true);
    expect(result.errors).toEqual([]);
  });

  test("rejects wrong package version vs tag", () => {
    const result = validateArtifactMetadata({ ...validPkg, version: "0.3.0" }, { ...validServer, version: "0.3.0", packages: [{ ...validServer.packages[0], version: "0.3.0" }] }, validTag);
    expect(result.valid).toBe(false);
  });

  test("rejects wrong package identifier in server.json", () => {
    const badServer = {
      ...validServer,
      packages: [{ ...validServer.packages[0], identifier: "other-pkg" }],
    };
    const result = validateArtifactMetadata(validPkg, badServer, validTag);
    expect(result.valid).toBe(false);
    expect(result.errors).toContain("server.packages[0].identifier must match pkg.name");
  });

  test("rejects non-stdio transport", () => {
    const badServer = {
      ...validServer,
      packages: [{ ...validServer.packages[0], transport: { type: "http" } }],
    };
    const result = validateArtifactMetadata(validPkg, badServer, validTag);
    expect(result.valid).toBe(false);
    expect(result.errors).toContain('server.packages[0].transport.type must be "stdio"');
  });

  test("rejects non-npm registry type", () => {
    const badServer = {
      ...validServer,
      packages: [{ ...validServer.packages[0], registryType: "pypi" }],
    };
    const result = validateArtifactMetadata(validPkg, badServer, validTag);
    expect(result.valid).toBe(false);
    expect(result.errors).toContain('server.packages[0].registryType must be "npm"');
  });

  test("rejects version mismatch between pkg and server", () => {
    const badServer = { ...validServer, version: "0.9.0", packages: [{ ...validServer.packages[0], version: "0.9.0" }] };
    const result = validateArtifactMetadata(validPkg, badServer, validTag);
    expect(result.valid).toBe(false);
    expect(result.errors).toContain("server.version must match pkg.version");
  });

  test("rejects empty package version", () => {
    const result = validateArtifactMetadata(
      { ...validPkg, version: "" },
      { ...validServer, version: "" },
      validTag,
    );
    expect(result.valid).toBe(false);
    expect(result.errors).toContain("pkg.version must be a non-empty string");
  });
});

// ===================================================================
// workflow contract tests
// ===================================================================

describe("trusted npm release workflow contract", () => {
  test("parses real YAML and validates the complete release structure", () => {
    expect(workflowDocument.errors).toEqual([]);
    expect(workflowDocument.get("on")).toBeDefined();
    expect(() => validateReleaseWorkflow(workflowDocument)).not.toThrow();
  });

  // ---- existing mutations (kept from prior revision) ----

  test.each([
    ["an extra trigger", (root: JsonObject) => {
      asObject(root.on, "on").push = { branches: ["main"] };
    }],
    ["a third job", (root: JsonObject) => {
      asObject(root.jobs, "jobs").audit = { "runs-on": "ubuntu-latest", steps: [] };
    }],
    ["OIDC permissions outside publish", (root: JsonObject) => {
      const jobs = asObject(root.jobs, "jobs");
      const build = asObject(jobs.build, "build");
      const publish = asObject(jobs.publish, "publish");
      build.permissions = publish.permissions;
      delete publish.permissions;
    }],
    ["a wrong publish dependency", (root: JsonObject) => {
      asObject(asObject(root.jobs, "jobs").publish, "publish").needs = "audit";
    }],
    ["a mutable checkout ref", (root: JsonObject) => {
      const build = asObject(asObject(root.jobs, "jobs").build, "build");
      const checkout = asObject(asArray(build.steps, "steps")[0], "checkout");
      asObject(checkout.with, "checkout inputs").ref = "main";
    }],
    ["a wrong publish environment", (root: JsonObject) => {
      const publish = asObject(asObject(root.jobs, "jobs").publish, "publish");
      asObject(publish.environment, "environment").name = "production";
    }],
    ["missing packed artifact verification", (root: JsonObject) => {
      const build = asObject(asObject(root.jobs, "jobs").build, "build");
      asArray(build.steps, "steps").splice(7, 1);
    }],
    ["publish without verification heredoc", (root: JsonObject) => {
      const publish = asObject(asObject(root.jobs, "jobs").publish, "publish");
      asObject(asArray(publish.steps, "steps")[2], "publish step").run =
        'npm publish "$PACKAGE_TARBALL" --provenance --access public';
    }],
    ["a repository secret reference", (root: JsonObject) => {
      const publish = asObject(asObject(root.jobs, "jobs").publish, "publish");
      const publishStep = asObject(asArray(publish.steps, "steps")[2], "publish step");
      publishStep.run = `${String(publishStep.run)}\necho \${{ secrets.NPM_TOKEN }}`;
    }],
  ] as const)("rejects %s", (_name, mutate) => {
    expect(() => validateReleaseWorkflow(mutatedDocument(mutate))).toThrow(
      /release workflow contract/,
    );
  });

  // ---- new mutations: bypasses the old contract allowed ----

  test.each([
    [
      "extra root defaults key",
      (root: JsonObject) => {
        root.defaults = { run: { shell: "bash" } };
      },
    ],
    [
      "extra root env key",
      (root: JsonObject) => {
        asObject(root, "root").env = { FOO: "bar" };
      },
    ],
    [
      "identity step replaced with true", // buildSteps[2] was previously unvalidated
      (root: JsonObject) => {
        const build = asObject(asObject(root.jobs, "jobs").build, "build");
        asObject(asArray(build.steps, "steps")[2], "identity step").run = "true";
      },
    ],
    [
      "pack script replaced with true", // buildSteps[6] was previously only name-checked
      (root: JsonObject) => {
        const build = asObject(asObject(root.jobs, "jobs").build, "build");
        asObject(asArray(build.steps, "steps")[6], "pack step").run = "true";
      },
    ],
    [
      "validation commands in comments with unchecked npm publish",
      (root: JsonObject) => {
        const publish = asObject(asObject(root.jobs, "jobs").publish, "publish");
        asObject(asArray(publish.steps, "steps")[2], "publish step").run =
          '# tar -xOf "$PACKAGE_TARBALL" package/package.json\n' +
          '# node --input-type=module <<\'NODE\'\n' +
          "npm publish whatever --provenance --access public";
      },
    ],
    [
      "multiple npm publish commands",
      (root: JsonObject) => {
        const publish = asObject(asObject(root.jobs, "jobs").publish, "publish");
        const step = asObject(asArray(publish.steps, "steps")[2], "publish step");
        step.run = `${String(step.run)}\nnpm publish ./extra.tgz --provenance --access public`;
      },
    ],
    [
      "publish before validation (npm publish moved before NODE terminator)",
      (root: JsonObject) => {
        const publish = asObject(asObject(root.jobs, "jobs").publish, "publish");
        const step = asObject(asArray(publish.steps, "steps")[2], "publish step");
        // Move npm publish to before the NODE heredoc terminator
        const run = String(step.run);
        const publishCmd = 'npm publish "$PACKAGE_TARBALL" --provenance --access public';
        const idx = run.indexOf(publishCmd);
        requireContract(idx !== -1, "test precondition");
        // Remove from end, insert before NODE
        const before = run.slice(0, run.lastIndexOf("\nNODE\n"));
        const after = run.slice(run.lastIndexOf("\nNODE\n"));
        // The publish was the last line; move it above NODE
        step.run = before.replace(
          'node --input-type=module <<\'NODE\'',
          `${publishCmd}\nnode --input-type=module <<'NODE'`,
        ) + after.replace(publishCmd, "").replace(/\n\n+/g, "\n");
      },
    ],
    [
      "build verification step replaced with no-op echo",
      (root: JsonObject) => {
        const build = asObject(asObject(root.jobs, "jobs").build, "build");
        asObject(asArray(build.steps, "steps")[7], "verification step").run =
          'echo "all good"';
      },
    ],
    [
      "publish heredoc disabled with false && prefix",
      (root: JsonObject) => {
        const publish = asObject(asObject(root.jobs, "jobs").publish, "publish");
        const step = asObject(asArray(publish.steps, "steps")[2], "publish step");
        step.run = String(step.run).replace(
          "node --input-type=module <<'NODE'",
          "false && node --input-type=module <<'NODE'",
        );
      },
    ],
    [
      "build verification replaced with echo skip and commented script",
      (root: JsonObject) => {
        const build = asObject(asObject(root.jobs, "jobs").build, "build");
        asObject(asArray(build.steps, "steps")[7], "verification step").run =
          "echo skip\n# node scripts/verify-release-artifact.mjs";
      },
    ],
  ] as const)("rejects %s", (_name, mutate) => {
    expect(() => validateReleaseWorkflow(mutatedDocument(mutate))).toThrow(
      /release workflow contract/,
    );
  });
});

// ===================================================================
// CLI entrypoint integration tests — exercise real process spawning
// ===================================================================

const projectRoot = process.cwd();

function envWithout(...keys: string[]): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const k of keys) delete env[k];
  return env;
}

describe("verify-release-source CLI entrypoint", () => {
  const script = join(projectRoot, "scripts", "verify-release-source.mjs");

  test("exits 0 for valid RELEASE_TAG", () => {
    execFileSync("node", [script], {
      cwd: projectRoot,
      env: { ...process.env, RELEASE_TAG: "v0.2.0" },
      stdio: "pipe",
    });
  });

  test("exits 2 with fixed message when RELEASE_TAG missing", () => {
    try {
      execFileSync("node", [script], {
        cwd: projectRoot,
        env: envWithout("RELEASE_TAG"),
        stdio: "pipe",
      });
      throw new Error("should have exited non-zero");
    } catch (e: unknown) {
      const err = e as { status: number; stderr: Buffer };
      expect(err.status).toBe(2);
      expect(String(err.stderr)).toContain("RELEASE_TAG environment variable is required.");
    }
  });

  test("exits 1 with fixed safe message for bad tag", () => {
    try {
      execFileSync("node", [script], {
        cwd: projectRoot,
        env: { ...process.env, RELEASE_TAG: "v9.9.9" },
        stdio: "pipe",
      });
      throw new Error("should have exited non-zero");
    } catch (e: unknown) {
      const err = e as { status: number; stderr: Buffer };
      expect(err.status).toBe(1);
      expect(String(err.stderr)).toContain("Release artifact verification failed.");
      // Must not leak internal details (version, tag value)
      expect(String(err.stderr)).not.toContain("v9.9.9");
      expect(String(err.stderr)).not.toContain("0.2.0");
    }
  });
});

describe("verify-release-artifact CLI entrypoint", () => {
  const script = join(projectRoot, "scripts", "verify-release-artifact.mjs");
  let tgzPath: string;

  beforeAll(() => {
    const dir = mkdtempSync(join(tmpdir(), "release-test-"));
    const out = execFileSync("npm", ["pack", "--pack-destination", dir], {
      cwd: projectRoot,
      stdio: "pipe",
      encoding: "utf8",
    }).trim();
    tgzPath = join(dir, out.split("\n").pop()!.trim());
  });

  test("exits 0 for valid tgz with correct RELEASE_TAG", () => {
    execFileSync("node", [script], {
      cwd: projectRoot,
      env: { ...process.env, RELEASE_TAG: "v0.2.0", PACKAGE_TARBALL: tgzPath },
      stdio: "pipe",
    });
  });

  test("exits 2 when PACKAGE_TARBALL missing", () => {
    try {
      execFileSync("node", [script], {
        cwd: projectRoot,
        env: { ...process.env, RELEASE_TAG: "v0.2.0" },
        stdio: "pipe",
      });
      throw new Error("should have exited non-zero");
    } catch (e: unknown) {
      const err = e as { status: number; stderr: Buffer };
      expect(err.status).toBe(2);
      expect(String(err.stderr)).toContain("PACKAGE_TARBALL environment variable is required.");
    }
  });

  test("exits 2 when RELEASE_TAG missing", () => {
    try {
      execFileSync("node", [script], {
        cwd: projectRoot,
        env: { ...process.env, PACKAGE_TARBALL: tgzPath },
        stdio: "pipe",
      });
      throw new Error("should have exited non-zero");
    } catch (e: unknown) {
      const err = e as { status: number; stderr: Buffer };
      expect(err.status).toBe(2);
      expect(String(err.stderr)).toContain("RELEASE_TAG environment variable is required.");
    }
  });

  test("exits 1 with fixed safe message for bad tag", () => {
    try {
      execFileSync("node", [script], {
        cwd: projectRoot,
        env: { ...process.env, RELEASE_TAG: "v9.9.9", PACKAGE_TARBALL: tgzPath },
        stdio: "pipe",
      });
      throw new Error("should have exited non-zero");
    } catch (e: unknown) {
      const err = e as { status: number; stderr: Buffer };
      expect(err.status).toBe(1);
      expect(String(err.stderr)).toContain("Release artifact verification failed.");
      expect(String(err.stderr)).not.toContain("v9.9.9");
    }
  });

  test("exits 1 with fixed safe message for invalid tarball path", () => {
    try {
      execFileSync("node", [script], {
        cwd: projectRoot,
        env: { ...process.env, RELEASE_TAG: "v0.2.0", PACKAGE_TARBALL: "/nonexistent/path.tgz" },
        stdio: "pipe",
      });
      throw new Error("should have exited non-zero");
    } catch (e: unknown) {
      const err = e as { status: number; stderr: Buffer };
      expect(err.status).toBe(1);
      expect(String(err.stderr)).toContain("Release artifact verification failed.");
    }
  });
});
