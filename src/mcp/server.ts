import * as http from "node:http";
import { randomUUID } from "node:crypto";
import { McpServer, type RegisteredTool } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { AppServices } from "../core/appServices.js";
import { registerMcpTools, runWithToolArgs, type ToolHandlersContext } from "./tools.js";
import { HttpBodyError, readJsonBody, sendJson, setCorsHeaders } from "../core/http.js";
import type { Logger } from "../logger.js";
import { PermissionManager } from "../security/permissionManager.js";
import { DISCOVERY_TOOL_NAMES } from "../security/toolPermissions.js";
import { detectProject } from "../execution/testRunner.js";
import {
  extractClientInfoName,
  getMcpClientDisplayLabel,
  getMcpClientInfoName,
} from "./clientInfo.js";
import { AuthenticationManager, extractAuthToken } from "../auth/authenticationManager.js";
import { clientKey, FailureRateLimiter } from "../auth/rateLimiter.js";
import { getRequestOrigin, McpOAuthHandler } from "../auth/oauthServer.js";

const AGENT_INSTRUCTIONS =
  "Token-efficient coding workflow: " +
  "1) Orient with list_dir / get_workspace_info instead of scanning the full repo. " +
  "2) Locate code with find_symbol (semantic name-path lookup), search_file (filesOnly: true first), or glob_files. " +
  "3) Inspect structure with file_outline, read_symbol, or find_symbol(include_body: true) before reading full files; use find_referencing_symbols to trace callers; use read_file offset/limit or read_files for batch slices; use read_image, read_audio, and read_video for multimodal media inspection. " +
  "4) Prefer replace_symbol_body, insert_after_symbol, insert_before_symbol, rename_symbol, or edit_file (atomic edits[] + expected_hash) over full write_file. " +
  "5) Verify changes with get_diagnostics and run_tests; monitor long commands with read_process_output cursors or wait_for_process. " +
  "6) Use load_skill -> get_skill when specialized domain workflows/skills apply; persist multi-step progress with manage_tasks and add_project_decision. " +
  "7) If tool_discovery tools are enabled, use discover_local_mcps -> list_local_mcp_tools (pass namesOnly: true for large servers) -> call_local_mcp_tool (for browser screenshots/resizes, keep Chrome unminimized and select_page with bringToFront: true).";

interface SessionEntry {
  server: McpServer;
  transport: StreamableHTTPServerTransport;
  clientName?: string;
  syncTools: (notify?: boolean) => void;
}

export interface McpHttpServerHandle {
  port: number;
  host: string;
  getSessionCount(): number;
  syncTools(): void;
  stop(): Promise<void>;
}

export interface McpStdioServerHandle {
  stop(): Promise<void>;
}

export interface McpServerOptions {
  services: AppServices;
  log: Logger;
  preferredPort: number;
  host?: string;
  auth: AuthenticationManager;
  requireAuth: boolean;
  /** Accept `?access_token=` style URLs (for clients that cannot send headers). Default true. */
  allowQueryToken?: boolean;
}

export function createBridgeMcpServer(
  services: AppServices,
  log: Logger,
  initialClientName?: string
): {
  server: McpServer;
  setClientName: (name: string | undefined) => void;
  syncTools: (notify?: boolean) => void;
  getEnabledToolCount: () => number;
} {
  const server = new McpServer(
    {
      name: "ai-mcp-bridge",
      version: "1.0.0",
    },
    {
      instructions: AGENT_INSTRUCTIONS,
    }
  );

  const registeredTools = new Map<string, RegisteredTool>();
  const origRegisterTool = server.registerTool.bind(server) as (
    name: string,
    config: unknown,
    cb: unknown
  ) => RegisteredTool;

  (server as unknown as { registerTool: (n: string, c: unknown, cb: unknown) => RegisteredTool }).registerTool = (
    name: string,
    config: unknown,
    cb: unknown
  ) => {
    const wrappedCb =
      typeof cb === "function"
        ? (args: unknown, extra: unknown) =>
            runWithToolArgs(args, () => (cb as (a: unknown, e: unknown) => unknown)(args, extra))
        : cb;
    const handle = origRegisterTool(name, config, wrappedCb);
    registeredTools.set(name, handle);
    return handle;
  };

  let sessionClientName = initialClientName;

  const permissions = new PermissionManager(
    log,
    () => getMcpClientDisplayLabel(server, sessionClientName ?? getMcpClientInfoName(server)),
    services.toolPermissions,
    () => services.permissionMode,
    () => services.approver
  );

  const ctx: ToolHandlersContext = {
    services,
    workspace: services.workspace,
    log,
    permissions,
    getClientLabel: () =>
      getMcpClientDisplayLabel(server, sessionClientName ?? getMcpClientInfoName(server)),
    onToolCall: (name) => log.info(`MCP tool invoked: ${name}`),
  };

  registerMcpTools(server, ctx);
  registerBridgeResources(server, services);

  const shouldToolBeEnabled = (toolName: string): boolean => {
    if (services.toolPermissions.isBlocked(toolName)) {
      return false;
    }
    if (DISCOVERY_TOOL_NAMES.has(toolName) && !services.hub.hasAnyConfiguredServer()) {
      return false;
    }
    return true;
  };

  const syncTools = (notify = false): void => {
    let changed = false;
    for (const [name, handle] of registeredTools.entries()) {
      const want = shouldToolBeEnabled(name);
      if (handle.enabled !== want) {
        if (want) {
          handle.enable();
        } else {
          handle.disable();
        }
        changed = true;
      }
    }
    if (notify && changed) {
      try {
        server.sendToolListChanged();
      } catch {
        // Ignore if transport is not yet initialized
      }
    }
  };

  syncTools(false);

  return {
    server,
    setClientName(name: string | undefined) {
      sessionClientName = name;
    },
    syncTools,
    getEnabledToolCount() {
      let count = 0;
      for (const h of registeredTools.values()) {
        if (h.enabled) count++;
      }
      return count;
    },
  };
}

