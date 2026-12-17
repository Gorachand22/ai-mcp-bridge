import * as path from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { BridgeError } from "../core/errors.js";
import { classifyCommand } from "../execution/commandPolicy.js";
import { runShellCommand } from "../execution/commandRunner.js";
import { authorizeCommand } from "../execution/executionSecurity.js";
import { gatherEnvironmentInfo } from "../execution/environmentInfo.js";
import { httpRequestLocal, validateLocalHttpUrl } from "../execution/httpClient.js";
import { runCommandInSandbox } from "../execution/sandboxRunner.js";
import { detectProject, resolveTestCommand, runTests } from "../execution/testRunner.js";
import { resolveCommandCwd } from "../execution/workspaceCwd.js";
import { collectWorkspaceSyntaxDiagnostics } from "../diagnostics/syntaxChecker.js";
import { normalizeRelativePath } from "../security/sensitivePathDetector.js";
import { okCompactJson, okText } from "./response.js";
import type { ToolHandlersContext } from "./toolRuntime.js";
import { runTool } from "./toolRuntime.js";

export function registerExecutionTools(server: McpServer, ctx: ToolHandlersContext): void {
  registerRunCommand(server, ctx);
  registerProcessTool(server, ctx);
  registerDiagnostics(server, ctx);
  registerHttpRequest(server, ctx);
  registerWorkspaceTool(server, ctx);
}

