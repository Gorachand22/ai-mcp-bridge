import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { BridgeError } from "../core/errors.js";
import { findSymbolReferences, findSymbolsInWorkspace } from "../semantic/symbolEngine.js";
import { getFileOutline, readSymbolSource } from "../workspace/outline.js";
import { formatLocationList, resolveLspTarget } from "./lspTools.js";
import { capOutputText, okCompactJson, okText } from "./response.js";
import type { ToolHandlersContext } from "./toolRuntime.js";
import { runTool, validateAuthorizedRead } from "./toolRuntime.js";

export function registerSemanticTools(server: McpServer, ctx: ToolHandlersContext): void {
  server.registerTool(
    "symbols",
    {
      description:
        "Inspect code structure & LSP info: outline (file symbols + line ranges), read (exact symbol source), find (workspace/folder lookup by name path like 'Class/method'), refs (call sites by name or line/character), definition, hover.",
      inputSchema: {
        action: z
          .enum(["outline", "read", "find", "refs", "definition", "hover"])
          .optional()
          .describe("Operation (default inferred: outline for path only, read for path+symbol, find for symbol only, hover for line+character)"),
        path: z.string().optional().describe("Workspace-relative file (or folder scope for find)"),
        symbol: z.string().optional().describe("Symbol name or name path (e.g. 'fn' or 'Class/method')"),
        name_path: z.string().optional().describe("Alias for symbol"),
        line: z.number().int().positive().optional().describe("1-based line (for definition, hover, or refs)"),
        character: z.number().int().positive().optional().describe("1-based column (for definition, hover, or refs)"),
        depth: z.number().int().min(0).max(3).optional().describe("Child symbol depth for find (default 0)"),
        include_body: z.boolean().optional().describe("Include symbol source in find results"),
        substring_matching: z.boolean().optional().describe("Substring match for find"),
        max_matches: z.number().int().positive().max(200).optional().describe("Max matches for find (default 50)"),
        max_lines: z.number().int().positive().max(500).optional().describe("Max lines for read (default 250)"),
      },
    },
    async ({
      action,
      path: filePath,
      symbol,
      name_path,
      line,
      character,
      depth,
      include_body,
      substring_matching,
      max_matches,
      max_lines,
    }) => {
      const sym = symbol ?? name_path;
      const effectiveAction =
        action ??
        (line !== undefined && character !== undefined
          ? "hover"
          : sym && filePath
            ? "read"
            : sym
              ? "find"
              : "outline");
      const targetLabel = filePath ? (sym ? `${filePath}#${sym}` : filePath) : sym ?? effectiveAction;

      return runTool(ctx, "symbols", targetLabel, async () => {
        switch (effectiveAction) {
          case "outline": {
            if (!filePath?.trim()) {
              throw new BridgeError("INVALID_ARGUMENT", "path is required for symbols action='outline'.");
            }
            const resolved = await validateAuthorizedRead(ctx, filePath);
            const absPath = resolved.fs.absolutePathForRelative(resolved.relativePath);
            const outline = await getFileOutline(absPath, resolved.fs.root, ctx.services.lsp);
            return okCompactJson({
              path: resolved.displayPath,
              language: outline.language,
              count: outline.symbols.length,
              symbols: outline.symbols,
            });
          }

          case "read": {
            if (!filePath?.trim() || !sym?.trim()) {
              throw new BridgeError("INVALID_ARGUMENT", "path and symbol are required for symbols action='read'.");
            }
            const resolved = await validateAuthorizedRead(ctx, filePath);
            const absPath = resolved.fs.absolutePathForRelative(resolved.relativePath);
            const res = await readSymbolSource(
              absPath,
              resolved.fs.root,
              sym,
              ctx.services.lsp,
              max_lines ?? 250
            );
            if (!res.found) {
              return okText(
                `Symbol '${sym}' not found in ${resolved.displayPath}. Call symbols({action:'outline', path:'${resolved.displayPath}'}) to list available symbols.`
              );
            }
            const formatted = res.matches
              .map(
                (m) =>
                  `Symbol: ${m.name} (${m.kind}) — ${resolved.displayPath}:${m.startLine}-${m.endLine}\n\n${m.code}`
              )
              .join("\n\n---\n\n");
            return okText(capOutputText(formatted));
          }

          case "find": {
            if (!sym?.trim()) {
              throw new BridgeError("INVALID_ARGUMENT", "symbol (or name_path) is required for symbols action='find'.");
            }
            const matches = await findSymbolsInWorkspace(ctx, {
              name_path_pattern: sym,
              relative_path: filePath,
              depth,
              include_body,
              substring_matching,
              max_matches,
            });
            return okCompactJson({ count: matches.length, matches });
          }

          case "refs": {
            if (!filePath?.trim()) {
              throw new BridgeError("INVALID_ARGUMENT", "path is required for symbols action='refs'.");
            }
            if (sym?.trim()) {
              const res = await findSymbolReferences(ctx, { name_path: sym, relative_path: filePath });
              return okCompactJson({ ...res, count: res.references.length });
            }
            if (line !== undefined && character !== undefined) {
              const { absPath, rootPath } = await resolveLspTarget(ctx, filePath);
              const raw = ctx.services.lsp.getReferences(absPath, rootPath, line, character);
              const references = formatLocationList(ctx, raw);
              return okCompactJson({ count: references.length, references });
            }
            throw new BridgeError(
              "INVALID_ARGUMENT",
              "Provide path + symbol (semantic refs) or path + line + character (LSP refs)."
            );
          }

          case "definition": {
            if (!filePath?.trim() || line === undefined || character === undefined) {
              throw new BridgeError(
                "INVALID_ARGUMENT",
                "path, line, and character are required for symbols action='definition'."
              );
            }
            const { absPath, rootPath } = await resolveLspTarget(ctx, filePath);
            const raw = ctx.services.lsp.getDefinition(absPath, rootPath, line, character);
            return okCompactJson({ definitions: formatLocationList(ctx, raw) });
          }

          case "hover": {
            if (!filePath?.trim() || line === undefined || character === undefined) {
              throw new BridgeError(
                "INVALID_ARGUMENT",
                "path, line, and character are required for symbols action='hover'."
              );
            }
            const { absPath, rootPath } = await resolveLspTarget(ctx, filePath);
            const contents = ctx.services.lsp.getHover(absPath, rootPath, line, character);
            return okCompactJson({ contents });
          }
        }
      });
    }
  );
}
