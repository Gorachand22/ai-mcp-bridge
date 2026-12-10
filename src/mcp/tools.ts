import { AsyncLocalStorage } from "node:async_hooks";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { BridgeError, toolErrorFromBridge, toolErrorMessage } from "../core/errors.js";
import type { AppServices } from "../core/appServices.js";
import { contentSha256, fileStatFingerprint } from "../filesystem/contentHash.js";
import {
  buildDirectoryDeletePreview,
  directoryExists,
  missingDirectoryChain,
  pathIsExistingFile,
} from "../workspace/directories.js";
import { searchInWorkspace, summarizeSearchByFile } from "../workspace/search.js";
import { globWorkspaceFiles } from "../workspace/glob.js";
import { listWorkspaceDir } from "../workspace/listDir.js";
import { getFileOutline, readSymbolSource } from "../workspace/outline.js";
import {
  applyMultiSurgicalEdit,
  applyPatchHunks,
  applySurgicalEdit,
  editFileLines,
  parseBeginPatch,
} from "../workspace/editing.js";
import {
  isSensitiveDirectoryPath,
  isSensitivePath,
  normalizeRelativePath,
} from "../security/sensitivePathDetector.js";
import { PermissionManager } from "../security/permissionManager.js";
import type { WorkspaceManager } from "../security/workspaceManager.js";
import type { Logger } from "../logger.js";
import { capOutputText, okCompactJson, okText, type McpTextResult } from "./response.js";
import { registerExecutionTools } from "./executionTools.js";
import { registerLspTools } from "./lspTools.js";
import { registerDiscoveryTools } from "./discoveryTools.js";
import { registerSemanticTools } from "./semanticTools.js";
import { registerSkillsTools } from "./skillsTools.js";
import { registerMediaTools } from "./mediaTools.js";

const DEFAULT_READ_LINES = 400;
const DEFAULT_READ_CHARS = 32_768;
const MAX_BATCH_READ_FILES = 10;
const MAX_BATCH_READ_CHARS = 65_536;

export interface ToolHandlersContext {
  services: AppServices;
  workspace: WorkspaceManager;
  log: Logger;
  permissions: PermissionManager;
  getClientLabel: () => string;
  onToolCall?: (name: string) => void;
}

