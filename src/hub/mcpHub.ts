import { EventEmitter } from "node:events";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { SSEClientTransport } from "@modelcontextprotocol/sdk/client/sse.js";
import type { Logger } from "../logger.js";
import { ensureCdpTargetActive, inferLocalCdpEndpoint } from "./cdpPreflight.js";

export interface DownstreamServerConfig {
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
  url?: string;
  serverUrl?: string;
  headers?: Record<string, string>;
  disabled?: boolean;
  disabledTools?: string[];
  /** Seconds to wait for the server to start and list tools (default 30, max 600). */
  startupTimeoutSeconds?: number;
}

export interface McpHubConfigFile {
  mcpServers: Record<string, DownstreamServerConfig>;
}

export interface DiscoveredToolInfo {
  name: string;
  description: string;
  inputSchema?: Record<string, unknown>;
  enabled: boolean;
}

export type DownstreamStatus = "disabled" | "connecting" | "connected" | "error";

export interface DownstreamServerState {
  name: string;
  transport: "stdio" | "http";
  enabled: boolean;
  status: DownstreamStatus;
  error?: string;
  tools: DiscoveredToolInfo[];
  enabledToolCount: number;
  lastUpdated: string;
  recentLogs: string[];
}

export interface McpHubSnapshot {
  rawConfigJson: string;
  servers: DownstreamServerState[];
  totalEnabledServers: number;
  totalTools: number;
  totalEnabledTools: number;
}

interface LiveConnection {
  client: Client;
  transport: { close(): Promise<void> };
}

const MAX_STDERR_LINES = 60;
const CONNECT_TIMEOUT_MS = 30_000;

export class McpHubManager extends EventEmitter {
  private readonly configPath: string;
  private workspaceRoot?: string;
  private initialized = false;
  private config: McpHubConfigFile = { mcpServers: {} };
  private rawConfigText = JSON.stringify({ mcpServers: {} }, null, 2);
  private readonly states = new Map<string, DownstreamServerState>();
  private readonly connections = new Map<string, LiveConnection>();
  private selfPort?: number;

  constructor(
    dataDir: string,
    private readonly log: Logger
  ) {
    super();
    this.configPath = path.join(dataDir, "mcp-hub-config.json");
  }

  setSelfPort(port: number | undefined): void {
    this.selfPort = port;
  }

