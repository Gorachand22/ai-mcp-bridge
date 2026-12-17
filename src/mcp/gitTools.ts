/** Git inspection and commit tools. */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { BridgeError } from "../core/errors.js";
import { isSensitivePath, normalizeRelativePath } from "../security/sensitivePathDetector.js";
import { okCompactJson, okText } from "./response.js";
import { runTool, type ToolHandlersContext } from "./toolRuntime.js";

export function registerGitTools(server: McpServer, ctx: ToolHandlersContext): void {
  server.registerTool(
    "git_read",
    {
      description:
        "Read git state: status (default), branch, diff (unstaged), staged_diff, log, or show (revision).",
      inputSchema: {
        action: z
          .enum(["status", "branch", "diff", "staged_diff", "log", "show"])
          .optional()
          .describe("Git read operation (default 'status')"),
        path: z.string().optional().describe("File scope or nested repo folder"),
        statOnly: z.boolean().optional().describe("Diff/show: only --stat summary"),
        maxBytes: z.number().int().positive().optional().describe("Max diff/show bytes (default 65536)"),
        maxCount: z.number().int().positive().optional().describe("Max commits for action='log' (default 20)"),
        revision: z.string().optional().describe("Commit/ref for action='show' (default 'HEAD')"),
      },
    },
    async ({ action = "status", path: scope, statOnly, maxBytes, maxCount, revision }) => {
      return runTool(ctx, "git_read", scope ?? revision ?? action, async () => {
        switch (action) {
          case "status":
            return okText(await ctx.services.git.status(scope));

          case "branch":
            return okText(await ctx.services.git.branch(scope));

          case "diff": {
            let includeSensitive = false;
            if (scope && isSensitivePath(normalizeRelativePath(scope))) {
              const decision = await ctx.permissions.requestReadPermission(
                normalizeRelativePath(scope),
                "git_read"
              );
              if (decision === "deny") {
                throw new BridgeError("USER_PERMISSION_DENIED", "Diff denied by policy.");
              }
              includeSensitive = true;
            }
            return okText(await ctx.services.git.diff(scope, includeSensitive, { statOnly, maxBytes }));
          }

          case "staged_diff": {
            if (scope && isSensitivePath(normalizeRelativePath(scope))) {
              const decision = await ctx.permissions.requestReadPermission(
                normalizeRelativePath(scope),
                "git_read"
              );
              if (decision === "deny") {
                throw new BridgeError("USER_PERMISSION_DENIED", "Diff denied by policy.");
              }
            }
            return okText(await ctx.services.git.stagedDiff(scope, { statOnly, maxBytes }));
          }

          case "log":
            return okText(await ctx.services.git.log(maxCount ?? 20, scope));

          case "show":
            return okText(await ctx.services.git.show(revision ?? "HEAD", { statOnly, maxBytes }, scope));
        }
      });
    }
  );

  server.registerTool(
    "git_write",
    {
      description:
        "Stage files or commit staged changes: action='stage' (with paths[]) or action='commit' (with message). dry_run: true previews.",
      inputSchema: {
        action: z.enum(["stage", "commit"]).describe("Git write operation"),
        paths: z.array(z.string()).min(1).optional().describe("Workspace-relative paths (or ['.']) for action='stage'"),
        message: z.string().optional().describe("Commit message for action='commit'"),
        dry_run: z.boolean().optional().describe("Preview without modifying git index/history"),
      },
    },
    async ({ action, paths, message, dry_run }) => {
      if (action === "stage") {
        return runTool(ctx, "git_write", paths?.join(", ") ?? "(stage)", async () => {
          if (!paths || paths.length === 0) {
            throw new BridgeError("INVALID_ARGUMENT", "paths[] is required for action='stage'.");
          }
          if (dry_run) {
            return okCompactJson({ dryRun: true, action: "stage", paths });
          }
          const decision = await ctx.permissions.requestCommandPermission(
            `git add -- ${paths.join(" ")}`,
            "git_write"
          );
          if (decision === "deny") {
            throw new BridgeError("USER_PERMISSION_DENIED", "git stage denied by policy.");
          }
          return okText(await ctx.services.git.stage(paths));
        });
      }

      return runTool(ctx, "git_write", "commit", async () => {
        if (!message?.trim()) {
          throw new BridgeError("INVALID_ARGUMENT", "message is required for action='commit'.");
        }
        if (dry_run) {
          const staged = await ctx.services.git.stagedDiff(undefined, { statOnly: true });
          return okCompactJson({ dryRun: true, action: "commit", message, stagedStat: staged });
        }
        const decision = await ctx.permissions.requestCommandPermission(
          `git commit -m ${JSON.stringify(message)}`,
          "git_write"
        );
        if (decision === "deny") {
          throw new BridgeError("USER_PERMISSION_DENIED", "git commit denied by policy.");
        }
        return okText(await ctx.services.git.commit(message));
      });
    }
  );
}
