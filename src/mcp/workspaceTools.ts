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
      description: "Read a file with line numbers. Default window: 400 lines / 32KB; use offset/limit for slices.",
      inputSchema: {
        path: z.string(),
        offset: z.number().int().positive().optional().describe("Default 1"),
        limit: z.number().int().positive().optional().describe("Default 400"),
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
    "read_files",
    {
      description: "Read up to 10 file slices in one call (64KB total).",
      inputSchema: {
        files: z
          .array(
            z.object({
              path: z.string(),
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
      description: "Find files by glob (e.g. 'src/**/*.ts'), newest first.",
      inputSchema: {
        pattern: z.string().describe("e.g. src/**/*.ts"),
        path: z.string().optional().describe("Scope"),
        exclude: z.string().optional().describe("Glob to exclude"),
        maxResults: z.number().int().positive().optional().describe("Default 200"),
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
      description: "Search file contents (text or regex). filesOnly: true lists matching files only (cheapest).",
      inputSchema: {
        query: z.string().describe("Text or regex"),
        path: z.string().optional().describe("Scope"),
        isRegex: z.boolean().optional().describe("Regex"),
        caseSensitive: z.boolean().optional().describe("Default true"),
        include: z.string().optional().describe("Glob filter"),
        exclude: z.string().optional().describe("Glob to exclude"),
        filesOnly: z.boolean().optional().describe("Only file paths + counts"),
        contextLines: z.number().int().min(0).max(5).optional().describe("Context lines"),
        maxResults: z.number().int().positive().optional().describe("Default 200"),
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
      description: "Outline functions/classes/headings with line ranges without reading the file (TS/JS, Python, Go, Rust, Java, C, Markdown, JSON).",
      inputSchema: {
        path: z.string(),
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
      description: "Read only the source of a named symbol in a file.",
      inputSchema: {
        path: z.string(),
        symbol: z.string().describe("Symbol name"),
        maxLines: z.number().int().positive().max(500).optional().describe("Default 250"),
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
