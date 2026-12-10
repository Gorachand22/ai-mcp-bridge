import * as path from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { BridgeError } from "../core/errors.js";
import { runShellCommand } from "../execution/commandRunner.js";
import { authorizeCommand } from "../execution/executionSecurity.js";
import { gatherEnvironmentInfo } from "../execution/environmentInfo.js";
import { httpRequestLocal, validateLocalHttpUrl } from "../execution/httpClient.js";
import { detectProject, resolveTestCommand, runTests } from "../execution/testRunner.js";
import { resolveCommandCwd } from "../execution/workspaceCwd.js";
import { isSensitivePath, normalizeRelativePath } from "../security/sensitivePathDetector.js";
import { okCompactJson, okText } from "./response.js";
import type { ToolHandlersContext } from "./toolRuntime.js";
import { runTool } from "./toolRuntime.js";

export function registerExecutionTools(server: McpServer, ctx: ToolHandlersContext): void {
  registerRunCommand(server, ctx);
  registerProcessTools(server, ctx);
  registerReadTerminal(server, ctx);
  registerDiagnostics(server, ctx);
  registerRunTests(server, ctx);
  registerListLocalServers(server, ctx);
  registerHttpRequest(server, ctx);
  registerGetEnvironment(server, ctx);
  registerGitReadTools(server, ctx);
  registerWorkspaceIntelligence(server, ctx);
}

function registerRunCommand(server: McpServer, ctx: ToolHandlersContext): void {
  server.registerTool(
    "run_command",
    {
      description:
        "Run a shell command in the workspace. On Windows defaults to cmd.exe (pass shell='powershell.exe' for PowerShell syntax). Pass background_after_ms to promote long-running commands into a managed process.",
      inputSchema: {
        command: z.string().describe("Shell command to execute"),
        cwd: z.string().optional().describe("Workspace-relative working directory"),
        timeout_ms: z.number().int().positive().optional().describe("Hard timeout in milliseconds"),
        background_after_ms: z
          .number()
          .int()
          .positive()
          .optional()
          .describe("Promote to background processId if still running after N ms"),
        shell: z.string().optional().describe("Optional shell executable (e.g. 'powershell.exe', 'pwsh', '/bin/bash')"),
      },
    },
    async ({ command, cwd, timeout_ms, background_after_ms, shell }) => {
      return runTool(ctx, "run_command", cwd ?? ".", async () => {
        if (!command?.trim()) {
          throw new BridgeError("INVALID_ARGUMENT", "command is required.");
        }
        await authorizeCommand(ctx.permissions, command, "run_command");
        const absCwd = await resolveCommandCwd(ctx.workspace, cwd);
        const limits = ctx.services.executionLimits;
        const result = await runShellCommand({
          command,
          cwd: absCwd,
          timeoutMs: timeout_ms ?? limits.defaultCommandTimeoutMs,
          shell,
          limits,
          backgroundAfterMs: background_after_ms,
          processManager: ctx.services.processes,
        });
        return okCompactJson(result);
      });
    }
  );
}

