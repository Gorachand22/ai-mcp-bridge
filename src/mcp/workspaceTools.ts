/** Read-side workspace tools: listing, reading, globbing, searching and outlines. */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { BridgeError, toolErrorMessage } from "../core/errors.js";
import { contentSha256 } from "../filesystem/contentHash.js";
import { searchInWorkspace, summarizeSearchByFile } from "../workspace/search.js";
import { globWorkspaceFiles } from "../workspace/glob.js";
import { listWorkspaceDir } from "../workspace/listDir.js";
import { getFileOutline, readSymbolSource } from "../workspace/outline.js";
import {
  isSensitiveDirectoryPath,
  isSensitivePath,
  normalizeRelativePath,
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
