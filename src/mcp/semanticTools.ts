import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import {
  findSymbolReferences,
  findSymbolsInWorkspace,
  insertAroundSymbol,
  renameWorkspaceSymbol,
  replaceSymbolBody,
} from "../semantic/symbolEngine.js";
import type { EditHistoryStore } from "../workspace/editing.js";
import { okCompactJson } from "./response.js";
import type { ToolHandlersContext } from "./toolRuntime.js";
import { runTool } from "./toolRuntime.js";

export function registerSemanticTools(
  server: McpServer,
  ctx: ToolHandlersContext,
  editHistory: EditHistoryStore
): void {
  server.registerTool(
    "find_symbol",
    {
      description:
        "Find symbols (classes, functions, methods) by name path pattern (e.g. 'method', 'Class/method', '/Class/method') across the workspace or a scoped file/folder.",
      inputSchema: {
        name_path_pattern: z.string().describe("Symbol name or path (e.g. 'updateContext' or 'ContextEngine/updateContext')"),
        relative_path: z.string().optional().describe("Optional workspace-relative file or folder scope"),
        depth: z.number().int().min(0).max(3).optional().describe("Child symbol depth to include (default 0)"),
        include_body: z.boolean().optional().describe("Include symbol source code lines (default false)"),
        substring_matching: z.boolean().optional().describe("Allow substring match on final segment"),
        max_matches: z.number().int().positive().max(200).optional().describe("Max symbol matches (default 50)"),
      },
    },
    async ({ name_path_pattern, relative_path, depth, include_body, substring_matching, max_matches }) =>
      runTool(ctx, "find_symbol", relative_path ?? name_path_pattern, async () => {
        const matches = await findSymbolsInWorkspace(ctx, {
          name_path_pattern,
          relative_path,
          depth,
          include_body,
          substring_matching,
          max_matches,
        });
        return okCompactJson({ count: matches.length, matches });
      })
  );

  server.registerTool(
    "find_referencing_symbols",
    {
      description:
        "Find all references to a named symbol across the workspace with file, line, and code snippet context.",
      inputSchema: {
        name_path: z.string().describe("Symbol name path inside relative_path"),
        relative_path: z.string().describe("Workspace-relative file containing the symbol"),
      },
    },
    async ({ name_path, relative_path }) =>
      runTool(ctx, "find_referencing_symbols", `${relative_path}#${name_path}`, async () => {
        const res = await findSymbolReferences(ctx, { name_path, relative_path });
        return okCompactJson({ ...res, count: res.references.length });
      })
  );

  server.registerTool(
    "replace_symbol_body",
    {
      description:
        "Replace the complete definition/body of a named symbol without guessing line numbers. Supports undo_edit.",
      inputSchema: {
        name_path: z.string().describe("Symbol name path (e.g. 'addNumbers' or 'Class/method')"),
        relative_path: z.string().describe("Workspace-relative file path"),
        body: z.string().describe("Complete replacement symbol definition/body"),
      },
    },
    async ({ name_path, relative_path, body }) =>
      runTool(ctx, "replace_symbol_body", `${relative_path}#${name_path}`, async () => {
        const res = await replaceSymbolBody(ctx, editHistory, { name_path, relative_path, body });
        return okCompactJson(res);
      })
  );

  server.registerTool(
    "insert_after_symbol",
    {
      description: "Insert code immediately after a named symbol in a file. Supports undo_edit.",
      inputSchema: {
        name_path: z.string().describe("Anchor symbol name path"),
        relative_path: z.string().describe("Workspace-relative file path"),
        body: z.string().describe("Code block to insert after the symbol"),
      },
    },
    async ({ name_path, relative_path, body }) =>
      runTool(ctx, "insert_after_symbol", `${relative_path}#${name_path}`, async () => {
        const res = await insertAroundSymbol(ctx, editHistory, {
          name_path,
          relative_path,
          body,
          position: "after",
        });
        return okCompactJson(res);
      })
  );

  server.registerTool(
    "insert_before_symbol",
    {
      description: "Insert code immediately before a named symbol in a file. Supports undo_edit.",
      inputSchema: {
        name_path: z.string().describe("Anchor symbol name path"),
        relative_path: z.string().describe("Workspace-relative file path"),
        body: z.string().describe("Code block to insert before the symbol"),
      },
    },
    async ({ name_path, relative_path, body }) =>
      runTool(ctx, "insert_before_symbol", `${relative_path}#${name_path}`, async () => {
        const res = await insertAroundSymbol(ctx, editHistory, {
          name_path,
          relative_path,
          body,
          position: "before",
        });
        return okCompactJson(res);
      })
  );

  server.registerTool(
    "rename_symbol",
    {
      description:
        "Atomically rename a symbol across all referencing files in the workspace (TS/JS semantic rename with undo_edit support).",
      inputSchema: {
        name_path: z.string().describe("Symbol name path inside relative_path"),
        relative_path: z.string().describe("Workspace-relative file containing the symbol"),
        new_name: z.string().describe("New identifier name"),
      },
    },
    async ({ name_path, relative_path, new_name }) =>
      runTool(ctx, "rename_symbol", `${relative_path}#${name_path}->${new_name}`, async () => {
        const res = await renameWorkspaceSymbol(ctx, editHistory, {
          name_path,
          relative_path,
          new_name,
        });
        return okCompactJson(res);
      })
  );
}