function registerProcessTools(server: McpServer, ctx: ToolHandlersContext): void {
  server.registerTool(
    "start_process",
    {
      description:
        "Start a managed background process and immediately execute command non-interactively. Use read_process_output (with cursors) or wait_for_process to monitor output.",
      inputSchema: {
        command: z.string(),
        cwd: z.string().optional(),
        shell: z.string().optional(),
      },
    },
    async ({ command, cwd, shell }) => {
      return runTool(ctx, "start_process", cwd ?? ".", async () => {
        if (!command?.trim()) {
          throw new BridgeError("INVALID_ARGUMENT", "command is required.");
        }
        await authorizeCommand(ctx.permissions, command, "start_process");
        const absCwd = await resolveCommandCwd(ctx.workspace, cwd);
        try {
          const started = ctx.services.processes.startProcess(command, absCwd, shell);
          return okCompactJson(started);
        } catch (err: unknown) {
          const msg = err instanceof Error ? err.message : "Failed to start process.";
          throw new BridgeError("OPERATION_NOT_SUPPORTED", msg);
        }
      });
    }
  );

  server.registerTool(
    "read_process_output",
    {
      description:
        "Read stdout/stderr from a managed process. Pass sinceStdout/sinceStderr cursors from the prior call to fetch only new output (saves tokens).",
      inputSchema: {
        processId: z.string(),
        maxLines: z.number().int().positive().optional(),
        maxBytes: z.number().int().positive().optional(),
        sinceStdout: z.number().int().nonnegative().optional().describe("Prior stdoutCursor to read only delta output"),
        sinceStderr: z.number().int().nonnegative().optional().describe("Prior stderrCursor to read only delta output"),
      },
    },
    async ({ processId, maxLines, maxBytes, sinceStdout, sinceStderr }) => {
      return runTool(ctx, "read_process_output", processId, async () => {
        try {
          const out = ctx.services.processes.readOutput(
            processId,
            maxLines,
            maxBytes,
            sinceStdout,
            sinceStderr
          );
          return okCompactJson(out);
        } catch (err: unknown) {
          if (err instanceof Error && err.message === "PROCESS_NOT_FOUND") {
            throw new BridgeError("PROCESS_NOT_FOUND", "The requested process no longer exists.");
          }
          throw err;
        }
      });
    }
  );

  server.registerTool(
    "wait_for_process",
    {
      description:
        "Wait up to waitMs (max 30000ms) for a managed process to exit or emit new output without busy polling.",
      inputSchema: {
        processId: z.string(),
        waitMs: z.number().int().positive().max(30000).optional().describe("Wait duration in ms (default 5000)"),
        sinceStdout: z.number().int().nonnegative().optional(),
        sinceStderr: z.number().int().nonnegative().optional(),
      },
    },
    async ({ processId, waitMs, sinceStdout, sinceStderr }) => {
      return runTool(ctx, "wait_for_process", processId, async () => {
        try {
          const out = await ctx.services.processes.waitForProcess(
            processId,
            waitMs ?? 5000,
            sinceStdout,
            sinceStderr
          );
          return okCompactJson(out);
        } catch (err: unknown) {
          if (err instanceof Error && err.message === "PROCESS_NOT_FOUND") {
            throw new BridgeError("PROCESS_NOT_FOUND", "The requested process no longer exists.");
          }
          throw err;
        }
      });
    }
  );

  server.registerTool(
    "send_process_input",
    {
      description: "Write stdin to a running managed process.",
      inputSchema: {
        processId: z.string(),
        input: z.string(),
      },
    },
    async ({ processId, input }) => {
      return runTool(ctx, "send_process_input", processId, async () => {
        try {
          ctx.services.processes.sendInput(processId, input);
          return okCompactJson({ processId, accepted: true });
        } catch (err: unknown) {
          if (err instanceof Error && err.message === "PROCESS_NOT_FOUND") {
            throw new BridgeError("PROCESS_NOT_FOUND", "The requested process no longer exists.");
          }
          throw new BridgeError("OPERATION_NOT_SUPPORTED", err instanceof Error ? err.message : "Failed.");
        }
      });
    }
  );

  server.registerTool(
    "stop_process",
    {
      description: "Stop a managed process (graceful SIGTERM first unless force is true).",
      inputSchema: {
        processId: z.string(),
        force: z.boolean().optional(),
      },
    },
    async ({ processId, force }) => {
      return runTool(ctx, "stop_process", processId, async () => {
        try {
          await ctx.services.processes.stopProcess(processId, force ?? false);
          const summary = ctx.services.processes.getSummary(processId);
          return okCompactJson({ processId, status: summary?.status ?? "stopped" });
        } catch (err: unknown) {
          if (err instanceof Error && err.message === "PROCESS_NOT_FOUND") {
            throw new BridgeError("PROCESS_NOT_FOUND", "The requested process no longer exists.");
          }
          throw err;
        }
      });
    }
  );

  server.registerTool(
    "list_processes",
    {
      description: "List processes started and tracked by ai-mcp-bridge.",
      inputSchema: {},
    },
    async () =>
      runTool(ctx, "list_processes", undefined, async () =>
        okCompactJson({ processes: ctx.services.processes.list() })
      )
  );
}

