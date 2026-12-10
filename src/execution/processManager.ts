import { randomUUID } from "node:crypto";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import type { ExecutionLimits } from "../config/executionLimitsDefaults.js";
import { redactSecrets, truncateUtf8 } from "./outputRedaction.js";

export type ManagedProcessStatus = "running" | "exited" | "stopped" | "failed";

export interface ManagedProcessSummary {
  processId: string;
  pid: number | undefined;
  command: string;
  cwd: string;
  status: ManagedProcessStatus;
  startedAt: string;
  exitCode: number | null;
  listeningPort?: number;
}

export interface ProcessOutputSlice {
  processId: string;
  status: ManagedProcessStatus;
  exitCode: number | null;
  stdout: string;
  stderr: string;
  truncated: boolean;
  stdoutCursor: number;
  stderrCursor: number;
  droppedBytes: number;
}

interface ManagedProcess {
  id: string;
  command: string;
  cwd: string;
  shell?: string;
  child: ChildProcessWithoutNullStreams;
  status: ManagedProcessStatus;
  startedAt: Date;
  exitCode: number | null;
  stdout: string;
  stderr: string;
  /** Monotonic total characters appended to stdout/stderr since start (for cursor slicing). */
  stdoutTotalChars: number;
  stderrTotalChars: number;
  stdoutBaseOffset: number;
  stderrBaseOffset: number;
  droppedBytes: number;
  listeningPort?: number;
  waiters: Set<() => void>;
}

const PORT_LINE = /\blisten(?:ing)?(?:\s+on)?\s+(?:port\s+)?(\d{2,5})\b/i;

export class ProcessManager {
  private readonly processes = new Map<string, ManagedProcess>();

  constructor(private readonly limits: ExecutionLimits) {}

  disposeAll(): void {
    for (const id of [...this.processes.keys()]) {
      void this.stopProcess(id, true);
    }
    this.processes.clear();
  }

  list(): ManagedProcessSummary[] {
    return [...this.processes.values()].map((p) => this.toSummary(p));
  }

  getSummary(processId: string): ManagedProcessSummary | undefined {
    const p = this.processes.get(processId);
    return p ? this.toSummary(p) : undefined;
  }

  startProcess(
    command: string,
    cwd: string,
    shell?: string
  ): { processId: string; pid: number | undefined; status: "running" } {
    if (this.processes.size >= this.limits.maxManagedProcesses) {
      throw new Error("Maximum managed process count reached.");
    }

    const useShell = shell ?? (process.platform === "win32" ? undefined : "/bin/sh");
    const isExplicitWinCmd = Boolean(useShell && /(?:^|[/\\])cmd(?:\.exe)?$/i.test(useShell));
    const useWinCmd = (useShell === undefined && process.platform === "win32") || isExplicitWinCmd;
    const isPowerShell = Boolean(useShell && /(?:^|[/\\])(pwsh|powershell)(?:\.exe)?$/i.test(useShell));
    const executable =
      useShell ?? (process.platform === "win32" ? process.env.ComSpec ?? "cmd.exe" : "/bin/sh");
    const args = useWinCmd
      ? ["/d", "/s", "/c", `"${command}"`]
      : isPowerShell
        ? ["-NoProfile", "-NonInteractive", "-Command", command]
        : ["-c", command];

    const child = spawn(executable, args, {
      cwd,
      windowsHide: true,
      windowsVerbatimArguments: useWinCmd,
      stdio: "pipe",
      env: minimalEnv(),
      shell: false,
    }) as ChildProcessWithoutNullStreams;

    return this.attachChildProcess(child, command, cwd, shell);
  }

  /** Promotes an already-spawned child process into ProcessManager tracking. */
  adoptChildProcess(
    child: ChildProcessWithoutNullStreams,
    command: string,
    cwd: string,
    initialStdout = "",
    initialStderr = "",
    shell?: string
  ): { processId: string; pid: number | undefined; status: "running" } {
    if (this.processes.size >= this.limits.maxManagedProcesses) {
      throw new Error("Maximum managed process count reached.");
    }
    return this.attachChildProcess(child, command, cwd, shell, initialStdout, initialStderr);
  }

