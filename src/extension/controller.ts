import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import * as vscode from "vscode";
import { AppServices, type IdeActiveEditorInfo, type IdeDiagnosticItem } from "../core/appServices.js";
import { Logger } from "../logger.js";
import { startMcpHttpServer, type McpHttpServerHandle } from "../mcp/server.js";
import {
  DISCOVERY_TOOL_NAMES,
  MCP_TOOL_DEFINITIONS,
  type ToolPermissionLevel,
} from "../security/toolPermissions.js";
import type { PermissionMode } from "../security/permissionManager.js";
import type { ExtensionUiState } from "./webviewHtml.js";

export class BridgeExtensionController {
  readonly services: AppServices;
  readonly log: Logger;
  private serverHandle?: McpHttpServerHandle;
  private statusBar: vscode.StatusBarItem;
  private listeners = new Set<(state: ExtensionUiState) => void>();
  private lastError?: string;
  private auditEmitTimer?: NodeJS.Timeout;

  constructor(private readonly context: vscode.ExtensionContext) {
    const channel = vscode.window.createOutputChannel("AI MCP Bridge");
    context.subscriptions.push(channel);

    this.log = {
      info: (msg: string) => channel.appendLine(`[INFO] ${msg}`),
      warn: (msg: string) => channel.appendLine(`[WARN] ${msg}`),
      error: (msg: string) => channel.appendLine(`[ERROR] ${msg}`),
      show: (preserveFocus = true) => channel.show(preserveFocus),
      dispose: () => channel.dispose(),
    } as unknown as Logger;

    const cfg = vscode.workspace.getConfiguration("aiMcpBridge");
    this.services = AppServices.create({
      dataDir: context.globalStorageUri.fsPath,
      permissionMode: cfg.get<PermissionMode>("permissionMode", "turbo"),
      log: this.log,
      ideHooks: {
        getActiveEditor: () => this.readActiveEditor(),
        getExtraDiagnostics: (fileFilter) => this.readIdeDiagnostics(fileFilter),
      },
    });

    this.statusBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
    this.statusBar.command = "aiMcpBridge.open";
    context.subscriptions.push(this.statusBar);

    this.services.hub.on("change", () => void this.emitState());
    this.services.skills.on("change", () => void this.emitState());
    this.services.toolPermissions.on("change", () => void this.emitState());
    this.services.audit.on("record", () => this.scheduleAuditEmit());
  }

  async init(): Promise<void> {
    await this.bindCurrentWorkspaces();
    await this.services.hub.init();
    await this.services.skills.init();

    const cfg = vscode.workspace.getConfiguration("aiMcpBridge");
    if (cfg.get<boolean>("autoStart", true) && this.services.workspace) {
      await this.startServer();
    } else {
      this.updateStatusBar();
    }
  }

  onStateChange(cb: (state: ExtensionUiState) => void): vscode.Disposable {
    this.listeners.add(cb);
    return new vscode.Disposable(() => this.listeners.delete(cb));
  }

  async bindCurrentWorkspaces(): Promise<void> {
    const ideFolders = vscode.workspace.workspaceFolders?.map((f) => ({
      name: f.name,
      path: f.uri.fsPath,
    }));
    const targets = ideFolders?.length ? ideFolders : [os.homedir()];
    await this.services.bindWorkspace(targets);
  }

  async startServer(): Promise<void> {
    if (this.serverHandle) return;
    if (!this.services.workspace) {
      await this.bindCurrentWorkspaces();
    }
    const cfg = vscode.workspace.getConfiguration("aiMcpBridge");
    const port = cfg.get<number>("port", 37190);
    const requireAuth = cfg.get<boolean>("requireAuth", true);

    try {
      this.lastError = undefined;
      if (requireAuth) {
        await this.services.auth.ensureToken();
      }
      this.serverHandle = await startMcpHttpServer({
        services: this.services,
        log: this.log,
        preferredPort: port,
        host: "127.0.0.1",
        auth: this.services.auth,
        requireAuth,
      });
    } catch (err: unknown) {
      this.lastError = err instanceof Error ? err.message : String(err);
      this.log.error(`Failed to start server: ${this.lastError}`);
    }
    this.updateStatusBar();
    await this.emitState();
  }

  async stopServer(): Promise<void> {
    if (!this.serverHandle) return;
    try {
      await this.serverHandle.stop();
    } finally {
      this.serverHandle = undefined;
    }
    this.updateStatusBar();
    await this.emitState();
  }

  async restartServer(): Promise<void> {
    await this.stopServer();
    await this.startServer();
  }

