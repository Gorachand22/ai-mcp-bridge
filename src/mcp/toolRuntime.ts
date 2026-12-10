/**
 * Shared runtime for every MCP tool: the handler context, audit/permission wrapper (runTool),
 * per-call argument capture for audit summaries, and the authorized-read helper.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { runInToolCall } from "../core/toolCallContext.js";
import { BridgeError, toolErrorFromBridge, toolErrorMessage } from "../core/errors.js";
import type { AppServices } from "../core/appServices.js";
import { PermissionManager } from "../security/permissionManager.js";
import type { WorkspaceManager } from "../security/workspaceManager.js";
import type { Logger } from "../logger.js";
import { okCompactJson, type McpTextResult } from "./response.js";

export interface ToolHandlersContext {
  services: AppServices;
  workspace: WorkspaceManager;
  log: Logger;
  permissions: PermissionManager;
  getClientLabel: () => string;
  onToolCall?: (name: string) => void;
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
    const result = await runInToolCall(operation, client, fn);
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
