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
  { name: "read_file", title: "Read file", category: "Filesystem", description: "Read one or up to 10 workspace files by line range (start_line/end_line or offset/limit).", effect: "read" },
  { name: "search", title: "Search & glob", category: "Filesystem", description: "Search workspace text/regex (query) or list matching file paths (pattern).", effect: "read" },
  { name: "symbols", title: "Symbols & LSP", category: "LSP", description: "Inspect file outline, symbol body, workspace definitions, references, or TS/JS hover/definition.", effect: "read" },
  { name: "get_diagnostics", title: "Get diagnostics", category: "Diagnostics", description: "Return TS/JS, Python AST/Ruff, JSON, and IDE diagnostics.", effect: "read" },
  { name: "workspace", title: "Workspace info", category: "Workspace", description: "Inspect workspace layout, active editor, runtime versions, running servers, processes, and context.", effect: "read" },
  { name: "git_read", title: "Git read", category: "Git", description: "Read git status, branch, unstaged/staged diff, commit log, or commit details.", effect: "read" },
  { name: "media", title: "Read media", category: "Media", description: "Inspect images, audio, or video (contact sheet overview, keyframes, clip, metadata).", effect: "read" },
  { name: "skills", title: "Skills", category: "Skills", description: "List installed skills or read a skill's SKILL.md / companion file.", effect: "read" },
  { name: "wait_for", title: "Wait for", category: "Execution", description: "Wait for a process, port, URL, file or delay and return incremental output.", effect: "read" },
  { name: "bridge_health", title: "Bridge health", category: "Bridge", description: "Self-test: capabilities, permission mode, toolchain, hub servers and limits.", effect: "read" },
  { name: "edit_file", title: "Edit file", category: "Editing", description: "Surgical single/multi-hunk, line-range, unified patch, or symbol edit (with optional dry_run).", effect: "write" },
  { name: "write_file", title: "Write file", category: "Editing", description: "Create or overwrite a workspace file with syntax diagnostics and optional dry_run.", effect: "destructive" },
  { name: "manage_fs", title: "Manage filesystem", category: "Filesystem", description: "Create directories, move/rename paths, or delete files and directories (with optional dry_run).", effect: "destructive" },
  { name: "undo_edit", title: "Undo edit", category: "Editing", description: "Undo whole operations (multi-file edits, deletes, moves) or list undo history.", effect: "destructive" },
  { name: "run_command", title: "Run command", category: "Execution", description: "Run shell commands or test suites, optionally in an isolated sandbox or dry_run.", effect: "execute" },
  { name: "process", title: "Manage processes", category: "Execution", description: "Start, read, send input to, stop, or list background processes and local servers.", effect: "execute" },
  { name: "http_request", title: "HTTP request", category: "Network", description: "Send HTTP request to localhost only.", effect: "execute" },
  { name: "git_write", title: "Git stage & commit", category: "Git", description: "Stage explicit files or commit staged changes (with optional dry_run).", effect: "write" },
  { name: "memory", title: "Project memory", category: "Context", description: "Read or update project context, architectural decisions, and persistent task checklist.", effect: "write" },
  { name: "discover_local_mcps", title: "Discover local MCPs", category: "Discovery", description: "List connected downstream local MCP servers and tool counts.", effect: "read" },
  { name: "list_local_mcp_tools", title: "List local MCP tools", category: "Discovery", description: "Search/list tools and schemas on a downstream MCP server.", effect: "read" },
  { name: "call_local_mcp_tool", title: "Call local MCP tool", category: "Discovery", description: "Invoke a tool on a connected downstream local MCP server.", effect: "external" },
];

export const READ_ONLY_TOOL_NAMES: ReadonlySet<string> = new Set(
  MCP_TOOL_DEFINITIONS.filter((t) => t.effect === "read").map((t) => t.name)
);

export interface ToolAnnotations {
  readOnlyHint: boolean;
  destructiveHint: boolean;
  openWorldHint: boolean;
}

const ANNOTATIONS_BY_EFFECT: Record<ToolEffect, ToolAnnotations> = {
  read: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  write: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  destructive: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
  execute: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  external: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
};

/** MCP tool annotations for a built-in tool (undefined for unknown names). */
export function toolAnnotations(name: string): ToolAnnotations | undefined {
  const def = MCP_TOOL_DEFINITIONS.find((t) => t.name === name);
  return def ? { ...ANNOTATIONS_BY_EFFECT[def.effect] } : undefined;
}

export function toolTitle(name: string): string | undefined {
  return MCP_TOOL_DEFINITIONS.find((t) => t.name === name)?.title;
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