function registerReadTerminal(server: McpServer, ctx: ToolHandlersContext): void {
  server.registerTool(
    "read_terminal",
    {
      description: "Return recent output from managed processes.",
      inputSchema: {
        processId: z.string().optional(),
        maxLines: z.number().int().positive().optional(),
      },
    },
    async ({ processId, maxLines }) => {
      return runTool(ctx, "read_terminal", processId, async () => {
        const processes = ctx.services.processes.list();
        const target =
          processId ??
          processes
            .filter((p) => p.status === "running")
            .sort((a, b) => b.startedAt.localeCompare(a.startedAt))[0]?.processId;

        if (!target) {
          return okCompactJson({
            processId: null,
            status: "idle",
            stdout: "",
            stderr: "",
            truncated: false,
          });
        }

        const out = ctx.services.processes.readOutput(target, maxLines ?? 200);
        const summary = ctx.services.processes.getSummary(target);
        return okCompactJson({
          ...out,
          startedAt: summary?.startedAt,
          command: summary?.command,
        });
      });
    }
  );
}

function registerDiagnostics(server: McpServer, ctx: ToolHandlersContext): void {
  server.registerTool(
    "get_diagnostics",
    {
      description:
        "Return workspace TypeScript/JavaScript diagnostics (syntactic & semantic errors/warnings) via the built-in TS language service.",
      inputSchema: {
        file: z.string().optional().describe("Optional workspace-relative file filter"),
        errorsOnly: z.boolean().optional(),
        warningsOnly: z.boolean().optional(),
      },
    },
    async ({ file, errorsOnly, warningsOnly }) => {
      return runTool(ctx, "get_diagnostics", file, async () => {
        const roots = ctx.workspace.roots.map((r) => r.path);
        const items: Array<{
          file: string;
          line: number;
          column: number;
          severity: string;
          message: string;
          source: string;
          code: string | number;
        }> = [];

        if (file) {
          const resolved = await ctx.workspace.resolveAbsolute(normalizeRelativePath(file));
          const raw = ctx.services.lsp.getDiagnostics(resolved.fs.root, resolved.absolutePath);
          for (const d of raw) {
            if (errorsOnly && d.severity !== "error") continue;
            if (warningsOnly && d.severity !== "warning") continue;
            items.push({
              file: relativeToWorkspace(d.fsPath, roots),
              line: d.line,
              column: d.column,
              severity: d.severity,
              message: d.message,
              source: d.source,
              code: d.code,
            });
          }
        } else {
          for (const root of roots) {
            const raw = ctx.services.lsp.getDiagnostics(root);
            for (const d of raw) {
              if (errorsOnly && d.severity !== "error") continue;
              if (warningsOnly && d.severity !== "warning") continue;
              items.push({
                file: relativeToWorkspace(d.fsPath, roots),
                line: d.line,
                column: d.column,
                severity: d.severity,
                message: d.message,
                source: d.source,
                code: d.code,
              });
            }
          }
        }

        const extra = ctx.services.ideHooks?.getExtraDiagnostics?.(file);
        if (extra?.length) {
          for (const d of extra) {
            if (errorsOnly && d.severity !== "error") continue;
            if (warningsOnly && d.severity !== "warning") continue;
            items.push(d);
          }
        }

        return okCompactJson({ count: items.length, diagnostics: items });
      });
    }
  );
}