  async init(): Promise<void> {
    this.initialized = true;
    try {
      const raw = await fs.readFile(this.configPath, "utf8");
      this.parseAndApplyConfig(raw);
      await this.connectAllEnabled();
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
        this.log.warn(`Failed to load MCP Hub config: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  async dispose(): Promise<void> {
    await Promise.all([...this.connections.keys()].map((name) => this.disconnectServer(name)));
    this.connections.clear();
  }

  getRawConfigJson(): string {
    return this.rawConfigText;
  }

  getSnapshot(): McpHubSnapshot {
    const servers = [...this.states.values()].map((s) => ({
      ...s,
      tools: s.tools.map((t) => ({ ...t })),
      recentLogs: [...s.recentLogs],
    }));
    const totalEnabledServers = servers.filter((s) => s.enabled && s.status === "connected").length;
    const totalTools = servers.reduce((acc, s) => acc + s.tools.length, 0);
    const totalEnabledTools = servers.reduce((acc, s) => acc + s.enabledToolCount, 0);
    return {
      rawConfigJson: this.rawConfigText,
      servers,
      totalEnabledServers,
      totalTools,
      totalEnabledTools,
    };
  }

  hasAnyConfiguredServer(): boolean {
    return Object.keys(this.config.mcpServers).some((name) => {
      const cfg = this.config.mcpServers[name];
      return Boolean(cfg && !cfg.disabled && !this.isSelfReference(name, cfg));
    });
  }

  async saveConfigJson(rawJson: string): Promise<McpHubSnapshot> {
    const parsed = this.parseAndApplyConfig(rawJson);
    await fs.mkdir(path.dirname(this.configPath), { recursive: true });
    await fs.writeFile(this.configPath, this.rawConfigText, "utf8");

    // Disconnect servers removed or now disabled
    for (const activeName of [...this.connections.keys()]) {
      const nextCfg = parsed.mcpServers[activeName];
      if (!nextCfg || nextCfg.disabled || this.isSelfReference(activeName, nextCfg)) {
        await this.disconnectServer(activeName);
      }
    }

    await this.connectAllEnabled();
    this.emitChanged();
    return this.getSnapshot();
  }

  async refreshAll(): Promise<McpHubSnapshot> {
    await Promise.all(
      Object.keys(this.config.mcpServers).map((name) => this.connectServer(name))
    );
    return this.getSnapshot();
  }

  async refreshServer(name: string): Promise<McpHubSnapshot> {
    if (!this.config.mcpServers[name]) {
      throw new Error(`Unknown downstream MCP server: ${name}`);
    }
    await this.connectServer(name);
    return this.getSnapshot();
  }

  async setServerEnabled(name: string, enabled: boolean): Promise<McpHubSnapshot> {
    const cfg = this.config.mcpServers[name];
    if (!cfg) {
      throw new Error(`Unknown downstream MCP server: ${name}`);
    }
    cfg.disabled = !enabled;
    this.rawConfigText = JSON.stringify(this.config, null, 2);
    await fs.mkdir(path.dirname(this.configPath), { recursive: true });
    await fs.writeFile(this.configPath, this.rawConfigText, "utf8");

    if (enabled) {
      await this.connectServer(name);
    } else {
      await this.disconnectServer(name);
      const st = this.states.get(name);
      if (st) {
        st.enabled = false;
        st.status = "disabled";
        st.error = undefined;
        st.lastUpdated = new Date().toISOString();
      }
      this.emitChanged();
    }
    return this.getSnapshot();
  }

  async setToolEnabled(serverName: string, toolName: string, enabled: boolean): Promise<McpHubSnapshot> {
    const cfg = this.config.mcpServers[serverName];
    if (!cfg) {
      throw new Error(`Unknown downstream MCP server: ${serverName}`);
    }
    const disabledSet = new Set(cfg.disabledTools ?? []);
    if (enabled) {
      disabledSet.delete(toolName);
    } else {
      disabledSet.add(toolName);
    }
    cfg.disabledTools = [...disabledSet];
    this.rawConfigText = JSON.stringify(this.config, null, 2);
    await fs.mkdir(path.dirname(this.configPath), { recursive: true });
    await fs.writeFile(this.configPath, this.rawConfigText, "utf8");

    const state = this.states.get(serverName);
    if (state) {
      for (const tool of state.tools) {
        if (tool.name === toolName) {
          tool.enabled = enabled;
        }
      }
      state.enabledToolCount = state.tools.filter((t) => t.enabled).length;
      state.lastUpdated = new Date().toISOString();
    }
    this.emitChanged();
    return this.getSnapshot();
  }

  async setAllServerToolsEnabled(serverName: string, enabled: boolean): Promise<McpHubSnapshot> {
    const cfg = this.config.mcpServers[serverName];
    const state = this.states.get(serverName);
    if (!cfg || !state) {
      throw new Error(`Unknown downstream MCP server: ${serverName}`);
    }
    cfg.disabledTools = enabled ? [] : state.tools.map((t) => t.name);
    this.rawConfigText = JSON.stringify(this.config, null, 2);
    await fs.mkdir(path.dirname(this.configPath), { recursive: true });
    await fs.writeFile(this.configPath, this.rawConfigText, "utf8");

    for (const t of state.tools) {
      t.enabled = enabled;
    }
    state.enabledToolCount = enabled ? state.tools.length : 0;
    state.lastUpdated = new Date().toISOString();
    this.emitChanged();
    return this.getSnapshot();
  }

  listToolsForDiscovery(
    serverName: string,
    options?: { query?: string; toolName?: string; namesOnly?: boolean; offset?: number; limit?: number }
  ): {
    server: string;
    status: DownstreamStatus;
    totalTools: number;
    enabledTools: number;
    tools: Array<{ name: string; description?: string; inputSchema?: Record<string, unknown> }>;
    hasMore: boolean;
  } {
    const state = this.states.get(serverName);
    if (!state) {
      throw new Error(`Downstream MCP server '${serverName}' is not configured.`);
    }
    if (!state.enabled) {
      throw new Error(`Downstream MCP server '${serverName}' is disabled.`);
    }
    if (state.status !== "connected") {
      throw new Error(
        `Downstream MCP server '${serverName}' is ${state.status}${state.error ? `: ${state.error}` : ""}.`
      );
    }

    let pool = state.tools.filter((t) => t.enabled);

    if (options?.toolName?.trim()) {
      const exact = pool.find((t) => t.name === options.toolName!.trim());
      if (!exact) {
        throw new Error(`Tool '${options.toolName}' not found or disabled on server '${serverName}'.`);
      }
      return {
        server: serverName,
        status: state.status,
        totalTools: state.tools.length,
        enabledTools: pool.length,
        tools: [
          {
            name: exact.name,
            description: exact.description,
            inputSchema: exact.inputSchema,
          },
        ],
        hasMore: false,
      };
    }

    if (options?.query?.trim()) {
      const q = options.query.trim().toLowerCase();
      pool = pool.filter(
        (t) => t.name.toLowerCase().includes(q) || t.description.toLowerCase().includes(q)
      );
    }

    const offset = Math.max(0, options?.offset ?? 0);
    const maxAllowed = options?.namesOnly ? 500 : 100;
    const defaultLimit = options?.namesOnly ? 500 : 40;
    const limit = Math.min(Math.max(1, options?.limit ?? defaultLimit), maxAllowed);
    const slice = pool.slice(offset, offset + limit);

    return {
      server: serverName,
      status: state.status,
      totalTools: state.tools.length,
      enabledTools: pool.length,
      tools: slice.map((t) =>
        options?.namesOnly
          ? { name: t.name }
          : {
              name: t.name,
              description: t.description.length > 160 ? `${t.description.slice(0, 160)}…` : t.description,
            }
      ),
      hasMore: offset + slice.length < pool.length,
    };
  }

  async callDownstreamTool(
    serverName: string,
    toolName: string,
    args: Record<string, unknown> = {}
  ): Promise<{ content: Array<Record<string, unknown>>; isError?: boolean }> {
    const state = this.states.get(serverName);
    if (!state || !state.enabled) {
      throw new Error(`Downstream MCP server '${serverName}' is not enabled.`);
    }
    if (state.status !== "connected") {
      throw new Error(
        `Downstream MCP server '${serverName}' is ${state.status}${state.error ? `: ${state.error}` : ""}.`
      );
    }
    const toolMeta = state.tools.find((t) => t.name === toolName);
    if (!toolMeta || !toolMeta.enabled) {
      throw new Error(`Tool '${toolName}' is not enabled on server '${serverName}'.`);
    }
    const live = this.connections.get(serverName);
    if (!live) {
      throw new Error(`No active connection for downstream server '${serverName}'.`);
    }

    const isVisualCdpTool =
      toolName === "take_screenshot" ||
      toolName === "resize_page" ||
      toolName === "capture_web_screenshot";

    if (isVisualCdpTool) {
      if (typeof args.cdp_endpoint === "string") {
        await ensureCdpTargetActive(
          args.cdp_endpoint,
          typeof args.target_id === "string" ? args.target_id : undefined
        );
      } else {
        const cfg = this.config.mcpServers[serverName];
        const browserUrl = inferLocalCdpEndpoint(cfg?.args);
        if (browserUrl) {
          await ensureCdpTargetActive(browserUrl);
        }
        if (
          typeof args.pageId === "number" &&
          state.tools.some((t) => t.name === "select_page" && t.enabled)
        ) {
          await live.client
            .callTool({ name: "select_page", arguments: { pageId: args.pageId, bringToFront: true } })
            .catch(() => {});
        }
      }
    }

    let res;
    try {
      res = await live.client.callTool(
        {
          name: toolName,
          arguments: args,
        },
        undefined,
        isVisualCdpTool ? { timeout: 25_000 } : undefined
      );
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      if (isVisualCdpTool && /timed out/i.test(msg)) {
        throw new Error(
          `${msg}. Hint: Chrome did not return a compositor frame for screenshot/resize — ensure the Chrome window is visible (not minimized) and call select_page(pageId, bringToFront: true) first.`
        );
      }
      throw err;
    }
    return {
      content: Array.isArray(res.content)
        ? (res.content as Array<Record<string, unknown>>)
        : [{ type: "text", text: JSON.stringify(res) }],
      isError: Boolean(res.isError),
    };
  }

  private parseAndApplyConfig(rawJson: string): McpHubConfigFile {
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawJson);
    } catch (err: unknown) {
      throw new Error(`Invalid JSON: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("Config must be a JSON object.");
    }
    const serversRaw = collectServerEntries(parsed as Record<string, unknown>);
    if (!serversRaw) {
      throw new Error('Config must contain an "mcpServers" object, e.g. {"mcpServers": {"name": {"command": "npx", "args": [...]}}}.');
    }

    const normalized: McpHubConfigFile = { mcpServers: {} };
    const nextStates = new Map<string, DownstreamServerState>();

    for (const [name, cfg] of Object.entries(serversRaw)) {
      if (!cfg || typeof cfg !== "object") continue;
      if (this.isSelfReference(name, cfg)) {
        this.log.info(`Skipping self-referential MCP entry '${name}' in Hub config.`);
        continue;
      }
      const isHttp = Boolean(cfg.url || cfg.serverUrl);
      const isStdio = Boolean(cfg.command);
      if (!isHttp && !isStdio) {
        continue;
      }
      normalized.mcpServers[name] = { ...cfg };
      const prev = this.states.get(name);
      const enabled = !cfg.disabled;
      nextStates.set(name, {
        name,
        transport: isHttp ? "http" : "stdio",
        enabled,
        status: enabled ? prev?.status ?? "connecting" : "disabled",
        error: enabled ? prev?.error : undefined,
        tools: prev?.tools ?? [],
        enabledToolCount: prev?.enabledToolCount ?? 0,
        lastUpdated: new Date().toISOString(),
        recentLogs: prev?.recentLogs ?? [],
      });
    }

    this.config = normalized;
    this.rawConfigText = JSON.stringify(normalized, null, 2);
    this.states.clear();
    for (const [k, v] of nextStates.entries()) {
      this.states.set(k, v);
    }
    this.emitChanged();
    return normalized;
  }

  private isSelfReference(name: string, cfg: DownstreamServerConfig): boolean {
    if (name === "ai-mcp-bridge") {
      return true;
    }
    const rawUrl = (cfg.url ?? cfg.serverUrl ?? "").trim();
    if (!rawUrl || !this.selfPort) {
      return false;
    }
    try {
      const u = new URL(rawUrl);
      const port = u.port ? Number(u.port) : u.protocol === "https:" ? 443 : 80;
      return (u.hostname === "127.0.0.1" || u.hostname === "localhost") && port === this.selfPort;
    } catch {
      return false;
    }
  }

  private async connectAllEnabled(): Promise<void> {
    const names = Object.keys(this.config.mcpServers);
    await Promise.all(names.map((name) => this.connectServer(name)));
  }

  /**
   * Primary workspace root, substituted for ${workspaceFolder} in command/args/env/cwd/url so a
   * downstream server always works on the folder that is open in the IDE.
   */
  setWorkspaceRoot(root: string | undefined): void {
    if (this.workspaceRoot === root) return;
    this.workspaceRoot = root;
    if (!this.initialized) return;
    for (const [name, cfg] of Object.entries(this.config.mcpServers)) {
      if (JSON.stringify(cfg).includes("${workspaceFolder}")) void this.connectServer(name);
    }
  }

  private expand<T>(value: T): T {
    if (typeof value === "string") {
      return value.split("${workspaceFolder}").join(this.workspaceRoot ?? process.cwd()) as T;
    }
    if (Array.isArray(value)) return value.map((v) => this.expand(v)) as T;
    if (value && typeof value === "object") {
      return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, this.expand(v)])) as T;
    }
    return value;
  }

  private async connectServer(name: string): Promise<void> {
    const rawCfg = this.config.mcpServers[name];
    const cfg = rawCfg ? this.expand(rawCfg) : rawCfg;
    const connectTimeout = Math.min(600, Math.max(5, cfg?.startupTimeoutSeconds ?? CONNECT_TIMEOUT_MS / 1000)) * 1000;
    const state = this.states.get(name);
    if (!cfg || !state) return;

    await this.disconnectServer(name);

    if (cfg.disabled) {
      state.enabled = false;
      state.status = "disabled";
      state.error = undefined;
      state.lastUpdated = new Date().toISOString();
      this.emitChanged();
      return;
    }

    state.enabled = true;
    state.status = "connecting";
    state.error = undefined;
    state.lastUpdated = new Date().toISOString();
    this.emitChanged();

    const pushLog = (line: string) => {
      const cleaned = line.trimEnd();
      if (!cleaned) return;
      state.recentLogs.push(cleaned);
      if (state.recentLogs.length > MAX_STDERR_LINES) {
        state.recentLogs.shift();
      }
    };

    try {
      const client = new Client(
        { name: "ai-mcp-bridge-hub", version: "1.0.0" },
        { capabilities: {} }
      );

      let transport: { close(): Promise<void> };
      const targetUrl = (cfg.url ?? cfg.serverUrl)?.trim();

      if (targetUrl) {
        const parsedUrl = new URL(targetUrl);
        const reqInit: RequestInit | undefined = cfg.headers
          ? { headers: cfg.headers }
          : undefined;

        const streamTransport = new StreamableHTTPClientTransport(parsedUrl, {
          requestInit: reqInit,
        });
        try {
          await withTimeout(client.connect(streamTransport), connectTimeout, name);
          transport = streamTransport;
        } catch (httpErr) {
          await streamTransport.close().catch(() => undefined);
          // Fallback to legacy SSE transport if server doesn't speak Streamable HTTP
          const sseTransport = new SSEClientTransport(parsedUrl, {
            requestInit: reqInit,
          });
          try {
            await withTimeout(client.connect(sseTransport), connectTimeout, name);
            transport = sseTransport;
          } catch {
            await sseTransport.close().catch(() => undefined);
            throw httpErr;
          }
        }
      } else if (cfg.command) {
        const mergedEnv: Record<string, string> = {};
        for (const [k, v] of Object.entries(process.env)) {
          if (v !== undefined) mergedEnv[k] = v;
        }
        if (cfg.env) {
          Object.assign(mergedEnv, cfg.env);
        }
        const stdio = new StdioClientTransport({
          command: cfg.command,
          args: cfg.args ?? [],
          env: mergedEnv,
          cwd: cfg.cwd,
          stderr: "pipe",
        });
        stdio.stderr?.on("data", (chunk: Buffer) => {
          for (const line of chunk.toString("utf8").split(/\r?\n/)) {
            pushLog(line);
          }
        });
        await withTimeout(client.connect(stdio), connectTimeout, name);
        transport = stdio;
      } else {
        throw new Error("Server config missing 'command' or 'url'.");
      }

      const listed = await withTimeout(client.listTools(), connectTimeout, name);
      const disabledSet = new Set(cfg.disabledTools ?? []);
      const tools: DiscoveredToolInfo[] = (listed.tools ?? []).map((t) => ({
        name: t.name,
        description: t.description ?? "",
        inputSchema: t.inputSchema as Record<string, unknown> | undefined,
        enabled: !disabledSet.has(t.name),
      }));

      this.connections.set(name, { client, transport });
      state.status = "connected";
      state.error = undefined;
      state.tools = tools;
      state.enabledToolCount = tools.filter((t) => t.enabled).length;
      state.lastUpdated = new Date().toISOString();
      this.log.info(`MCP Hub connected '${name}' (${tools.length} tools)`);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      state.status = "error";
      state.error = msg;
      state.tools = [];
      state.enabledToolCount = 0;
      state.lastUpdated = new Date().toISOString();
      pushLog(`ERROR: ${msg}`);
      this.log.warn(`MCP Hub failed connecting '${name}': ${msg}`);
    }

    this.emitChanged();
  }

  private async disconnectServer(name: string): Promise<void> {
    const conn = this.connections.get(name);
    if (!conn) return;
    this.connections.delete(name);
    try {
      await conn.client.close();
    } catch {
      // ignore
    }
    try {
      await conn.transport.close();
    } catch {
      // ignore
    }
  }

  private emitChanged(): void {
    this.emit("change", this.getSnapshot());
  }
}

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`Timed out connecting to '${label}' after ${ms}ms`));
    }, ms);
    promise.then(
      (val) => {
        clearTimeout(timer);
        resolve(val);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      }
    );
  });
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return Boolean(v) && typeof v === "object" && !Array.isArray(v);
}

function looksLikeServer(v: unknown): v is DownstreamServerConfig {
  return isPlainObject(v) && (typeof v.command === "string" || typeof v.url === "string" || typeof v.serverUrl === "string");
}

/**
 * Accepts the shapes people actually paste: Claude Desktop / Cursor (`mcpServers`), VS Code
 * (`servers`), a server block that slipped outside `mcpServers`, or a bare `{name: {...}}` map.
 * Explicit `mcpServers` entries win on name clashes.
 */
export function collectServerEntries(obj: Record<string, unknown>): Record<string, DownstreamServerConfig> | undefined {
  const out: Record<string, DownstreamServerConfig> = {};
  let found = false;
  for (const [key, value] of Object.entries(obj)) {
    if ((key === "mcpServers" || key === "servers") && isPlainObject(value)) {
      found = true;
      continue;
    }
    if (looksLikeServer(value)) {
      out[key] = value;
      found = true;
    }
  }
  if (isPlainObject(obj.servers)) Object.assign(out, obj.servers);
  if (isPlainObject(obj.mcpServers)) Object.assign(out, obj.mcpServers);
  return found ? out : undefined;
}