  async getState(): Promise<ExtensionUiState> {
    const cfg = vscode.workspace.getConfiguration("aiMcpBridge");
    const token = (await this.services.auth.getToken()) ?? "";
    const perms = this.services.toolPermissions.snapshot();
    const hub = this.services.hub.getSnapshot();
    const skills = this.services.skills.getSnapshot();
    const hasHub = this.services.hub.hasAnyConfiguredServer();
    const exposedToolCount = MCP_TOOL_DEFINITIONS.filter((t) => {
      if (perms[t.name] === "blocked") return false;
      if (DISCOVERY_TOOL_NAMES.has(t.name) && !hasHub) return false;
      return true;
    }).length;

    return {
      running: Boolean(this.serverHandle),
      port: this.serverHandle?.port ?? cfg.get<number>("port", 37190),
      host: this.serverHandle?.host ?? "127.0.0.1",
      requireAuth: cfg.get<boolean>("requireAuth", true),
      permissionMode: this.services.permissionMode,
      publicBaseUrl: cfg.get<string>("publicBaseUrl", ""),
      token,
      sessionsCount: this.serverHandle?.getSessionCount() ?? 0,
      workspaces: this.services.workspace?.roots ?? [],
      toolDefinitions: MCP_TOOL_DEFINITIONS,
      toolPermissions: perms,
      exposedToolCount,
      hub,
      skills,
      audit: await this.services.audit.readRecent(60),
      debugLogPath: this.services.audit.getDebugLogPath(),
      lastError: this.lastError,
    };
  }