function registerRunCommand(server: McpServer, ctx: ToolHandlersContext): void {
  server.registerTool(
    "run_command",
    {
      description:
        "Run a shell command (Windows: cmd.exe; shell='powershell.exe' runs PowerShell 7 when installed so && works) OR set test: true / test_script to run workspace tests. Pass sandbox: true to test in an isolated temp workspace copy first, dry_run: true to inspect policy risk, or background_after_ms to auto-background slow builds.",
      inputSchema: {
        command: z.string().optional().describe("Shell command to run (optional when test=true)"),
        test: z.boolean().optional().describe("Auto-detect and run workspace test suite (npm/pnpm/yarn/bun, pytest, go, cargo, Maven/Gradle)"),
        test_script: z.string().optional().describe("Optional npm/yarn test script name when test=true"),
        cwd: z.string().optional().describe("Workspace-relative working directory"),
        timeout_ms: z.number().int().positive().optional().describe("Hard timeout in milliseconds"),
        background_after_ms: z.number().int().positive().optional().describe("Auto-background after N ms and return processId"),
        shell: z.string().optional().describe("e.g. powershell.exe, /bin/bash"),
        sandbox: z.boolean().optional().describe("Run in an isolated temp copy of the workspace so real files/home stay untouched"),
        dry_run: z.boolean().optional().describe("Classify risk and preview resolved command without executing"),
      },
    },
    async ({ command, test, test_script, cwd, timeout_ms, background_after_ms, shell, sandbox, dry_run }) => {
      return runTool(ctx, "run_command", cwd ?? ".", async () => {
        const absCwd = await resolveCommandCwd(ctx.workspace, cwd);
        const limits = ctx.services.executionLimits;
        const isTestMode = Boolean(test || test_script?.trim());

        if (isTestMode) {
          const cmd = await resolveTestCommand(ctx.workspace.primary.root, command, test_script);
          const classification = classifyCommand(cmd);
          if (classification.risk === "block") {
            throw new BridgeError("COMMAND_BLOCKED", classification.reason ?? "Command is not allowed.");
          }
          if (dry_run) {
            return okCompactJson({
              dryRun: true,
              mode: "test",
              wouldRun: cmd,
              cwd: absCwd,
              sandbox: Boolean(sandbox),
              risk: classification.risk,
              reason: classification.reason ?? null,
            });
          }
          await authorizeCommand(ctx.permissions, sandbox ? `[sandbox] ${cmd}` : cmd, "run_command");
          if (sandbox) {
            const picked = ctx.workspace.pickRootForRelative(cwd?.trim() || ".");
            const result = await runCommandInSandbox({
              command: cmd,
              workspaceRoot: picked.fs.root,
              cwd: absCwd,
              timeoutMs: timeout_ms ?? limits.defaultTestTimeoutMs,
              shell,
              limits,
            });
            return okCompactJson({ ...result, command: cmd });
          }
          const result = await runTests({
            workspaceRoot: ctx.workspace.primary.root,
            cwd: absCwd,
            command,
            test: test_script,
            timeoutMs: timeout_ms ?? limits.defaultTestTimeoutMs,
            limits,
          });
          return okCompactJson(result);
        }

        if (!command?.trim()) {
          throw new BridgeError("INVALID_ARGUMENT", "command is required (or pass test: true).");
        }
        const classification = classifyCommand(command);
        if (classification.risk === "block") {
          throw new BridgeError("COMMAND_BLOCKED", classification.reason ?? "Command is not allowed.");
        }
        if (dry_run) {
          return okCompactJson({
            dryRun: true,
            wouldRun: command,
            cwd: absCwd,
            shell: shell ?? (process.platform === "win32" ? "cmd.exe" : "/bin/sh"),
            sandbox: Boolean(sandbox),
            risk: classification.risk,
            reason: classification.reason ?? null,
          });
        }

        await authorizeCommand(
          ctx.permissions,
          sandbox ? `[sandbox] ${command}` : command,
          "run_command"
        );
        if (sandbox) {
          const picked = ctx.workspace.pickRootForRelative(cwd?.trim() || ".");
          const result = await runCommandInSandbox({
            command,
            workspaceRoot: picked.fs.root,
            cwd: absCwd,
            timeoutMs: timeout_ms ?? limits.defaultCommandTimeoutMs,
            shell,
            limits,
          });
          return okCompactJson(result);
        }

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

function registerProcessTool(server: McpServer, ctx: ToolHandlersContext): void {
  server.registerTool(
    "process",
    {
      description:
        "Manage background processes & dev servers: start (command, optional dry_run), read (processId + cursors), input (processId + input), stop (processId, force?), list, or servers (listening local ports).",
      inputSchema: {
        action: z.enum(["start", "read", "input", "stop", "list", "servers"]).describe("Process action"),
        command: z.string().optional().describe("Command for action='start'"),
        cwd: z.string().optional().describe("Working dir for action='start'"),
        shell: z.string().optional().describe("Shell for action='start'"),
        processId: z.string().optional().describe("Managed process id (for read/input/stop)"),
        maxLines: z.number().int().positive().optional().describe("For action='read'"),
        maxBytes: z.number().int().positive().optional().describe("For action='read'"),
        sinceStdout: z.number().int().nonnegative().optional().describe("stdoutCursor from last read"),
        sinceStderr: z.number().int().nonnegative().optional().describe("stderrCursor from last read"),
        input: z.string().optional().describe("Stdin text for action='input'"),
        force: z.boolean().optional().describe("Force kill for action='stop'"),
        dry_run: z.boolean().optional().describe("Preview policy check without starting for action='start'"),
      },
    },
    async (args) => {
      const label = args.processId ?? args.cwd ?? args.action;
      return runTool(ctx, "process", label, async () => {
        switch (args.action) {
          case "start": {
            if (!args.command?.trim()) {
              throw new BridgeError("INVALID_ARGUMENT", "command is required for action='start'.");
            }
            const absCwd = await resolveCommandCwd(ctx.workspace, args.cwd);
            const classification = classifyCommand(args.command);
            if (classification.risk === "block") {
              throw new BridgeError("COMMAND_BLOCKED", classification.reason ?? "Command is not allowed.");
            }
            if (args.dry_run) {
              return okCompactJson({
                dryRun: true,
                wouldStart: args.command,
                cwd: absCwd,
                shell: args.shell ?? (process.platform === "win32" ? "cmd.exe" : "/bin/sh"),
                risk: classification.risk,
                reason: classification.reason ?? null,
              });
            }
            await authorizeCommand(ctx.permissions, args.command, "process");
            try {
              return okCompactJson(ctx.services.processes.startProcess(args.command, absCwd, args.shell));
            } catch (err: unknown) {
              const msg = err instanceof Error ? err.message : "Failed to start process.";
              throw new BridgeError("OPERATION_NOT_SUPPORTED", msg);
            }
          }

          case "read": {
            if (!args.processId?.trim()) {
              throw new BridgeError("INVALID_ARGUMENT", "processId is required for action='read'.");
            }
            try {
              return okCompactJson(
                ctx.services.processes.readOutput(
                  args.processId,
                  args.maxLines,
                  args.maxBytes,
                  args.sinceStdout,
                  args.sinceStderr
                )
              );
            } catch (err: unknown) {
              if (err instanceof Error && err.message === "PROCESS_NOT_FOUND") {
                throw new BridgeError("PROCESS_NOT_FOUND", "The requested process no longer exists.");
              }
              throw err;
            }
          }

          case "input": {
            if (!args.processId?.trim() || args.input === undefined) {
              throw new BridgeError("INVALID_ARGUMENT", "processId and input are required for action='input'.");
            }
            try {
              ctx.services.processes.sendInput(args.processId, args.input);
              return okCompactJson({ processId: args.processId, accepted: true });
            } catch (err: unknown) {
              if (err instanceof Error && err.message === "PROCESS_NOT_FOUND") {
                throw new BridgeError("PROCESS_NOT_FOUND", "The requested process no longer exists.");
              }
              throw new BridgeError("OPERATION_NOT_SUPPORTED", err instanceof Error ? err.message : "Failed.");
            }
          }

          case "stop": {
            if (!args.processId?.trim()) {
              throw new BridgeError("INVALID_ARGUMENT", "processId is required for action='stop'.");
            }
            try {
              await ctx.services.processes.stopProcess(args.processId, args.force ?? false);
              const summary = ctx.services.processes.getSummary(args.processId);
              return okCompactJson({ processId: args.processId, status: summary?.status ?? "stopped" });
            } catch (err: unknown) {
              if (err instanceof Error && err.message === "PROCESS_NOT_FOUND") {
                throw new BridgeError("PROCESS_NOT_FOUND", "The requested process no longer exists.");
              }
              throw err;
            }
          }

          case "list":
            return okCompactJson({ processes: ctx.services.processes.list() });

          case "servers":
            return okCompactJson({ servers: await ctx.services.processes.findListeningServersAsync() });
        }
      });
    }
  );
}

function registerDiagnostics(server: McpServer, ctx: ToolHandlersContext): void {
  server.registerTool(
    "get_diagnostics",
    {
      description: "TypeScript/JavaScript, Python AST/Ruff, JSON, and IDE errors and warnings.",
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
        const seen = new Set<string>();
        const pushItem = (item: {
          file: string;
          line: number;
          column: number;
          severity: string;
          message: string;
          source: string;
          code: string | number;
        }) => {
          if (errorsOnly && item.severity !== "error") return;
          if (warningsOnly && item.severity !== "warning") return;
          const key = `${item.file}:${item.line}:${item.message}`;
          if (seen.has(key)) return;
          seen.add(key);
          items.push(item);
        };

        if (file) {
          const resolved = await ctx.workspace.resolveAbsolute(normalizeRelativePath(file));
          const raw = ctx.services.lsp.getDiagnostics(resolved.fs.root, resolved.absolutePath);
          for (const d of raw) {
            pushItem({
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
              pushItem({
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
            pushItem(d);
          }
        }

        const syntaxDiags = await collectWorkspaceSyntaxDiagnostics(ctx, file);
        for (const d of syntaxDiags) {
          pushItem(d);
        }

        return okCompactJson({ count: items.length, diagnostics: items });
      });
    }
  );
}

function registerHttpRequest(server: McpServer, ctx: ToolHandlersContext): void {
  server.registerTool(
    "http_request",
    {
      description: "HTTP request to localhost only (bounded response).",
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

async function getWorkspaceInfoSnapshot(ctx: ToolHandlersContext) {
  const project = await detectProject(ctx.workspace.primary.root);
  const gitOverview = await ctx.services.git.getOverview();
  const branch = gitOverview.isRepository
    ? await ctx.services.git.branch().catch(() => "")
    : "";
  const status = gitOverview.isRepository
    ? await ctx.services.git.status().catch(() => "")
    : "";
  return {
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
  };
}

function getActiveEditorSnapshot(ctx: ToolHandlersContext) {
  const ideEditor = ctx.services.ideHooks?.getActiveEditor?.();
  if (ideEditor) {
    return { mode: "ide", ...ideEditor };
  }
  const activeFile = process.env.AI_BRIDGE_ACTIVE_FILE?.trim();
  if (!activeFile) {
    return { active: false, mode: "standalone" };
  }
  return {
    active: true,
    mode: "standalone",
    file: activeFile,
  };
}

function registerWorkspaceTool(server: McpServer, ctx: ToolHandlersContext): void {
  server.registerTool(
    "workspace",
    {
      description:
        "Read-only workspace inspection: info (default: roots, project type, git branch/status), editor (open IDE file), env (OS & runtimes, never secrets), servers (listening local ports), processes (managed jobs), context (saved notes), or all.",
      inputSchema: {
        view: z
          .enum(["info", "all", "editor", "env", "servers", "processes", "context"])
          .optional()
          .describe("Section to read (default 'info')"),
      },
    },
    async ({ view = "info" }) =>
      runTool(ctx, "workspace", view, async () => {
        switch (view) {
          case "info":
            return okCompactJson(await getWorkspaceInfoSnapshot(ctx));
          case "editor":
            return okCompactJson(getActiveEditorSnapshot(ctx));
          case "env":
            return okCompactJson(await gatherEnvironmentInfo(ctx.workspace));
          case "servers":
            return okCompactJson({ servers: await ctx.services.processes.findListeningServersAsync() });
          case "processes":
            return okCompactJson({ processes: ctx.services.processes.list() });
          case "context":
            return okCompactJson(await ctx.services.context.getContext());
          case "all": {
            const [info, env, servers, context] = await Promise.all([
              getWorkspaceInfoSnapshot(ctx),
              gatherEnvironmentInfo(ctx.workspace),
              ctx.services.processes.findListeningServersAsync(),
              ctx.services.context.getContext(),
            ]);
            return okCompactJson({
              info,
              editor: getActiveEditorSnapshot(ctx),
              environment: env,
              servers,
              processes: ctx.services.processes.list(),
              context,
            });
          }
        }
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