export function registerMcpTools(server: McpServer, ctx: ToolHandlersContext): void {
  const security = () => ctx.services.security;
  const editHistory = ctx.services.editHistory;

  server.registerTool(
    "list_dir",
    {
      description:
        "List workspace directory contents (type, byte size, child count) with automatic ignore filtering. Use before glob_files/read_file to orient quickly.",
      inputSchema: {
        path: z.string().optional().describe("Workspace-relative directory path (default '.')"),
        depth: z.number().int().min(1).max(4).optional().describe("Traversal depth 1-4 (default 1)"),
        includeHidden: z.boolean().optional().describe("Include dot-files/folders (default false)"),
        maxEntries: z.number().int().positive().max(500).optional().describe("Max entries (default 200)"),
      },
    },
    async ({ path: dirPath, depth, includeHidden, maxEntries }) => {
      return runTool(ctx, "list_dir", dirPath ?? ".", async () => {
        const target = dirPath?.trim() || ".";
        const picked = ctx.workspace.pickRootForRelative(target);
        const res = await listWorkspaceDir(picked.fs, picked.relativePath, {
          depth,
          includeHidden,
          maxEntries,
        });
        const lines = res.entries.map((e) => {
          const indent = "  ".repeat(e.depth - 1);
          if (e.type === "dir") {
            return `${indent}[DIR]  ${e.path}/ (${e.children ?? 0} items)`;
          }
          return `${indent}[FILE] ${e.path} (${e.size ?? 0} B)`;
        });
        if (lines.length === 0) {
          return okText("Directory is empty.");
        }
        return okText(
          `${lines.join("\n")}${res.truncated ? "\n\n[Truncated: narrow path or reduce depth.]" : ""}`
        );
      });
    }
  );

  server.registerTool(
    "read_file",
    {
      description:
        "Read a workspace file with line numbers. Defaults to a token-safe 400-line / 32KB window when offset/limit are omitted; pass offset & limit for targeted slices.",
      inputSchema: {
        path: z.string().describe("Workspace-relative file path"),
        offset: z.number().int().positive().optional().describe("1-based start line number (default 1)"),
        limit: z.number().int().positive().optional().describe("Max lines to return (default 400)"),
      },
    },
    async ({ path: filePath, offset, limit }) => {
      return runTool(ctx, "read_file", filePath, async () => {
        const formatted = await readSliceFormatted(ctx, filePath, offset, limit);
        return okText(formatted);
      });
    }
  );

  server.registerTool(
    "read_image",
    {
      description:
        "Read an image file (.png, .jpg, .jpeg, .webp, .gif) as an MCP image content block for visual analysis.",
      inputSchema: {
        path: z.string().describe("Workspace-relative image file path"),
      },
    },
    async ({ path: filePath }) => {
      return runTool(ctx, "read_image", filePath, async () => {
        const resolved = await validateAuthorizedRead(ctx, filePath);
        const img = await security().readImageBase64(resolved.displayPath);
        return {
          content: [
            { type: "image", data: img.base64, mimeType: img.mimeType },
            { type: "text", text: `Image: ${img.displayPath} (${img.mimeType}, ${img.size} bytes)` },
          ],
        };
      });
    }
  );

  server.registerTool(
    "read_files",
    {
      description:
        "Batch read up to 10 workspace file slices in a single call to minimize round-trips. Total response is bounded to 64KB.",
      inputSchema: {
        files: z
          .array(
            z.object({
              path: z.string().describe("Workspace-relative file path"),
              offset: z.number().int().positive().optional(),
              limit: z.number().int().positive().optional(),
            })
          )
          .min(1)
          .max(MAX_BATCH_READ_FILES),
      },
    },
    async ({ files }) => {
      return runTool(ctx, "read_files", `${files.length} file(s)`, async () => {
        const blocks: string[] = [];
        let totalChars = 0;

        for (const req of files) {
          if (totalChars >= MAX_BATCH_READ_CHARS) {
            blocks.push(`=== ${req.path} ===\n[Skipped: 64KB batch response cap reached.]`);
            continue;
          }
          try {
            const remaining = MAX_BATCH_READ_CHARS - totalChars;
            const text = await readSliceFormatted(
              ctx,
              req.path,
              req.offset,
              req.limit ?? 200,
              Math.min(DEFAULT_READ_CHARS, remaining)
            );
            blocks.push(text);
            totalChars += text.length;
          } catch (err: unknown) {
            blocks.push(`=== ${req.path} ===\n[ERROR] ${toolErrorMessage(err)}`);
          }
        }
        return okText(blocks.join("\n\n---\n\n"));
      });
    }
  );

  server.registerTool(
    "glob_files",
    {
      description:
        "Find workspace files matching a glob pattern (e.g. 'src/**/*.ts'), sorted by most recently modified.",
      inputSchema: {
        pattern: z.string().describe("Glob pattern (e.g. '**/*.ts', 'src/**/*.{ts,tsx}')"),
        path: z.string().optional().describe("Optional workspace-relative directory scope"),
        exclude: z.string().optional().describe("Optional glob pattern to exclude"),
        maxResults: z.number().int().positive().optional().describe("Maximum files to return (default 200)"),
      },
    },
    async ({ pattern, path: scopePath, exclude, maxResults }) => {
      return runTool(ctx, "glob_files", scopePath ?? pattern, async () => {
        const results: string[] = [];
        let truncated = false;
        if (scopePath) {
          const picked = ctx.workspace.pickRootForRelative(scopePath);
          const res = await globWorkspaceFiles(picked.fs, pattern, {
            scopePath: picked.relativePath,
            exclude,
            maxResults,
          });
          results.push(...res.files);
          truncated = res.truncated;
        } else {
          for (const fsApi of ctx.workspace.allFilesystems()) {
            const res = await globWorkspaceFiles(fsApi, pattern, { exclude, maxResults });
            results.push(...res.files);
            truncated = truncated || res.truncated;
          }
        }
        if (results.length === 0) {
          return okText("No matching files found.");
        }
        return okText(
          `${results.join("\n")}${truncated ? "\n\n(Results truncated. Narrow your pattern or scope.)" : ""}`
        );
      });
    }
  );

  server.registerTool(
    "search_file",
    {
      description:
        "Search workspace files (literal or regex). Supports filesOnly (token-saver), contextLines, include/exclude globs, and line truncation.",
      inputSchema: {
        query: z.string().describe("Text or regex pattern to search for"),
        path: z.string().optional().describe("Optional workspace-relative file or directory scope"),
        isRegex: z.boolean().optional().describe("Treat query as a regular expression"),
        caseSensitive: z.boolean().optional().describe("Case-sensitive match (default true)"),
        include: z.string().optional().describe("Optional glob filter (e.g. '*.ts', 'src/**/*.tsx')"),
        exclude: z.string().optional().describe("Optional glob pattern to exclude"),
        filesOnly: z.boolean().optional().describe("Return only matching file paths and match counts"),
        contextLines: z.number().int().min(0).max(5).optional().describe("Lines of context before/after match"),
        maxResults: z.number().int().positive().optional().describe("Maximum matches to return (default 200)"),
      },
    },
    async ({
      query,
      path: scopePath,
      isRegex,
      caseSensitive,
      include,
      exclude,
      filesOnly,
      contextLines,
      maxResults,
    }) => {
      return runTool(ctx, "search_file", scopePath ?? "(workspace)", async () => {
        let allowSensitive = false;
        if (scopePath) {
          const displayScope = normalizeRelativePath(scopePath);
          await security().resolvePath(displayScope);
          if (isSensitivePath(displayScope) || isSensitiveDirectoryPath(displayScope)) {
            const decision = await ctx.permissions.requestSensitiveSearchPermission(displayScope);
            if (decision === "deny") {
              throw new BridgeError("USER_PERMISSION_DENIED", "Search denied by policy.");
            }
            allowSensitive = true;
          }
        }

        const searchOpts = {
          allowSensitiveTargets: allowSensitive,
          maxFileBytes: ctx.services.security.limits.maxSearchFileSize,
          isRegex,
          caseSensitive,
          include,
          exclude,
          filesOnly,
          contextLines,
          maxResults,
        };

        const matches: Awaited<ReturnType<typeof searchInWorkspace>> = [];
        if (scopePath) {
          const picked = ctx.workspace.pickRootForRelative(scopePath);
          matches.push(...(await searchInWorkspace(picked.fs, query, picked.relativePath, searchOpts)));
        } else {
          for (const fsApi of ctx.workspace.allFilesystems()) {
            matches.push(
              ...(await searchInWorkspace(fsApi, query, undefined, {
                ...searchOpts,
                allowSensitiveTargets: false,
              }))
            );
          }
        }

        if (matches.length === 0) {
          return okText("No matches found.");
        }
        if (filesOnly) {
          const summaries = summarizeSearchByFile(matches);
          return okText(
            summaries.map((s) => `${s.file} (${s.matchCount} match(es), first at L${s.firstLine})`).join("\n")
          );
        }
        const lines = matches.map((m) => {
          const parts: string[] = [`${m.file}:${m.line}`];
          if (m.contextBefore?.length) {
            parts.push(...m.contextBefore.map((l) => `  ${l}`));
          }
          parts.push(`> ${m.text}`);
          if (m.contextAfter?.length) {
            parts.push(...m.contextAfter.map((l) => `  ${l}`));
          }
          return parts.join("\n");
        });
        return okText(capOutputText(lines.join("\n\n")));
      });
    }
  );

  server.registerTool(
    "file_outline",
    {
      description:
        "Inspect functions, classes, methods, and headings with line ranges in a file (TS/JS AST + Python/Go/Rust/Java/C/Markdown/JSON support) without reading the entire file.",
      inputSchema: {
        path: z.string().describe("Workspace-relative file path"),
      },
    },
    async ({ path: filePath }) => {
      return runTool(ctx, "file_outline", filePath, async () => {
        const resolved = await validateAuthorizedRead(ctx, filePath);
        const absPath = resolved.fs.absolutePathForRelative(resolved.relativePath);
        const outline = await getFileOutline(absPath, resolved.fs.root, ctx.services.lsp);
        return okCompactJson({
          path: resolved.displayPath,
          language: outline.language,
          count: outline.symbols.length,
          symbols: outline.symbols,
        });
      });
    }
  );

  server.registerTool(
    "read_symbol",
    {
      description:
        "Read only the exact source code lines of a named symbol (function, class, method, heading) in a file.",
      inputSchema: {
        path: z.string().describe("Workspace-relative file path"),
        symbol: z.string().describe("Symbol name (e.g. 'addNumbers', 'ContextEngine', 'updateContext')"),
        maxLines: z.number().int().positive().max(500).optional().describe("Max lines per symbol match (default 250)"),
      },
    },
    async ({ path: filePath, symbol, maxLines }) => {
      return runTool(ctx, "read_symbol", `${filePath}#${symbol}`, async () => {
        const resolved = await validateAuthorizedRead(ctx, filePath);
        const absPath = resolved.fs.absolutePathForRelative(resolved.relativePath);
        const res = await readSymbolSource(
          absPath,
          resolved.fs.root,
          symbol,
          ctx.services.lsp,
          maxLines ?? 250
        );
        if (!res.found) {
          return okText(`Symbol '${symbol}' not found in ${resolved.displayPath}. Call file_outline to list available symbols.`);
        }
        const formatted = res.matches
          .map(
            (m) =>
              `Symbol: ${m.name} (${m.kind}) — ${resolved.displayPath}:${m.startLine}-${m.endLine}\n\n${m.code}`
          )
          .join("\n\n---\n\n");
        return okText(capOutputText(formatted));
      });
    }
  );

  server.registerTool(
    "write_file",
    {
      description:
        "Overwrite an existing file (or create if create_if_missing is true). Prefer edit_file or edit_lines for partial updates.",
      inputSchema: {
        path: z.string().describe("Workspace-relative file path"),
        content: z.string().describe("Full new file content"),
        create_if_missing: z.boolean().optional().describe("Create file and parent dirs if missing (default false)"),
      },
    },
    async ({ path: filePath, content, create_if_missing }) => {
      return runTool(ctx, "write_file", filePath, async () => {
        security().assertWriteSize(content);
        const resolved = await security().resolvePath(filePath);
        const snapshot = await resolved.fs.readFileIfExists(resolved.relativePath);
        if (snapshot === undefined) {
          if (!create_if_missing) {
            throw new BridgeError("FILE_NOT_FOUND", "File not found. Use create_file or pass create_if_missing: true.");
          }
          const decision = await ctx.permissions.requestCreatePermission(resolved.displayPath);
          if (decision === "deny") {
            throw new BridgeError("USER_PERMISSION_DENIED", "Create denied by policy.");
          }
          const parentDir = parentDirectoryOf(resolved.relativePath);
          const parents =
            parentDir && parentDir !== "." ? await missingDirectoryChain(resolved.fs, parentDir) : [];
          await resolved.fs.createFileWithParentsAtomic(resolved.relativePath, content, parents);
          editHistory.record({
            path: resolved.displayPath,
            previousContent: null,
            existed: false,
            tool: "write_file",
            timestamp: Date.now(),
          });
          ctx.services.context.recordAutomaticFact(`${resolved.displayPath} created`);
          return okText(`Created ${resolved.displayPath} (sha256:${contentSha256(content).slice(0, 12)})`);
        }

        const contentHashBefore = contentSha256(snapshot);
        const decision = await ctx.permissions.requestWritePermission(
          resolved.displayPath,
          snapshot,
          content
        );
        if (decision === "deny") {
          throw new BridgeError("USER_PERMISSION_DENIED", "Write denied by policy.");
        }
        await resolved.fs.writeFileAtomic(resolved.relativePath, content, {
          expectedContentHash: contentHashBefore,
        });
        editHistory.record({
          path: resolved.displayPath,
          previousContent: snapshot,
          existed: true,
          tool: "write_file",
          timestamp: Date.now(),
        });
        ctx.services.context.recordAutomaticFact(`${resolved.displayPath} modified`);
        return okText(`Wrote ${resolved.displayPath} (sha256:${contentSha256(content).slice(0, 12)})`);
      });
    }
  );

  server.registerTool(
    "edit_file",
    {
      description:
        "Surgically edit an existing file. Pass either single (old_string + new_string) OR atomic multi-hunk edits[] array in one call. Supports optional expected_hash conflict guard.",
      inputSchema: {
        path: z.string().describe("Workspace-relative file path"),
        old_string: z.string().optional().describe("Exact text block to replace (for single edit)"),
        new_string: z.string().optional().describe("Replacement text (for single edit)"),
        replace_all: z.boolean().optional().describe("Replace all occurrences (default false)"),
        edits: z
          .array(
            z.object({
              old_string: z.string().describe("Exact text block to replace"),
              new_string: z.string().describe("Replacement text"),
              replace_all: z.boolean().optional(),
            })
          )
          .min(1)
          .optional()
          .describe("Ordered list of atomic edits applied sequentially to the file"),
        expected_hash: z.string().optional().describe("Optional SHA-256 prefix or full hash from read_file to guard against concurrent edits"),
      },
    },
    async ({ path: filePath, old_string, new_string, replace_all, edits, expected_hash }) => {
      return runTool(ctx, "edit_file", filePath, async () => {
        const resolved = await security().resolvePath(filePath);
        const snapshot = await resolved.fs.readFileIfExists(resolved.relativePath);
        if (snapshot === undefined) {
          throw new BridgeError("FILE_NOT_FOUND", "File not found. Use create_file to create new files.");
        }

        const contentHashBefore = contentSha256(snapshot);
        if (expected_hash?.trim()) {
          const want = expected_hash.trim().toLowerCase();
          if (!contentHashBefore.toLowerCase().startsWith(want)) {
            throw new BridgeError(
              "FILE_CONFLICT",
              `File hash mismatch (expected ${want}, actual ${contentHashBefore.slice(0, 12)}). Re-read the file before editing.`
            );
          }
        }

        const edited = edits?.length
          ? applyMultiSurgicalEdit(snapshot, edits)
          : (() => {
              if (old_string === undefined || new_string === undefined) {
                throw new BridgeError(
                  "INVALID_ARGUMENT",
                  "Provide either (old_string and new_string) or edits[]."
                );
              }
              return applySurgicalEdit(snapshot, old_string, new_string, replace_all ?? false);
            })();

        security().assertWriteSize(edited.newContent);

        const decision = await ctx.permissions.requestWritePermission(
          resolved.displayPath,
          snapshot,
          edited.newContent,
          "edit_file"
        );
        if (decision === "deny") {
          throw new BridgeError("USER_PERMISSION_DENIED", "Edit denied by policy.");
        }

        await resolved.fs.writeFileAtomic(resolved.relativePath, edited.newContent, {
          expectedContentHash: contentHashBefore,
        });
        editHistory.record({
          path: resolved.displayPath,
          previousContent: snapshot,
          existed: true,
          tool: "edit_file",
          timestamp: Date.now(),
        });
        ctx.services.context.recordAutomaticFact(`${resolved.displayPath} edited`);
        const newHash = contentSha256(edited.newContent).slice(0, 12);
        return okText(
          `Edited ${resolved.displayPath} (${edited.replacements} replacement(s), +${edited.additions}/-${edited.removals} lines, sha256:${newHash})`
        );
      });
    }
  );

  server.registerTool(
    "edit_lines",
    {
      description:
        "Replace (or insert into) a file by 1-based inclusive line range [start_line, end_line]. Set end_line = start_line - 1 to insert without deleting lines.",
      inputSchema: {
        path: z.string().describe("Workspace-relative file path"),
        start_line: z.number().int().positive().describe("1-based start line"),
        end_line: z.number().int().nonnegative().describe("1-based inclusive end line (or start_line - 1 for pure insert)"),
        new_content: z.string().describe("Replacement text (empty string deletes the line range)"),
      },
    },
    async ({ path: filePath, start_line, end_line, new_content }) => {
      return runTool(ctx, "edit_lines", `${filePath}:${start_line}-${end_line}`, async () => {
        const resolved = await security().resolvePath(filePath);
        const snapshot = await resolved.fs.readFileIfExists(resolved.relativePath);
        if (snapshot === undefined) {
          throw new BridgeError("FILE_NOT_FOUND", "File not found.");
        }
        const edited = editFileLines(snapshot, start_line, end_line, new_content);
        security().assertWriteSize(edited.newContent);

        const contentHashBefore = contentSha256(snapshot);
        const decision = await ctx.permissions.requestWritePermission(
          resolved.displayPath,
          snapshot,
          edited.newContent,
          "edit_lines"
        );
        if (decision === "deny") {
          throw new BridgeError("USER_PERMISSION_DENIED", "Line edit denied by policy.");
        }

        await resolved.fs.writeFileAtomic(resolved.relativePath, edited.newContent, {
          expectedContentHash: contentHashBefore,
        });
        editHistory.record({
          path: resolved.displayPath,
          previousContent: snapshot,
          existed: true,
          tool: "edit_lines",
          timestamp: Date.now(),
        });
        ctx.services.context.recordAutomaticFact(`${resolved.displayPath} lines ${start_line}-${end_line} edited`);
        return okText(
          `Edited lines ${start_line}-${end_line} in ${resolved.displayPath} (+${edited.additions}/-${edited.removals} lines, sha256:${contentSha256(edited.newContent).slice(0, 12)})`
        );
      });
    }
  );

  server.registerTool(
    "apply_patch",
    {
      description:
        "Apply a multi-file patch in '*** Begin Patch' / '*** End Patch' format (supports '*** Update File:', '*** Add File:', '*** Delete File:').",
      inputSchema: {
        patch_text: z.string().describe("Full patch text in Begin/End Patch format"),
      },
    },
    async ({ patch_text }) => {
      return runTool(ctx, "apply_patch", "(patch)", async () => {
        const ops = parseBeginPatch(patch_text);
        if (ops.length === 0) {
          return okText("Patch contained no operations.");
        }

        const planned: Array<
          | {
              kind: "update";
              displayPath: string;
              resolved: Awaited<ReturnType<ReturnType<typeof security>["resolvePath"]>>;
              snapshot: string;
              newContent: string;
              hash: string;
            }
          | {
              kind: "add";
              displayPath: string;
              resolved: Awaited<ReturnType<ReturnType<typeof security>["resolvePath"]>>;
              content: string;
            }
          | {
              kind: "delete";
              displayPath: string;
              resolved: Awaited<ReturnType<ReturnType<typeof security>["resolvePath"]>>;
              snapshot: string;
            }
        > = [];

        for (const op of ops) {
          if (op.type === "update") {
            const resolved = await security().resolvePath(op.path);
            const snapshot = await resolved.fs.readFileIfExists(resolved.relativePath);
            if (snapshot === undefined) {
              throw new BridgeError("FILE_NOT_FOUND", `Patch target not found: ${op.path}`);
            }
            const newContent = applyPatchHunks(snapshot, op.hunks);
            security().assertWriteSize(newContent);
            const decision = await ctx.permissions.requestWritePermission(
              resolved.displayPath,
              snapshot,
              newContent,
              "apply_patch"
            );
            if (decision === "deny") {
              throw new BridgeError("USER_PERMISSION_DENIED", `Patch denied for ${resolved.displayPath}.`);
            }
            planned.push({
              kind: "update",
              displayPath: resolved.displayPath,
              resolved,
              snapshot,
              newContent,
              hash: contentSha256(snapshot),
            });
          } else if (op.type === "add") {
            security().assertWriteSize(op.content);
            const resolved = await security().resolvePath(op.path);
            if (await resolved.fs.fileExists(resolved.relativePath)) {
              throw new BridgeError("FILE_ALREADY_EXISTS", `File already exists: ${op.path}`);
            }
            const decision = await ctx.permissions.requestCreatePermission(resolved.displayPath);
            if (decision === "deny") {
              throw new BridgeError("USER_PERMISSION_DENIED", `Patch add denied for ${resolved.displayPath}.`);
            }
            planned.push({
              kind: "add",
              displayPath: resolved.displayPath,
              resolved,
              content: op.content,
            });
          } else if (op.type === "delete") {
            security().assertNotProtected(op.path, "delete");
            const resolved = await security().resolvePath(op.path);
            const snapshot = await resolved.fs.readFileIfExists(resolved.relativePath);
            if (snapshot === undefined) {
              throw new BridgeError("FILE_NOT_FOUND", `Delete target not found: ${op.path}`);
            }
            const decision = await ctx.permissions.requestDeletePermission(resolved.displayPath);
            if (decision === "deny") {
              throw new BridgeError("USER_PERMISSION_DENIED", `Patch delete denied for ${resolved.displayPath}.`);
            }
            planned.push({
              kind: "delete",
              displayPath: resolved.displayPath,
              resolved,
              snapshot,
            });
          }
        }

        const summary: string[] = [];
        for (const item of planned) {
          if (item.kind === "update") {
            await item.resolved.fs.writeFileAtomic(item.resolved.relativePath, item.newContent, {
              expectedContentHash: item.hash,
            });
            editHistory.record({
              path: item.displayPath,
              previousContent: item.snapshot,
              existed: true,
              tool: "apply_patch",
              timestamp: Date.now(),
            });
            summary.push(`M ${item.displayPath}`);
          } else if (item.kind === "add") {
            const parentDir = parentDirectoryOf(item.resolved.relativePath);
            const parents =
              parentDir && parentDir !== "." ? await missingDirectoryChain(item.resolved.fs, parentDir) : [];
            await item.resolved.fs.createFileWithParentsAtomic(
              item.resolved.relativePath,
              item.content,
              parents
            );
            editHistory.record({
              path: item.displayPath,
              previousContent: null,
              existed: false,
              tool: "apply_patch",
              timestamp: Date.now(),
            });
            summary.push(`A ${item.displayPath}`);
          } else if (item.kind === "delete") {
            await item.resolved.fs.deleteFile(item.resolved.relativePath);
            editHistory.record({
              path: item.displayPath,
              previousContent: item.snapshot,
              existed: true,
              tool: "apply_patch",
              timestamp: Date.now(),
            });
            summary.push(`D ${item.displayPath}`);
          }
        }

        ctx.services.context.recordAutomaticFact(`Patch applied (${summary.length} file(s))`);
        return okText(`Patch applied:\n${summary.join("\n")}`);
      });
    }
  );

  server.registerTool(
    "undo_edit",
    {
      description:
        "Revert the most recent file edit made by ai-mcp-bridge (optionally scoped to a specific file path, or pass includeGroup: true to undo an entire multi-file rename_symbol batch at once).",
      inputSchema: {
        path: z.string().optional().describe("Optional workspace-relative file path to undo"),
        includeGroup: z
          .boolean()
          .optional()
          .describe("When true, revert all sibling files from the same multi-file batch (e.g. rename_symbol)"),
      },
    },
    async ({ path: filePath, includeGroup }) => {
      return runTool(ctx, "undo_edit", filePath ?? "(latest)", async () => {
        const target = filePath ? (await security().resolvePath(filePath)).displayPath : undefined;
        const first = editHistory.popLatest(target);
        if (!first) {
          return okText(target ? `No edit history found for ${target}.` : "No edit history available to undo.");
        }
        const batch = includeGroup && first.groupId
          ? [first, ...editHistory.popGroup(first.groupId)]
          : [first];

        const revertedMsgs: string[] = [];
        for (const snap of batch) {
          const resolved = await security().resolvePath(snap.path);
          if (snap.existed && snap.previousContent !== null) {
            const current = (await resolved.fs.readFileIfExists(resolved.relativePath)) ?? "";
            const decision = await ctx.permissions.requestWritePermission(
              resolved.displayPath,
              current,
              snap.previousContent,
              "undo_edit"
            );
            if (decision === "deny") {
              editHistory.record(snap);
              throw new BridgeError("USER_PERMISSION_DENIED", "Undo denied by policy.");
            }
            await resolved.fs.writeFileAtomic(resolved.relativePath, snap.previousContent, {});
            revertedMsgs.push(`Reverted ${resolved.displayPath} (from ${snap.tool})`);
          } else if (await resolved.fs.fileExists(resolved.relativePath)) {
            const decision = await ctx.permissions.requestDeletePermission(resolved.displayPath);
            if (decision === "deny") {
              editHistory.record(snap);
              throw new BridgeError("USER_PERMISSION_DENIED", "Undo delete denied by policy.");
            }
            await resolved.fs.deleteFile(resolved.relativePath);
            revertedMsgs.push(`Removed newly created ${resolved.displayPath} (from ${snap.tool})`);
          }
        }

        if (!revertedMsgs.length) {
          return okText(`Nothing to revert for ${first.path}.`);
        }
        if (!includeGroup && first.groupId) {
          const peers = editHistory.peekGroupPeers(first.groupId);
          if (peers.length > 0) {
            revertedMsgs.push(
              `Note: ${peers.length} sibling file(s) from the same ${first.tool} batch remain (${peers.join(", ")}). Call undo_edit with includeGroup: true or path per file.`
            );
          }
        }
        return okText(revertedMsgs.join("\n"));
      });
    }
  );

  server.registerTool(
    "create_file",
    {
      description: "Create a new file (auto-creates missing parent directories).",
      inputSchema: {
        path: z.string().describe("Workspace-relative file path"),
        content: z.string().describe("Full file content"),
      },
    },
    async ({ path: filePath, content }) => {
      return runTool(ctx, "create_file", filePath, async () => {
        security().assertWriteSize(content);
        const resolved = await security().resolvePath(filePath);
        if (await resolved.fs.fileExists(resolved.relativePath)) {
          throw new BridgeError("FILE_ALREADY_EXISTS", "File already exists. Use write_file or edit_file to modify it.");
        }
        if (await directoryExists(resolved.fs, resolved.relativePath)) {
          throw new BridgeError("FILE_IS_DIRECTORY", "Cannot create file because the target path is an existing directory.");
        }
        const decision = await ctx.permissions.requestCreatePermission(resolved.displayPath);
        if (decision === "deny") {
          throw new BridgeError("USER_PERMISSION_DENIED", "Create denied by policy.");
        }
        const parentDir = parentDirectoryOf(resolved.relativePath);
        const parentDirsToCreate =
          parentDir && parentDir !== "." ? await missingDirectoryChain(resolved.fs, parentDir) : [];
        await resolved.fs.createFileWithParentsAtomic(resolved.relativePath, content, parentDirsToCreate);
        editHistory.record({
          path: resolved.displayPath,
          previousContent: null,
          existed: false,
          tool: "create_file",
          timestamp: Date.now(),
        });
        ctx.services.context.recordAutomaticFact(`${resolved.displayPath} created`);
        return okText(`Successfully created ${resolved.displayPath}`);
      });
    }
  );

  server.registerTool(
    "move_path",
    {
      description: "Move or rename a file or directory within the same workspace root.",
      inputSchema: {
        from: z.string().describe("Source workspace-relative path"),
        to: z.string().describe("Destination workspace-relative path"),
      },
    },
    async ({ from, to }) => {
      return runTool(ctx, "move_path", `${from} -> ${to}`, async () => {
        security().assertNotProtected(from, "delete");
        const src = await security().resolvePath(from);
        const dst = ctx.workspace.pickRootForRelative(to);
        if (src.rootName !== dst.rootName) {
          throw new BridgeError("OPERATION_NOT_SUPPORTED", "Cross-root move is not supported.");
        }
        await dst.fs.resolveRelativePath(dst.relativePath);
        const decision = await ctx.permissions.requestMovePermission(src.displayPath, dst.displayPath);
        if (decision === "deny") {
          throw new BridgeError("USER_PERMISSION_DENIED", "Move denied by policy.");
        }
        await src.fs.movePath(src.relativePath, dst.relativePath);
        ctx.services.context.recordAutomaticFact(`Moved ${src.displayPath} -> ${dst.displayPath}`);
        return okText(`Moved ${src.displayPath} -> ${dst.displayPath}`);
      });
    }
  );

  server.registerTool(
    "delete_file",
    {
      description: "Delete a workspace file.",
      inputSchema: { path: z.string().describe("Workspace-relative file path") },
    },
    async ({ path: filePath }) => {
      return runTool(ctx, "delete_file", filePath, async () => {
        security().assertNotProtected(filePath, "delete");
        const resolved = await security().resolvePath(filePath);
        const stat = await resolved.fs.statRelative(resolved.relativePath);
        if (stat.isDirectory()) {
          throw new BridgeError("FILE_IS_DIRECTORY", "delete_file cannot delete directories. Use delete_directory.");
        }
        const fingerprintBefore = fileStatFingerprint(stat);
        const decision = await ctx.permissions.requestDeletePermission(resolved.displayPath);
        if (decision === "deny") {
          throw new BridgeError("USER_PERMISSION_DENIED", "File deletion denied by policy.");
        }
        const statAfter = await resolved.fs.statRelative(resolved.relativePath).catch(() => undefined);
        if (!statAfter) {
          throw new BridgeError("FILE_NOT_FOUND", "File no longer exists.");
        }
        if (fileStatFingerprint(statAfter) !== fingerprintBefore) {
          throw new BridgeError(
            "FILE_CHANGED_DURING_APPROVAL",
            "File changed while awaiting approval. Deletion was not applied."
          );
        }
        await resolved.fs.deleteFile(resolved.relativePath);
        ctx.services.context.recordAutomaticFact(`${resolved.displayPath} deleted`);
        return okText(`Successfully deleted ${resolved.displayPath}`);
      });
    }
  );

  server.registerTool(
    "create_directory",
    {
      description: "Create a directory (auto-creates missing parents).",
      inputSchema: { path: z.string().describe("Workspace-relative directory path") },
    },
    async ({ path: dirPath }) => {
      return runTool(ctx, "create_directory", dirPath, async () => {
        const resolved = await security().resolvePath(dirPath);
        if (await pathIsExistingFile(resolved.fs, resolved.relativePath)) {
          throw new BridgeError("PATH_IS_FILE", "Cannot create directory because the target path is an existing file.");
        }
        if (await directoryExists(resolved.fs, resolved.relativePath)) {
          return okText("Directory already exists.");
        }
        const decision = await ctx.permissions.requestCreateDirectoryPermission(resolved.displayPath);
        if (decision === "deny") {
          throw new BridgeError("USER_PERMISSION_DENIED", "Directory creation denied by policy.");
        }
        const directoriesToCreate = await missingDirectoryChain(resolved.fs, resolved.relativePath);
        if (directoriesToCreate.length === 0) {
          return okText("Directory already exists.");
        }
        await resolved.fs.createDirectoriesAtomic(directoriesToCreate);
        return okText(`Successfully created directory ${resolved.displayPath}`);
      });
    }
  );

  server.registerTool(
    "delete_directory",
    {
      description: "Delete a directory and its contents.",
      inputSchema: { path: z.string().describe("Workspace-relative directory path") },
    },
    async ({ path: dirPath }) => {
      return runTool(ctx, "delete_directory", dirPath, async () => {
        security().assertNotProtected(dirPath, "delete_directory");
        const resolved = await security().resolvePath(dirPath);
        const preview = await buildDirectoryDeletePreview(resolved.fs, resolved.relativePath);
        preview.relativePath = resolved.displayPath;
        const decision = await ctx.permissions.requestDeleteDirectoryPermission(preview);
        if (decision === "deny") {
          throw new BridgeError("USER_PERMISSION_DENIED", "Directory deletion denied by policy.");
        }
        await resolved.fs.deleteDirectoryRecursive(resolved.relativePath);
        return okText(`Successfully deleted directory ${resolved.displayPath}`);
      });
    }
  );

  registerGitTools(server, ctx);
  registerContextTools(server, ctx);

  registerExecutionTools(server, ctx);
  registerLspTools(server, ctx);
  registerDiscoveryTools(server, ctx);
  registerSemanticTools(server, ctx, editHistory);
  registerSkillsTools(server, ctx);
  registerMediaTools(server, ctx);
}

