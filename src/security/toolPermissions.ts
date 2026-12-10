import { EventEmitter } from "node:events";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as path from "node:path";

export type ToolPermissionLevel = "always_allow" | "needs_approval" | "blocked";

export type ToolCategory =
  | "Filesystem"
  | "Editing"
  | "Execution"
  | "Git"
  | "Diagnostics"
  | "LSP"
  | "Network"
  | "Context"
  | "Workspace"
  | "Discovery"
  | "Skills"
  | "Media"
  | "Bridge";

/**
 * What a tool can do to the world. Drives MCP tool annotations (clients such as ChatGPT use
 * them to decide when to ask the user for confirmation) and the read-only permission mode.
 *  read        – inspects only, no side effects
 *  write       – changes workspace files/state, recoverable (undo_edit, git)
 *  destructive – overwrites, deletes, moves or kills things
 *  execute     – runs arbitrary local programs (side effects unknown)
 *  external    – forwards to another MCP server (side effects unknown)
 */
export type ToolEffect = "read" | "write" | "destructive" | "execute" | "external";

export interface ToolDefinition {
  name: string;
  title: string;
  category: ToolCategory;
  description: string;
  effect: ToolEffect;
}

export const MCP_TOOL_DEFINITIONS: ToolDefinition[] = [
  { name: "list_dir", title: "List directory", category: "Filesystem", description: "List directory entries with sizes and counts.", effect: "read" },
  { name: "read_file", title: "Read file", category: "Filesystem", description: "Read bounded workspace file slices with line numbers.", effect: "read" },
  { name: "read_image", title: "Read image", category: "Media", description: "View one or several images; large/exotic formats are auto-downscaled/converted.", effect: "read" },
  { name: "read_audio", title: "Read audio", category: "Media", description: "Listen to audio of any length via compact speech encoding, windows and waveform.", effect: "read" },
  { name: "read_video", title: "Read video", category: "Media", description: "Watch any-size video: contact-sheet overview, keyframes, fitted clip, metadata.", effect: "read" },
  { name: "read_files", title: "Read files (batch)", category: "Filesystem", description: "Batch read up to 10 workspace file slices in one call.", effect: "read" },
  { name: "glob_files", title: "Glob files", category: "Filesystem", description: "List files matching a glob pattern.", effect: "read" },
  { name: "search_file", title: "Search files", category: "Filesystem", description: "Text/regex search with filesOnly and contextLines.", effect: "read" },
  { name: "file_outline", title: "File outline", category: "LSP", description: "Symbol outline with line ranges for code and docs.", effect: "read" },
  { name: "read_symbol", title: "Read symbol", category: "LSP", description: "Read exact source code of a named symbol.", effect: "read" },
  { name: "write_file", title: "Write file", category: "Editing", description: "Overwrite (or create) a file.", effect: "destructive" },
  { name: "edit_file", title: "Edit file", category: "Editing", description: "Atomic single or multi-hunk surgical replacement.", effect: "write" },
  { name: "edit_lines", title: "Edit lines", category: "Editing", description: "Replace or insert by 1-based line range.", effect: "write" },
  { name: "apply_patch", title: "Apply patch", category: "Editing", description: "Apply multi-file patch hunks.", effect: "write" },
  { name: "undo_edit", title: "Undo edit", category: "Editing", description: "Undo whole operations (multi-file), deletes and moves; list history.", effect: "destructive" },
  { name: "create_file", title: "Create file", category: "Filesystem", description: "Create a new workspace file.", effect: "write" },
  { name: "move_path", title: "Move or rename path", category: "Filesystem", description: "Move or rename a file or directory.", effect: "destructive" },
  { name: "delete_file", title: "Delete file", category: "Filesystem", description: "Delete a workspace file.", effect: "destructive" },
  { name: "create_directory", title: "Create directory", category: "Filesystem", description: "Create a directory.", effect: "write" },
  { name: "delete_directory", title: "Delete directory", category: "Filesystem", description: "Delete a directory.", effect: "destructive" },
  { name: "run_command", title: "Run command", category: "Execution", description: "Execute a shell command with optional auto-backgrounding.", effect: "execute" },
  { name: "start_process", title: "Start process", category: "Execution", description: "Start a managed background process.", effect: "execute" },
  { name: "read_process_output", title: "Read process output", category: "Execution", description: "Read incremental stdout/stderr from a managed process.", effect: "read" },
  { name: "wait_for_process", title: "Wait for process", category: "Execution", description: "Wait for process output or exit without polling.", effect: "read" },
  { name: "send_process_input", title: "Send process input", category: "Execution", description: "Write stdin to a managed process.", effect: "write" },
  { name: "stop_process", title: "Stop process", category: "Execution", description: "Stop a managed process.", effect: "destructive" },
  { name: "list_processes", title: "List processes", category: "Execution", description: "List managed processes.", effect: "read" },
  { name: "read_terminal", title: "Read terminal", category: "Execution", description: "Read recent managed process output.", effect: "read" },
  { name: "run_tests", title: "Run tests", category: "Execution", description: "Auto-detect and run workspace test suite.", effect: "execute" },
  { name: "get_diagnostics", title: "Get diagnostics", category: "Diagnostics", description: "Return workspace diagnostics.", effect: "read" },
  { name: "list_local_servers", title: "List local servers", category: "Network", description: "List detected local dev server ports.", effect: "read" },
  { name: "http_request", title: "HTTP request", category: "Network", description: "Send HTTP request to localhost only.", effect: "execute" },
  { name: "get_environment", title: "Get environment", category: "Workspace", description: "Safe runtime & OS metadata.", effect: "read" },
  { name: "git_status", title: "Git status", category: "Git", description: "Read git working tree status.", effect: "read" },
  { name: "git_branch", title: "Git branch", category: "Git", description: "List git branches.", effect: "read" },
  { name: "git_diff", title: "Git diff", category: "Git", description: "Read unstaged git diff (bounded).", effect: "read" },
  { name: "git_log", title: "Git log", category: "Git", description: "Read bounded git commit log.", effect: "read" },
  { name: "git_show", title: "Git show", category: "Git", description: "Inspect a git revision.", effect: "read" },
  { name: "git_staged_diff", title: "Git staged diff", category: "Git", description: "Read staged git diff.", effect: "read" },
  { name: "git_stage", title: "Git stage", category: "Git", description: "Stage explicit workspace files.", effect: "write" },
  { name: "git_commit", title: "Git commit", category: "Git", description: "Commit staged changes with a message.", effect: "write" },
  { name: "lsp_document_symbols", title: "Document symbols", category: "LSP", description: "List TS/JS symbols in a file.", effect: "read" },
  { name: "lsp_go_to_definition", title: "Go to definition", category: "LSP", description: "Find TS/JS symbol definition.", effect: "read" },
  { name: "lsp_find_references", title: "Find references", category: "LSP", description: "Find TS/JS symbol references.", effect: "read" },
  { name: "lsp_hover", title: "Hover info", category: "LSP", description: "Get TS/JS symbol signature and docs.", effect: "read" },
  { name: "find_symbol", title: "Find symbol", category: "LSP", description: "Find symbols across files/dirs by name path with optional body.", effect: "read" },
  { name: "find_referencing_symbols", title: "Find referencing symbols", category: "LSP", description: "Find call-sites/references with enclosing symbol & snippet.", effect: "read" },
  { name: "replace_symbol_body", title: "Replace symbol body", category: "Editing", description: "Replace exact definition of a named symbol safely.", effect: "write" },
  { name: "insert_after_symbol", title: "Insert after symbol", category: "Editing", description: "Insert code immediately after a named symbol definition.", effect: "write" },
  { name: "insert_before_symbol", title: "Insert before symbol", category: "Editing", description: "Insert code/imports/decorators immediately before a named symbol.", effect: "write" },
  { name: "rename_symbol", title: "Rename symbol", category: "Editing", description: "Semantic multi-file symbol rename across TS/JS workspace.", effect: "write" },
  { name: "get_project_context", title: "Get project context", category: "Context", description: "Read shared project context.", effect: "read" },
  { name: "update_project_context", title: "Update project context", category: "Context", description: "Update shared project context.", effect: "write" },
  { name: "add_project_decision", title: "Add project decision", category: "Context", description: "Append an architectural decision.", effect: "write" },
  { name: "manage_tasks", title: "Manage tasks", category: "Context", description: "List, add, update, or clear persistent task checklist items.", effect: "write" },
  { name: "get_workspace_info", title: "Get workspace info", category: "Workspace", description: "Workspace roots and layout.", effect: "read" },
  { name: "get_active_editor", title: "Get active editor", category: "Workspace", description: "Optional active file metadata.", effect: "read" },
  { name: "discover_local_mcps", title: "Discover local MCPs", category: "Discovery", description: "List connected downstream local MCP servers and tool counts.", effect: "read" },
  { name: "list_local_mcp_tools", title: "List local MCP tools", category: "Discovery", description: "Search/list tools and schemas on a downstream MCP server.", effect: "read" },
  { name: "call_local_mcp_tool", title: "Call local MCP tool", category: "Discovery", description: "Invoke a tool on a connected downstream local MCP server.", effect: "external" },
  { name: "load_skill", title: "Load skill list", category: "Skills", description: "List enabled skills (name, short description, companion file count).", effect: "read" },
  { name: "get_skill", title: "Get skill", category: "Skills", description: "Read a skill's SKILL.md or companion file cleanly with token bounds.", effect: "read" },
  { name: "wait_for", title: "Wait for", category: "Execution", description: "Wait for a process, port, URL, file or plain delay, then report (keeps the agent working in one turn).", effect: "read" },
  { name: "bridge_health", title: "Bridge health", category: "Bridge", description: "Self-test: capabilities, mode, toolchain, hub servers and limits.", effect: "read" },
];

