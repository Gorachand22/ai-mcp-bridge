import * as path from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { BridgeError } from "../core/errors.js";
import { isSensitivePath } from "../security/sensitivePathDetector.js";
import { isSupportedTsFile, type LspLocationItem } from "../lsp/tsLanguageService.js";
import { runTool, okJson, type ToolHandlersContext } from "./toolRuntime.js";

function toWorkspaceRelative(ctx: ToolHandlersContext, fsPath: string): string | undefined {
  for (const root of ctx.workspace.roots) {
    const rel = path.relative(root.path, fsPath);
    if (!rel.startsWith("..") && !path.isAbsolute(rel)) {
      const normalized = rel.replace(/\\/g, "/");
      return ctx.workspace.roots.length > 1 ? `${root.name}/${normalized}` : normalized;
    }
  }
  return undefined;
}

function formatLocationList(
  ctx: ToolHandlersContext,
  locations: LspLocationItem[]
): Array<{ path: string; line: number; character: number }> {
  const results: Array<{ path: string; line: number; character: number }> = [];
  for (const loc of locations) {
    const rel = toWorkspaceRelative(ctx, loc.fsPath);
    if (!rel || isSensitivePath(rel)) {
      continue;
    }
    results.push({
      path: rel,
      line: loc.line,
      character: loc.character,
    });
    if (results.length >= 100) {
      break;
    }
  }
  return results;
}

async function resolveLspTarget(
  ctx: ToolHandlersContext,
  filePath: string
): Promise<{ absPath: string; rootPath: string; displayPath: string }> {
  const resolved = await ctx.services.security.validateRead(filePath);
  const classification = ctx.services.security.classify(resolved.displayPath);
  if (classification.requiresReadPrompt) {
    const decision = await ctx.permissions.requestReadPermission(resolved.displayPath);
    if (decision === "deny") {
      throw new BridgeError("USER_PERMISSION_DENIED", "Access denied by policy.");
    }
  }
  return {
    absPath: resolved.fs.absolutePathForRelative(resolved.relativePath),
    rootPath: resolved.fs.root,
    displayPath: resolved.displayPath,
  };
}

export function registerLspTools(server: McpServer, ctx: ToolHandlersContext): void {
  server.registerTool(
    "lsp_document_symbols",
    {
      description:
        "List functions, classes, methods, and symbols with line numbers in a workspace TypeScript/JavaScript file.",
      inputSchema: {
        path: z.string().describe("Workspace-relative file path"),
      },
    },
    async ({ path: filePath }) => {
      return runTool(ctx, "lsp_document_symbols", filePath, async () => {
        const { absPath, rootPath, displayPath } = await resolveLspTarget(ctx, filePath);
        const symbols = ctx.services.lsp.getDocumentSymbols(absPath, rootPath);
        return okJson({
          path: displayPath,
          supported: isSupportedTsFile(absPath),
          count: symbols.length,
          symbols,
        });
      });
    }
  );

  server.registerTool(
    "lsp_go_to_definition",
    {
      description:
        "Find the definition location of a symbol at a 1-based line and character position using the built-in TS/JS language service.",
      inputSchema: {
        path: z.string().describe("Workspace-relative file path"),
        line: z.number().int().positive().describe("1-based line number"),
        character: z.number().int().positive().describe("1-based column number"),
      },
    },
    async ({ path: filePath, line, character }) => {
      return runTool(ctx, "lsp_go_to_definition", `${filePath}:${line}:${character}`, async () => {
        const { absPath, rootPath } = await resolveLspTarget(ctx, filePath);
        const raw = ctx.services.lsp.getDefinition(absPath, rootPath, line, character);
        return okJson({ definitions: formatLocationList(ctx, raw) });
      });
    }
  );

  server.registerTool(
    "lsp_find_references",
    {
      description:
        "Find all workspace references to a symbol at a 1-based line and character position using the built-in TS/JS language service.",
      inputSchema: {
        path: z.string().describe("Workspace-relative file path"),
        line: z.number().int().positive().describe("1-based line number"),
        character: z.number().int().positive().describe("1-based column number"),
      },
    },
    async ({ path: filePath, line, character }) => {
      return runTool(ctx, "lsp_find_references", `${filePath}:${line}:${character}`, async () => {
        const { absPath, rootPath } = await resolveLspTarget(ctx, filePath);
        const raw = ctx.services.lsp.getReferences(absPath, rootPath, line, character);
        const references = formatLocationList(ctx, raw);
        return okJson({ count: references.length, references });
      });
    }
  );

  server.registerTool(
    "lsp_hover",
    {
      description:
        "Get type signature and documentation hover info for a symbol at a 1-based line and character position.",
      inputSchema: {
        path: z.string().describe("Workspace-relative file path"),
        line: z.number().int().positive().describe("1-based line number"),
        character: z.number().int().positive().describe("1-based column number"),
      },
    },
    async ({ path: filePath, line, character }) => {
      return runTool(ctx, "lsp_hover", `${filePath}:${line}:${character}`, async () => {
        const { absPath, rootPath } = await resolveLspTarget(ctx, filePath);
        const contents = ctx.services.lsp.getHover(absPath, rootPath, line, character);
        return okJson({ contents });
      });
    }
  );
}