function registerBridgeResources(server: McpServer, services: AppServices): void {
  server.registerResource(
    "workspace-overview",
    "bridge://workspace/overview",
    {
      title: "Workspace Overview",
      description: "Compact workspace roots, detected project stack, git branch, and active tasks.",
      mimeType: "application/json",
    },
    async (uri) => {
      const project = await detectProject(services.workspace.primary.root);
      const branch = await services.git.branch().catch(() => "");
      const context = await services.context.getContext();
      return {
        contents: [
          {
            uri: uri.href,
            mimeType: "application/json",
            text: JSON.stringify({
              roots: services.workspace.roots,
              projectKind: project.kind,
              packageManager: project.packageManager ?? null,
              gitBranch: branch.split("\n")[0] ?? "",
              tasks: context.tasks,
              currentObjective: context.currentObjective ?? null,
            }),
          },
        ],
      };
    }
  );

  server.registerResource(
    "workspace-context",
    "bridge://workspace/context",
    {
      title: "Shared Project Context",
      description: "Persistent project summary, decisions, tasks, known issues, and conventions.",
      mimeType: "application/json",
    },
    async (uri) => {
      const context = await services.context.getContext();
      return {
        contents: [
          {
            uri: uri.href,
            mimeType: "application/json",
            text: JSON.stringify(context),
          },
        ],
      };
    }
  );
}

export async function startMcpStdioServer(
  services: AppServices,
  log: Logger
): Promise<McpStdioServerHandle> {
  const { server, syncTools } = createBridgeMcpServer(services, log, "stdio-client");
  const onChange = () => syncTools(true);
  services.toolPermissions.on("change", onChange);
  services.hub.on("change", onChange);

  const transport = new StdioServerTransport();
  await server.connect(transport);
  log.info(
    `MCP stdio server started (workspaces: ${services.workspace.roots.map((r) => r.name).join(", ")}, mode: ${services.permissionMode})`
  );
  return {
    async stop() {
      services.toolPermissions.off("change", onChange);
      services.hub.off("change", onChange);
      await server.close();
      log.info("MCP stdio server stopped");
    },
  };
}

