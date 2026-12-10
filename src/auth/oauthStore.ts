import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";

/**
 * Persistent OAuth state: dynamically registered clients plus issued access/refresh tokens.
 *
 * Secrets are never stored in clear text — only SHA-256 hashes are persisted, so a leaked
 * store file cannot be replayed against the server. Each client gets its own tokens, which
 * expire and can be revoked independently of the master bridge token.
 */

export const ACCESS_TOKEN_TTL_MS = 24 * 60 * 60 * 1000;
export const REFRESH_TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_CLIENTS = 200;

export type ClientAuthMethod = "none" | "client_secret_post" | "client_secret_basic";

export interface OAuthClient {
  clientId: string;
  clientName?: string;
  redirectUris: string[];
  authMethod: ClientAuthMethod;
  secretHash?: string;
  createdAt: number;
}

interface TokenRecord {
  clientId: string;
  scope: string;
  expiresAt: number;
}

interface StoreFile {
  version: 1;
  clients: OAuthClient[];
  accessTokens: Record<string, TokenRecord>;
  refreshTokens: Record<string, TokenRecord>;
}

export interface IssuedTokens {
  accessToken: string;
  refreshToken: string;
  expiresIn: number;
  scope: string;
}

export interface OAuthClientSummary {
  clientId: string;
  clientName?: string;
  redirectHosts: string[];
  createdAt: number;
  activeTokens: number;
}

export function hashSecret(secret: string): string {
  return createHash("sha256").update(secret, "utf8").digest("hex");
}

function safeEqualHex(a: string, b: string): boolean {
  const ba = Buffer.from(a, "hex");
  const bb = Buffer.from(b, "hex");
  return ba.length === bb.length && ba.length > 0 && timingSafeEqual(ba, bb);
}

export class OAuthStore {
  private readonly file: string;
  private clients = new Map<string, OAuthClient>();
  private accessTokens = new Map<string, TokenRecord>();
  private refreshTokens = new Map<string, TokenRecord>();
  private loaded = false;

  constructor(dataDir: string) {
    this.file = path.join(dataDir, "oauth-store.json");
  }

  private load(): void {
    if (this.loaded) return;
    this.loaded = true;
    try {
      const parsed = JSON.parse(fs.readFileSync(this.file, "utf8")) as Partial<StoreFile>;
      for (const c of parsed.clients ?? []) {
        if (c?.clientId) this.clients.set(c.clientId, c);
      }
      for (const [k, v] of Object.entries(parsed.accessTokens ?? {})) this.accessTokens.set(k, v);
      for (const [k, v] of Object.entries(parsed.refreshTokens ?? {})) this.refreshTokens.set(k, v);
    } catch {
      // Missing or corrupt store → start empty (all clients simply re-authorize).
    }
    this.prune();
  }