function registerRunTests(server: McpServer, ctx: ToolHandlersContext): void {
  server.registerTool(
    "run_tests",
    {
      description:
        "Run project tests using detected package manager (npm/pnpm/yarn/bun, pytest, go test, cargo test, Maven/Gradle).",
      inputSchema: {
        command: z.string().optional(),
        test: z.string().optional().describe("npm/yarn script name when auto-detecting Node projects"),
        cwd: z.string().optional(),
        timeout_ms: z.number().int().positive().optional(),
      },
    },
    async ({ command, test, cwd, timeout_ms }) => {
      return runTool(ctx, "run_tests", cwd ?? ".", async () => {
        const absCwd = await resolveCommandCwd(ctx.workspace, cwd);
        const cmd = await resolveTestCommand(ctx.workspace.primary.root, command, test);
        await authorizeCommand(ctx.permissions, cmd, "run_tests");
        const limits = ctx.services.executionLimits;
        const result = await runTests({
          workspaceRoot: ctx.workspace.primary.root,
          cwd: absCwd,
          command,
          test,
          timeoutMs: timeout_ms ?? limits.defaultTestTimeoutMs,
          limits,
        });
        return okCompactJson(result);
      });
    }
  );
}

function registerListLocalServers(server: McpServer, ctx: ToolHandlersContext): void {
  server.registerTool(
    "list_local_servers",
    {
      description: "List listening ports detected from managed dev processes.",
      inputSchema: {},
    },
    async () =>
      runTool(ctx, "list_local_servers", undefined, async () =>
        okCompactJson({ servers: ctx.services.processes.findListeningServers() })
      )
  );
}

function registerHttpRequest(server: McpServer, ctx: ToolHandlersContext): void {
  server.registerTool(
    "http_request",
    {
      description: "Send an HTTP request to localhost only (dev servers). Response size is bounded.",
      inputSchema: {
        method: z.string(),
        url: z.string(),
        headers: z.record(z.string()).optional(),
        body: z.string().optional(),
        timeout_ms: z.number().int().positive().optional(),
      },
    },
    async ({ method, url, headers, body, timeout_ms }) => {
      return runTool(ctx, "http_request", url, async () => {
        validateLocalHttpUrl(url);
        const decision = await ctx.permissions.requestHttpPermission(url, method);
        if (decision === "deny") {
          throw new BridgeError("USER_PERMISSION_DENIED", "HTTP request denied by policy.");
        }
        const limits = ctx.services.executionLimits;
        const result = await httpRequestLocal(
          {
            method,
            url,
            headers,
            body: body ?? null,
            timeoutMs: timeout_ms ?? limits.httpTimeoutMs,
          },
          limits
        );
        return okCompactJson(result);
      });
    }
  );
}

function registerGetEnvironment(server: McpServer, ctx: ToolHandlersContext): void {
  server.registerTool(
    "get_environment",
    {
      description:
        "Safe development environment metadata (OS, runtimes, workspace). Does not expose environment variable values or secrets.",
      inputSchema: {},
    },
    async () =>
      runTool(ctx, "get_environment", undefined, async () =>
        okCompactJson(await gatherEnvironmentInfo(ctx.workspace))
      )
  );
}

