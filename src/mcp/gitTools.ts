/** Git inspection and commit tools. */
import * as fsSync from "node:fs";
import * as path from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { BridgeError } from "../core/errors.js";
import { GitContextProvider } from "../git/gitContextProvider.js";
import { isExplicitAbsolutePath, normalizePathInput, type ExternalAccessMode } from "../security/externalAccess.js";
import { isSensitivePath, normalizeRelativePath } from "../security/sensitivePathDetector.js";
import { okCompactJson, okText } from "./response.js";
import { runTool, type ToolHandlersContext } from "./toolRuntime.js";

function findEnclosingRepo(startDir: string): string | null {
  let dir = path.resolve(startDir);
  while (true) {
    if (fsSync.existsSync(path.join(dir, ".git"))) {
      return dir;
    }
    const parent = path.dirname(dir);
    if (parent === dir) {
      return null;
    }
    dir = parent;
  }
}

async function resolveGitRepoTarget(
  ctx: ToolHandlersContext,
  scopePath: string | undefined,
  access: ExternalAccessMode
): Promise<{
  git: GitContextProvider;
  relScope: string | undefined;
  displayScope: string | undefined;
  repoRoot: string | undefined;
}> {
  if (!scopePath?.trim()) {
    return { git: ctx.services.git, relScope: undefined, displayScope: undefined, repoRoot: undefined };
  }

  const resolved = await ctx.services.security.resolvePath(scopePath, access);
  if (!resolved.isExternal && resolved.fs.root === ctx.workspace.primary.root) {
    return {
      git: ctx.services.git,
      relScope: resolved.relativePath === "." ? undefined : resolved.relativePath,
      displayScope: resolved.displayPath,
      repoRoot: undefined,
    };
  }

  const abs = await resolved.fs.resolveRelativePath(resolved.relativePath);
  let probeDir = abs;
  try {
    const st = fsSync.statSync(abs);
    probeDir = st.isDirectory() ? abs : path.dirname(abs);
  } catch {
    probeDir = path.dirname(abs);
  }
  const repoRoot = findEnclosingRepo(probeDir);
  if (!repoRoot) {
    throw new BridgeError(
      "OPERATION_NOT_SUPPORTED",
      `Not a git repository (no .git directory found at or above ${resolved.displayPath}).`
    );
  }
  if (!ctx.workspace.toDisplayPath(repoRoot, access)) {
    throw new BridgeError(
      "PATH_OUTSIDE_WORKSPACE",
      `Git repository root (${repoRoot}) is not accessible under current external folder / drive policy.`
    );
  }
  const inner = path.relative(repoRoot, abs).replace(/\\/g, "/");
  return {
    git: new GitContextProvider(repoRoot),
    relScope: !inner || inner === "." ? undefined : inner,
    displayScope: resolved.displayPath,
    repoRoot,
  };
}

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
        path: z.string().optional().describe("File scope or nested/external repo folder"),
        statOnly: z.boolean().optional().describe("Diff/show: only --stat summary"),
        maxBytes: z.number().int().positive().optional().describe("Max diff/show bytes (default 65536)"),
        maxCount: z.number().int().positive().optional().describe("Max commits for action='log' (default 20)"),
        revision: z.string().optional().describe("Commit/ref for action='show' (default 'HEAD')"),
      },
    },
    async ({ action = "status", path: scope, statOnly, maxBytes, maxCount, revision }) => {
      return runTool(ctx, "git_read", scope ?? revision ?? action, async () => {
        const target = await resolveGitRepoTarget(ctx, scope, "read");
        const scopeLabel = target.displayScope ?? scope;
        switch (action) {
          case "status":
            return okText(await target.git.status(target.relScope));

          case "branch":
            return okText(await target.git.branch(target.relScope));

          case "diff": {
            let includeSensitive = false;
            if (scopeLabel && isSensitivePath(normalizeRelativePath(scopeLabel))) {
              const decision = await ctx.permissions.requestReadPermission(
                normalizeRelativePath(scopeLabel),
                "git_read"
              );
              if (decision === "deny") {
                throw new BridgeError("USER_PERMISSION_DENIED", "Diff denied by policy.");
              }
              includeSensitive = true;
            }
            return okText(await target.git.diff(target.relScope, includeSensitive, { statOnly, maxBytes }));
          }

          case "staged_diff": {
            if (scopeLabel && isSensitivePath(normalizeRelativePath(scopeLabel))) {
              const decision = await ctx.permissions.requestReadPermission(
                normalizeRelativePath(scopeLabel),
                "git_read"
              );
              if (decision === "deny") {
                throw new BridgeError("USER_PERMISSION_DENIED", "Diff denied by policy.");
              }
            }
            return okText(await target.git.stagedDiff(target.relScope, { statOnly, maxBytes }));
          }

          case "log":
            return okText(await target.git.log(maxCount ?? 20, target.relScope));

          case "show":
            return okText(await target.git.show(revision ?? "HEAD", { statOnly, maxBytes }, target.relScope));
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
        path: z.string().optional().describe("Optional repo folder (workspace-relative or external repo when enabled)"),
        paths: z.array(z.string()).min(1).optional().describe("Paths (or ['.']) for action='stage'"),
        message: z.string().optional().describe("Commit message for action='commit'"),
        dry_run: z.boolean().optional().describe("Preview without modifying git index/history"),
      },
    },
    async ({ action, path: repoScope, paths, message, dry_run }) => {
      if (action === "stage") {
        return runTool(ctx, "git_write", repoScope ?? paths?.join(", ") ?? "(stage)", async () => {
          if (!paths || paths.length === 0) {
            throw new BridgeError("INVALID_ARGUMENT", "paths[] is required for action='stage'.");
          }

          const hasExplicitRepo = Boolean(repoScope?.trim());
          const hasExternalEntry = paths.some((p) => {
            const clean = normalizePathInput(p);
            return isExplicitAbsolutePath(clean) || clean.replace(/\\/g, "/").split("/").includes("..");
          });

          if (!hasExplicitRepo && !hasExternalEntry) {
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
          }

          const firstTargetPath = hasExplicitRepo
            ? repoScope!
            : paths.find((p) => normalizePathInput(p) !== ".") ?? paths[0]!;
          const repoTarget = await resolveGitRepoTarget(ctx, firstTargetPath, "write");
          const baseRoot = repoTarget.repoRoot ?? ctx.workspace.primary.root;
          const resolvedStagePaths: string[] = [];

          for (const rawEntry of paths) {
            const clean = normalizePathInput(rawEntry);
            if (clean === ".") {
              resolvedStagePaths.push(".");
              continue;
            }
            const candidate = isExplicitAbsolutePath(clean)
              ? clean
              : hasExplicitRepo && repoTarget.repoRoot
                ? path.resolve(repoTarget.repoRoot, clean)
                : rawEntry;
            const resolved = await ctx.services.security.resolvePath(candidate, "write");
            if (isSensitivePath(resolved.displayPath) || isSensitivePath(resolved.relativePath)) {
              throw new BridgeError(
                "SENSITIVE_ACCESS_DENIED",
                `Refusing to stage sensitive path: ${resolved.displayPath}`
              );
            }
            const abs = await resolved.fs.resolveRelativePath(resolved.relativePath);
            const relToRepo = path.relative(baseRoot, abs).replace(/\\/g, "/");
            if (relToRepo.startsWith("..") || path.isAbsolute(relToRepo)) {
              throw new BridgeError(
                "PATH_OUTSIDE_WORKSPACE",
                `Path '${resolved.displayPath}' lies outside git repository '${baseRoot}'.`
              );
            }
            resolvedStagePaths.push(relToRepo || ".");
          }

          if (dry_run) {
            return okCompactJson({
              dryRun: true,
              action: "stage",
              repo: baseRoot,
              paths: resolvedStagePaths,
            });
          }
          const decision = await ctx.permissions.requestCommandPermission(
            `git add -- ${resolvedStagePaths.join(" ")}`,
            "git_write"
          );
          if (decision === "deny") {
            throw new BridgeError("USER_PERMISSION_DENIED", "git stage denied by policy.");
          }
          return okText(await repoTarget.git.stage(resolvedStagePaths));
        });
      }

      return runTool(ctx, "git_write", repoScope ?? "commit", async () => {
        if (!message?.trim()) {
          throw new BridgeError("INVALID_ARGUMENT", "message is required for action='commit'.");
        }
        const target = await resolveGitRepoTarget(ctx, repoScope, "write");
        if (dry_run) {
          const staged = await target.git.stagedDiff(target.relScope, { statOnly: true });
          return okCompactJson({ dryRun: true, action: "commit", message, stagedStat: staged });
        }
        const decision = await ctx.permissions.requestCommandPermission(
          `git commit -m ${JSON.stringify(message)}`,
          "git_write"
        );
        if (decision === "deny") {
          throw new BridgeError("USER_PERMISSION_DENIED", "git commit denied by policy.");
        }
        return okText(await target.git.commit(message, target.relScope));
      });
    }
  );
}
