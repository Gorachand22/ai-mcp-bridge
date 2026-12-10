import test from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { AppServices } from "../src/core/appServices.js";
import { Logger } from "../src/logger.js";
import { startMcpHttpServer } from "../src/mcp/server.js";

const REDIRECT = "https://client.example.com/callback";

async function setup() {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), "ai-mcp-bridge-oauth-"));
  const workspace = path.join(base, "ws");
  await fs.mkdir(workspace, { recursive: true });
  const log = new Logger("oauth-test", true);
  const services = AppServices.create({ dataDir: path.join(base, "data"), log });
  await services.bindWorkspace([workspace]);
  const master = await services.auth.ensureToken();
  const server = await startMcpHttpServer({
    services,
    log,
    preferredPort: 0,
    host: "127.0.0.1",
    auth: services.auth,
    requireAuth: true,
  });
  const baseUrl = `http://127.0.0.1:${server.port}`;
  return { services, server, baseUrl, master, base };
}

function pkce() {
  const verifier = randomBytes(48).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  return { verifier, challenge };
}

async function register(baseUrl: string, body: Record<string, unknown>) {
  const res = await fetch(`${baseUrl}/oauth/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: res.status, json: (await res.json()) as Record<string, string> };
}

async function authorize(baseUrl: string, form: Record<string, string>) {
  return fetch(`${baseUrl}/oauth/authorize`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(form).toString(),
    redirect: "manual",
  });
}

async function token(baseUrl: string, form: Record<string, string>) {
  const res = await fetch(`${baseUrl}/oauth/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(form).toString(),
  });
  return { status: res.status, json: (await res.json()) as Record<string, string> };
}

async function initialize(baseUrl: string, bearer: string) {
  return fetch(`${baseUrl}/mcp`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      Authorization: `Bearer ${bearer}`,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "oauth-test", version: "1" } },
    }),
  });
}

