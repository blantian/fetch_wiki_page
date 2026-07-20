import { mkdtemp, lstat, readFile, symlink, writeFile } from "node:fs/promises";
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
import {
  UnsafeProfileError,
  UnsupportedPlatformError
} from "../../src/auth/models.js";

describe("defaultProfileDir", () => {
  it("uses the dedicated macOS Application Support profile", () => {
    expect(defaultProfileDir("Darwin", "/Users/tester")).toBe(
      "/Users/tester/Library/Application Support/confluence-wiki-mcp/browser-profile"
    );
  });

  it("rejects non-Darwin platforms", () => {
    expect(() => defaultProfileDir("Linux", "/home/tester")).toThrow(/macOS only/);
    expect(() => defaultProfileDir("Windows", "C:\\Users\\tester")).toThrow(UnsupportedPlatformError);
  });
});

describe("ensureOwnedProfile", () => {
  it("owns the directory, applies 0700, and writes an empty marker", async () => {
    const root = await mkdtemp(join(tmpdir(), "wiki-auth-"));
    const profile = join(root, "profile");
    try {
      await ensureOwnedProfile(profile);
      expect((await lstat(profile)).mode & 0o777).toBe(0o700);
      expect(await readFile(join(profile, PROFILE_MARKER), "utf8")).toBe("");
    } finally {
      await removeOwnedProfile(profile).catch(() => {});
    }
  });

  it("refuses the default Chrome profile path", async () => {
    await expect(ensureOwnedProfile("/Users/tester/Library/Application Support/Google/Chrome/Default"))
      .rejects.toThrow(UnsafeProfileError);
  });

  it("is idempotent for an already-owned profile", async () => {
    const root = await mkdtemp(join(tmpdir(), "wiki-auth-"));
    const profile = join(root, "profile");
    try {
      await ensureOwnedProfile(profile);
      await ensureOwnedProfile(profile); // second call should not throw
      expect(await readFile(join(profile, PROFILE_MARKER), "utf8")).toBe("");
    } finally {
      await removeOwnedProfile(profile).catch(() => {});
    }
  });
});

describe("removeOwnedProfile", () => {
  it("removes only marked profiles and refuses unmarked directories", async () => {
    const root = await mkdtemp(join(tmpdir(), "wiki-auth-"));
    const profile = join(root, "profile");
    await ensureOwnedProfile(profile);
    await removeOwnedProfile(profile);
    await expect(lstat(profile)).rejects.toThrow();
  });

  it("refuses to remove an unmarked directory", async () => {
    const root = await mkdtemp(join(tmpdir(), "wiki-auth-"));
    const plain = join(root, "plain");
    await ensureOwnedProfile(plain);
    // Tamper: remove the marker so it's no longer owned
    const { rm } = await import("node:fs/promises");
    await rm(join(plain, PROFILE_MARKER));
    await expect(removeOwnedProfile(plain)).rejects.toThrow(UnsafeProfileError);
    // Clean up the unmarked dir ourselves
    await rm(plain, { recursive: true, force: true });
  });

  it("refuses to follow a symlink on removal", async () => {
    const root = await mkdtemp(join(tmpdir(), "wiki-auth-"));
    const realProfile = join(root, "real");
    const linkPath = join(root, "link");
    await ensureOwnedProfile(realProfile);
    await symlink(realProfile, linkPath);
    try {
      await expect(removeOwnedProfile(linkPath)).rejects.toThrow(UnsafeProfileError);
    } finally {
      const { rm } = await import("node:fs/promises");
      await rm(linkPath, { force: true });
      await removeOwnedProfile(realProfile).catch(() => {});
    }
  });
});

describe("filterWikiCookies", () => {
  it("filters foreign domains and keeps only wiki.imgo.tv cookies", () => {
    const allowed = filterWikiCookies([
      { name: "B", value: "secret-b", domain: ".wiki.imgo.tv" },
      { name: "A", value: "secret-a", domain: "wiki.imgo.tv" },
      { name: "foreign", value: "leak", domain: ".example.com" }
    ]);
    expect(allowed.map((cookie) => cookie.name)).toEqual(["B", "A"]);
  });

  it("handles empty and missing domains", () => {
    const result = filterWikiCookies([
      { name: "no-domain", value: "x", domain: "" },
      { name: "valid", value: "y", domain: "wiki.imgo.tv" }
    ]);
    expect(result.map((c) => c.name)).toEqual(["valid"]);
  });

  it("returns an empty array for no matching cookies", () => {
    expect(filterWikiCookies([
      { name: "x", value: "1", domain: "other.com" }
    ])).toEqual([]);
  });
});

describe("formatCookieHeader", () => {
  it("formats deterministically sorted by name without leaking status values", () => {
    const allowed = filterWikiCookies([
      { name: "B", value: "secret-b", domain: ".wiki.imgo.tv" },
      { name: "A", value: "secret-a", domain: "wiki.imgo.tv" },
      { name: "foreign", value: "leak", domain: ".example.com" }
    ]);
    expect(formatCookieHeader(allowed)).toBe("A=secret-a; B=secret-b");
  });

  it("returns an empty string for an empty cookie list", () => {
    expect(formatCookieHeader([])).toBe("");
  });
});
