import * as crypto from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { OAuthStore } from "./oauthStore.js";

export type AuthPrincipal =
  | { kind: "master" }
  | { kind: "oauth"; clientId: string; scope: string };

/**
 * Owns the master bridge token (shown in the Control Center) and the OAuth store
 * (per-client tokens issued through the /oauth flow). Rotating the master token
 * also revokes every OAuth client so a leaked link can be killed with one click.
 */
export class AuthenticationManager {
  readonly oauth: OAuthStore;
  private readonly tokenFile: string;
  private cachedToken?: string;
  private readonly pinnedToken?: string;

  constructor(dataDir: string, explicitToken?: string) {
    this.tokenFile = path.join(dataDir, "auth-token");
    this.oauth = new OAuthStore(dataDir);
    if (explicitToken?.trim()) {
      this.pinnedToken = explicitToken.trim();
      this.cachedToken = this.pinnedToken;
    }
  }

  async hasToken(): Promise<boolean> {
    return Boolean((await this.getToken())?.trim());
  }

  async getToken(): Promise<string | undefined> {
    if (this.cachedToken) {
      return this.cachedToken;
    }
    const envToken = process.env.AI_MCP_BRIDGE_TOKEN?.trim();
    if (envToken) {
      this.cachedToken = envToken;
      return envToken;
    }
    try {
      const trimmed = (await fs.readFile(this.tokenFile, "utf8")).trim();
      if (trimmed) {
        this.cachedToken = trimmed;
        return trimmed;
      }
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
        throw err;
      }
    }
    return undefined;
  }

  async ensureToken(): Promise<string> {
    return (await this.getToken()) ?? this.generateToken();
  }

  async generateToken(): Promise<string> {
    const token = `aimcp_${crypto.randomBytes(32).toString("base64url")}`;
    await fs.mkdir(path.dirname(this.tokenFile), { recursive: true });
    await fs.writeFile(this.tokenFile, `${token}\n`, { encoding: "utf8", mode: 0o600 });
    this.cachedToken = token;
    return token;
  }

  async rotateToken(): Promise<string> {
    if (this.pinnedToken || process.env.AI_MCP_BRIDGE_TOKEN?.trim()) {
      throw new Error("Token is pinned via --token / AI_MCP_BRIDGE_TOKEN and cannot be rotated here.");
    }
    this.cachedToken = undefined;
    await fs.unlink(this.tokenFile).catch(() => undefined);
    this.oauth.revokeAll();
    return this.generateToken();
  }

  /** Master-token check only (used by the OAuth consent page). */
  async validateMasterToken(provided: string | undefined): Promise<boolean> {
    const candidate = provided?.trim();
    if (!candidate) return false;
    const expected = await this.getToken();
    return Boolean(expected) && timingSafeEqual(candidate, expected!);
  }

  /** Accepts either the master token or a live OAuth access token. */
  async authenticate(provided: string | undefined): Promise<AuthPrincipal | undefined> {
    const candidate = provided?.trim();
    if (!candidate) return undefined;
    const oauth = this.oauth.validateAccessToken(candidate);
    if (oauth) return { kind: "oauth", ...oauth };
    if (await this.validateMasterToken(candidate)) return { kind: "master" };
    return undefined;
  }

  async validateToken(provided: string | undefined): Promise<boolean> {
    return Boolean(await this.authenticate(provided));
  }
}

function timingSafeEqual(a: string, b: string): boolean {
  // Hash first so lengths always match and nothing leaks through early exit.
  const ha = crypto.createHash("sha256").update(a, "utf8").digest();
  const hb = crypto.createHash("sha256").update(b, "utf8").digest();
  return crypto.timingSafeEqual(ha, hb);
}

const QUERY_TOKEN_KEYS = ["access_token", "token", "api_key"] as const;

export function extractAuthTokenFromQuery(url: URL): string | undefined {
  for (const key of QUERY_TOKEN_KEYS) {
    const value = url.searchParams.get(key);
    if (value?.trim()) {
      return value.trim();
    }
  }
  return undefined;
}

export function extractAuthToken(
  headers: Record<string, string | string[] | undefined>,
  url: URL,
  allowQueryToken = true
): string | undefined {
  return extractAuthTokenFromHeaders(headers) ?? (allowQueryToken ? extractAuthTokenFromQuery(url) : undefined);
}

export function appendTokenToMcpUrl(baseUrl: string, token: string): string {
  const url = new URL(baseUrl);
  url.searchParams.set("access_token", token);
  return url.toString();
}

/** Returns the URL path+query with any token query parameters masked, safe for logs. */
export function redactUrlForLog(url: URL): string {
  const copy = new URL(url.toString());
  for (const key of QUERY_TOKEN_KEYS) {
    if (copy.searchParams.has(key)) copy.searchParams.set(key, "***");
  }
  return `${copy.pathname}${copy.search}`;
}

export function extractAuthTokenFromHeaders(
  headers: Record<string, string | string[] | undefined>
): string | undefined {
  const auth = headers.authorization;
  const authStr = Array.isArray(auth) ? auth[0] : auth;
  if (authStr && /^bearer\s+/i.test(authStr)) {
    return authStr.replace(/^bearer\s+/i, "").trim() || undefined;
  }

  const custom = headers["x-ai-bridge-token"] ?? headers["x-api-key"];
  const customStr = Array.isArray(custom) ? custom[0] : custom;
  return customStr?.trim() || undefined;
}
