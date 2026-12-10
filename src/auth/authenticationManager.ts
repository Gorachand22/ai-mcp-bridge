import * as crypto from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";

export class AuthenticationManager {
  private readonly tokenFile: string;
  private cachedToken?: string;

  constructor(dataDir: string, explicitToken?: string) {
    this.tokenFile = path.join(dataDir, "auth-token");
    if (explicitToken?.trim()) {
      this.cachedToken = explicitToken.trim();
    }
  }

  async hasToken(): Promise<boolean> {
    const token = await this.getToken();
    return Boolean(token?.trim());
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
      const raw = await fs.readFile(this.tokenFile, "utf8");
      const trimmed = raw.trim();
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
    const existing = await this.getToken();
    if (existing) {
      return existing;
    }
    return this.generateToken();
  }

  async generateToken(): Promise<string> {
    const token = `aimcp_${crypto.randomBytes(32).toString("base64url")}`;
    await fs.mkdir(path.dirname(this.tokenFile), { recursive: true });
    await fs.writeFile(this.tokenFile, `${token}\n`, { encoding: "utf8", mode: 0o600 });
    this.cachedToken = token;
    return token;
  }

  async rotateToken(): Promise<string> {
    this.cachedToken = undefined;
    await fs.unlink(this.tokenFile).catch(() => undefined);
    return this.generateToken();
  }

  async validateToken(provided: string | undefined): Promise<boolean> {
    if (!provided?.trim()) {
      return false;
    }
    const expected = await this.getToken();
    if (!expected) {
      return false;
    }
    return timingSafeEqual(provided.trim(), expected);
  }
}

function timingSafeEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a, "utf8");
  const bb = Buffer.from(b, "utf8");
  if (ba.length !== bb.length) {
    return false;
  }
  return crypto.timingSafeEqual(ba, bb);
}

export function extractAuthTokenFromQuery(url: URL): string | undefined {
  for (const key of ["access_token", "token", "api_key"]) {
    const value = url.searchParams.get(key);
    if (value?.trim()) {
      return value.trim();
    }
  }
  return undefined;
}

export function extractAuthToken(
  headers: Record<string, string | string[] | undefined>,
  url: URL
): string | undefined {
  return extractAuthTokenFromHeaders(headers) ?? extractAuthTokenFromQuery(url);
}

export function appendTokenToMcpUrl(baseUrl: string, token: string): string {
  const url = new URL(baseUrl);
  url.searchParams.set("access_token", token);
  return url.toString();
}

export function extractAuthTokenFromHeaders(
  headers: Record<string, string | string[] | undefined>
): string | undefined {
  const auth = headers.authorization;
  const authStr = Array.isArray(auth) ? auth[0] : auth;
  if (authStr?.startsWith("Bearer ")) {
    return authStr.slice("Bearer ".length).trim();
  }

  const custom =
    headers["x-ai-bridge-token"] ??
    headers["x-api-key"];
  const customStr = Array.isArray(custom) ? custom[0] : custom;
  return customStr?.trim() || undefined;
}
