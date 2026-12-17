import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync } from "node:fs";
import * as path from "node:path";
import type { ExecutionLimits } from "../config/limits.js";
import type { ProcessManager } from "./processManager.js";
import { redactSecrets, truncateUtf8 } from "./outputRedaction.js";

export interface CommandRunResult {
  success: boolean;
  exitCode: number | null;
  stdout: string;
  stderr: string;
  durationMs: number;
  timedOut: boolean;
  backgrounded?: boolean;
  processId?: string;
  stdoutTruncated: boolean;
  stderrTruncated: boolean;
  error: string | null;
}

export interface RunCommandOptions {
  command: string;
  cwd: string;
  timeoutMs: number;
  shell?: string;
  limits: ExecutionLimits;
  backgroundAfterMs?: number;
  processManager?: ProcessManager;
  envOverrides?: Record<string, string>;
}

let activeCommands = 0;

export function getActiveCommandCount(): number {
  return activeCommands;
}

let cachedPwsh: string | null | undefined;

/** Absolute path of PowerShell 7 (pwsh.exe) on PATH or in its default folder, or null. */
export function findPwsh(): string | null {
  if (cachedPwsh !== undefined) return cachedPwsh;
  cachedPwsh = null;
  if (process.platform !== "win32") return cachedPwsh;
  const dirs = (process.env.PATH ?? "").split(path.delimiter).filter(Boolean);
  dirs.push(path.join(process.env.ProgramFiles ?? "C:/Program Files", "PowerShell", "7"));
  for (const dir of dirs) {
    const candidate = path.join(dir, "pwsh.exe");
    if (existsSync(candidate)) {
      cachedPwsh = candidate;
      break;
    }
  }
  return cachedPwsh;
}

/**
 * Windows PowerShell 5.1 rejects `&&`/`||` and reports exit code 1 when a native command is
 * cut short by `| Select-Object -First N`, although its output is complete. Models ask for
 * "powershell.exe" by habit, so run PowerShell 7 instead when it is installed.
 */
export function upgradeWindowsPowerShell(shell: string | undefined): string | undefined {
  if (!shell || process.platform !== "win32") return shell;
  if (!/^powershell(?:\.exe)?$/i.test(path.basename(shell))) return shell;
  return findPwsh() ?? shell;
}

export async function runShellCommand(options: RunCommandOptions): Promise<CommandRunResult> {
  const { command, cwd, timeoutMs, shell, limits, backgroundAfterMs, processManager, envOverrides } = options;
  const started = Date.now();

  if (activeCommands >= limits.maxConcurrentCommands) {
    return {
      success: false,
      exitCode: null,
      stdout: "",
      stderr: "",
      durationMs: 0,
      timedOut: false,
      stdoutTruncated: false,
      stderrTruncated: false,
      error: "Too many concurrent commands. Try again shortly.",
    };
  }

  activeCommands++;
  try {
    return await runShellCommandInner(
      command,
      cwd,
      timeoutMs,
      shell,
      limits,
      started,
      backgroundAfterMs,
      processManager,
      envOverrides
    );
  } finally {
    activeCommands--;
  }
}

