import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";

const workflow = readFileSync(".github/workflows/release.yml", "utf8");

describe("trusted npm release workflow contract", () => {
  test("runs only for a published release and pins every action", () => {
    expect(workflow).toContain("on:\n  release:\n    types: [published]");
    expect(workflow).not.toContain("workflow_dispatch");
    expect(workflow).not.toContain("secrets.");
    expect(workflow).toContain("group: npm-${{ github.event.release.tag_name }}");

    const uses = [...workflow.matchAll(/^\s*- uses: ([^\s#]+)/gm)].map((match) => match[1]);
    expect(uses).toEqual([
      "actions/checkout@df4cb1c069e1874edd31b4311f1884172cec0e10",
      "actions/setup-node@48b55a011bda9f5d6aeb4c2d9c7362e8dae4041e",
      "actions/upload-artifact@330a01c490aca151604b8cf639adc76d48f6c5d4",
      "actions/setup-node@48b55a011bda9f5d6aeb4c2d9c7362e8dae4041e",
      "actions/download-artifact@634f93cb2916e3fdff6788551b99b062d0335ce0",
    ]);
    for (const action of uses) {
      expect(action).toMatch(/^[^@]+@[0-9a-f]{40}$/);
    }
  });

  test("builds the immutable release tag and transfers one package artifact", () => {
    const buildJob = workflow.match(/  build:\n([\s\S]*?)\n  publish:/)?.[1];
    expect(buildJob).toContain("runs-on: macos-latest");
    expect(workflow).toContain("ref: ${{ github.event.release.tag_name }}");
    expect(workflow).toContain("persist-credentials: false");
    expect(workflow).toContain("RELEASE_TAG: ${{ github.event.release.tag_name }}");

    const verifyIndex = workflow.indexOf("name: Verify release identity and versions");
    const installIndex = workflow.indexOf("run: npm ci");
    const testIndex = workflow.indexOf("run: npm test");
    const buildIndex = workflow.indexOf("run: npm run build");
    const packIndex = workflow.indexOf("npm pack --pack-destination release-artifact");
    expect(verifyIndex).toBeGreaterThan(-1);
    expect(verifyIndex).toBeLessThan(installIndex);
    expect(verifyIndex).toBeLessThan(buildIndex);
    expect(installIndex).toBeLessThan(testIndex);
    expect(testIndex).toBeLessThan(buildIndex);
    expect(buildIndex).toBeLessThan(packIndex);

    expect(workflow).toContain("name: npm-package");
    expect(workflow).toContain("path: release-artifact/*.tgz");
    expect(workflow).toContain("if-no-files-found: error");
  });

  test("publishes only the downloaded tarball through npm trusted publishing", () => {
    expect(workflow.match(/node-version: "24"/g)).toHaveLength(2);
    expect(workflow.match(/package-manager-cache: false/g)).toHaveLength(2);
    expect(workflow).toMatch(/jobs:\n  build:[\s\S]*\n  publish:/);
    expect(workflow).toContain("needs: build");
    expect(workflow).toContain("environment:\n      name: npm");
    expect(workflow.match(/id-token: write/g)).toHaveLength(1);
    expect(workflow).toContain("permissions:\n      id-token: write\n      contents: read");
    expect(workflow).toContain("path: release-artifact");
    expect(workflow).toContain(
      'npm publish "$PACKAGE_TARBALL" --provenance --access public',
    );
  });
});