  private attachChildProcess(
    child: ChildProcessWithoutNullStreams,
    command: string,
    cwd: string,
    shell?: string,
    initialStdout = "",
    initialStderr = ""
  ): { processId: string; pid: number | undefined; status: "running" } {
    const id = randomUUID();
    const entry: ManagedProcess = {
      id,
      command,
      cwd,
      shell,
      child,
      status: child.exitCode !== null ? "exited" : "running",
      startedAt: new Date(),
      exitCode: child.exitCode,
      stdout: initialStdout,
      stderr: initialStderr,
      stdoutTotalChars: initialStdout.length,
      stderrTotalChars: initialStderr.length,
      stdoutBaseOffset: 0,
      stderrBaseOffset: 0,
      droppedBytes: 0,
      waiters: new Set(),
    };

    const notify = () => {
      for (const fn of entry.waiters) {
        fn();
      }
      entry.waiters.clear();
    };

    const append = (stream: "out" | "err", chunk: Buffer) => {
      const str = chunk.toString("utf8");
      if (stream === "out") {
        entry.stdout += str;
        entry.stdoutTotalChars += str.length;
        const maxChars = this.limits.maxProcessOutputBytes;
        if (entry.stdout.length > maxChars) {
          const drop = entry.stdout.length - maxChars;
          entry.stdout = entry.stdout.slice(drop);
          entry.stdoutBaseOffset += drop;
          entry.droppedBytes += drop;
        }
      } else {
        entry.stderr += str;
        entry.stderrTotalChars += str.length;
        const maxChars = this.limits.maxProcessOutputBytes;
        if (entry.stderr.length > maxChars) {
          const drop = entry.stderr.length - maxChars;
          entry.stderr = entry.stderr.slice(drop);
          entry.stderrBaseOffset += drop;
          entry.droppedBytes += drop;
        }
      }

      const portMatch = str.match(PORT_LINE);
      if (portMatch) {
        const port = Number(portMatch[1]);
        if (port > 0 && port <= 65535) {
          entry.listeningPort = port;
        }
      }
      notify();
    };

    child.stdout?.on("data", (d: Buffer) => append("out", d));
    child.stderr?.on("data", (d: Buffer) => append("err", d));

    child.on("error", () => {
      entry.status = "failed";
      entry.exitCode = null;
      notify();
    });

    child.on("close", (code) => {
      entry.exitCode = code;
      if (entry.status === "running") {
        entry.status = "exited";
      }
      notify();
    });

    this.processes.set(id, entry);
    return { processId: id, pid: child.pid, status: "running" };
  }

  readOutput(
    processId: string,
    maxLines?: number,
    maxBytes?: number,
    sinceStdout?: number,
    sinceStderr?: number
  ): ProcessOutputSlice {
    const entry = this.processes.get(processId);
    if (!entry) {
      throw new Error("PROCESS_NOT_FOUND");
    }

    let rawOut = entry.stdout;
    if (sinceStdout !== undefined) {
      const start = Math.max(0, sinceStdout - entry.stdoutBaseOffset);
      rawOut = rawOut.slice(start);
    }
    let rawErr = entry.stderr;
    if (sinceStderr !== undefined) {
      const start = Math.max(0, sinceStderr - entry.stderrBaseOffset);
      rawErr = rawErr.slice(start);
    }

    const byteCap = maxBytes ?? this.limits.maxStdoutBytes;
    let stdout = redactSecrets(rawOut);
    let stderr = redactSecrets(rawErr);
    let truncated = false;

    const tOut = truncateUtf8(stdout, byteCap);
    stdout = tOut.text;
    truncated = truncated || tOut.truncated;
    const tErr = truncateUtf8(stderr, this.limits.maxStderrBytes);
    stderr = tErr.text;
    truncated = truncated || tErr.truncated;

    if (maxLines !== undefined && maxLines > 0) {
      stdout = tailLines(stdout, maxLines);
      stderr = tailLines(stderr, maxLines);
    }

    return {
      processId,
      status: entry.status,
      exitCode: entry.exitCode,
      stdout,
      stderr,
      truncated,
      stdoutCursor: entry.stdoutTotalChars,
      stderrCursor: entry.stderrTotalChars,
      droppedBytes: entry.droppedBytes,
    };
  }