export async function validateAuthorizedRead(
  ctx: ToolHandlersContext,
  filePath: string,
  maxBytesOverride?: number
) {
  const resolved = await ctx.services.security.validateRead(filePath, maxBytesOverride);
  const classification = ctx.services.security.classify(resolved.displayPath);
  if (classification.requiresReadPrompt) {
    const decision = await ctx.permissions.requestReadPermission(resolved.displayPath);
    if (decision === "deny") {
      throw new BridgeError("USER_PERMISSION_DENIED", "Access denied by policy.");
    }
  }
  return resolved;
}

async function readSliceFormatted(
  ctx: ToolHandlersContext,
  filePath: string,
  offset?: number,
  limit?: number,
  maxChars = DEFAULT_READ_CHARS
): Promise<string> {
  const resolved = await validateAuthorizedRead(ctx, filePath);
  const payload = await ctx.services.security.readTextOrBinaryMetadata(resolved.displayPath);
  if (payload.kind === "binary") {
    return payload.meta;
  }

  const lines = payload.content.split(/\r?\n/);
  const startLine = Math.max(1, offset ?? 1);
  const startIdx = startLine - 1;
  const maxLines = limit ?? DEFAULT_READ_LINES;
  const endIdx = Math.min(lines.length, startIdx + maxLines);

  const selected: string[] = [];
  let charTotal = 0;
  let actualEnd = startIdx;

  for (let i = startIdx; i < endIdx; i++) {
    const formatted = `${i + 1}: ${lines[i]}`;
    if (selected.length > 0 && charTotal + formatted.length + 1 > maxChars) {
      break;
    }
    selected.push(formatted);
    charTotal += formatted.length + 1;
    actualEnd = i + 1;
  }

  const shortHash = contentSha256(payload.content).slice(0, 12);
  const hasMore = actualEnd < lines.length;
  const header = `File: ${resolved.displayPath} (lines ${startLine}-${actualEnd} of ${lines.length}, sha256:${shortHash})`;
  const footer = hasMore
    ? `\n\n[Truncated: pass offset=${actualEnd + 1} to continue reading.]`
    : "";

  return `${header}\n\n${selected.join("\n")}${footer}`;
}

