#!/usr/bin/env node
import * as path from "node:path";
import { AppServices } from "./core/appServices.js";
import { Logger } from "./logger.js";
import { startMcpHttpServer, startMcpStdioServer } from "./mcp/server.js";
import { isPermissionMode, type PermissionMode } from "./security/permissionManager.js";
import { normalizeAllowedDrives } from "./security/externalAccess.js";

interface CliOptions {
  transport: "http" | "stdio";
  port: number;
  host: string;
  workspaces: string[];
  dataDir?: string;
  permissionMode: PermissionMode;
  requireAuth: boolean;
  token?: string;
  allowExternalRead: boolean;
  allowExternalWrite: boolean;
  allowedDrives: string[];
  help: boolean;
}

function parseArgs(argv: string[]): CliOptions {
  const opts: CliOptions = {
    transport: process.env.AI_MCP_BRIDGE_TRANSPORT === "stdio" ? "stdio" : "http",
    port: Number.parseInt(process.env.AI_MCP_BRIDGE_PORT ?? "3917", 10) || 3917,
    host: process.env.AI_MCP_BRIDGE_HOST ?? "127.0.0.1",
    workspaces: [],
    dataDir: process.env.AI_MCP_BRIDGE_DATA_DIR || undefined,
    permissionMode: parsePermissionMode(process.env.AI_MCP_BRIDGE_MODE),
    requireAuth: process.env.AI_MCP_BRIDGE_NO_AUTH !== "1",
    token: process.env.AI_MCP_BRIDGE_TOKEN || undefined,
    allowExternalRead: process.env.AI_MCP_BRIDGE_EXTERNAL_READ === "1",
    allowExternalWrite: process.env.AI_MCP_BRIDGE_EXTERNAL_WRITE === "1",
    allowedDrives: process.env.AI_MCP_BRIDGE_ALLOWED_DRIVES
      ? normalizeAllowedDrives(process.env.AI_MCP_BRIDGE_ALLOWED_DRIVES.split(","))
      : ["*"],
    help: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    switch (arg) {
      case "--help":
      case "-h":
        opts.help = true;
        break;
      case "--stdio":
        opts.transport = "stdio";
        break;
      case "--http":
        opts.transport = "http";
        break;
      case "--port":
      case "-p": {
        const val = argv[++i];
        const parsed = val ? Number.parseInt(val, 10) : Number.NaN;
        if (!Number.isFinite(parsed) || parsed < 0 || parsed > 65535) {
          throw new Error(`Invalid --port value: ${val ?? ""}`);
        }
        opts.port = parsed;
        break;
      }
      case "--host":
        opts.host = argv[++i] ?? opts.host;
        break;
      case "--workspace":
      case "-w": {
        const val = argv[++i];
        if (!val) throw new Error("--workspace requires a directory path");
        opts.workspaces.push(path.resolve(val));
        break;
      }
      case "--data-dir":
        opts.dataDir = argv[++i];
        break;
      case "--mode":
      case "--permission-mode":
        opts.permissionMode = parsePermissionMode(argv[++i]);
        break;
      case "--no-auth":
        opts.requireAuth = false;
        break;
      case "--token":
        opts.token = argv[++i];
        break;
      case "--external-read":
        opts.allowExternalRead = true;
        break;
      case "--external-write":
        opts.allowExternalWrite = true;
        break;
      case "--allowed-drives": {
        const val = argv[++i];
        if (!val) throw new Error("--allowed-drives requires a comma-separated drive list (e.g. D or D,F)");
        opts.allowedDrives = normalizeAllowedDrives(val.split(","));
        break;
      }
      default:
        throw new Error(`Unknown argument: ${arg}`);
    }
  }

  if (opts.workspaces.length === 0) {
    const envRoots = process.env.AI_MCP_BRIDGE_WORKSPACES;
    if (envRoots?.trim()) {
      opts.workspaces = envRoots
        .split(path.delimiter)
        .map((s) => s.trim())
        .filter(Boolean)
        .map((s) => path.resolve(s));
    } else {
      opts.workspaces = [process.cwd()];
    }
  }

  return opts;
}

function parsePermissionMode(raw: string | undefined): PermissionMode {
  if (raw === undefined || raw === "") return "turbo";
  if (isPermissionMode(raw)) return raw;
  throw new Error(`Invalid permission mode: ${raw} (expected turbo | ask | strict | read-only)`);
}

function printHelp(): void {
  process.stderr.write(`ai-mcp-bridge — Standalone MCP Tool Server

Usage:
  ai-mcp-bridge [options]

Options:
  --http                 Run Streamable HTTP MCP server (default)
  --stdio                Run Stdio MCP server (for local CLI/IDE clients)
  --port, -p <port>      HTTP port (default: 3917, or 0 for ephemeral)
  --host <host>          HTTP bind host (default: 127.0.0.1)
  --workspace, -w <dir>  Workspace root path (repeatable; defaults to CWD)
  --data-dir <dir>       Storage dir for token, audit logs, and context
  --mode <mode>          Permission mode: turbo | ask | strict | read-only (default: turbo;
                         'ask' needs an IDE to answer prompts, so headless it denies risky ops)
  --token <token>        Explicit Bearer auth token for HTTP mode
  --no-auth              Disable auth in HTTP mode (trusted localhost only)
  --external-read        Allow read tools on paths outside open workspace(s)
  --external-write       Allow edit/write/exec tools outside open workspace(s)
  --allowed-drives <D,F> Restrict external paths to comma-separated drive letters
  --help, -h             Show this help message
`);
}

async function main(): Promise<void> {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    printHelp();
    return;
  }

  const log = new Logger("ai-mcp-bridge", true);
  const services = AppServices.create({
    dataDir: opts.dataDir,
    permissionMode: opts.permissionMode,
    authToken: opts.token,
    externalAccess: {
      allowExternalRead: opts.allowExternalRead,
      allowExternalWrite: opts.allowExternalWrite,
      allowedDrives: opts.allowedDrives,
    },
    log,
  });
  await services.bindWorkspace(opts.workspaces);
  await services.hub.init();
  await services.skills.init();

  let stopFn: () => Promise<void>;

  if (opts.transport === "stdio") {
    const handle = await startMcpStdioServer(services, log);
    stopFn = () => handle.stop();
  } else {
    if (opts.requireAuth) {
      const token = await services.auth.ensureToken();
      // Never print the full secret: logs end up in terminals, CI output and screenshots.
      log.info(`Bearer token ready (${token.slice(0, 10)}…, full value in ${services.dataDir}/auth-token)`);
    }
    const handle = await startMcpHttpServer({
      services,
      log,
      preferredPort: opts.port,
      host: opts.host,
      auth: services.auth,
      requireAuth: opts.requireAuth,
    });
    stopFn = () => handle.stop();
  }

  const shutdown = async (signal: string) => {
    log.info(`Received ${signal}, shutting down...`);
    try {
      await stopFn();
    } finally {
      await services.disposeExecution();
      process.exit(0);
    }
  };

  process.once("SIGINT", () => void shutdown("SIGINT"));
  process.once("SIGTERM", () => void shutdown("SIGTERM"));
}

main().catch((err: unknown) => {
  const msg = err instanceof Error ? err.stack ?? err.message : String(err);
  process.stderr.write(`Fatal error: ${msg}\n`);
  process.exit(1);
});
