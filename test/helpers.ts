import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { AppServices } from "../src/core/appServices.js";
import { Logger } from "../src/logger.js";
import { startMcpHttpServer } from "../src/mcp/server.js";
import type { PermissionMode } from "../src/security/permissionManager.js";

export interface Bridge {
  workspace: string;
  services: AppServices;
  client: Client;
  call(name: string, args?: Record<string, unknown>): Promise<ToolResult>;
  text(name: string, args?: Record<string, unknown>): Promise<string>;
  close(): Promise<void>;
}

export interface ToolResult {
  isError?: boolean;
  content: Array<{ type: string; text?: string; data?: string; mimeType?: string; resource?: { blob?: string; mimeType?: string } }>;
}

/** Spins up a real HTTP bridge on an ephemeral port plus an SDK client connected to it. */
export async function startBridge(mode: PermissionMode = "turbo"): Promise<Bridge> {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), "aimcp-h-"));
  const workspace = path.join(base, "ws");
  await fs.mkdir(workspace, { recursive: true });
  const log = new Logger("test", true);
  const services = AppServices.create({ dataDir: path.join(base, "data"), log, permissionMode: mode });
  await services.bindWorkspace([workspace]);
  const token = await services.auth.ensureToken();
  const server = await startMcpHttpServer({
    services,
    log,
    preferredPort: 0,
    host: "127.0.0.1",
    auth: services.auth,
    requireAuth: true,
  });
  const client = new Client({ name: "test-client", version: "1.0.0" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${server.port}/mcp`), {
      requestInit: { headers: { Authorization: `Bearer ${token}` } },
    })
  );
  const call = async (name: string, args: Record<string, unknown> = {}) =>
    (await client.callTool({ name, arguments: args }, undefined, { timeout: 120_000 })) as ToolResult;
  return {
    workspace,
    services,
    client,
    call,
    async text(name, args) {
      const r = await call(name, args);
      return r.content.map((c) => c.text ?? "").join("\n");
    },
    async close() {
      await client.close().catch(() => undefined);
      await server.stop();
      await services.disposeExecution();
      await fs.rm(base, { recursive: true, force: true }).catch(() => undefined);
    },
  };
}