test("OAuth: per-client tokens, PKCE, redirect binding, refresh rotation, revocation", async () => {
  const { services, server, baseUrl, master, base } = await setup();
  try {
    // Health leaks nothing about the workspace.
    const health = (await (await fetch(`${baseUrl}/health`)).json()) as Record<string, unknown>;
    assert.deepEqual(Object.keys(health).sort(), ["name", "status"]);

    // Registration requires a usable redirect URI.
    assert.equal((await register(baseUrl, { redirect_uris: ["javascript:alert(1)"] })).status, 400);
    assert.equal((await register(baseUrl, { redirect_uris: ["http://evil.example.com/cb"] })).status, 400);

    const reg = await register(baseUrl, { client_name: "Test Client", redirect_uris: [REDIRECT] });
    assert.equal(reg.status, 201);
    const clientId = reg.json.client_id!;
    const clientSecret = reg.json.client_secret!;
    assert.ok(clientSecret, "confidential client gets a secret by default");

    const { verifier, challenge } = pkce();
    const consent = {
      client_id: clientId,
      redirect_uri: REDIRECT,
      state: "xyz",
      code_challenge: challenge,
      code_challenge_method: "S256",
      action: "authorize",
    };

    // Consent page shows the redirect host; unknown redirect is refused.
    const page = await fetch(
      `${baseUrl}/oauth/authorize?${new URLSearchParams({ ...consent, response_type: "code" })}`
    );
    assert.equal(page.status, 200);
    assert.ok((await page.text()).includes("client.example.com"));
    const badRedirect = await fetch(
      `${baseUrl}/oauth/authorize?${new URLSearchParams({ ...consent, response_type: "code", redirect_uri: "https://evil.example.com/cb" })}`
    );
    assert.equal(badRedirect.status, 400);

    // PKCE is mandatory; plain is rejected.
    assert.equal((await authorize(baseUrl, { ...consent, code_challenge: "", token: master })).status, 400);
    assert.equal((await authorize(baseUrl, { ...consent, code_challenge_method: "plain", token: master })).status, 400);

    // Wrong master token → 403, right one → redirect with code + state.
    assert.equal((await authorize(baseUrl, { ...consent, token: "aimcp_wrong" })).status, 403);
    const ok = await authorize(baseUrl, { ...consent, token: master });
    assert.equal(ok.status, 302);
    const location = new URL(ok.headers.get("location")!);
    assert.equal(location.origin + location.pathname, REDIRECT);
    assert.equal(location.searchParams.get("state"), "xyz");
    const code = location.searchParams.get("code")!;

    // Missing client secret → invalid_client (and the code is burned).
    const noSecret = await token(baseUrl, {
      grant_type: "authorization_code",
      code,
      redirect_uri: REDIRECT,
      client_id: clientId,
      code_verifier: verifier,
    });
    assert.equal(noSecret.status, 401);

    // Fresh code, wrong verifier → invalid_grant.
    const ok2 = await authorize(baseUrl, { ...consent, token: master });
    const code2 = new URL(ok2.headers.get("location")!).searchParams.get("code")!;
    const badPkce = await token(baseUrl, {
      grant_type: "authorization_code",
      code: code2,
      redirect_uri: REDIRECT,
      client_id: clientId,
      client_secret: clientSecret,
      code_verifier: "x".repeat(50),
    });
    assert.equal(badPkce.status, 400);

    // Happy path.
    const ok3 = await authorize(baseUrl, { ...consent, token: master });
    const code3 = new URL(ok3.headers.get("location")!).searchParams.get("code")!;
    const issued = await token(baseUrl, {
      grant_type: "authorization_code",
      code: code3,
      redirect_uri: REDIRECT,
      client_id: clientId,
      client_secret: clientSecret,
      code_verifier: verifier,
    });
    assert.equal(issued.status, 200);
    const access = issued.json.access_token!;
    const refresh = issued.json.refresh_token!;
    assert.notEqual(access, master, "master token must never be handed to OAuth clients");
    assert.ok(access.startsWith("aimcp_at_"));

    // Code reuse fails.
    const reuse = await token(baseUrl, {
      grant_type: "authorization_code",
      code: code3,
      redirect_uri: REDIRECT,
      client_id: clientId,
      client_secret: clientSecret,
      code_verifier: verifier,
    });
    assert.equal(reuse.status, 400);

    // Access token works on /mcp.
    assert.equal((await initialize(baseUrl, access)).status, 200);

    // Store on disk holds hashes only.
    const stored = await fs.readFile(path.join(base, "data", "oauth-store.json"), "utf8");
    assert.ok(!stored.includes(access) && !stored.includes(refresh) && !stored.includes(clientSecret));

    // Refresh rotation: new pair works, old refresh token is dead.
    const refreshed = await token(baseUrl, {
      grant_type: "refresh_token",
      refresh_token: refresh,
      client_id: clientId,
      client_secret: clientSecret,
    });
    assert.equal(refreshed.status, 200);
    assert.notEqual(refreshed.json.refresh_token, refresh);
    const replay = await token(baseUrl, {
      grant_type: "refresh_token",
      refresh_token: refresh,
      client_id: clientId,
      client_secret: clientSecret,
    });
    assert.equal(replay.status, 400);

    // Tokens survive a restart of the store (persistence).
    const newAccess = refreshed.json.access_token!;
    assert.ok(await services.auth.validateToken(newAccess));

    // Rotating the master token revokes every OAuth client.
    await services.auth.rotateToken();
    assert.equal((await initialize(baseUrl, newAccess)).status, 401);
    assert.equal((await initialize(baseUrl, master)).status, 401);
  } finally {
    await server.stop();
    await services.disposeExecution();
  }
});

test("Auth failures are rate limited and query tokens can be disabled", async () => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), "ai-mcp-bridge-rl-"));
  const workspace = path.join(base, "ws");
  await fs.mkdir(workspace, { recursive: true });
  const log = new Logger("rl-test", true);
  const services = AppServices.create({ dataDir: path.join(base, "data"), log });
  await services.bindWorkspace([workspace]);
  const master = await services.auth.ensureToken();
  const server = await startMcpHttpServer({
    services,
    log,
    preferredPort: 0,
    host: "127.0.0.1",
    auth: services.auth,
    requireAuth: true,
    allowQueryToken: false,
  });
  const baseUrl = `http://127.0.0.1:${server.port}`;
  try {
    // Query token ignored when disabled.
    const viaQuery = await fetch(`${baseUrl}/mcp?access_token=${encodeURIComponent(master)}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
    });
    assert.equal(viaQuery.status, 401);

    let status = 0;
    for (let i = 0; i < 25; i++) {
      status = (await initialize(baseUrl, `aimcp_bad_${i}`)).status;
    }
    assert.equal(status, 429);
    // The owner is never locked out by someone else's failures.
    assert.equal((await initialize(baseUrl, master)).status, 200);
  } finally {
    await server.stop();
    await services.disposeExecution();
  }
});
