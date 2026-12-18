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
import {
  isPermissionMode,
  type ApprovalAnswer,
  type ApprovalRequest,
  type PermissionMode,
} from "../security/permissionManager.js";
import {
  detectAvailableDrives,
  normalizeAllowedDrives,
  toDisplayAbsolutePath,
  type DetectedDrive,
} from "../security/externalAccess.js";
import type { ExtensionUiState } from "./webviewHtml.js";

const APPROVAL_TIMEOUT_MS = 120_000;
const DEFAULT_MODE: PermissionMode = "ask";

export class BridgeExtensionController {
  readonly services: AppServices;
  readonly log: Logger;
  private serverHandle?: McpHttpServerHandle;
  private statusBar: vscode.StatusBarItem;
  private listeners = new Set<(state: ExtensionUiState) => void>();
  private lastError?: string;
  private auditEmitTimer?: NodeJS.Timeout;
  private approvalQueue: Promise<unknown> = Promise.resolve();
  private availableDrives: DetectedDrive[] = [];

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
    const allowExternalRead = cfg.get<boolean>("allowExternalRead", false);
    const allowExternalWrite = cfg.get<boolean>("allowExternalWrite", false);
    const allowedDrives = normalizeAllowedDrives(cfg.get<string[]>("allowedExternalDrives", ["*"]));
    this.services = AppServices.create({
      dataDir: context.globalStorageUri.fsPath,
      permissionMode: readMode(cfg.get<string>("permissionMode", DEFAULT_MODE)),
      externalAccess: {
        allowExternalRead,
        allowExternalWrite,
        allowedDrives,
      },
      log: this.log,
      ideHooks: {
        getActiveEditor: () => this.readActiveEditor(),
        getExtraDiagnostics: (fileFilter) => this.readIdeDiagnostics(fileFilter),
      },
    });

    this.services.approver = (req) => this.askUser(req);

    this.statusBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
    this.statusBar.command = "aiMcpBridge.open";
    context.subscriptions.push(this.statusBar);

    this.services.hub.on("change", () => void this.emitState());
    this.services.skills.on("change", () => void this.emitState());
    this.services.toolPermissions.on("change", () => void this.emitState());
    this.services.audit.on("record", () => this.scheduleAuditEmit());

