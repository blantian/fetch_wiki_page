/**
 * Verify a packed release .tgz before upload or publish.
 *
 * Pure function for unit testing; CLI entrypoint for workflow jobs.
 *
 * CLI usage (build job):
 *   RELEASE_TAG=v0.2.0 PACKAGE_TARBALL=release-artifact/*.tgz node scripts/verify-release-artifact.mjs
 *
 * The env PACKAGE_TARBALL must point to a single .tgz file.
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);

/**
 * Validate that tarball metadata matches the release contract.
 *
 * @param {object} pkgJson - parsed package/package.json from the tarball
 * @param {object} serverJson - parsed package/server.json from the tarball
 * @param {string} releaseTag - expected git tag (e.g. "v0.2.0")
 * @returns {{ valid: boolean, errors: string[] }}
 */
export function validateArtifactMetadata(pkgJson, serverJson, releaseTag) {
  const errors = [];

  if (pkgJson.name !== "confluence-wiki-mcp-server") {
    errors.push("pkg.name must be confluence-wiki-mcp-server");
  }
  if (typeof pkgJson.version !== "string" || !pkgJson.version) {
    errors.push("pkg.version must be a non-empty string");
  } else if (releaseTag !== `v${pkgJson.version}`) {
    errors.push(`RELEASE_TAG ${releaseTag} must equal v${pkgJson.version}`);
  }

  if (serverJson.name !== "io.github.blantian/confluence-wiki-mcp") {
    errors.push("server.name must be io.github.blantian/confluence-wiki-mcp");
  }
  if (pkgJson.version && serverJson.version !== pkgJson.version) {
    errors.push("server.version must match pkg.version");
  }

  if (!Array.isArray(serverJson.packages) || serverJson.packages.length !== 1) {
    errors.push("server.packages must be an array of length 1");
  } else {
    const [p] = serverJson.packages;
    if (p.identifier !== pkgJson.name) {
      errors.push("server.packages[0].identifier must match pkg.name");
    }
    if (p.registryType !== "npm") {
      errors.push('server.packages[0].registryType must be "npm"');
    }
    if (p.version !== pkgJson.version) {
      errors.push("server.packages[0].version must match pkg.version");
    }
    if (p.transport?.type !== "stdio") {
      errors.push('server.packages[0].transport.type must be "stdio"');
    }
  }

  return { valid: errors.length === 0, errors };
}

/**
 * Extract a single file from a .tgz tarball and return its parsed JSON content.
 * Uses tar (macOS/BSD compatible).
 *
 * @param {string} tarballPath - path to the .tgz
 * @param {string} archivePath - path inside the tarball, e.g. "package/package.json"
 * @returns {object}
 */
function extractJson(tarballPath, archivePath) {
  const raw = execFileSync("tar", ["-xOf", tarballPath, archivePath], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  return JSON.parse(raw);
}

// CLI entrypoint — only executes when run directly (not imported)
if (process.argv[1] === __filename) {
  const releaseTag = process.env.RELEASE_TAG;
  const tarball = process.env.PACKAGE_TARBALL;

  if (!releaseTag) {
    console.error("RELEASE_TAG environment variable is required.");
    process.exit(2);
  }
  if (!tarball) {
    console.error("PACKAGE_TARBALL environment variable is required.");
    process.exit(2);
  }

  let pkgJson;
  let serverJson;
  try {
    pkgJson = extractJson(tarball, "package/package.json");
    serverJson = extractJson(tarball, "package/server.json");
  } catch {
    console.error("Release artifact verification failed.");
    process.exit(1);
  }

  const { valid } = validateArtifactMetadata(pkgJson, serverJson, releaseTag);
  if (!valid) {
    console.error("Release artifact verification failed.");
    process.exit(1);
  }
}
