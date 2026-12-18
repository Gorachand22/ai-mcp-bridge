import * as os from "node:os";
import * as path from "node:path";
import { AuthenticationManager } from "../auth/authenticationManager.js";
import { AuditEngine } from "../audit/auditEngine.js";
import { ContextEngine } from "../context/contextEngine.js";
import { loadBridgeLimits, loadExecutionLimits, type BridgeLimits, type ExecutionLimits } from "../config/limits.js";

import { ProcessManager } from "../execution/processManager.js";
import { SecurityEngine } from "../security/securityEngine.js";
import {
  DEFAULT_EXTERNAL_ACCESS_POLICY,
  normalizeAllowedDrives,
  type ExternalAccessPolicy,
} from "../security/externalAccess.js";
import { WorkspaceManager, type WorkspaceRootInput } from "../security/workspaceManager.js";
import { gitProviderForRoot, type GitContextProvider } from "../git/gitContextProvider.js";
import { ToolPermissionStore, type ToolPermissionLevel } from "../security/toolPermissions.js";
import type { Approver, PermissionMode } from "../security/permissionManager.js";
import { TsLanguageServiceManager } from "../lsp/tsLanguageService.js";
import { McpHubManager } from "../hub/mcpHub.js";
import { SkillsManager } from "../skills/skillsManager.js";
import { EditHistoryStore } from "../workspace/editing.js";
import { Logger } from "../logger.js";

export interface IdeActiveEditorInfo {
  active: boolean;
  file?: string;
  language?: string;
  cursor?: { line: number; column: number };
  selection?: {
    start: { line: number; column: number };
    end: { line: number; column: number };
  } | null;
}

export interface IdeDiagnosticItem {
  file: string;
  line: number;
  column: number;
  severity: string;
  message: string;
  source: string;
  code: string | number;
}

export interface IdeBridgeHooks {
  getActiveEditor?: () => IdeActiveEditorInfo;
  getExtraDiagnostics?: (fileFilter?: string) => IdeDiagnosticItem[];
}

export interface AppServicesOptions {
  dataDir?: string;
  auditEnabled?: boolean;
  contextEnabled?: boolean;
  permissionMode?: PermissionMode;
  authToken?: string;
  toolOverrides?: Record<string, ToolPermissionLevel>;
  limits?: Partial<BridgeLimits>;
  executionLimits?: Partial<ExecutionLimits>;
  externalAccess?: Partial<ExternalAccessPolicy>;
  log?: Logger;
  ideHooks?: IdeBridgeHooks;
}

export class AppServices {
  readonly dataDir: string;
  readonly auth: AuthenticationManager;
  readonly audit: AuditEngine;
  readonly context: ContextEngine;
  readonly toolPermissions: ToolPermissionStore;
  readonly lsp: TsLanguageServiceManager;
  readonly hub: McpHubManager;
  readonly skills: SkillsManager;
  readonly editHistory: EditHistoryStore;
  readonly log: Logger;
  readonly ideHooks?: IdeBridgeHooks;

  permissionMode: PermissionMode;
  externalAccess: ExternalAccessPolicy;
  /** Human-in-the-loop prompt used by "ask" mode (set by the IDE host; absent when headless). */
  approver?: Approver;
  workspace!: WorkspaceManager;
  security!: SecurityEngine;
  git!: GitContextProvider;
  executionLimits: ExecutionLimits;
  limits: BridgeLimits;
  processes!: ProcessManager;

  private constructor(options: AppServicesOptions) {
    this.dataDir = options.dataDir ?? path.join(os.homedir(), ".ai-mcp-bridge");
    this.log = options.log ?? new Logger("ai-mcp-bridge", true);
    this.permissionMode = options.permissionMode ?? "turbo";
    this.externalAccess = {
      allowExternalRead: Boolean(options.externalAccess?.allowExternalRead ?? DEFAULT_EXTERNAL_ACCESS_POLICY.allowExternalRead),
      allowExternalWrite: Boolean(options.externalAccess?.allowExternalWrite ?? DEFAULT_EXTERNAL_ACCESS_POLICY.allowExternalWrite),
      allowedDrives:
        options.externalAccess?.allowedDrives !== undefined
          ? normalizeAllowedDrives(options.externalAccess.allowedDrives)
          : [...DEFAULT_EXTERNAL_ACCESS_POLICY.allowedDrives],
    };
    this.limits = loadBridgeLimits(options.limits);
    this.executionLimits = loadExecutionLimits(options.executionLimits);
    this.auth = new AuthenticationManager(this.dataDir, options.authToken);
    this.audit = new AuditEngine(this.dataDir, options.auditEnabled ?? true);
    this.context = new ContextEngine(
      this.dataDir,
      options.contextEnabled ?? true,
      () => this.workspace?.roots.map((r) => r.path) ?? []
    );
    this.toolPermissions = new ToolPermissionStore(this.dataDir, options.toolOverrides);
    this.lsp = new TsLanguageServiceManager();
    this.hub = new McpHubManager(this.dataDir, this.log);
    this.skills = new SkillsManager(
      this.dataDir,
      this.log,
      () => this.workspace?.roots.map((r) => r.path) ?? []
    );
    this.editHistory = new EditHistoryStore(50);
    this.ideHooks = options.ideHooks;
  }

  static create(options: AppServicesOptions = {}): AppServices {
    return new AppServices(options);
  }

  setPermissionMode(mode: PermissionMode): void {
    this.permissionMode = mode;
  }

  setExternalAccess(update: Partial<ExternalAccessPolicy>): void {
    if (update.allowExternalRead !== undefined) {
      this.externalAccess.allowExternalRead = Boolean(update.allowExternalRead);
    }
    if (update.allowExternalWrite !== undefined) {
      this.externalAccess.allowExternalWrite = Boolean(update.allowExternalWrite);
    }
    if (update.allowedDrives !== undefined) {
      this.externalAccess.allowedDrives = normalizeAllowedDrives(update.allowedDrives);
    }
  }

  async bindWorkspace(folders: readonly (string | WorkspaceRootInput)[]): Promise<void> {
    this.workspace = await WorkspaceManager.create(folders, {
      getExternalPolicy: () => this.externalAccess,
      forbiddenDirs: () => [this.dataDir],
    });
    this.security = new SecurityEngine(this.workspace, this.limits);
    this.processes?.disposeAll();
    this.processes = new ProcessManager(this.executionLimits);
    this.git = gitProviderForRoot(this.workspace.primary.root);
    this.hub.setWorkspaceRoot(this.workspace.primary.root);
    await this.skills.reload();
  }

  async disposeExecution(): Promise<void> {
    this.processes?.disposeAll();
    this.lsp.dispose();
    await this.hub.dispose();
  }
}