function registerGitReadTools(server: McpServer, ctx: ToolHandlersContext): void {
  server.registerTool(
    "git_log",
    {
      description: "Read-only git log (oneline, bounded; supports optional nested repo path).",
      inputSchema: {
        maxCount: z.number().int().positive().optional(),
        path: z.string().optional().describe("Optional workspace-relative folder/file path for nested git repos"),
      },
    },
    async ({ maxCount, path: scope }) =>
      runTool(ctx, "git_log", scope, async () => okText(await ctx.services.git.log(maxCount ?? 20, scope)))
  );

  server.registerTool(
    "git_show",
    {
      description: "Read-only git show for a revision (defaults to HEAD). Supports statOnly and optional nested repo path.",
      inputSchema: {
        revision: z.string().optional(),
        statOnly: z.boolean().optional(),
        maxBytes: z.number().int().positive().optional(),
        path: z.string().optional().describe("Optional workspace-relative folder/file path for nested git repos"),
      },
    },
    async ({ revision, statOnly, maxBytes, path: scope }) =>
      runTool(ctx, "git_show", scope ?? revision, async () =>
        okText(await ctx.services.git.show(revision ?? "HEAD", { statOnly, maxBytes }, scope))
      )
  );

  server.registerTool(
    "git_staged_diff",
    {
      description: "Read-only diff of staged changes. Supports statOnly.",
      inputSchema: {
        path: z.string().optional(),
        statOnly: z.boolean().optional(),
        maxBytes: z.number().int().positive().optional(),
      },
    },
    async ({ path: scope, statOnly, maxBytes }) => {
      return runTool(ctx, "git_staged_diff", scope, async () => {
        if (scope && isSensitivePath(normalizeRelativePath(scope))) {
          const decision = await ctx.permissions.requestReadPermission(
            normalizeRelativePath(scope),
            "git_staged_diff"
          );
          if (decision === "deny") {
            throw new BridgeError("USER_PERMISSION_DENIED", "Diff denied by policy.");
          }
        }
        return okText(await ctx.services.git.stagedDiff(scope, { statOnly, maxBytes }));
      });
    }
  );
}

function registerWorkspaceIntelligence(server: McpServer, ctx: ToolHandlersContext): void {
  server.registerTool(
    "get_workspace_info",
    {
      description: "Workspace metadata: folders, detected project type, git branch summary.",
      inputSchema: {},
    },
    async () =>
      runTool(ctx, "get_workspace_info", undefined, async () => {
        const project = await detectProject(ctx.workspace.primary.root);
        const gitOverview = await ctx.services.git.getOverview();
        const branch = gitOverview.isRepository
          ? await ctx.services.git.branch().catch(() => "")
          : "";
        const status = gitOverview.isRepository
          ? await ctx.services.git.status().catch(() => "")
          : "";
        return okCompactJson({
          name: ctx.workspace.roots.map((r) => r.name).join(", "),
          workspaceRoot: ctx.workspace.primary.root,
          workspaceFolders: ctx.workspace.roots,
          projectKind: project.kind,
          packageManager: project.packageManager ?? null,
          gitIsRepo: gitOverview.isRepository,
          gitRepoRoot: gitOverview.repoRoot,
          nestedGitRepos: gitOverview.nestedRepos,
          gitBranch: branch.split("\n")[0] ?? "",
          gitStatusSummary: status ? status.split("\n").slice(0, 5).join("\n") : "Not a git repository",
        });
      })
  );

  server.registerTool(
    "get_active_editor",
    {
      description: "Active file metadata from IDE host or AI_BRIDGE_ACTIVE_FILE.",
      inputSchema: {},
    },
    async () =>
      runTool(ctx, "get_active_editor", undefined, async () => {
        const ideEditor = ctx.services.ideHooks?.getActiveEditor?.();
        if (ideEditor) {
          return okCompactJson({ mode: "ide", ...ideEditor });
        }
        const activeFile = process.env.AI_BRIDGE_ACTIVE_FILE?.trim();
        if (!activeFile) {
          return okCompactJson({ active: false, mode: "standalone" });
        }
        return okCompactJson({
          active: true,
          mode: "standalone",
          file: activeFile,
        });
      })
  );
}

function relativeToWorkspace(fsPath: string, roots: string[]): string {
  const normalizedTarget = path.resolve(fsPath);
  for (const root of roots) {
    const normalizedRoot = path.resolve(root);
    const rel = path.relative(normalizedRoot, normalizedTarget);
    if (!rel.startsWith("..") && !path.isAbsolute(rel)) {
      return rel.replace(/\\/g, "/");
    }
  }
  return fsPath;
}