  private persist(): void {
    const data: StoreFile = {
      version: 1,
      clients: [...this.clients.values()],
      accessTokens: Object.fromEntries(this.accessTokens),
      refreshTokens: Object.fromEntries(this.refreshTokens),
    };
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = `${this.file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(data), { encoding: "utf8", mode: 0o600 });
    fs.renameSync(tmp, this.file);
  }

  private prune(): void {
    const now = Date.now();
    for (const [k, v] of this.accessTokens) if (v.expiresAt < now) this.accessTokens.delete(k);
    for (const [k, v] of this.refreshTokens) if (v.expiresAt < now) this.refreshTokens.delete(k);
  }

  registerClient(input: {
    clientName?: string;
    redirectUris: string[];
    authMethod: ClientAuthMethod;
  }): { client: OAuthClient; clientSecret?: string } {
    this.load();
    if (this.clients.size >= MAX_CLIENTS) {
      // Evict the oldest client without live tokens to bound growth from repeated registrations.
      const live = new Set([...this.accessTokens.values(), ...this.refreshTokens.values()].map((t) => t.clientId));
      const oldest = [...this.clients.values()]
        .filter((c) => !live.has(c.clientId))
        .sort((a, b) => a.createdAt - b.createdAt)[0];
      if (!oldest) throw new Error("Too many registered OAuth clients.");
      this.clients.delete(oldest.clientId);
    }
    const clientSecret =
      input.authMethod === "none" ? undefined : `aimcp_secret_${randomBytes(24).toString("base64url")}`;
    const client: OAuthClient = {
      clientId: `aimcp_client_${randomUUID()}`,
      clientName: input.clientName?.slice(0, 120),
      redirectUris: input.redirectUris,
      authMethod: input.authMethod,
      secretHash: clientSecret ? hashSecret(clientSecret) : undefined,
      createdAt: Date.now(),
    };
    this.clients.set(client.clientId, client);
    this.persist();
    return { client, clientSecret };
  }

  getClient(clientId: string): OAuthClient | undefined {
    this.load();
    return this.clients.get(clientId);
  }

  verifyClientSecret(client: OAuthClient, providedSecret: string | undefined): boolean {
    if (client.authMethod === "none" || !client.secretHash) return true;
    if (!providedSecret) return false;
    return safeEqualHex(hashSecret(providedSecret), client.secretHash);
  }

  issueTokens(clientId: string, scope: string): IssuedTokens {
    this.load();
    this.prune();
    const accessToken = `aimcp_at_${randomBytes(32).toString("base64url")}`;
    const refreshToken = `aimcp_rt_${randomBytes(32).toString("base64url")}`;
    const now = Date.now();
    this.accessTokens.set(hashSecret(accessToken), { clientId, scope, expiresAt: now + ACCESS_TOKEN_TTL_MS });
    this.refreshTokens.set(hashSecret(refreshToken), { clientId, scope, expiresAt: now + REFRESH_TOKEN_TTL_MS });
    this.persist();
    return { accessToken, refreshToken, expiresIn: Math.floor(ACCESS_TOKEN_TTL_MS / 1000), scope };
  }

  /** Refresh-token rotation: the old refresh token is consumed and a fresh pair is issued. */
  refresh(refreshToken: string, clientId: string | undefined): IssuedTokens | undefined {
    this.load();
    const key = hashSecret(refreshToken);
    const rec = this.refreshTokens.get(key);
    if (!rec || rec.expiresAt < Date.now()) {
      if (rec) {
        this.refreshTokens.delete(key);
        this.persist();
      }
      return undefined;
    }
    if (clientId && rec.clientId !== clientId) return undefined;
    if (!this.clients.has(rec.clientId)) return undefined;
    this.refreshTokens.delete(key);
    return this.issueTokens(rec.clientId, rec.scope);
  }

  validateAccessToken(token: string): { clientId: string; scope: string } | undefined {
    if (!token.startsWith("aimcp_at_")) return undefined;
    this.load();
    const rec = this.accessTokens.get(hashSecret(token));
    if (!rec || rec.expiresAt < Date.now()) return undefined;
    if (!this.clients.has(rec.clientId)) return undefined;
    return { clientId: rec.clientId, scope: rec.scope };
  }

  revokeClient(clientId: string): void {
    this.load();
    this.clients.delete(clientId);
    for (const [k, v] of this.accessTokens) if (v.clientId === clientId) this.accessTokens.delete(k);
    for (const [k, v] of this.refreshTokens) if (v.clientId === clientId) this.refreshTokens.delete(k);
    this.persist();
  }

  revokeAll(): void {
    this.load();
    this.clients.clear();
    this.accessTokens.clear();
    this.refreshTokens.clear();
    this.persist();
  }

  listClients(): OAuthClientSummary[] {
    this.load();
    this.prune();
    const counts = new Map<string, number>();
    for (const t of this.accessTokens.values()) counts.set(t.clientId, (counts.get(t.clientId) ?? 0) + 1);
    return [...this.clients.values()]
      .map((c) => ({
        clientId: c.clientId,
        clientName: c.clientName,
        redirectHosts: [...new Set(c.redirectUris.map((u) => safeHost(u)))],
        createdAt: c.createdAt,
        activeTokens: counts.get(c.clientId) ?? 0,
      }))
      .sort((a, b) => b.createdAt - a.createdAt);
  }
}

function safeHost(uri: string): string {
  try {
    return new URL(uri).host;
  } catch {
    return uri;
  }
}
