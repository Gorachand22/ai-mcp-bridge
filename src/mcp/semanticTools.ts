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
      description: "Find symbols by name path ('fn', 'Class/method') in the workspace or a file/folder. include_body returns source.",
      inputSchema: {
        name_path_pattern: z.string().describe("Name or 'Class/method'"),
        relative_path: z.string().optional().describe("Scope"),
        depth: z.number().int().min(0).max(3).optional().describe("Child depth (default 0)"),
        include_body: z.boolean().optional().describe("Include source"),
        substring_matching: z.boolean().optional().describe("Substring match"),
        max_matches: z.number().int().positive().max(200).optional().describe("Default 50"),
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
      description: "Where a symbol is used: file, line, enclosing symbol and snippet.",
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
      description: "Replace a symbol's whole definition by name (no line numbers needed).",
      inputSchema: {
        name_path: z.string().describe("Symbol name path (e.g. 'addNumbers' or 'Class/method')"),
        relative_path: z.string(),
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
      description: "Insert code right after a named symbol.",
      inputSchema: {
        name_path: z.string().describe("Anchor symbol name path"),
        relative_path: z.string(),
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
      description: "Insert code right before a named symbol (imports, decorators).",
      inputSchema: {
        name_path: z.string().describe("Anchor symbol name path"),
        relative_path: z.string(),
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
      description: "Rename a TS/JS symbol in every file that references it.",
      inputSchema: {
        name_path: z.string().describe("Symbol name path inside relative_path"),
        relative_path: z.string().describe("Workspace-relative file containing the symbol"),
        new_name: z.string(),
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