    context.subscriptions.push(
      vscode.workspace.onDidChangeConfiguration((ev) => {
        if (
          ev.affectsConfiguration("aiMcpBridge.allowExternalRead") ||
          ev.affectsConfiguration("aiMcpBridge.allowExternalWrite") ||
          ev.affectsConfiguration("aiMcpBridge.allowedExternalDrives")
        ) {
          this.syncExternalAccessFromConfig();
          void this.emitState();
        }
      })
    );
  }

  private syncExternalAccessFromConfig(): void {
    const cfg = vscode.workspace.getConfiguration("aiMcpBridge");
    this.services.setExternalAccess({
      allowExternalRead: cfg.get<boolean>("allowExternalRead", false),
      allowExternalWrite: cfg.get<boolean>("allowExternalWrite", false),
      allowedDrives: normalizeAllowedDrives(cfg.get<string[]>("allowedExternalDrives", ["*"])),
    });
  }

  async init(): Promise<void> {
    this.syncExternalAccessFromConfig();
    await this.bindCurrentWorkspaces();
    await this.services.hub.init();
    await this.services.skills.init();
    this.availableDrives = await detectAvailableDrives().catch(() => []);

    const cfg = vscode.workspace.getConfiguration("aiMcpBridge");
    if (cfg.get<boolean>("autoStart", true) && this.hasWorkspaceFolder()) {
      await this.startServer();
    } else {
      this.updateStatusBar();
    }
  }

  onStateChange(cb: (state: ExtensionUiState) => void): vscode.Disposable {
    this.listeners.add(cb);
    return new vscode.Disposable(() => this.listeners.delete(cb));
  }

  private hasWorkspaceFolder(): boolean {
    return Boolean(vscode.workspace.workspaceFolders?.length);
  }

  /**
   * Binds the open IDE folders. With no folder open nothing is bound: exposing the whole
   * home directory (SSH keys, browser profiles, ...) to a remote AI is never a safe default.
   */
  async bindCurrentWorkspaces(): Promise<boolean> {
    const ideFolders = (vscode.workspace.workspaceFolders ?? [])
      .filter((f) => f.uri.scheme === "file")
      .map((f) => ({ name: f.name, path: f.uri.fsPath }));
    if (ideFolders.length === 0) {
      return false;
    }
    await this.services.bindWorkspace(ideFolders);
    return true;
  }

  async startServer(): Promise<void> {
    if (this.serverHandle) return;
    if (!this.services.workspace && !(await this.bindCurrentWorkspaces())) {
      this.lastError = "Open a folder first: the bridge only exposes the folders open in this window.";
      this.updateStatusBar();
      await this.emitState();
      return;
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
        allowQueryToken: cfg.get<boolean>("allowQueryToken", true),
        trustedHosts: () => {
          const raw = vscode.workspace.getConfiguration("aiMcpBridge").get<string>("publicBaseUrl", "");
          try {
            return raw ? [new URL(raw).hostname] : [];
          } catch {
            return [];
          }
        },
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

    if (this.availableDrives.length === 0) {
      this.availableDrives = await detectAvailableDrives().catch(() => []);
    }
    const ext = this.services.externalAccess;

    return {
      running: Boolean(this.serverHandle),
      port: this.serverHandle?.port ?? cfg.get<number>("port", 37190),
      host: this.serverHandle?.host ?? "127.0.0.1",
      requireAuth: cfg.get<boolean>("requireAuth", true),
      allowQueryToken: cfg.get<boolean>("allowQueryToken", true),
      allowExternalRead: ext.allowExternalRead,
      allowExternalWrite: ext.allowExternalWrite,
      allowedDrives: ext.allowedDrives,
      availableDrives: this.availableDrives,
      oauthClients: this.services.auth.oauth.listClients(),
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
          this.availableDrives = await detectAvailableDrives().catch(() => this.availableDrives);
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
          const mode = msg.value;
          if (isPermissionMode(mode)) {
            this.services.setPermissionMode(mode);
            await vscode.workspace
              .getConfiguration("aiMcpBridge")
              .update("permissionMode", mode, vscode.ConfigurationTarget.Global);
            await this.emitState();
          }
          break;
        }
        case "rotateToken": {
          const pick = await vscode.window.showWarningMessage(
            "Rotate the bridge token?",
            {
              modal: true,
              detail: "Every connected AI client (token links and OAuth connectors) is disconnected and must reconnect.",
            },
            "Rotate"
          );
          if (pick === "Rotate") {
            await this.services.auth.rotateToken();
            void vscode.window.showInformationMessage("AI MCP Bridge token rotated. Reconnect your AI clients.");
          }
          await this.emitState();
          break;
        }
        case "revokeOAuthClient":
          if (typeof msg.clientId === "string") {
            this.services.auth.oauth.revokeClient(msg.clientId);
            await this.emitState();
          }
          break;
        case "setAllowQueryToken":
          await vscode.workspace
            .getConfiguration("aiMcpBridge")
            .update("allowQueryToken", Boolean(msg.value), vscode.ConfigurationTarget.Global);
          await this.restartServer();
          break;
        case "setAllowExternalRead": {
          const val = Boolean(msg.value);
          this.services.setExternalAccess({ allowExternalRead: val });
          await vscode.workspace
            .getConfiguration("aiMcpBridge")
            .update("allowExternalRead", val, vscode.ConfigurationTarget.Global);
          await this.emitState();
          break;
        }
        case "setAllowExternalWrite": {
          const val = Boolean(msg.value);
          this.services.setExternalAccess({ allowExternalWrite: val });
          await vscode.workspace
            .getConfiguration("aiMcpBridge")
            .update("allowExternalWrite", val, vscode.ConfigurationTarget.Global);
          await this.emitState();
          break;
        }
        case "setAllowedDrives": {
          const next = Array.isArray(msg.value)
            ? normalizeAllowedDrives(msg.value.map(String))
            : ["*"];
          this.services.setExternalAccess({ allowedDrives: next });
          await vscode.workspace
            .getConfiguration("aiMcpBridge")
            .update("allowedExternalDrives", next, vscode.ConfigurationTarget.Global);
          await this.emitState();
          break;
        }
        case "refreshDrives":
          this.availableDrives = await detectAvailableDrives().catch(() => this.availableDrives);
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

  /** Human-in-the-loop prompt for "ask" mode. Prompts are serialized; no answer in time = deny. */
  private askUser(req: ApprovalRequest): Promise<ApprovalAnswer> {
    const run = async (): Promise<ApprovalAnswer> => {
      const ALLOW = "Allow";
      const SESSION = "Allow for session";
      const DENY = "Deny";
      let timer: NodeJS.Timeout | undefined;
      const timeout = new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), APPROVAL_TIMEOUT_MS);
      });
      const target = req.target.length > 400 ? `${req.target.slice(0, 400)}…` : req.target;
      const pick = await Promise.race([
        vscode.window.showWarningMessage(
          `${req.client} wants to run ${req.toolName}`,
          { modal: true, detail: `${req.reason}.\n\n${target}\n\nNo answer within 2 minutes = Deny.` },
          ALLOW,
          SESSION,
          DENY
        ),
        timeout,
      ]);
      if (timer) clearTimeout(timer);
      if (pick === ALLOW) return "allow";
      if (pick === SESSION) return "allow-session";
      return "deny";
    };
    const next = this.approvalQueue.then(run, run);
    this.approvalQueue = next.catch(() => undefined);
    return next;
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
    const rel =
      this.services.workspace?.toDisplayPath(doc.uri.fsPath, "read") ??
      toRelative(
        doc.uri.fsPath,
        (this.services.workspace?.roots ?? []).map((r) => r.path)
      );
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
    const normalizedFilter = fileFilter ? toDisplayAbsolutePath(fileFilter) : undefined;
    for (const [uri, diags] of vscode.languages.getDiagnostics()) {
      if (uri.scheme !== "file") continue;
      if (/\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/i.test(uri.fsPath)) continue;
      const rel = this.services.workspace?.toDisplayPath(uri.fsPath, "read") ?? toRelative(uri.fsPath, roots);
      if (!rel) continue;
      if (normalizedFilter && rel.toLowerCase() !== normalizedFilter.toLowerCase()) continue;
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

function readMode(value: string | undefined): PermissionMode {
  return isPermissionMode(value) ? value : DEFAULT_MODE;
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
