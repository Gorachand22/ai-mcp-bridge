import * as path from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { BridgeError } from "../core/errors.js";
import { isSensitivePath } from "../security/sensitivePathDetector.js";
import type { LspLocationItem } from "../lsp/tsLanguageService.js";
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
    "lsp_go_to_definition",
    {
      description: "Definition of the TS/JS symbol at line/character.",
      inputSchema: {
        path: z.string(),
        line: z.number().int().positive().describe("1-based"),
        character: z.number().int().positive().describe("1-based"),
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
      description: "All references to the TS/JS symbol at line/character.",
      inputSchema: {
        path: z.string(),
        line: z.number().int().positive().describe("1-based"),
        character: z.number().int().positive().describe("1-based"),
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
      description: "Type signature and docs of the TS/JS symbol at line/character.",
      inputSchema: {
        path: z.string(),
        line: z.number().int().positive().describe("1-based"),
        character: z.number().int().positive().describe("1-based"),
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
