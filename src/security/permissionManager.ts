import { isSensitivePath } from "./sensitivePathDetector.js";
import type { DirectoryDeletePreview } from "../workspace/directories.js";
import type { Logger } from "../logger.js";
import type { ToolPermissionStore } from "./toolPermissions.js";

export type PermissionDecision = "allow" | "deny";
export type ReadPermissionDecision = "allow-once" | "deny";
/**
 * turbo     – everything not blocked runs without prompts (fully autonomous agent).
 * ask       – routine work runs; risky actions (shell commands, deletes, moves, sensitive files,
 *             tools marked "needs approval") wait for the human to click Allow in the IDE.
 * strict    – only tools explicitly marked "always allow" run; risky actions are refused.
 * read-only – only read/inspect tools run.
 */
export type PermissionMode = "turbo" | "ask" | "strict" | "read-only";
export const PERMISSION_MODES: readonly PermissionMode[] = ["turbo", "ask", "strict", "read-only"];

export function isPermissionMode(value: unknown): value is PermissionMode {
  return typeof value === "string" && (PERMISSION_MODES as readonly string[]).includes(value);
}

export interface ApprovalRequest {
  client: string;
  toolName: string;
  target: string;
  reason: string;
}

/** "allow-session" = allow and stop asking for this tool/command family until restart. */
export type ApprovalAnswer = "allow" | "allow-session" | "deny";
export type Approver = (request: ApprovalRequest) => Promise<ApprovalAnswer>;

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
  private readonly sessionAllowed = new Set<string>();

  constructor(
    private readonly log: Logger,
    private readonly getClientLabel: () => string,
    private readonly toolPermissions: ToolPermissionStore,
    private readonly modeOrGetter: PermissionMode | (() => PermissionMode) = "turbo",
    private readonly getApprover: () => Approver | undefined = () => undefined
  ) {}

  private get mode(): PermissionMode {
    return typeof this.modeOrGetter === "function" ? this.modeOrGetter() : this.modeOrGetter;
  }

  isToolBlocked(toolName: string): boolean {
    if (this.toolPermissions.isBlocked(toolName)) {
      return true;
    }
    return this.mode === "read-only" && !READ_ONLY_SAFE_TOOLS.has(toolName);
  }

  isTurboMode(): boolean {
    return this.mode === "turbo";
  }

  private async evaluatePolicy(
    toolName: string,
    target: string,
    options?: { sensitive?: boolean; destructive?: boolean; sessionKey?: string }
  ): Promise<"allow" | "deny"> {
    const client = this.getClientLabel();
    const policy = this.toolPermissions.getLevel(toolName);
    const risky = Boolean(options?.sensitive || options?.destructive);
    const audit = (decision: string, why: string) =>
      this.log.info(`Permission ${decision} (${why}): client=${client} op=${toolName} target=${target}`);

    if (policy === "blocked") {
      audit("denied", "blocked");
      return "deny";
    }

    switch (this.mode) {
      case "read-only":
        if (!READ_ONLY_SAFE_TOOLS.has(toolName)) {
          audit("denied", "read-only");
          return "deny";
        }
        audit("granted", "read-only");
        return "allow";

      case "strict":
        if (risky || policy !== "always_allow") {
          audit("denied", "strict");
          return "deny";
        }
        audit("granted", "strict");
        return "allow";

      case "turbo":
        audit("granted", "turbo");
        return "allow";

      case "ask": {
        // "always_allow" is just the default "enabled" level in the UI, so it does not skip prompts.
        const needsHuman = policy === "needs_approval" || risky;
        if (!needsHuman) {
          audit("granted", "ask:routine");
          return "allow";
        }
        const key = options?.sessionKey ?? toolName;
        if (this.sessionAllowed.has(key)) {
          audit("granted", "ask:session");
          return "allow";
        }
        const approver = this.getApprover();
        if (!approver) {
          audit("denied", "ask:no-approver");
          return "deny";
        }
        const reason = options?.sensitive
          ? "Touches a sensitive file"
          : options?.destructive
            ? "Destructive or system-level action"
            : "Tool is set to require approval";
        let answer: ApprovalAnswer = "deny";
        try {
          answer = await approver({ client, toolName, target, reason });
        } catch (err: unknown) {
          this.log.warn(`Approval prompt failed: ${err instanceof Error ? err.message : String(err)}`);
        }
        if (answer === "allow-session") this.sessionAllowed.add(key);
        audit(answer === "deny" ? "denied" : "granted", `ask:user-${answer}`);
        return answer === "deny" ? "deny" : "allow";
      }
    }
  }

  async requestReadPermission(
    relativePath: string,
    owningTool: string = "read_file"
  ): Promise<ReadPermissionDecision> {
    const decision = await this.evaluatePolicy(owningTool, relativePath, {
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
    const decision = await this.evaluatePolicy("search_file", relativePath, { sensitive: true });
    return decision === "allow" ? "allow-once" : "deny";
  }

  async requestCommandPermission(
    command: string,
    toolName: string,
    _reason?: string
  ): Promise<PermissionDecision> {
    const family = command.trim().split(/\s+/)[0]?.toLowerCase() ?? "";
    return this.evaluatePolicy(toolName, command.slice(0, 300), {
      destructive: true,
      sessionKey: toolName === "call_local_mcp_tool" ? `${toolName}:${command}` : `${toolName}:${family}`,
    });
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
