import { isSensitivePath } from "./sensitivePathDetector.js";
import type { DirectoryDeletePreview } from "../workspace/directories.js";
import type { Logger } from "../logger.js";
import type { ToolPermissionStore } from "./toolPermissions.js";

export type PermissionDecision = "allow" | "deny";
export type ReadPermissionDecision = "allow-once" | "deny";
export type PermissionMode = "turbo" | "read-only" | "strict";

const READ_ONLY_SAFE_TOOLS = new Set([
  "list_dir",
  "read_file",
  "read_image",
  "read_audio",
  "read_video",
  "read_files",
  "glob_files",
  "search_file",
  "file_outline",
  "read_symbol",
  "get_diagnostics",
  "get_environment",
  "git_status",
  "git_branch",
  "git_diff",
  "git_log",
  "git_show",
  "git_staged_diff",
  "lsp_document_symbols",
  "lsp_go_to_definition",
  "lsp_find_references",
  "lsp_hover",
  "find_symbol",
  "find_referencing_symbols",
  "load_skill",
  "get_skill",
  "get_project_context",
  "get_workspace_info",
  "get_active_editor",
  "list_processes",
  "list_local_servers",
  "read_process_output",
  "wait_for_process",
  "read_terminal",
  "discover_local_mcps",
  "list_local_mcp_tools",
]);

export class PermissionManager {
  constructor(
    private readonly log: Logger,
    private readonly getClientLabel: () => string,
    private readonly toolPermissions: ToolPermissionStore,
    private readonly modeOrGetter: PermissionMode | (() => PermissionMode) = "turbo"
  ) {}

  private get mode(): PermissionMode {
    return typeof this.modeOrGetter === "function" ? this.modeOrGetter() : this.modeOrGetter;
  }

  isToolBlocked(toolName: string): boolean {
    if (this.toolPermissions.isBlocked(toolName)) {
      return true;
    }
    if (this.mode === "read-only" && !READ_ONLY_SAFE_TOOLS.has(toolName)) {
      return true;
    }
    return false;
  }

  isTurboMode(): boolean {
    return this.mode === "turbo";
  }

  private evaluatePolicy(
    toolName: string,
    target: string,
    options?: { sensitive?: boolean; destructive?: boolean }
  ): "allow" | "deny" {
    const client = this.getClientLabel();
    const policy = this.toolPermissions.getLevel(toolName);

    if (policy === "blocked") {
      this.log.info(`Permission denied (blocked): client=${client} op=${toolName} target=${target}`);
      return "deny";
    }
    if (this.mode === "read-only" && !READ_ONLY_SAFE_TOOLS.has(toolName)) {
      this.log.info(`Permission denied (read-only): client=${client} op=${toolName} target=${target}`);
      return "deny";
    }
    if (this.mode === "strict") {
      if (options?.sensitive || options?.destructive) {
        this.log.info(`Permission denied (strict): client=${client} op=${toolName} target=${target}`);
        return "deny";
      }
      if (policy !== "always_allow") {
        this.log.info(`Permission denied (needs_approval in strict): client=${client} op=${toolName} target=${target}`);
        return "deny";
      }
    }
    if (policy === "always_allow" || this.mode === "turbo") {
      this.log.info(`Permission granted: client=${client} op=${toolName} target=${target}`);
      return "allow";
    }
    this.log.info(`Permission denied (headless policy): client=${client} op=${toolName} target=${target}`);
    return "deny";
  }

  async requestReadPermission(
    relativePath: string,
    owningTool: string = "read_file"
  ): Promise<ReadPermissionDecision> {
    const decision = this.evaluatePolicy(owningTool, relativePath, {
      sensitive: isSensitivePath(relativePath),
    });
    return decision === "allow" ? "allow-once" : "deny";
  }

  async requestWritePermission(
    relativePath: string,
    _currentContent: string,
    _newContent: string,
    owningTool: string = "write_file"
  ): Promise<PermissionDecision> {
    return this.evaluatePolicy(owningTool, relativePath, {
      sensitive: isSensitivePath(relativePath),
    });
  }

  async requestDeleteDirectoryPermission(preview: DirectoryDeletePreview): Promise<PermissionDecision> {
    return this.evaluatePolicy("delete_directory", preview.relativePath, { destructive: true });
  }

  async requestCreatePermission(relativePath: string): Promise<PermissionDecision> {
    return this.evaluatePolicy("create_file", relativePath, {
      sensitive: isSensitivePath(relativePath),
    });
  }

  async requestCreateDirectoryPermission(relativePath: string): Promise<PermissionDecision> {
    return this.evaluatePolicy("create_directory", relativePath, {
      sensitive: isSensitivePath(relativePath),
    });
  }

  async requestSensitiveSearchPermission(relativePath: string): Promise<ReadPermissionDecision> {
    const decision = this.evaluatePolicy("search_file", relativePath, { sensitive: true });
    return decision === "allow" ? "allow-once" : "deny";
  }

  async requestCommandPermission(
    command: string,
    toolName: string,
    _reason?: string
  ): Promise<PermissionDecision> {
    return this.evaluatePolicy(toolName, command.slice(0, 120), { destructive: true });
  }

  async requestHttpPermission(url: string, _method: string): Promise<PermissionDecision> {
    return this.evaluatePolicy("http_request", url);
  }

  async requestDeletePermission(relativePath: string): Promise<PermissionDecision> {
    return this.evaluatePolicy("delete_file", relativePath, {
      sensitive: isSensitivePath(relativePath),
      destructive: true,
    });
  }

  async requestMovePermission(fromPath: string, toPath: string): Promise<PermissionDecision> {
    return this.evaluatePolicy("move_path", `${fromPath} -> ${toPath}`, {
      sensitive: isSensitivePath(fromPath) || isSensitivePath(toPath),
      destructive: true,
    });
  }
}
