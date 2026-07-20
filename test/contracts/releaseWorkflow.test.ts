import { readFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { describe, expect, test } from "vitest";
import { parseDocument, stringify } from "yaml";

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

function requireArtifactValidation(run: unknown, publishes: boolean): void {
  requireContract(typeof run === "string", "artifact validation must be a script");
  requireContract(
    run.includes('tar -xOf "$PACKAGE_TARBALL" package/package.json'),
    "artifact package.json must come from the tarball",
  );
  requireContract(
    run.includes('tar -xOf "$PACKAGE_TARBALL" package/server.json'),
    "artifact server.json must come from the tarball",
  );
  for (const required of [
    "confluence-wiki-mcp-server",
    "io.github.buluesky/confluence-wiki-mcp",
    "RELEASE_TAG",
    "pkg.version",
    "server.version",
    "server.packages[0].identifier",
    "server.packages[0].registryType",
    "server.packages[0].version",
    "server.packages[0].transport.type",
    "Release artifact verification failed.",
  ]) {
    requireContract(run.includes(required), `artifact validation must check ${required}`);
  }
  const publishIndex = run.indexOf(
    'npm publish "$PACKAGE_TARBALL" --provenance --access public',
  );
  if (publishes) {
    requireContract(publishIndex > run.indexOf("server.packages[0].transport.type"), "publish must follow validation");
  } else {
    requireContract(publishIndex === -1, "build job must not publish");
  }
}

export function validateReleaseWorkflow(doc: WorkflowDocument): void {
  requireContract(doc.errors.length === 0, "YAML must parse without errors");
  const root = asObject(doc.toJS(), "root must be a mapping");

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
  requireExact(publish.permissions, { "id-token": "write", contents: "read" }, "publish permissions");

  const buildSteps = asArray(build.steps, "build steps").map((step) => asObject(step, "build step"));
  const publishSteps = asArray(publish.steps, "publish steps").map((step) => asObject(step, "publish step"));
  requireContract(buildSteps.length === 9, "build step count");
  requireContract(publishSteps.length === 3, "publish step count");

  requireExact(buildSteps[0], {
    uses: pins.checkout,
    with: {
      ref: "${{ github.event.release.tag_name }}",
      "persist-credentials": false,
    },
  }, "checkout step");
  const setupInputs = {
    "node-version": "24",
    "registry-url": "https://registry.npmjs.org",
    "package-manager-cache": false,
  };
  requireExact(buildSteps[1], { uses: pins.setupNode, with: setupInputs }, "build setup-node step");
  requireExact(buildSteps[3], { name: "Install dependencies", run: "npm ci" }, "npm ci step");
  requireExact(buildSteps[4], { name: "Test", run: "npm test" }, "test step");
  requireExact(buildSteps[5], { name: "Build", run: "npm run build" }, "build step");
  requireContract(buildSteps[6].name === "Pack one release artifact", "pack step position");
  requireContract(buildSteps[7].name === "Verify packed release artifact", "packed verification position");
  requireExact(buildSteps[7].env, {
    RELEASE_TAG: "${{ github.event.release.tag_name }}",
  }, "packed verification environment");
  requireArtifactValidation(buildSteps[7].run, false);
  requireExact(buildSteps[8], {
    uses: pins.upload,
    with: {
      name: "npm-package",
      path: "release-artifact/*.tgz",
      "if-no-files-found": "error",
      "retention-days": 7,
    },
  }, "artifact upload step");

  requireExact(publishSteps[0], { uses: pins.setupNode, with: setupInputs }, "publish setup-node step");
  requireExact(publishSteps[1], {
    uses: pins.download,
    with: { name: "npm-package", path: "release-artifact" },
  }, "artifact download step");
  requireExact(publishSteps[2].name, "Verify and publish exact package artifact", "publish step name");
  requireExact(publishSteps[2].env, {
    RELEASE_TAG: "${{ github.event.release.tag_name }}",
  }, "publish verification environment");
  requireArtifactValidation(publishSteps[2].run, true);

  requireContract(
    !JSON.stringify(root).includes("secrets."),
    "workflow must not use repository secrets",
  );
}

function mutatedDocument(mutator: (root: JsonObject) => void): WorkflowDocument {
  const root = structuredClone(workflowDocument.toJS()) as JsonObject;
  mutator(root);
  return parseDocument(stringify(root));
}

describe("trusted npm release workflow contract", () => {
  test("parses real YAML and validates the complete release structure", () => {
    expect(workflowDocument.errors).toEqual([]);
    expect(workflowDocument.get("on")).toBeDefined();
    expect(() => validateReleaseWorkflow(workflowDocument)).not.toThrow();
  });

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
    ["publish without tarball metadata validation", (root: JsonObject) => {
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
});
