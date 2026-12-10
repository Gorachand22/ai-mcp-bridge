/** Git inspection and commit tools. */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { BridgeError } from "../core/errors.js";
import { isSensitivePath, normalizeRelativePath } from "../security/sensitivePathDetector.js";
import { okText } from "./response.js";
import { runTool, type ToolHandlersContext } from "./toolRuntime.js";

export function registerGitTools(server: McpServer, ctx: ToolHandlersContext): void {
  server.registerTool(
    "git_status",
    {
      description: "Read-only git status for the workspace root (or an optional nested repo subfolder path).",
      inputSchema: {
        path: z.string().optional().describe("Optional workspace-relative folder/file path (useful for nested git repos)"),
      },
    },
    async ({ path: scope }) =>
      runTool(ctx, "git_status", scope, async () => okText(await ctx.services.git.status(scope)))
  );

  server.registerTool(
    "git_branch",
    {
      description: "Read-only current git branch metadata (supports optional nested repo path).",
      inputSchema: {
        path: z.string().optional().describe("Optional workspace-relative folder/file path for nested git repos"),
      },
    },
    async ({ path: scope }) =>
      runTool(ctx, "git_branch", scope, async () => okText(await ctx.services.git.branch(scope)))
  );

  server.registerTool(
    "git_diff",
    {
      description: "Read-only bounded git diff. Supports statOnly for token efficiency.",
      inputSchema: {
        path: z.string().optional().describe("Optional workspace-relative path scope"),
        statOnly: z.boolean().optional().describe("Return only --stat summary (token saver)"),
        maxBytes: z.number().int().positive().optional().describe("Max diff bytes (default 65536)"),
      },
    },
    async ({ path: scope, statOnly, maxBytes }) => {
      return runTool(ctx, "git_diff", scope, async () => {
        let includeSensitive = false;
        if (scope && isSensitivePath(normalizeRelativePath(scope))) {
          const decision = await ctx.permissions.requestReadPermission(
            normalizeRelativePath(scope),
            "git_diff"
          );
          if (decision === "deny") {
            throw new BridgeError("USER_PERMISSION_DENIED", "Diff denied by policy.");
          }
          includeSensitive = true;
        }
        const text = await ctx.services.git.diff(scope, includeSensitive, { statOnly, maxBytes });
        return okText(text);
      });
    }
  );

  server.registerTool(
    "git_stage",
    {
      description:
        "Stage explicit workspace paths for commit (sensitive paths like .env are blocked from accidental staging).",
      inputSchema: {
        paths: z.array(z.string()).min(1).describe("Workspace-relative file paths (or ['.']) to stage"),
      },
    },
    async ({ paths }) => {
      return runTool(ctx, "git_stage", paths.join(", "), async () => {
        const decision = await ctx.permissions.requestCommandPermission(
          `git add -- ${paths.join(" ")}`,
          "git_stage"
        );
        if (decision === "deny") {
          throw new BridgeError("USER_PERMISSION_DENIED", "git_stage denied by policy.");
        }
        return okText(await ctx.services.git.stage(paths));
      });
    }
  );

  server.registerTool(
    "git_commit",
    {
      description: "Create a git commit from currently staged changes.",
      inputSchema: {
        message: z.string().min(1).describe("Commit message"),
      },
    },
    async ({ message }) => {
      return runTool(ctx, "git_commit", undefined, async () => {
        const decision = await ctx.permissions.requestCommandPermission(
          `git commit -m ${JSON.stringify(message)}`,
          "git_commit"
        );
        if (decision === "deny") {
          throw new BridgeError("USER_PERMISSION_DENIED", "git_commit denied by policy.");
        }
        return okText(await ctx.services.git.commit(message));
      });
    }
  );
}