async function runShellCommandInner(
  command: string,
  cwd: string,
  timeoutMs: number,
  shell: string | undefined,
  limits: ExecutionLimits,
  started: number,
  backgroundAfterMs?: number,
  processManager?: ProcessManager,
  envOverrides?: Record<string, string>
): Promise<CommandRunResult> {
  const useShell = upgradeWindowsPowerShell(shell ?? (process.platform === "win32" ? undefined : "/bin/sh"));
  const isExplicitWinCmd = Boolean(useShell && /(?:^|[/\\])cmd(?:\.exe)?$/i.test(useShell));
  const useWinCmd = (useShell === undefined && process.platform === "win32") || isExplicitWinCmd;
  const isPowerShell = Boolean(useShell && /(?:^|[/\\])(pwsh|powershell)(?:\.exe)?$/i.test(useShell));
  const executable = useShell ?? (process.platform === "win32" ? process.env.ComSpec ?? "cmd.exe" : "/bin/sh");
  const args = useWinCmd
    ? ["/d", "/s", "/c", `"${command}"`]
    : isPowerShell
      ? ["-NoProfile", "-NonInteractive", "-Command", command]
      : ["-c", command];

  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let timedOut = false;
    let settled = false;

    const child = spawn(executable, args, {
      cwd,
      windowsHide: true,
      windowsVerbatimArguments: useWinCmd,
      env: sanitizedEnv(envOverrides),
      shell: false,
    }) as ChildProcessWithoutNullStreams;

    let bgTimer: NodeJS.Timeout | undefined;
    const hardTimer = setTimeout(() => {
      if (settled) return;
      timedOut = true;
      try {
        child.kill("SIGTERM");
      } catch {
        // ignore
      }
      setTimeout(() => {
        if (settled) return;
        if (process.platform === "win32" && child.pid) {
          try {
            spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { windowsHide: true });
          } catch {
            // ignore
          }
        }
        try {
          child.kill("SIGKILL");
        } catch {
          // ignore
        }
      }, 1000);
    }, timeoutMs);

    const onStdout = (d: Buffer) => {
      const str = d.toString("utf8");
      stdoutBytes += d.length;
      if (stdoutBytes <= limits.maxStdoutBytes * 2) {
        stdout += str;
      }
    };
    const onStderr = (d: Buffer) => {
      const str = d.toString("utf8");
      stderrBytes += d.length;
      if (stderrBytes <= limits.maxStderrBytes * 2) {
        stderr += str;
      }
    };

    child.stdout?.on("data", onStdout);
    child.stderr?.on("data", onStderr);

    if (backgroundAfterMs !== undefined && backgroundAfterMs > 0 && processManager) {
      bgTimer = setTimeout(() => {
        if (settled) return;
        settled = true;
        clearTimeout(hardTimer);
        child.stdout?.off("data", onStdout);
        child.stderr?.off("data", onStderr);
        try {
          const adopted = processManager.adoptChildProcess(
            child,
            command,
            cwd,
            stdout,
            stderr,
            shell
          );
          const out = finalizeOutput(stdout, stderr, limits);
          resolve({
            success: true,
            exitCode: null,
            stdout: out.stdout,
            stderr: out.stderr,
            durationMs: Date.now() - started,
            timedOut: false,
            backgrounded: true,
            processId: adopted.processId,
            stdoutTruncated: out.stdoutTruncated,
            stderrTruncated: out.stderrTruncated,
            error: null,
          });
        } catch (err: unknown) {
          resolve({
            success: false,
            exitCode: null,
            stdout,
            stderr,
            durationMs: Date.now() - started,
            timedOut: false,
            stdoutTruncated: false,
            stderrTruncated: false,
            error: err instanceof Error ? err.message : "Failed to background process.",
          });
        }
      }, backgroundAfterMs);
    }

    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(hardTimer);
      if (bgTimer) clearTimeout(bgTimer);
      const out = finalizeOutput(stdout, stderr, limits);
      resolve({
        success: false,
        exitCode: null,
        stdout: out.stdout,
        stderr: out.stderr,
        durationMs: Date.now() - started,
        timedOut: false,
        stdoutTruncated: out.stdoutTruncated,
        stderrTruncated: out.stderrTruncated,
        error: err.message.includes("ENOENT") ? "Command or shell not found." : err.message,
      });
    });

    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(hardTimer);
      if (bgTimer) clearTimeout(bgTimer);
      const out = finalizeOutput(stdout, stderr, limits);
      const exitCode = timedOut ? null : code;
      resolve({
        success: !timedOut && code === 0,
        exitCode,
        stdout: out.stdout,
        stderr: out.stderr,
        durationMs: Date.now() - started,
        timedOut,
        stdoutTruncated: out.stdoutTruncated,
        stderrTruncated: out.stderrTruncated,
        error: timedOut ? "Command timed out." : null,
      });
    });
  });
}

function finalizeOutput(
  stdout: string,
  stderr: string,
  limits: ExecutionLimits
): { stdout: string; stderr: string; stdoutTruncated: boolean; stderrTruncated: boolean } {
  const sOut = truncateUtf8(redactSecrets(stdout), limits.maxStdoutBytes);
  const sErr = truncateUtf8(redactSecrets(stderr), limits.maxStderrBytes);
  return {
    stdout: sOut.text,
    stderr: sErr.text,
    stdoutTruncated: sOut.truncated,
    stderrTruncated: sErr.truncated,
  };
}

function sanitizedEnv(overrides?: Record<string, string>): NodeJS.ProcessEnv {
  const allow = [
    "PATH",
    "Path",
    "PATHEXT",
    "SystemRoot",
    "WINDIR",
    "COMSPEC",
    "SystemDrive",
    "HOMEDRIVE",
    "HOMEPATH",
    "HOME",
    "USERPROFILE",
    "LOCALAPPDATA",
    "APPDATA",
    "PROGRAMDATA",
    "ProgramData",
    "ProgramFiles",
    "ProgramFiles(x86)",
    "CommonProgramFiles",
    "TEMP",
    "TMP",
    "LANG",
    "LC_ALL",
    "NODE_OPTIONS",
    "PYTHONPATH",
    "VIRTUAL_ENV",
  ];
  const env: NodeJS.ProcessEnv = {};
  for (const key of allow) {
    if (process.env[key] !== undefined) {
      env[key] = process.env[key];
    }
  }
  if (overrides) {
    for (const [k, v] of Object.entries(overrides)) {
      if (k.toUpperCase() === "PATH") {
        delete env.Path;
        env.PATH = v;
      } else {
        env[k] = v;
      }
    }
  }
  env.CI = "true";
  env.FORCE_COLOR = "0";
  return env;
}