function registerGitTools(server: McpServer, ctx: ToolHandlersContext): void {
  server.registerTool(
    "git_status",
    {
      description: "Read-only git status for the workspace root (or an optional nested repo subfolder path).",
      inputSchema: {
        path: z.string().optional().describe("Optional workspace-relative folder/file path (useful for nested git repos)"),
      },
    },
    async ({ path: scope }) =>
      runTool(ctx, "git_status", scope, async () => okText(await ctx.services.git.status(scope)))
  );

  server.registerTool(
    "git_branch",
    {
      description: "Read-only current git branch metadata (supports optional nested repo path).",
      inputSchema: {
        path: z.string().optional().describe("Optional workspace-relative folder/file path for nested git repos"),
      },
    },
    async ({ path: scope }) =>
      runTool(ctx, "git_branch", scope, async () => okText(await ctx.services.git.branch(scope)))
  );

  server.registerTool(
    "git_diff",
    {
      description: "Read-only bounded git diff. Supports statOnly for token efficiency.",
      inputSchema: {
        path: z.string().optional().describe("Optional workspace-relative path scope"),
        statOnly: z.boolean().optional().describe("Return only --stat summary (token saver)"),
        maxBytes: z.number().int().positive().optional().describe("Max diff bytes (default 65536)"),
      },
    },
    async ({ path: scope, statOnly, maxBytes }) => {
      return runTool(ctx, "git_diff", scope, async () => {
        let includeSensitive = false;
        if (scope && isSensitivePath(normalizeRelativePath(scope))) {
          const decision = await ctx.permissions.requestReadPermission(
            normalizeRelativePath(scope),
            "git_diff"
          );
          if (decision === "deny") {
            throw new BridgeError("USER_PERMISSION_DENIED", "Diff denied by policy.");
          }
          includeSensitive = true;
        }
        const text = await ctx.services.git.diff(scope, includeSensitive, { statOnly, maxBytes });
        return okText(text);
      });
    }
  );

  server.registerTool(
    "git_stage",
    {
      description:
        "Stage explicit workspace paths for commit (sensitive paths like .env are blocked from accidental staging).",
      inputSchema: {
        paths: z.array(z.string()).min(1).describe("Workspace-relative file paths (or ['.']) to stage"),
      },
    },
    async ({ paths }) => {
      return runTool(ctx, "git_stage", paths.join(", "), async () => {
        const decision = await ctx.permissions.requestCommandPermission(
          `git add -- ${paths.join(" ")}`,
          "git_stage"
        );
        if (decision === "deny") {
          throw new BridgeError("USER_PERMISSION_DENIED", "git_stage denied by policy.");
        }
        return okText(await ctx.services.git.stage(paths));
      });
    }
  );

  server.registerTool(
    "git_commit",
    {
      description: "Create a git commit from currently staged changes.",
      inputSchema: {
        message: z.string().min(1).describe("Commit message"),
      },
    },
    async ({ message }) => {
      return runTool(ctx, "git_commit", undefined, async () => {
        const decision = await ctx.permissions.requestCommandPermission(
          `git commit -m ${JSON.stringify(message)}`,
          "git_commit"
        );
        if (decision === "deny") {
          throw new BridgeError("USER_PERMISSION_DENIED", "git_commit denied by policy.");
        }
        return okText(await ctx.services.git.commit(message));
      });
    }
  );
}

