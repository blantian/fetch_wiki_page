import { chmod, mkdtemp, mkdir, lstat, readFile, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  PROFILE_MARKER,
  defaultProfileDir,
  ensureOwnedProfile,
  filterWikiCookies,
  formatCookieHeader,
  removeOwnedProfile
} from "../../src/auth/profile.js";
import {
  ProfileNotFoundError,
  UnsafeProfileError,
  UnsupportedPlatformError
} from "../../src/auth/models.js";

// Mock node:os for zero-arg defaultProfileDir test.
// platform() returns "darwin" (lowercase), type() returns "Darwin" — API-accurate.
// All other exports (tmpdir, etc.) pass through to the real implementation.
vi.mock("node:os", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:os")>();
  return {
    ...actual,
    platform: () => "darwin",
    type: () => "Darwin",
    homedir: () => "/Users/testuser",
  };
});

// Controllable lstat for fail-closed error-injection tests.
const fsOverrides = {
  lstatError: null as (Error & { code?: string }) | null,
  mkdirCalls: 0,
  chmodCalls: 0,
  writeFileCalls: 0,
};

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  const realLstat = actual.lstat;
  return {
    ...actual,
    lstat: async (path: any) => {
      if (fsOverrides.lstatError) throw fsOverrides.lstatError;
      return realLstat(path);
    },
    mkdir: async (...args: any[]) => {
      fsOverrides.mkdirCalls++;
      return actual.mkdir(...args);
    },
    chmod: async (...args: any[]) => {
      fsOverrides.chmodCalls++;
      return actual.chmod(...args);
    },
    writeFile: async (...args: any[]) => {
      fsOverrides.writeFileCalls++;
      return actual.writeFile(...args);
    },
  };
});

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

  it("falls back to node:os type() and homedir() when called with no arguments", () => {
    // vi.mock is hoisted — type() returns "Darwin", homedir() returns "/Users/testuser"
    expect(defaultProfileDir()).toBe(
      "/Users/testuser/Library/Application Support/confluence-wiki-mcp/browser-profile"
    );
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

  it("enforces 0700 on an existing owned directory with drifted permissions", async () => {
    const root = await mkdtemp(join(tmpdir(), "wiki-auth-"));
    const profile = join(root, "profile");
    try {
      await ensureOwnedProfile(profile);
      // Simulate permission drift away from 0700
      await chmod(profile, 0o755);
      expect((await lstat(profile)).mode & 0o777).toBe(0o755);
      // Second call must restore binding 0700
      await ensureOwnedProfile(profile);
      expect((await lstat(profile)).mode & 0o777).toBe(0o700);
    } finally {
      await removeOwnedProfile(profile).catch(() => {});
    }
  });

  it("refuses an existing symlink (lstat before mutation)", async () => {
    const root = await mkdtemp(join(tmpdir(), "wiki-auth-"));
    const real = join(root, "real-dir");
    const link = join(root, "profile-link");
    await mkdir(real);
    await symlink(real, link);
    try {
      await expect(ensureOwnedProfile(link)).rejects.toThrow(UnsafeProfileError);
    } finally {
      await rm(link, { force: true });
      await rm(real, { recursive: true, force: true });
    }
  });

  it("refuses an existing unmarked directory without mutating it", async () => {
    const root = await mkdtemp(join(tmpdir(), "wiki-auth-"));
    const existing = join(root, "foreign-dir");
    // Create a plain directory with default permissions (not 0700)
    await mkdir(existing, { mode: 0o755 });
    const modeBefore = (await lstat(existing)).mode & 0o777;

    await expect(ensureOwnedProfile(existing)).rejects.toThrow(UnsafeProfileError);

    // Directory must not be mutated: permissions unchanged, no marker written
    const modeAfter = (await lstat(existing)).mode & 0o777;
    expect(modeAfter).toBe(modeBefore);
    await expect(readFile(join(existing, PROFILE_MARKER), "utf8")).rejects.toThrow();
    // Clean up
    await rm(existing, { recursive: true, force: true });
  });

  // --- fail-closed: non-ENOENT lstat errors must reject, never mutate ---

  it("rejects EIO on profileDir lstat and makes zero mutations", async () => {
    fsOverrides.lstatError = Object.assign(new Error("I/O error"), { code: "EIO" });
    fsOverrides.mkdirCalls = 0;
    fsOverrides.chmodCalls = 0;
    fsOverrides.writeFileCalls = 0;
    try {
      await expect(ensureOwnedProfile("/tmp/any-path")).rejects.toThrow("I/O error");
      // Prove no mutations: mkdir, chmod, writeFile must never be called.
      expect(fsOverrides.mkdirCalls).toBe(0);
      expect(fsOverrides.chmodCalls).toBe(0);
      expect(fsOverrides.writeFileCalls).toBe(0);
    } finally {
      fsOverrides.lstatError = null;
    }
  });

  it("rejects EMFILE on profileDir lstat and makes zero mutations", async () => {
    fsOverrides.lstatError = Object.assign(new Error("Too many open files"), { code: "EMFILE" });
    fsOverrides.mkdirCalls = 0;
    fsOverrides.chmodCalls = 0;
    fsOverrides.writeFileCalls = 0;
    try {
      await expect(ensureOwnedProfile("/tmp/any-path")).rejects.toThrow("Too many open files");
      expect(fsOverrides.mkdirCalls).toBe(0);
      expect(fsOverrides.chmodCalls).toBe(0);
      expect(fsOverrides.writeFileCalls).toBe(0);
    } finally {
      fsOverrides.lstatError = null;
    }
  });

  it("rejects EACCES on profileDir lstat and makes zero mutations", async () => {
    fsOverrides.lstatError = Object.assign(new Error("Permission denied"), { code: "EACCES" });
    fsOverrides.mkdirCalls = 0;
    fsOverrides.chmodCalls = 0;
    fsOverrides.writeFileCalls = 0;
    try {
      await expect(ensureOwnedProfile("/tmp/any-path")).rejects.toThrow("Permission denied");
      expect(fsOverrides.mkdirCalls).toBe(0);
      expect(fsOverrides.chmodCalls).toBe(0);
      expect(fsOverrides.writeFileCalls).toBe(0);
    } finally {
      fsOverrides.lstatError = null;
    }
  });

  it("still enters the create flow for ENOENT only", async () => {
    fsOverrides.lstatError = Object.assign(new Error("no such file or directory"), { code: "ENOENT" });
    try {
      await ensureOwnedProfile("/tmp/enoent-test-profile");
      // Proceeding past the initial lstat means ENOENT was handled correctly.
    } catch (err: any) {
      // May fail later for unrelated reasons, but must NOT be the initial lstat.
      expect(err?.code).not.toBe("ENOENT");
    } finally {
      fsOverrides.lstatError = null;
      await rm("/tmp/enoent-test-profile", { recursive: true, force: true }).catch(() => {});
    }
  });
});

