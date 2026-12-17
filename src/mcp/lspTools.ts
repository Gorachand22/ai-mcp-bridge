/** Helpers for TypeScript/JavaScript language-service lookups consumed by the unified `symbols` tool. */
import * as path from "node:path";
import { BridgeError } from "../core/errors.js";
import { isSensitivePath } from "../security/sensitivePathDetector.js";
import type { LspLocationItem } from "../lsp/tsLanguageService.js";
import type { ToolHandlersContext } from "./toolRuntime.js";

export function toWorkspaceRelative(ctx: ToolHandlersContext, fsPath: string): string | undefined {
  for (const root of ctx.workspace.roots) {
    const rel = path.relative(root.path, fsPath);
    if (!rel.startsWith("..") && !path.isAbsolute(rel)) {
      const normalized = rel.replace(/\\/g, "/");
      return ctx.workspace.roots.length > 1 ? `${root.name}/${normalized}` : normalized;
    }
  }
  return undefined;
}

export function formatLocationList(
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

export async function resolveLspTarget(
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