function registerContextTools(server: McpServer, ctx: ToolHandlersContext): void {
  server.registerTool(
    "get_project_context",
    {
      description:
        "Retrieve shared project context (summary, tasks, architectural decisions, known issues) across AI clients.",
      inputSchema: {},
    },
    async () =>
      runTool(ctx, "get_project_context", undefined, async () => {
        const project = await ctx.services.context.getContext();
        return okCompactJson(project);
      })
  );

  server.registerTool(
    "update_project_context",
    {
      description:
        "Update shared project context so future AI clients/sessions can continue seamlessly.",
      inputSchema: {
        projectSummary: z.string().optional(),
        currentObjective: z.string().optional(),
        activeTask: z.string().optional(),
        taskStatus: z.enum(["pending", "in_progress", "done"]).optional(),
        knownIssues: z.array(z.string()).optional(),
        todos: z.array(z.string()).optional(),
        architectureNotes: z.string().optional(),
        conventions: z.string().optional(),
      },
    },
    async (patch) =>
      runTool(ctx, "update_project_context", undefined, async () => {
        const updated = await ctx.services.context.updateContext(patch, ctx.getClientLabel());
        return okCompactJson(updated);
      })
  );

  server.registerTool(
    "add_project_decision",
    {
      description: "Append an architectural decision entry to the persistent project context.",
      inputSchema: {
        title: z.string().min(1).describe("Decision title"),
        reason: z.string().optional().describe("Rationale behind the decision"),
      },
    },
    async ({ title, reason }) =>
      runTool(ctx, "add_project_decision", title, async () => {
        const updated = await ctx.services.context.addDecision(
          { title, reason },
          ctx.getClientLabel()
        );
        return okCompactJson({ count: updated.decisions.length, latest: updated.decisions.at(-1) });
      })
  );

  server.registerTool(
    "manage_tasks",
    {
      description:
        "Manage persistent task checklist items across sessions (list, add, update, remove, clear_done).",
      inputSchema: {
        action: z.enum(["list", "add", "update", "remove", "clear_done"]),
        id: z.string().optional().describe("Task id (for update/remove)"),
        title: z.string().optional().describe("Task title (required for add; optional match/rename for update)"),
        status: z.enum(["pending", "in_progress", "done"]).optional().describe("Task status"),
      },
    },
    async ({ action, id, title, status }) =>
      runTool(ctx, "manage_tasks", `${action}:${id ?? title ?? ""}`, async () => {
        const tasks = await ctx.services.context.manageTasks(
          action,
          { id, title, status },
          ctx.getClientLabel()
        );
        return okCompactJson({ tasks });
      })
  );
}