export async function startMcpHttpServer(options: McpServerOptions): Promise<McpHttpServerHandle> {
  const { services, log, preferredPort, auth, requireAuth } = options;
  const allowQueryToken = options.allowQueryToken ?? true;
  const authLimiter = new FailureRateLimiter(20, 10 * 60 * 1000, 15 * 60 * 1000);
  const host = options.host?.trim() || "127.0.0.1";

  if (!requireAuth) {
    log.info("MCP authentication is DISABLED.");
  }

  const sessions = new Map<string, SessionEntry>();
  const oauth = new McpOAuthHandler({ auth, requireAuth, log });

  const syncAllSessions = () => {
    for (const entry of sessions.values()) {
      entry.syncTools(true);
    }
  };
  services.toolPermissions.on("change", syncAllSessions);
  services.hub.on("change", syncAllSessions);

  const startSession = async (
    initializeBody?: unknown
  ): Promise<StreamableHTTPServerTransport> => {
    const clientFromInit = extractClientInfoName(initializeBody);
    const { server, setClientName, syncTools } = createBridgeMcpServer(
      services,
      log,
      clientFromInit
    );
    let transport!: StreamableHTTPServerTransport;

    transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
      onsessioninitialized: (sessionId) => {
        const sdkName = getMcpClientInfoName(server);
        const name = clientFromInit ?? sdkName;
        if (sdkName && !clientFromInit) {
          setClientName(sdkName);
        }
        sessions.set(sessionId, { server, transport, clientName: name, syncTools });
        if (name) {
          log.info(`MCP client connected: ${getMcpClientDisplayLabel(server, name)}`);
        }
      },
    });

    transport.onclose = () => {
      if (transport.sessionId) {
        sessions.delete(transport.sessionId);
      }
    };

    await server.connect(transport);
    return transport;
  };

  const server = http.createServer(async (req, res) => {
    setCorsHeaders(res);

    if (req.method === "OPTIONS") {
      res.writeHead(204);
      res.end();
      return;
    }

    const url = new URL(req.url ?? "/", `http://${host}`);
    try {
      if (url.pathname === "/health") {
        // Unauthenticated liveness probe: reveal nothing about the workspace.
        sendJson(res, 200, { status: "ok", name: "ai-mcp-bridge" });
        return;
      }

      if (await oauth.handleRequest(req, res, url)) {
        return;
      }

      if (url.pathname !== "/mcp") {
        res.writeHead(404, { "Content-Type": "text/plain" });
        res.end("Not Found");
        return;
      }

      if (requireAuth) {
        const key = clientKey(req);
        const token = extractAuthToken(
          req.headers as Record<string, string | string[] | undefined>,
          url,
          allowQueryToken
        );
        // Valid credentials always pass, so an attacker cannot lock the owner out (behind FRP
        // every caller may share one IP). Only invalid attempts are throttled.
        const principal = await auth.authenticate(token);
        const wait = principal ? 0 : authLimiter.retryAfterMs(key);
        if (wait > 0) {
          sendJson(
            res,
            429,
            { error: "RATE_LIMITED", message: "Too many failed authentication attempts." },
            { "Retry-After": String(Math.ceil(wait / 1000)) }
          );
          return;
        }
        if (!principal) {
          // A missing token is the normal first step of the OAuth handshake; only count wrong ones.
          if (token) {
            authLimiter.recordFailure(key);
            log.warn(`MCP authentication failed from ${key}`);
          }
          const origin = getRequestOrigin(req);
          sendJson(
            res,
            401,
            { error: "AUTHENTICATION_FAILED", message: "Authentication required." },
            { "WWW-Authenticate": `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource"` }
          );
          return;
        }
        authLimiter.recordSuccess(key);
      }

      let body: unknown;
      if (req.method === "POST") {
        body = await readJsonBody(req);
      }

      const sessionHeader = req.headers["mcp-session-id"];
      const sessionId = Array.isArray(sessionHeader) ? sessionHeader[0] : sessionHeader;
      const isInitialize =
        body &&
        typeof body === "object" &&
        (body as { method?: string }).method === "initialize";

      if (req.method === "POST") {
        if (isInitialize) {
          const transport = await startSession(body);
          await transport.handleRequest(req, res, body);
          return;
        }

        if (!sessionId || !sessions.has(sessionId)) {
          sendJsonRpcError(
            res,
            sessionId ? 404 : 400,
            sessionId ? -32004 : -32003,
            sessionId ? "Session not found" : "No session ID provided",
            body
          );
          return;
        }

        await sessions.get(sessionId)!.transport.handleRequest(req, res, body);
        return;
      }

      if (req.method === "GET" || req.method === "DELETE") {
        if (!sessionId || !sessions.has(sessionId)) {
          res.writeHead(sessionId ? 404 : 400, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              jsonrpc: "2.0",
              error: {
                code: sessionId ? -32004 : -32003,
                message: sessionId ? "Session not found" : "No session ID provided",
              },
              id: null,
            })
          );
          return;
        }

        await sessions.get(sessionId)!.transport.handleRequest(req, res);
        return;
      }

      res.writeHead(405, { "Content-Type": "text/plain" });
      res.end("Method Not Allowed");
    } catch (err: unknown) {
      if (err instanceof HttpBodyError) {
        if (!res.headersSent) {
          sendJson(res, err.status, { jsonrpc: "2.0", error: { code: -32700, message: err.message }, id: null });
        }
        return;
      }
      log.error(err instanceof Error ? err.message : "MCP request handling failed");
      if (!res.headersSent) {
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            error: { code: -32603, message: "Internal server error" },
            id: null,
          })
        );
      }
    }
  });

  const port = await listen(server, preferredPort, host);
  services.hub.setSelfPort(port);
  server.keepAliveTimeout = 65_000;
  server.headersTimeout = 66_000;
  server.on("connection", (socket) => {
    socket.setNoDelay(true);
  });

  log.info(`MCP HTTP server listening on http://${host}:${port}/mcp`);
  log.info(`Workspace roots: ${services.workspace.roots.map((r) => `${r.name} (${r.path})`).join(", ")}`);

  return {
    port,
    host,
    getSessionCount() {
      return sessions.size;
    },
    syncTools: syncAllSessions,
    async stop() {
      services.toolPermissions.off("change", syncAllSessions);
      services.hub.off("change", syncAllSessions);

      for (const entry of sessions.values()) {
        try {
          await entry.transport.close?.();
        } catch {
          // ignore
        }
        try {
          await entry.server.close();
        } catch {
          // ignore
        }
      }
      sessions.clear();

      await new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
      log.info("MCP HTTP server stopped");
    },
  };
}

function listen(server: http.Server, preferredPort: number, host: string): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(preferredPort, host, () => {
      server.removeListener("error", reject);
      const addr = server.address();
      if (!addr || typeof addr === "string") {
        reject(new Error("Failed to determine MCP server port"));
        return;
      }
      resolve(addr.port);
    });
  });
}

function sendJsonRpcError(
  res: http.ServerResponse,
  status: number,
  code: number,
  message: string,
  body: unknown
): void {
  const id =
    body && typeof body === "object" && "id" in body ? (body as { id: unknown }).id : null;
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ jsonrpc: "2.0", error: { code, message }, id }));
}