  async handleMessage(msg: Record<string, unknown>): Promise<void> {
    try {
      switch (msg.type) {
        case "ready":
          await this.emitState();
          break;
        case "start":
          await this.startServer();
          break;
        case "stop":
          await this.stopServer();
          break;
        case "restart":
          await this.restartServer();
          break;
        case "openInTab":
          await vscode.commands.executeCommand("aiMcpBridge.openInTab");
          break;
        case "copy":
          if (typeof msg.text === "string") {
            await vscode.env.clipboard.writeText(msg.text);
            void vscode.window.setStatusBarMessage("Copied to clipboard", 2000);
          }
          break;
        case "setPublicBaseUrl": {
          const val = typeof msg.value === "string" ? msg.value.trim() : "";
          await vscode.workspace
            .getConfiguration("aiMcpBridge")
            .update("publicBaseUrl", val, vscode.ConfigurationTarget.Global);
          await this.emitState();
          break;
        }
        case "setPort": {
          const port = Number(msg.value);
          if (Number.isInteger(port) && port >= 1 && port <= 65535) {
            await vscode.workspace
              .getConfiguration("aiMcpBridge")
              .update("port", port, vscode.ConfigurationTarget.Global);
            await this.restartServer();
          }
          break;
        }
        case "setRequireAuth": {
          await vscode.workspace
            .getConfiguration("aiMcpBridge")
            .update("requireAuth", Boolean(msg.value), vscode.ConfigurationTarget.Global);
          await this.restartServer();
          break;
        }
        case "setPermissionMode": {
          const mode = msg.value as PermissionMode;
          if (mode === "turbo" || mode === "read-only" || mode === "strict") {
            this.services.setPermissionMode(mode);
            await vscode.workspace
              .getConfiguration("aiMcpBridge")
              .update("permissionMode", mode, vscode.ConfigurationTarget.Global);
            await this.emitState();
          }
          break;
        }
        case "rotateToken":
          await this.services.auth.rotateToken();
          await this.emitState();
          break;
        case "setToolEnabled":
          if (typeof msg.toolName === "string") {
            this.services.toolPermissions.setLevel(
              msg.toolName,
              msg.enabled ? "always_allow" : "blocked"
            );
          }
          break;
        case "setToolsBulk":
          if (msg.updates && typeof msg.updates === "object") {
            this.services.toolPermissions.setMany(
              msg.updates as Record<string, ToolPermissionLevel>
            );
          }
          break;
        case "saveHubConfig":
          if (typeof msg.rawJson === "string") {
            this.lastError = undefined;
            await this.services.hub.saveConfigJson(msg.rawJson);
          }
          break;
        case "refreshHub":
          await this.services.hub.refreshAll();
          break;
        case "refreshHubServer":
          if (typeof msg.serverName === "string") {
            await this.services.hub.refreshServer(msg.serverName);
          }
          break;
        case "setHubServerEnabled":
          if (typeof msg.serverName === "string") {
            await this.services.hub.setServerEnabled(msg.serverName, Boolean(msg.enabled));
          }
          break;
        case "setHubToolEnabled":
          if (typeof msg.serverName === "string" && typeof msg.toolName === "string") {
            await this.services.hub.setToolEnabled(
              msg.serverName,
              msg.toolName,
              Boolean(msg.enabled)
            );
          }
          break;
        case "setAllHubToolsEnabled":
          if (typeof msg.serverName === "string") {
            await this.services.hub.setAllServerToolsEnabled(msg.serverName, Boolean(msg.enabled));
          }
          break;
        case "importGeminiConfig": {
          const geminiPath = path.join(os.homedir(), ".gemini", "config", "mcp_config.json");
          const raw = await fs.readFile(geminiPath, "utf8");
          await this.services.hub.saveConfigJson(raw);
          break;
        }
        case "addSkillRoot":
          if (typeof msg.path === "string" && msg.path.trim()) {
            this.lastError = undefined;
            await this.services.skills.addRoot(msg.path);
          }
          break;
        case "removeSkillRoot":
          if (typeof msg.path === "string") {
            await this.services.skills.removeRoot(msg.path);
          }
          break;
        case "reloadSkills":
          this.lastError = undefined;
          await this.services.skills.reload();
          break;
        case "setSkillEnabled":
          if (typeof msg.name === "string") {
            await this.services.skills.setSkillEnabled(msg.name, Boolean(msg.enabled));
          }
          break;
        case "openDebugLog": {
          const logFile = this.services.audit.getDebugLogPath();
          await fs.mkdir(path.dirname(logFile), { recursive: true });
          await fs.appendFile(logFile, "", "utf8");
          const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(logFile));
          await vscode.window.showTextDocument(doc);
          break;
        }
        case "clearAudit":
          await this.services.audit.clear();
          await this.emitState();
          break;
      }
    } catch (err: unknown) {
      this.lastError = err instanceof Error ? err.message : String(err);
      await this.emitState();
    }
  }

  async dispose(): Promise<void> {
    if (this.auditEmitTimer) {
      clearTimeout(this.auditEmitTimer);
    }
    await this.stopServer();
    await this.services.disposeExecution();
  }

  private scheduleAuditEmit(): void {
    if (this.auditEmitTimer) return;
    this.auditEmitTimer = setTimeout(() => {
      this.auditEmitTimer = undefined;
      void this.emitState();
    }, 250);
  }

  private async emitState(): Promise<void> {
    const state = await this.getState();
    for (const cb of this.listeners) {
      cb(state);
    }
  }

  private updateStatusBar(): void {
    if (this.serverHandle) {
      this.statusBar.text = `$(plug) AI MCP :${this.serverHandle.port}`;
      this.statusBar.tooltip = `AI MCP Bridge running on http://127.0.0.1:${this.serverHandle.port}/mcp`;
    } else {
      this.statusBar.text = `$(debug-disconnect) AI MCP Off`;
      this.statusBar.tooltip = "AI MCP Bridge is stopped. Click to open Control Center.";
    }
    this.statusBar.show();
  }

  private readActiveEditor(): IdeActiveEditorInfo {
    const editor = vscode.window.activeTextEditor;
    if (!editor) {
      return { active: false };
    }
    const doc = editor.document;
    const roots = this.services.workspace?.roots ?? [];
    const rel = toRelative(doc.uri.fsPath, roots.map((r) => r.path));
    if (!rel) {
      return { active: false };
    }
    const sel = editor.selection;
    return {
      active: true,
      file: rel,
      language: doc.languageId,
      cursor: { line: sel.active.line + 1, column: sel.active.character + 1 },
      selection: sel.isEmpty
        ? null
        : {
            start: { line: sel.start.line + 1, column: sel.start.character + 1 },
            end: { line: sel.end.line + 1, column: sel.end.character + 1 },
          },
    };
  }

  private readIdeDiagnostics(fileFilter?: string): IdeDiagnosticItem[] {
    const roots = (this.services.workspace?.roots ?? []).map((r) => r.path);
    const out: IdeDiagnosticItem[] = [];
    for (const [uri, diags] of vscode.languages.getDiagnostics()) {
      if (uri.scheme !== "file") continue;
      if (/\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/i.test(uri.fsPath)) continue;
      const rel = toRelative(uri.fsPath, roots);
      if (!rel) continue;
      if (fileFilter && rel !== fileFilter.replace(/\\/g, "/")) continue;
      for (const d of diags) {
        out.push({
          file: rel,
          line: d.range.start.line + 1,
          column: d.range.start.character + 1,
          severity:
            d.severity === vscode.DiagnosticSeverity.Error
              ? "error"
              : d.severity === vscode.DiagnosticSeverity.Warning
                ? "warning"
                : "info",
          message: d.message,
          source: d.source ?? "ide",
          code: typeof d.code === "object" ? String(d.code.value) : d.code ?? "",
        });
      }
    }
    return out;
  }
}

function toRelative(fsPath: string, roots: string[]): string | undefined {
  const norm = path.resolve(fsPath);
  for (const r of roots) {
    const rel = path.relative(path.resolve(r), norm);
    if (!rel.startsWith("..") && !path.isAbsolute(rel)) {
      return rel.replace(/\\/g, "/");
    }
  }
  return undefined;
}