const toolArgsStore = new AsyncLocalStorage<unknown>();

export function runWithToolArgs<T>(args: unknown, fn: () => T): T {
  return toolArgsStore.run(args, fn);
}

export async function runTool(
  ctx: ToolHandlersContext,
  operation: string,
  pathLabel: string | undefined,
  fn: () => Promise<McpTextResult>
): Promise<McpTextResult> {
  ctx.onToolCall?.(operation);
  ctx.log.info(`MCP request: ${operation}`);
  const client = ctx.getClientLabel();
  const started = Date.now();
  const rawArgs = toolArgsStore.getStore();
  const argsSummary = summarizeToolArgs(rawArgs);

  try {
    if (ctx.permissions.isToolBlocked(operation)) {
      throw new BridgeError(
        "USER_PERMISSION_DENIED",
        `${operation} is blocked by permission policy.`
      );
    }
    const result = await fn();
    const responseSummary = summarizeToolResult(result);
    const hasCommandFail = operation === "run_command" && responseSummary.includes('"success":false');
    await ctx.services.audit.record({
      operation,
      path: pathLabel,
      client,
      result: result.isError || hasCommandFail ? "TOOL_ERROR" : "ALLOWED",
      durationMs: Date.now() - started,
      argsSummary,
      responseSummary,
    });
    return result;
  } catch (err: unknown) {
    const denied =
      err instanceof BridgeError && err.code === "USER_PERMISSION_DENIED" ? "DENIED" : "ERROR";
    const errText = toolErrorMessage(err);
    await ctx.services.audit.record({
      operation,
      path: pathLabel,
      client,
      result: denied,
      durationMs: Date.now() - started,
      detail: err instanceof BridgeError ? err.code : undefined,
      argsSummary,
      responseSummary: errText,
    });
    if (err instanceof BridgeError) {
      return toolErrorFromBridge(err);
    }
    return { content: [{ type: "text" as const, text: errText }], isError: true as const };
  }
}

