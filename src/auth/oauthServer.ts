import { createHash, randomBytes } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { AuthenticationManager } from "./authenticationManager.js";
import type { ClientAuthMethod, OAuthClient } from "./oauthStore.js";
import { clientKey, FailureRateLimiter } from "./rateLimiter.js";
import { readBodyString, sendJson } from "../core/http.js";
import type { Logger } from "../logger.js";

/**
 * OAuth 2.1 authorization server for MCP remote clients (ChatGPT, Claude.ai, etc.).
 *
 * Flow: dynamic client registration → /oauth/authorize consent page (the human proves
 * ownership by pasting the master bridge token) → authorization code + PKCE (S256) →
 * per-client access/refresh tokens. The master token itself is never handed to clients.
 */

interface AuthCodeEntry {
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  scope: string;
  expiresAt: number;
}

export interface OAuthHandlerOptions {
  auth: AuthenticationManager;
  requireAuth: boolean;
  log: Logger;
}

const AUTH_CODE_TTL_MS = 5 * 60 * 1000;
const MAX_FORM_BYTES = 64 * 1024;
const MAX_PENDING_CODES = 500;
const SUPPORTED_SCOPE = "mcp:tools";
const NO_AUTH_ACCESS_TOKEN = "aimcp-no-auth";

export function getRequestOrigin(req: IncomingMessage): string {
  const hostHeader = req.headers["x-forwarded-host"] ?? req.headers["host"] ?? "127.0.0.1";
  const rawHost = Array.isArray(hostHeader) ? hostHeader[0]! : hostHeader;
  const host = sanitizeHost(rawHost.split(",")[0]?.trim() || "127.0.0.1");

  const protoHeader = req.headers["x-forwarded-proto"];
  const rawProto = Array.isArray(protoHeader) ? protoHeader[0] : protoHeader;
  let proto = rawProto?.split(",")[0]?.trim().toLowerCase();

  const forwarded = String(req.headers["forwarded"] ?? "");
  if (forwarded.toLowerCase().includes("proto=https")) {
    proto = "https";
  }

  const xfPort = String(req.headers["x-forwarded-port"] ?? "");
  const xfSsl = String(req.headers["x-forwarded-ssl"] ?? "").toLowerCase();
  if (xfPort === "443" || xfSsl === "on") {
    proto = "https";
  }

  const hostOnly = host.replace(/:\d+$/, "").toLowerCase();
  const isLocalHost = ["127.0.0.1", "localhost", "::1", "[::1]"].includes(hostOnly);

  // Behind reverse proxies/tunnels (e.g. Coolify + FRP) an internal hop may rewrite proto to http.
  if (!isLocalHost && (!proto || proto === "http")) {
    proto = "https";
  }
  return `${proto ?? "http"}://${host}`;
}

/** Strips anything that is not a valid host[:port] character to prevent header-injection tricks. */
function sanitizeHost(host: string): string {
  const cleaned = host.replace(/[^A-Za-z0-9.\-:[\]]/g, "");
  return cleaned || "127.0.0.1";
}

export class McpOAuthHandler {
  private readonly auth: AuthenticationManager;
  private readonly requireAuth: boolean;
  private readonly log: Logger;
  private readonly authCodes = new Map<string, AuthCodeEntry>();
  private readonly consentLimiter = new FailureRateLimiter(8, 10 * 60 * 1000, 15 * 60 * 1000);
  private readonly registerLimiter = new FailureRateLimiter(30, 60 * 60 * 1000, 60 * 60 * 1000);

  constructor(options: OAuthHandlerOptions) {
    this.auth = options.auth;
    this.requireAuth = options.requireAuth;
    this.log = options.log;
  }

