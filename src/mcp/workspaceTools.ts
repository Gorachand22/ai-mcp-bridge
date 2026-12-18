/** Read-side workspace tools: listing, reading, globbing, searching and outlines. */
import * as path from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { BridgeError, toolErrorMessage } from "../core/errors.js";
import { contentSha256 } from "../filesystem/contentHash.js";
import { searchInWorkspace, summarizeSearchByFile } from "../workspace/search.js";
import { globWorkspaceFiles } from "../workspace/glob.js";
import { listWorkspaceDir } from "../workspace/listDir.js";
import { getFileOutline } from "../workspace/outline.js";
import { toDisplayAbsolutePath } from "../security/externalAccess.js";
import {
  isSensitiveDirectoryPath,
  isSensitivePath,
} from "../security/sensitivePathDetector.js";
import { capOutputText, okCompactJson, okText } from "./response.js";
import { runTool, validateAuthorizedRead, type ToolHandlersContext } from "./toolRuntime.js";

const DEFAULT_READ_LINES = 400;
const DEFAULT_READ_CHARS = 32_768;
const MAX_BATCH_READ_FILES = 10;
const MAX_BATCH_READ_CHARS = 65_536;

export function registerWorkspaceReadTools(server: McpServer, ctx: ToolHandlersContext): void {
  const security = () => ctx.services.security;

  server.registerTool(
    "list_dir",
    {
      description: "List a directory (type, size, child count). node_modules, .git etc. are skipped.",
      inputSchema: {
        path: z.string().optional().describe("Workspace-relative directory path (default '.')"),
        depth: z.number().int().min(1).max(4).optional().describe("1-4 (default 1)"),
        includeHidden: z.boolean().optional().describe("Include dotfiles"),
        maxEntries: z.number().int().positive().max(500).optional().describe("Max entries (default 200)"),
      },
    },
    async ({ path: dirPath, depth, includeHidden, maxEntries }) => {
      return runTool(ctx, "list_dir", dirPath ?? ".", async () => {
        const target = dirPath?.trim() || ".";
        const picked = await security().resolvePath(target, "read");
        if (isSensitivePath(picked.displayPath) || isSensitiveDirectoryPath(picked.displayPath)) {
          const decision = await ctx.permissions.requestSensitiveSearchPermission(picked.displayPath);
          if (decision === "deny") {
            throw new BridgeError("USER_PERMISSION_DENIED", "Listing denied by policy.");
          }
        }
        const res = await listWorkspaceDir(picked.fs, picked.relativePath, {
          depth,
          includeHidden,
          maxEntries,
        });
        const formatEntryPath = (entryRel: string): string =>
          picked.isExternal ? toDisplayAbsolutePath(path.resolve(picked.fs.root, entryRel)) : entryRel;
        const lines = res.entries.map((e) => {
          const indent = "  ".repeat(e.depth - 1);
          const display = formatEntryPath(e.path);
          if (e.type === "dir") {
            return `${indent}[DIR]  ${display}/ (${e.children ?? 0} items)`;
          }
          return `${indent}[FILE] ${display} (${e.size ?? 0} B)`;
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
        "Read one file (path) or up to 10 files (files[]). Supports 1-based start_line/end_line (inclusive) or offset/limit. Large unranged code files include a compact symbol outline.",
      inputSchema: {
        path: z.string().optional().describe("Workspace-relative file path (single-file mode)"),
        start_line: z.number().int().positive().optional().describe("1-based inclusive start line"),
        end_line: z.number().int().positive().optional().describe("1-based inclusive end line"),
        offset: z.number().int().positive().optional().describe("1-based start line (alias for start_line; default 1)"),
        limit: z.number().int().positive().optional().describe("Max lines when end_line is omitted (default 400 single, 200 batch)"),
        files: z
          .array(
            z.object({
              path: z.string(),
              start_line: z.number().int().positive().optional(),
              end_line: z.number().int().positive().optional(),
              offset: z.number().int().positive().optional(),
              limit: z.number().int().positive().optional(),
            })
          )
          .min(1)
          .max(MAX_BATCH_READ_FILES)
          .optional()
          .describe("Batch mode: read up to 10 file slices in one call (64KB cap)"),
      },
    },
    async ({ path: filePath, start_line, end_line, offset, limit, files }) => {
      if (files && files.length > 0) {
        return runTool(ctx, "read_file", `${files.length} file(s)`, async () => {
          const blocks: string[] = [];
          let totalChars = 0;

          for (const req of files) {
            if (totalChars >= MAX_BATCH_READ_CHARS) {
              blocks.push(`=== ${req.path} ===\n[Skipped: 64KB batch response cap reached.]`);
              continue;
            }
            try {
              const range = resolveLineRange(req.start_line, req.end_line, req.offset, req.limit ?? 200);
              const remaining = MAX_BATCH_READ_CHARS - totalChars;
              const text = await readSliceFormatted(
                ctx,
                req.path,
                range.offset,
                range.limit,
                Math.min(DEFAULT_READ_CHARS, remaining),
                false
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

      return runTool(ctx, "read_file", filePath ?? "(missing path)", async () => {
        if (!filePath?.trim()) {
          throw new BridgeError("INVALID_ARGUMENT", "Provide path or files[].");
        }
        const unranged =
          start_line === undefined && end_line === undefined && offset === undefined && limit === undefined;
        const range = resolveLineRange(start_line, end_line, offset, limit);
        const formatted = await readSliceFormatted(
          ctx,
          filePath,
          range.offset,
          range.limit,
          DEFAULT_READ_CHARS,
          unranged
        );
        return okText(formatted);
      });
    }
  );

  server.registerTool(
    "search",
    {
      description:
        "Find files by glob pattern OR search file contents by text/regex (query). Pass filesOnly: true with query for matching paths + counts only (cheapest).",
      inputSchema: {
        query: z.string().optional().describe("Text or regex to search inside files"),
        pattern: z.string().optional().describe("Filename glob (e.g. 'src/**/*.ts'), or file filter when combined with query"),
        path: z.string().optional().describe("Workspace-relative folder/file scope"),
        isRegex: z.boolean().optional().describe("Treat query as regex"),
        caseSensitive: z.boolean().optional().describe("Default true"),
        include: z.string().optional().describe("Glob filter for content search"),
        exclude: z.string().optional().describe("Glob to exclude"),
        filesOnly: z.boolean().optional().describe("Content search: return matching file paths + counts only"),
        contextLines: z.number().int().min(0).max(5).optional().describe("Lines of context before/after each match"),
        maxResults: z.number().int().positive().optional().describe("Default 200"),
      },
    },
    async ({
      query,
      pattern,
      path: scopePath,
      isRegex,
      caseSensitive,
      include,
      exclude,
      filesOnly,
      contextLines,
      maxResults,
    }) => {
      if (query !== undefined && query.length > 0) {
        return runTool(ctx, "search", scopePath ?? "(workspace)", async () => {
          let allowSensitive = false;
          const resolvedScope = scopePath ? await security().resolvePath(scopePath, "read") : undefined;
          if (resolvedScope) {
            const sensitiveScope =
              isSensitivePath(resolvedScope.displayPath) ||
              isSensitiveDirectoryPath(resolvedScope.displayPath) ||
              isSensitivePath(resolvedScope.relativePath) ||
              isSensitiveDirectoryPath(resolvedScope.relativePath);
            if (sensitiveScope) {
              const decision = await ctx.permissions.requestSensitiveSearchPermission(
                resolvedScope.displayPath
              );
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
            include: include ?? pattern,
            exclude,
            filesOnly,
            contextLines,
            maxResults,
          };

          const matches: Awaited<ReturnType<typeof searchInWorkspace>> = [];
          if (resolvedScope) {
            const rawMatches = await searchInWorkspace(
              resolvedScope.fs,
              query,
              resolvedScope.relativePath,
              searchOpts
            );
            matches.push(
              ...rawMatches.map((m) =>
                resolvedScope.isExternal
                  ? { ...m, file: toDisplayAbsolutePath(path.resolve(resolvedScope.fs.root, m.file)) }
                  : m
              )
            );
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

      return runTool(ctx, "search", scopePath ?? pattern ?? "(missing)", async () => {
        if (!pattern?.trim()) {
          throw new BridgeError("INVALID_ARGUMENT", "Provide query (content search) or pattern (filename glob).");
        }
        const results: string[] = [];
        let truncated = false;
        if (scopePath) {
          const picked = await security().resolvePath(scopePath, "read");
          const allowSensitiveGlob =
            isSensitivePath(picked.displayPath) ||
            isSensitiveDirectoryPath(picked.displayPath) ||
            isSensitivePath(picked.relativePath) ||
            isSensitiveDirectoryPath(picked.relativePath);
          if (allowSensitiveGlob) {
            const decision = await ctx.permissions.requestSensitiveSearchPermission(picked.displayPath);
            if (decision === "deny") {
              throw new BridgeError("USER_PERMISSION_DENIED", "Search denied by policy.");
            }
          }
          const res = await globWorkspaceFiles(picked.fs, pattern, {
            scopePath: picked.relativePath,
            exclude,
            maxResults,
            allowSensitive: allowSensitiveGlob,
          });
          results.push(
            ...(picked.isExternal
              ? res.files.map((f) => toDisplayAbsolutePath(path.resolve(picked.fs.root, f)))
              : res.files)
          );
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
}

function resolveLineRange(
  startLine?: number,
  endLine?: number,
  offset?: number,
  limit?: number
): { offset?: number; limit?: number } {
  const effectiveStart = startLine ?? offset;
  if (endLine !== undefined) {
    const start = effectiveStart ?? 1;
    if (endLine < start) {
      throw new BridgeError("INVALID_ARGUMENT", `end_line (${endLine}) must be >= start_line (${start}).`);
    }
    return { offset: start, limit: endLine - start + 1 };
  }
  return { offset: effectiveStart, limit };
}

async function readSliceFormatted(
  ctx: ToolHandlersContext,
  filePath: string,
  offset?: number,
  limit?: number,
  maxChars = DEFAULT_READ_CHARS,
  includeLargeOutlineHint = false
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
  let footer = hasMore
    ? `\n\n[Truncated: pass start_line=${actualEnd + 1} (or offset=${actualEnd + 1}) to continue, or start_line/end_line for a target slice.]`
    : "";

  if (includeLargeOutlineHint && hasMore && lines.length > 400 && !isSensitivePath(resolved.displayPath)) {
    const absPath = resolved.fs.absolutePathForRelative(resolved.relativePath);
    const outline = await getFileOutline(absPath, resolved.fs.root, ctx.services.lsp).catch(() => null);
    if (outline && outline.symbols.length > 0) {
      const shown = outline.symbols.slice(0, 25).map((s) => `${s.name} (L${s.line}-${s.endLine})`);
      const extra = outline.symbols.length > 25 ? ` ... (+${outline.symbols.length - 25} more)` : "";
      footer += `\n[Outline (${outline.symbols.length} symbols): ${shown.join(", ")}${extra}]`;
    }
  }

  return `${header}\n\n${selected.join("\n")}${footer}`;
}