export const READ_ONLY_TOOL_NAMES: ReadonlySet<string> = new Set(
  MCP_TOOL_DEFINITIONS.filter((t) => t.effect === "read").map((t) => t.name)
);

export interface ToolAnnotations {
  title: string;
  readOnlyHint: boolean;
  destructiveHint: boolean;
  idempotentHint: boolean;
  openWorldHint: boolean;
}

const ANNOTATIONS_BY_EFFECT: Record<ToolEffect, Omit<ToolAnnotations, "title">> = {
  read: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  write: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  destructive: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
  execute: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
  external: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
};

/** MCP tool annotations for a built-in tool (undefined for unknown names). */
export function toolAnnotations(name: string): ToolAnnotations | undefined {
  const def = MCP_TOOL_DEFINITIONS.find((t) => t.name === name);
  return def ? { title: def.title, ...ANNOTATIONS_BY_EFFECT[def.effect] } : undefined;
}

export const DISCOVERY_TOOL_NAMES = new Set([
  "discover_local_mcps",
  "list_local_mcp_tools",
  "call_local_mcp_tool",
]);

const DEFAULT_LEVEL: ToolPermissionLevel = "always_allow";

export class ToolPermissionStore extends EventEmitter {
  private readonly storePath: string;
  private overrides = new Map<string, ToolPermissionLevel>();

