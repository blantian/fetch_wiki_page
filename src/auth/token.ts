import { AuthRequiredError, type AuthSnapshot, type CookieInfo } from "./models.js";
import { HttpSessionValidator } from "./validator.js";

// Operator-supplied headers are never accepted via MCP arguments.
export class TokenAuth {
  private valid = false;
  private disabled = false;
  constructor(private base: string, private header: string, private owns?: (url: URL) => boolean) {
    if (!base.startsWith("https://") || !/^(Basic|Bearer) [!-~]+$/.test(header)) throw new Error("Invalid token configuration");
  }
  statusNow(): AuthSnapshot {
    return { status: this.valid ? "authenticated" : "auth_required", authenticated: this.valid,
      source: "token", cookieNames: [] };
  }
  async status() {
    this.valid = !this.disabled && await new HttpSessionValidator(undefined, 10000, 5, this.base, this.header, this.owns).validate("");
    return this.statusNow();
  }
  async startLogin() { this.disabled = false; return this.status(); }
  async resolveCookie(): Promise<CookieInfo> {
    if (this.disabled || (!this.valid && !(await this.status()).authenticated)) throw new AuthRequiredError("Token unavailable");
    return { cookie: "", authorization: this.header, source: "token", cookieNames: [] };
  }
  invalidate() { this.valid = false; }
  async logout(confirm = false) {
    if (confirm) { this.disabled = true; this.invalidate(); }
    return { status: confirm ? "disabled" : "confirmation_required", message: "仅当前进程停用。永久停用需移除环境变量中的令牌。" };
  }
  async shutdown() { this.disabled = true; }
}