  async waitForProcess(
    processId: string,
    waitMs = 5000,
    sinceStdout?: number,
    sinceStderr?: number
  ): Promise<ProcessOutputSlice> {
    const entry = this.processes.get(processId);
    if (!entry) {
      throw new Error("PROCESS_NOT_FOUND");
    }

    const hasPendingOut =
      (sinceStdout !== undefined && entry.stdoutTotalChars > sinceStdout) ||
      (sinceStderr !== undefined && entry.stderrTotalChars > sinceStderr);

    if (entry.status === "running" && !hasPendingOut && waitMs > 0) {
      const clampedWait = Math.min(Math.max(waitMs, 50), 30_000);
      await new Promise<void>((resolve) => {
        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          entry.waiters.delete(onUpdate);
          resolve();
        };
        const onUpdate = () => {
          if (entry.status !== "running") {
            finish();
          } else if (sinceStdout !== undefined || sinceStderr !== undefined) {
            if (
              (sinceStdout !== undefined && entry.stdoutTotalChars > sinceStdout) ||
              (sinceStderr !== undefined && entry.stderrTotalChars > sinceStderr)
            ) {
              finish();
            }
          }
        };
        const timer = setTimeout(finish, clampedWait);
        entry.waiters.add(onUpdate);
      });
    }

    return this.readOutput(processId, undefined, undefined, sinceStdout, sinceStderr);
  }

  sendInput(processId: string, input: string): void {
    const entry = this.processes.get(processId);
    if (!entry) {
      throw new Error("PROCESS_NOT_FOUND");
    }
    if (entry.status !== "running") {
      throw new Error("Process is not running.");
    }
    if (!entry.child.stdin.writable) {
      throw new Error("Process stdin is not available.");
    }
    entry.child.stdin.write(input);
  }

  async stopProcess(processId: string, force = false): Promise<void> {
    const entry = this.processes.get(processId);
    if (!entry) {
      throw new Error("PROCESS_NOT_FOUND");
    }
    if (entry.status !== "running") {
      return;
    }

    if (!force) {
      try {
        entry.child.kill("SIGTERM");
      } catch {
        // ignore
      }
      await waitForExit(entry.child, 5000);
      if (entry.status === "running") {
        force = true;
      }
    }

    if (force && entry.status === "running") {
      try {
        if (process.platform === "win32" && entry.child.pid) {
          spawn("taskkill", ["/pid", String(entry.child.pid), "/f", "/t"], { stdio: "ignore" });
        } else {
          entry.child.kill("SIGKILL");
        }
      } catch {
        // ignore
      }
      entry.status = "stopped";
    } else if (entry.status === "running") {
      entry.status = "stopped";
    }
  }

  findListeningServers(): { port: number; protocol: "http"; status: "listening"; processId: string }[] {
    const out: { port: number; protocol: "http"; status: "listening"; processId: string }[] = [];
    for (const p of this.processes.values()) {
      if (p.listeningPort && p.status === "running") {
        out.push({
          port: p.listeningPort,
          protocol: "http",
          status: "listening",
          processId: p.id,
        });
      }
    }
    return out;
  }

  private toSummary(p: ManagedProcess): ManagedProcessSummary {
    return {
      processId: p.id,
      pid: p.child.pid,
      command: p.command,
      cwd: p.cwd,
      status: p.status,
      startedAt: p.startedAt.toISOString(),
      exitCode: p.exitCode,
      listeningPort: p.listeningPort,
    };
  }
}

function tailLines(text: string, maxLines: number): string {
  const lines = text.split("\n");
  if (lines.length <= maxLines) {
    return text;
  }
  return lines.slice(-maxLines).join("\n");
}

function minimalEnv(): NodeJS.ProcessEnv {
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
    "PYTHONPATH",
    "VIRTUAL_ENV",
  ];
  const env: NodeJS.ProcessEnv = {};
  for (const key of allow) {
    if (process.env[key] !== undefined) {
      env[key] = process.env[key];
    }
  }
  env.CI = "true";
  env.FORCE_COLOR = "0";
  return env;
}

function waitForExit(child: ChildProcessWithoutNullStreams, ms: number): Promise<void> {
  return new Promise((resolve) => {
    if (child.exitCode !== null) {
      resolve();
      return;
    }
    const timer = setTimeout(resolve, ms);
    child.once("close", () => {
      clearTimeout(timer);
      resolve();
    });
  });
}