  constructor(dataDir: string, initialOverrides?: Record<string, ToolPermissionLevel>) {
    super();
    this.storePath = path.join(dataDir, "tool-permissions.json");
    this.loadSync();
    if (initialOverrides) {
      for (const [name, level] of Object.entries(initialOverrides)) {
        if (MCP_TOOL_DEFINITIONS.some((t) => t.name === name)) {
          this.overrides.set(name, level);
        }
      }
    }
  }

  getLevel(toolName: string): ToolPermissionLevel {
    return this.overrides.get(toolName) ?? DEFAULT_LEVEL;
  }

  setLevel(toolName: string, level: ToolPermissionLevel): void {
    if (!MCP_TOOL_DEFINITIONS.some((t) => t.name === toolName)) {
      return;
    }
    if (level === DEFAULT_LEVEL) {
      this.overrides.delete(toolName);
    } else {
      this.overrides.set(toolName, level);
    }
    void this.persist();
    this.emit("change");
  }

  setMany(updates: Record<string, ToolPermissionLevel>): void {
    let changed = false;
    for (const [toolName, level] of Object.entries(updates)) {
      if (!MCP_TOOL_DEFINITIONS.some((t) => t.name === toolName)) {
        continue;
      }
      if (level === DEFAULT_LEVEL) {
        if (this.overrides.delete(toolName)) changed = true;
      } else if (this.overrides.get(toolName) !== level) {
        this.overrides.set(toolName, level);
        changed = true;
      }
    }
    if (changed) {
      void this.persist();
      this.emit("change");
    }
  }

  resetAll(): void {
    this.overrides.clear();
    void this.persist();
    this.emit("change");
  }

  snapshot(): Record<string, ToolPermissionLevel> {
    const out: Record<string, ToolPermissionLevel> = {};
    for (const tool of MCP_TOOL_DEFINITIONS) {
      out[tool.name] = this.getLevel(tool.name);
    }
    return out;
  }

  isBlocked(toolName: string): boolean {
    return this.getLevel(toolName) === "blocked";
  }

  isAlwaysAllow(toolName: string): boolean {
    return this.getLevel(toolName) === "always_allow";
  }

  private loadSync(): void {
    try {
      const raw = fs.readFileSync(this.storePath, "utf8");
      const parsed = JSON.parse(raw) as Record<string, ToolPermissionLevel>;
      if (!parsed || typeof parsed !== "object") {
        return;
      }
      for (const [name, level] of Object.entries(parsed)) {
        if (
          MCP_TOOL_DEFINITIONS.some((t) => t.name === name) &&
          (level === "always_allow" || level === "needs_approval" || level === "blocked")
        ) {
          this.overrides.set(name, level);
        }
      }
    } catch {
      // No persisted permissions file yet
    }
  }

  private async persist(): Promise<void> {
    const obj: Record<string, ToolPermissionLevel> = {};
    for (const [name, level] of this.overrides) {
      obj[name] = level;
    }
    await fsp.mkdir(path.dirname(this.storePath), { recursive: true });
    await fsp.writeFile(this.storePath, JSON.stringify(obj, null, 2), "utf8");
  }
}
