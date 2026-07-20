/**
 * Verify checked-out source identity before npm ci in the release workflow.
 *
 * Pure function for unit testing; CLI entrypoint for the build job.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);

function readJson(path) {
  return JSON.parse(readFileSync(path, "utf8"));
}

/**
 * Validate that source files are version-consistent and match the release tag.
 *
 * @param {object} pkg - parsed package.json
 * @param {object} lock - parsed package-lock.json
 * @param {object} server - parsed server.json
 * @param {string} releaseTag - expected git tag (e.g. "v0.2.0")
 * @returns {{ valid: boolean, errors: string[] }}
 */
export function validateSourceIdentity(pkg, lock, server, releaseTag) {
  const errors = [];

  if (pkg.name !== "confluence-wiki-mcp-server") {
    errors.push("pkg.name must be confluence-wiki-mcp-server");
  }
  if (pkg.version !== "0.2.0") {
    errors.push("pkg.version must be 0.2.0");
  }
  if (releaseTag !== `v${pkg.version}`) {
    errors.push(`RELEASE_TAG ${releaseTag} must equal v${pkg.version}`);
  }
  if (lock.name !== pkg.name) {
    errors.push("lock.name must match pkg.name");
  }
  if (lock.version !== pkg.version) {
    errors.push("lock.version must match pkg.version");
  }
  if (lock.packages?.[""]?.name !== pkg.name) {
    errors.push('lock.packages[""].name must match pkg.name');
  }
  if (lock.packages?.[""]?.version !== pkg.version) {
    errors.push('lock.packages[""].version must match pkg.version');
  }
  if (server.name !== "io.github.buluesky/confluence-wiki-mcp") {
    errors.push("server.name must be io.github.buluesky/confluence-wiki-mcp");
  }
  if (server.version !== pkg.version) {
    errors.push("server.version must match pkg.version");
  }
  if (!Array.isArray(server.packages) || server.packages.length !== 1) {
    errors.push("server.packages must be an array of length 1");
  } else {
    const [p] = server.packages;
    if (p.identifier !== pkg.name) {
      errors.push("server.packages[0].identifier must match pkg.name");
    }
    if (p.registryType !== "npm") {
      errors.push('server.packages[0].registryType must be "npm"');
    }
    if (p.version !== pkg.version) {
      errors.push("server.packages[0].version must match pkg.version");
    }
    if (p.transport?.type !== "stdio") {
      errors.push('server.packages[0].transport.type must be "stdio"');
    }
  }

  return { valid: errors.length === 0, errors };
}

// CLI entrypoint — only executes when run directly (not imported)
if (process.argv[1] === __filename) {
  const releaseTag = process.env.RELEASE_TAG;
  if (!releaseTag) {
    console.error("RELEASE_TAG environment variable is required.");
    process.exit(2);
  }

  const pkg = readJson("package.json");
  const lock = readJson("package-lock.json");
  const server = readJson("server.json");

  try {
    assert.equal(pkg.name, "confluence-wiki-mcp-server");
    assert.equal(process.env.RELEASE_TAG, `v${pkg.version}`);
    assert.equal(lock.name, pkg.name);
    assert.equal(lock.version, pkg.version);
    assert.equal(lock.packages[""].name, pkg.name);
    assert.equal(lock.packages[""].version, pkg.version);
    assert.equal(server.name, "io.github.buluesky/confluence-wiki-mcp");
    assert.equal(server.version, pkg.version);
    assert.equal(server.packages.length, 1);
    assert.equal(server.packages[0].identifier, pkg.name);
    assert.equal(server.packages[0].registryType, "npm");
    assert.equal(server.packages[0].version, pkg.version);
    assert.equal(server.packages[0].transport.type, "stdio");
  } catch (err) {
    console.error("Release artifact verification failed.");
    process.exit(1);
  }
}