  /** Returns true if the request was an OAuth route and has been answered. */
  async handleRequest(req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> {
    const pathname = url.pathname;
    const origin = getRequestOrigin(req);

    if (pathname === "/.well-known/oauth-protected-resource" || pathname === "/.well-known/oauth-protected-resource/mcp") {
      if (req.method !== "GET") return sendMethodNotAllowed(res);
      sendJson(res, 200, {
        resource: `${origin}/mcp`,
        authorization_servers: [origin],
        bearer_methods_supported: ["header"],
        scopes_supported: [SUPPORTED_SCOPE],
      });
      return true;
    }

    if (
      pathname === "/.well-known/oauth-authorization-server" ||
      pathname === "/.well-known/oauth-authorization-server/mcp" ||
      pathname === "/.well-known/openid-configuration" ||
      pathname === "/.well-known/openid-configuration/mcp"
    ) {
      if (req.method !== "GET") return sendMethodNotAllowed(res);
      sendJson(res, 200, {
        issuer: origin,
        authorization_endpoint: `${origin}/oauth/authorize`,
        token_endpoint: `${origin}/oauth/token`,
        registration_endpoint: `${origin}/oauth/register`,
        revocation_endpoint: `${origin}/oauth/revoke`,
        response_types_supported: ["code"],
        grant_types_supported: ["authorization_code", "refresh_token"],
        code_challenge_methods_supported: ["S256"],
        token_endpoint_auth_methods_supported: ["none", "client_secret_post", "client_secret_basic"],
        scopes_supported: [SUPPORTED_SCOPE],
      });
      return true;
    }

    switch (pathname) {
      case "/oauth/register":
        if (req.method !== "POST") return sendMethodNotAllowed(res);
        await this.handleRegister(req, res);
        return true;
      case "/oauth/authorize":
        if (req.method === "GET") this.handleAuthorizeGet(res, url);
        else if (req.method === "POST") await this.handleAuthorizePost(req, res);
        else sendMethodNotAllowed(res);
        return true;
      case "/oauth/token":
        if (req.method !== "POST") return sendMethodNotAllowed(res);
        await this.handleToken(req, res);
        return true;
      case "/oauth/revoke":
        if (req.method !== "POST") return sendMethodNotAllowed(res);
        await this.handleRevoke(req, res);
        return true;
      default:
        return false;
    }
  }

  private async handleRegister(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const key = clientKey(req);
    if (this.registerLimiter.retryAfterMs(key) > 0) {
      sendJson(res, 429, { error: "slow_down", error_description: "Too many registrations." });
      return;
    }
    // Every registration counts toward the budget (registrations are cheap to spam).
    this.registerLimiter.recordFailure(key);

    let body: Record<string, unknown>;
    try {
      const raw = await readBodyString(req, MAX_FORM_BYTES);
      body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
    } catch {
      sendJson(res, 400, { error: "invalid_client_metadata", error_description: "Malformed JSON body" });
      return;
    }

    const requested = Array.isArray(body.redirect_uris) ? body.redirect_uris : [];
    const redirectUris = requested.filter((u): u is string => typeof u === "string" && isValidRedirectUri(u)).slice(0, 10);
    if (redirectUris.length === 0) {
      sendJson(res, 400, {
        error: "invalid_redirect_uri",
        error_description: "At least one https (or loopback http) redirect_uri is required.",
      });
      return;
    }

    const rawMethod = typeof body.token_endpoint_auth_method === "string" ? body.token_endpoint_auth_method : "client_secret_post";
    const authMethod: ClientAuthMethod =
      rawMethod === "none" || rawMethod === "client_secret_basic" ? rawMethod : "client_secret_post";
    const clientName = typeof body.client_name === "string" ? body.client_name : undefined;

    const { client, clientSecret } = this.auth.oauth.registerClient({ clientName, redirectUris, authMethod });
    this.log.info(`OAuth client registered: ${client.clientName ?? client.clientId}`);

    sendJson(res, 201, {
      client_id: client.clientId,
      ...(clientSecret ? { client_secret: clientSecret } : {}),
      client_id_issued_at: Math.floor(client.createdAt / 1000),
      client_secret_expires_at: 0,
      redirect_uris: client.redirectUris,
      ...(client.clientName ? { client_name: client.clientName } : {}),
      token_endpoint_auth_method: client.authMethod,
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      scope: SUPPORTED_SCOPE,
    });
  }

  /** Validates authorize params shared by GET and POST. Returns an error message or the client. */
  private validateAuthorizeParams(p: URLSearchParams): { error: string } | { client: OAuthClient } {
    const client = this.auth.oauth.getClient(p.get("client_id") ?? "");
    if (!client) return { error: "Unknown client_id. Remove and re-add the connector in your AI app." };
    const redirectUri = p.get("redirect_uri") ?? "";
    if (!client.redirectUris.includes(redirectUri)) {
      return { error: "redirect_uri does not match the URIs registered for this client." };
    }
    if (!p.get("code_challenge")) return { error: "PKCE code_challenge is required." };
    if ((p.get("code_challenge_method") ?? "S256") !== "S256") {
      return { error: "Only the S256 code_challenge_method is supported." };
    }
    return { client };
  }

  private handleAuthorizeGet(res: ServerResponse, url: URL): void {
    const p = url.searchParams;
    if ((p.get("response_type") ?? "") !== "code") {
      sendHtml(res, 400, renderErrorPage("Unsupported response_type. Expected 'code'."));
      return;
    }
    const check = this.validateAuthorizeParams(p);
    if ("error" in check) {
      sendHtml(res, 400, renderErrorPage(check.error));
      return;
    }
    sendHtml(res, 200, renderAuthorizePage(consentModel(check.client, p, this.requireAuth)));
  }

  private async handleAuthorizePost(req: IncomingMessage, res: ServerResponse): Promise<void> {
    let p: URLSearchParams;
    try {
      p = new URLSearchParams(await readBodyString(req, MAX_FORM_BYTES));
    } catch {
      sendHtml(res, 400, renderErrorPage("Invalid form submission."));
      return;
    }

    const check = this.validateAuthorizeParams(p);
    if ("error" in check) {
      sendHtml(res, 400, renderErrorPage(check.error));
      return;
    }
    const { client } = check;
    const redirectUri = p.get("redirect_uri")!;
    const state = p.get("state") ?? "";

    if ((p.get("action") ?? "authorize") === "deny") {
      redirect(res, withParams(redirectUri, { error: "access_denied", state }));
      return;
    }

    if (this.requireAuth) {
      const key = clientKey(req);
      const tokenOk = await this.auth.validateMasterToken(p.get("token") ?? "");
      const wait = tokenOk ? 0 : this.consentLimiter.retryAfterMs(key);
      if (wait > 0) {
        sendHtml(
          res,
          429,
          renderAuthorizePage({
            ...consentModel(client, p, this.requireAuth),
            error: `Too many failed attempts. Try again in ${Math.ceil(wait / 60000)} minute(s).`,
          })
        );
        return;
      }
      if (!tokenOk) {
        this.consentLimiter.recordFailure(key);
        this.log.warn(`OAuth consent rejected (bad token) for ${client.clientName ?? client.clientId}`);
        sendHtml(
          res,
          403,
          renderAuthorizePage({
            ...consentModel(client, p, this.requireAuth),
            error: "Invalid AI MCP Bridge token. Copy it from the Control Center and try again.",
          })
        );
        return;
      }
      this.consentLimiter.recordSuccess(key);
    }

    this.pruneCodes();
    const code = `aimcp_code_${randomBytes(24).toString("base64url")}`;
    this.authCodes.set(code, {
      clientId: client.clientId,
      redirectUri,
      codeChallenge: p.get("code_challenge")!,
      scope: SUPPORTED_SCOPE,
      expiresAt: Date.now() + AUTH_CODE_TTL_MS,
    });
    this.log.info(`OAuth authorization granted to ${client.clientName ?? client.clientId}`);
    redirect(res, withParams(redirectUri, { code, state }));
  }

  private async handleToken(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const params = await readFormOrJson(req);
    if (!params) {
      sendJson(res, 400, { error: "invalid_request", error_description: "Malformed token request" });
      return;
    }
    const creds = extractClientCredentials(req, params);
    const grantType = params.get("grant_type");

    if (grantType === "authorization_code") {
      const code = params.get("code") ?? "";
      const entry = this.authCodes.get(code);
      this.authCodes.delete(code); // single use, even on failure

      if (!entry || entry.expiresAt < Date.now()) {
        return tokenError(res, "invalid_grant", "Invalid or expired authorization code");
      }
      if ((params.get("redirect_uri") ?? entry.redirectUri) !== entry.redirectUri) {
        return tokenError(res, "invalid_grant", "redirect_uri mismatch");
      }
      if (creds.clientId && creds.clientId !== entry.clientId) {
        return tokenError(res, "invalid_grant", "client_id mismatch");
      }
      const client = this.auth.oauth.getClient(entry.clientId);
      if (!client || !this.auth.oauth.verifyClientSecret(client, creds.clientSecret)) {
        return tokenError(res, "invalid_client", "Client authentication failed", 401);
      }
      if (!verifyPkceS256(params.get("code_verifier") ?? "", entry.codeChallenge)) {
        return tokenError(res, "invalid_grant", "PKCE verification failed");
      }

      if (!this.requireAuth) {
        return sendTokenResponse(res, NO_AUTH_ACCESS_TOKEN, undefined, 86400, entry.scope);
      }
      const issued = this.auth.oauth.issueTokens(client.clientId, entry.scope);
      this.log.info(`OAuth access token issued for ${client.clientName ?? client.clientId}`);
      return sendTokenResponse(res, issued.accessToken, issued.refreshToken, issued.expiresIn, issued.scope);
    }

    if (grantType === "refresh_token") {
      if (!this.requireAuth) {
        return sendTokenResponse(res, NO_AUTH_ACCESS_TOKEN, undefined, 86400, SUPPORTED_SCOPE);
      }
      const refreshToken = params.get("refresh_token") ?? "";
      if (creds.clientId) {
        const client = this.auth.oauth.getClient(creds.clientId);
        if (!client || !this.auth.oauth.verifyClientSecret(client, creds.clientSecret)) {
          return tokenError(res, "invalid_client", "Client authentication failed", 401);
        }
      }
      const issued = this.auth.oauth.refresh(refreshToken, creds.clientId);
      if (!issued) {
        return tokenError(res, "invalid_grant", "Invalid or expired refresh token");
      }
      return sendTokenResponse(res, issued.accessToken, issued.refreshToken, issued.expiresIn, issued.scope);
    }

    tokenError(res, "unsupported_grant_type", "Unsupported grant_type");
  }

  /** RFC 7009: revoking a token revokes the whole client grant. Always answers 200. */
  private async handleRevoke(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const params = await readFormOrJson(req);
    const token = params?.get("token") ?? "";
    const principal = this.auth.oauth.validateAccessToken(token);
    if (principal) {
      this.auth.oauth.revokeClient(principal.clientId);
      this.log.info(`OAuth client revoked: ${principal.clientId}`);
    }
    res.writeHead(200, { "Cache-Control": "no-store" });
    res.end();
  }

  private pruneCodes(): void {
    const now = Date.now();
    for (const [k, v] of this.authCodes) if (v.expiresAt < now) this.authCodes.delete(k);
    while (this.authCodes.size >= MAX_PENDING_CODES) {
      const oldest = this.authCodes.keys().next().value;
      if (oldest === undefined) break;
      this.authCodes.delete(oldest);
    }
  }
}

function consentModel(client: OAuthClient, p: URLSearchParams, requireAuth: boolean): ConsentModel {
  const redirectUri = p.get("redirect_uri") ?? "";
  return {
    clientName: client.clientName ?? "MCP Client",
    clientId: client.clientId,
    redirectUri,
    redirectHost: safeHost(redirectUri),
    state: p.get("state") ?? "",
    codeChallenge: p.get("code_challenge") ?? "",
    requireAuth,
  };
}

async function readFormOrJson(req: IncomingMessage): Promise<URLSearchParams | undefined> {
  try {
    const raw = await readBodyString(req, MAX_FORM_BYTES);
    const contentType = String(req.headers["content-type"] ?? "").toLowerCase();
    if (!contentType.includes("application/json")) return new URLSearchParams(raw);
    const json = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
    const params = new URLSearchParams();
    for (const [k, v] of Object.entries(json)) if (typeof v === "string") params.set(k, v);
    return params;
  } catch {
    return undefined;
  }
}

function verifyPkceS256(verifier: string, challenge: string): boolean {
  if (verifier.length < 43 || verifier.length > 128) return false;
  return createHash("sha256").update(verifier).digest("base64url") === challenge;
}

function extractClientCredentials(
  req: IncomingMessage,
  params: URLSearchParams
): { clientId?: string; clientSecret?: string } {
  const authHeader = req.headers.authorization;
  if (typeof authHeader === "string" && /^basic\s+/i.test(authHeader)) {
    try {
      const decoded = Buffer.from(authHeader.replace(/^basic\s+/i, ""), "base64").toString("utf8");
      const colon = decoded.indexOf(":");
      if (colon >= 0) {
        return {
          clientId: decodeURIComponent(decoded.slice(0, colon)),
          clientSecret: decodeURIComponent(decoded.slice(colon + 1)),
        };
      }
    } catch {
      // fall through to body credentials
    }
  }
  return {
    clientId: params.get("client_id") || undefined,
    clientSecret: params.get("client_secret") || undefined,
  };
}

/** https anywhere, plain http only for loopback (native/CLI clients). */
function isValidRedirectUri(raw: string): boolean {
  try {
    const parsed = new URL(raw);
    if (parsed.hash) return false;
    if (parsed.protocol === "https:") return true;
    if (parsed.protocol === "http:") {
      return ["localhost", "127.0.0.1", "[::1]"].includes(parsed.hostname);
    }
    return false;
  } catch {
    return false;
  }
}

function withParams(base: string, params: Record<string, string>): string {
  const target = new URL(base);
  for (const [k, v] of Object.entries(params)) if (v) target.searchParams.set(k, v);
  return target.toString();
}

function safeHost(uri: string): string {
  try {
    return new URL(uri).host;
  } catch {
    return "unknown";
  }
}

function sendTokenResponse(
  res: ServerResponse,
  accessToken: string,
  refreshToken: string | undefined,
  expiresIn: number,
  scope: string
): void {
  sendJson(res, 200, {
    access_token: accessToken,
    token_type: "Bearer",
    expires_in: expiresIn,
    ...(refreshToken ? { refresh_token: refreshToken } : {}),
    scope,
  });
}

function tokenError(res: ServerResponse, error: string, description: string, status = 400): void {
  sendJson(res, status, { error, error_description: description });
}

function sendHtml(res: ServerResponse, status: number, html: string): void {
  res.writeHead(status, {
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Frame-Options": "DENY",
    "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'self' https: http://localhost:* http://127.0.0.1:*; frame-ancestors 'none'",
  });
  res.end(html);
}

function sendMethodNotAllowed(res: ServerResponse): true {
  res.writeHead(405, { "Content-Type": "text/plain" });
  res.end("Method Not Allowed");
  return true;
}

function redirect(res: ServerResponse, location: string): void {
  res.writeHead(302, { Location: location, "Cache-Control": "no-store" });
  res.end();
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function renderErrorPage(message: string): string {
  return `<!DOCTYPE html>
<html lang="en">
<head><meta charset="utf-8"><title>AI MCP Bridge OAuth Error</title></head>
<body style="font-family:system-ui,sans-serif;background:#111;color:#eee;display:flex;justify-content:center;align-items:center;min-height:100vh;margin:0">
  <div style="max-width:440px;padding:24px;background:#1c1c1e;border:1px solid #333;border-radius:12px">
    <h2 style="margin-top:0">AI MCP Bridge Authorization Error</h2>
    <p style="color:#f87171">${escapeHtml(message)}</p>
  </div>
</body>
</html>`;
}

interface ConsentModel {
  clientName: string;
  clientId: string;
  redirectUri: string;
  redirectHost: string;
  state: string;
  codeChallenge: string;
  requireAuth: boolean;
  error?: string;
}

function renderAuthorizePage(opts: ConsentModel): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>Authorize AI MCP Bridge</title>
  <style>
    body { font-family: system-ui, -apple-system, sans-serif; background: #0f1115; color: #e5e7eb; display: flex; justify-content: center; align-items: center; min-height: 100vh; margin: 0; padding: 16px; }
    .card { width: 100%; max-width: 440px; background: #181b22; border: 1px solid #2b303b; border-radius: 14px; padding: 24px; box-sizing: border-box; }
    h1 { font-size: 20px; margin: 0 0 8px; }
    p { font-size: 14px; color: #9ca3af; line-height: 1.5; margin: 0 0 16px; }
    .host { font-family: ui-monospace, monospace; color: #fbbf24; }
    .warn { font-size: 12px; color: #9ca3af; background: #1f2430; border-radius: 8px; padding: 10px 12px; margin-bottom: 16px; }
    .error { background: #3b1d24; border: 1px solid #7f1d1d; color: #fca5a5; padding: 10px 12px; border-radius: 8px; font-size: 13px; margin-bottom: 16px; }
    label { display: block; font-size: 13px; font-weight: 600; margin-bottom: 6px; }
    input[type="password"] { width: 100%; box-sizing: border-box; padding: 10px 12px; border-radius: 8px; border: 1px solid #374151; background: #0f1115; color: #f9fafb; font-size: 14px; margin-bottom: 16px; }
    .actions { display: flex; gap: 10px; }
    button { flex: 1; padding: 10px 14px; border-radius: 8px; border: none; font-size: 14px; font-weight: 600; cursor: pointer; }
    .primary { background: #3b82f6; color: #fff; }
    .secondary { background: #262b36; color: #d1d5db; }
  </style>
</head>
<body>
  <div class="card">
    <h1>Authorize AI MCP Bridge</h1>
    <p><strong>${escapeHtml(opts.clientName)}</strong> wants full tool access to your local workspace.</p>
    <div class="warn">After approval you will be sent back to <span class="host">${escapeHtml(opts.redirectHost)}</span>. Only continue if you started this connection from that app.</div>
    ${opts.error ? `<div class="error">${escapeHtml(opts.error)}</div>` : ""}
    <form method="POST" action="/oauth/authorize">
      <input type="hidden" name="client_id" value="${escapeHtml(opts.clientId)}">
      <input type="hidden" name="redirect_uri" value="${escapeHtml(opts.redirectUri)}">
      <input type="hidden" name="state" value="${escapeHtml(opts.state)}">
      <input type="hidden" name="code_challenge" value="${escapeHtml(opts.codeChallenge)}">
      <input type="hidden" name="code_challenge_method" value="S256">
      ${
        opts.requireAuth
          ? `<label for="token">AI MCP Bridge token (from the Control Center)</label>
             <input id="token" name="token" type="password" placeholder="aimcp_..." autocomplete="off" required autofocus>`
          : ""
      }
      <div class="actions">
        <button type="submit" name="action" value="deny" class="secondary" formnovalidate>Deny</button>
        <button type="submit" name="action" value="authorize" class="primary">Authorize</button>
      </div>
    </form>
  </div>
</body>
</html>`;
}