describe("removeOwnedProfile", () => {
  it("removes only marked profiles", async () => {
    const root = await mkdtemp(join(tmpdir(), "wiki-auth-"));
    const profile = join(root, "profile");
    await ensureOwnedProfile(profile);
    await removeOwnedProfile(profile);
    await expect(lstat(profile)).rejects.toThrow();
  });

  it("throws ProfileNotFoundError only for a missing profile directory", async () => {
    await expect(removeOwnedProfile("/tmp/does-not-exist-wiki-profile-99999")).rejects.toThrow(
      ProfileNotFoundError
    );
  });

  it("refuses to remove an unmarked directory", async () => {
    const root = await mkdtemp(join(tmpdir(), "wiki-auth-"));
    const plain = join(root, "plain");
    await ensureOwnedProfile(plain);
    // Tamper: remove the marker so it's no longer owned
    await rm(join(plain, PROFILE_MARKER));
    try {
      await removeOwnedProfile(plain);
      throw new Error("expected removal to fail");
    } catch (error) {
      expect(error).toBeInstanceOf(UnsafeProfileError);
      expect(error).not.toBeInstanceOf(ProfileNotFoundError);
    }
    // Clean up the unmarked dir ourselves
    await rm(plain, { recursive: true, force: true });
  });

  it("refuses to follow a directory symlink on removal", async () => {
    const root = await mkdtemp(join(tmpdir(), "wiki-auth-"));
    const realProfile = join(root, "real");
    const linkPath = join(root, "link");
    await ensureOwnedProfile(realProfile);
    await symlink(realProfile, linkPath);
    try {
      await expect(removeOwnedProfile(linkPath)).rejects.toThrow(UnsafeProfileError);
    } finally {
      await rm(linkPath, { force: true });
      await removeOwnedProfile(realProfile).catch(() => {});
    }
  });

  it("refuses when the marker is a symlink instead of a regular file", async () => {
    const root = await mkdtemp(join(tmpdir(), "wiki-auth-"));
    const profile = join(root, "profile");
    await ensureOwnedProfile(profile);
    // Replace the real marker with a symlink
    await rm(join(profile, PROFILE_MARKER));
    await symlink("/nonexistent-target", join(profile, PROFILE_MARKER));
    try {
      await expect(removeOwnedProfile(profile)).rejects.toThrow(UnsafeProfileError);
    } finally {
      await rm(profile, { recursive: true, force: true });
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

  it("uses stable code-point ordering, not localeCompare", () => {
    // Code point: 'Z' (90) < 'a' (97), so 'Z=z' comes before 'a=a'.
    // localeCompare may differ by locale — code-point ordering is deterministic.
    expect(formatCookieHeader([
      { name: "a", value: "a" },
      { name: "Z", value: "z" }
    ])).toBe("Z=z; a=a");
  });
});