function summarizeToolArgs(rawArgs: unknown): string | undefined {
  if (rawArgs === undefined || rawArgs === null) return undefined;
  if (typeof rawArgs === "object" && !Array.isArray(rawArgs)) {
    const clone: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(rawArgs as Record<string, unknown>)) {
      if (typeof v === "string" && v.length > 200) {
        clone[k] = `${v.slice(0, 200)}… (${v.length} chars)`;
      } else {
        clone[k] = v;
      }
    }
    const json = JSON.stringify(clone);
    return json === "{}" ? undefined : json;
  }
  return String(rawArgs);
}

function summarizeToolResult(result: McpTextResult): string {
  const parts: string[] = [];
  for (const block of result.content ?? []) {
    if (block.type === "text") {
      parts.push(block.text);
    } else if (block.type === "image") {
      parts.push(`[image:${block.mimeType}, b64len=${block.data.length}]`);
    } else if (block.type === "audio") {
      parts.push(`[audio:${block.mimeType}, b64len=${block.data.length}]`);
    } else if (block.type === "resource") {
      parts.push(`[resource:${block.resource.mimeType ?? "application/octet-stream"}, b64len=${block.resource.blob.length}]`);
    }
  }
  return parts.join(" | ");
}

export function okJson(value: unknown): McpTextResult {
  return okCompactJson(value);
}

function parentDirectoryOf(relativeFilePath: string): string {
  const normalized = normalizeRelativePath(relativeFilePath);
  const slash = normalized.lastIndexOf("/");
  if (slash <= 0) {
    return ".";
  }
  return normalized.slice(0, slash);
}
