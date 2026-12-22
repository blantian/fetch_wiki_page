import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { inSite, normalizeSite, WIKI_BASE_URL } from "./wikiUrl.js";

export const siteKey = (base: string) => createHash("sha256").update(base).digest("hex");

export class SiteRegistry {
  constructor(private dir = join(homedir(), "Library", "Application Support", "confluence-wiki-mcp", "sites")) {}

  list() {
    const sites = new Set([WIKI_BASE_URL]);
    if (existsSync(this.dir)) {
      for (const file of readdirSync(this.dir).filter(f => f.endsWith(".site"))) {
        sites.add(normalizeSite(readFileSync(join(this.dir, file), "utf8")));
      }
    }
    return [...sites].sort((a,b) => b.length - a.length);
  }

  private save(file: string, base: string) {
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const tmp = join(this.dir, randomUUID());
    writeFileSync(tmp, normalizeSite(base), { flag: "wx", mode: 0o600 });
    renameSync(tmp, join(this.dir, file));
  }

  add(base: string) { this.save(siteKey(normalizeSite(base)) + ".site", base); }
  setDefault(base: string) { this.save("default", this.select(base)); }

  owns(base: string, url: URL): boolean {
    return this.list().find(site => inSite(url, site)) === base;
  }

  select(explicit?: string, url?: string): string {
    const sites = this.list();
    const base = explicit === undefined ? undefined : normalizeSite(explicit);
    const match = url === undefined ? undefined : sites.find(site => inSite(new URL(url), site));
    if (url !== undefined && (!match || (base && base !== match))) throw new Error("Site mismatch");
    const file = join(this.dir, "default");
    const selected = match ?? base ?? (existsSync(file) ? readFileSync(file, "utf8") : WIKI_BASE_URL);
    if (!sites.includes(selected)) throw new Error("Unknown site");
    return selected;
  }
}

// No cookies, authorization or automatic redirects during discovery.
export async function probeSite(base: string) {
  const response = await fetch(base + "/rest/api/user/current", {
    redirect: "manual", signal: AbortSignal.timeout(10000), headers: { Accept: "application/json" }
  });
  const data = response.ok && response.headers.get("content-type")?.includes("application/json")
    ? await response.json() as Record<string,unknown> : null;
  if (!response.bodyUsed) await response.body?.cancel();
  return { baseUrl: base, status: response.status, confluence: !!data &&
    (data.type === "anonymous" || data.type === "known" || typeof data.accountId === "string"),
    anonymous: data?.type === "anonymous", transport: new URL(base).protocol };
}
