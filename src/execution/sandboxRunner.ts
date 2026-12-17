import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { ExecutionLimits } from "../config/limits.js";
import { isSensitiveDirectoryPath, isSensitivePath } from "../security/sensitivePathDetector.js";
import { runShellCommand, type CommandRunResult } from "./commandRunner.js";

const SKIP_DIRS = new Set([
  ".git",
  "node_modules",
  ".venv",
  "venv",
  "dist",
  "build",
  ".next",
  "__pycache__",
  "target",
  ".turbo",
]);

const MAX_SANDBOX_FILES = 4000;
const MAX_SANDBOX_BYTES = 64 * 1024 * 1024;

export interface SandboxChangedFiles {
  created: string[];
  modified: string[];
  deleted: string[];
  truncated?: boolean;
}

export interface SandboxCommandResult extends CommandRunResult {
  sandboxed: true;
  sandboxSkippedSensitiveFiles: number;
  sandboxCopyTruncated: boolean;
  sandboxChangedFiles: SandboxChangedFiles;
}

interface SnapshotEntry {
  size: number;
  mtimeMs: number;
}

export async function runCommandInSandbox(options: {
  command: string;
  workspaceRoot: string;
  cwd: string;
  timeoutMs: number;
  shell?: string;
  limits: ExecutionLimits;
}): Promise<SandboxCommandResult> {
  const sandboxBase = await fs.mkdtemp(path.join(os.tmpdir(), "aimcp-sandbox-"));
  const wsDir = path.join(sandboxBase, "workspace");
  const homeDir = path.join(sandboxBase, "home");
  const tempDir = path.join(sandboxBase, "tmp");
  const linkedPaths: string[] = [];

  try {
    await Promise.all([
      fs.mkdir(wsDir, { recursive: true }),
      fs.mkdir(homeDir, { recursive: true }),
      fs.mkdir(tempDir, { recursive: true }),
    ]);

    const copyStats = await copyWorkspaceIntoSandbox(options.workspaceRoot, wsDir);

    // Link node_modules / .venv only when the command won't install/remove dependencies inside them.
    const mutatesDeps =
      /\b(npm|pnpm|yarn|bun|pip|pip3|poetry|uv)\s+(install|i\b|add|remove|uninstall|update|upgrade)\b/i.test(
        options.command
      ) || /\b(node_modules|\.venv|venv)\b/i.test(options.command);

    if (!mutatesDeps) {
      for (const depDir of ["node_modules", ".venv"]) {
        const srcDep = path.join(options.workspaceRoot, depDir);
        const dstDep = path.join(wsDir, depDir);
        const exists = await fs
          .stat(srcDep)
          .then((s) => s.isDirectory())
          .catch(() => false);
        if (exists) {
          try {
            await fs.symlink(srcDep, dstDep, process.platform === "win32" ? "junction" : "dir");
            linkedPaths.push(dstDep);
          } catch {
            // Non-fatal if symlink/junction is unavailable
          }
        }
      }
    }

    const relCwd = path.relative(path.resolve(options.workspaceRoot), path.resolve(options.cwd));
    const sandboxCwd =
      relCwd && !relCwd.startsWith("..") && !path.isAbsolute(relCwd)
        ? path.join(wsDir, relCwd)
        : wsDir;
    await fs.mkdir(sandboxCwd, { recursive: true });

    const beforeSnapshot = await snapshotTree(wsDir);

    const basePath = process.env.PATH ?? process.env.Path ?? "";
    const binPaths = [
      path.join(options.workspaceRoot, "node_modules", ".bin"),
      path.join(options.workspaceRoot, ".venv", process.platform === "win32" ? "Scripts" : "bin"),
    ].join(path.delimiter);

    const envOverrides: Record<string, string> = {
      HOME: homeDir,
      USERPROFILE: homeDir,
      TEMP: tempDir,
      TMP: tempDir,
      APPDATA: path.join(homeDir, "AppData", "Roaming"),
      LOCALAPPDATA: path.join(homeDir, "AppData", "Local"),
      PATH: basePath ? `${binPaths}${path.delimiter}${basePath}` : binPaths,
      NODE_PATH: path.join(options.workspaceRoot, "node_modules"),
    };

    const result = await runShellCommand({
      command: options.command,
      cwd: sandboxCwd,
      timeoutMs: options.timeoutMs,
      shell: options.shell,
      limits: options.limits,
      envOverrides,
    });

    const afterSnapshot = await snapshotTree(wsDir);
    const sandboxChangedFiles = diffSnapshots(beforeSnapshot, afterSnapshot);

    return {
      ...result,
      sandboxed: true,
      sandboxSkippedSensitiveFiles: copyStats.skippedSensitive,
      sandboxCopyTruncated: copyStats.truncated,
      sandboxChangedFiles,
    };
  } finally {
    // Unlink junctions/symlinks first before recursive cleanup.
    for (const lp of linkedPaths) {
      await fs.unlink(lp).catch(() => undefined);
    }
    await fs.rm(sandboxBase, { recursive: true, force: true }).catch(() => undefined);
  }
}

async function copyWorkspaceIntoSandbox(
  srcRoot: string,
  dstRoot: string
): Promise<{ files: number; bytes: number; skippedSensitive: number; truncated: boolean }> {
  let files = 0;
  let bytes = 0;
  let skippedSensitive = 0;
  let truncated = false;

  const walk = async (rel: string): Promise<void> => {
    if (truncated) return;
    const srcDir = rel ? path.join(srcRoot, rel) : srcRoot;
    let entries;
    try {
      entries = await fs.readdir(srcDir, { withFileTypes: true });
    } catch {
      return;
    }

    for (const entry of entries) {
      if (truncated) return;
      const childRel = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name) || isSensitiveDirectoryPath(childRel)) {
          continue;
        }
        await fs.mkdir(path.join(dstRoot, childRel), { recursive: true });
        await walk(childRel);
      } else if (entry.isFile()) {
        if (isSensitivePath(childRel)) {
          skippedSensitive++;
          continue;
        }
        if (files >= MAX_SANDBOX_FILES) {
          truncated = true;
          return;
        }
        try {
          const st = await fs.stat(path.join(srcRoot, childRel));
          if (bytes + st.size > MAX_SANDBOX_BYTES) {
            truncated = true;
            continue;
          }
          await fs.copyFile(path.join(srcRoot, childRel), path.join(dstRoot, childRel));
          files++;
          bytes += st.size;
        } catch {
          // ignore unreadable files
        }
      }
    }
  };

  await walk("");
  return { files, bytes, skippedSensitive, truncated };
}

async function snapshotTree(root: string): Promise<Map<string, SnapshotEntry>> {
  const map = new Map<string, SnapshotEntry>();
  const walk = async (rel: string): Promise<void> => {
    const dir = rel ? path.join(root, rel) : root;
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const childRel = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isSymbolicLink() || SKIP_DIRS.has(entry.name)) {
        continue;
      }
      if (entry.isDirectory()) {
        await walk(childRel);
      } else if (entry.isFile()) {
        try {
          const st = await fs.stat(path.join(root, childRel));
          map.set(childRel, { size: st.size, mtimeMs: st.mtimeMs });
        } catch {
          // ignore
        }
      }
    }
  };
  await walk("");
  return map;
}

function diffSnapshots(
  before: Map<string, SnapshotEntry>,
  after: Map<string, SnapshotEntry>
): SandboxChangedFiles {
  const created: string[] = [];
  const modified: string[] = [];
  const deleted: string[] = [];
  let truncated = false;
  const CAP = 50;

  for (const [k, a] of after) {
    const b = before.get(k);
    if (!b) {
      if (created.length < CAP) created.push(k);
      else truncated = true;
    } else if (b.size !== a.size || b.mtimeMs !== a.mtimeMs) {
      if (modified.length < CAP) modified.push(k);
      else truncated = true;
    }
  }
  for (const k of before.keys()) {
    if (!after.has(k)) {
      if (deleted.length < CAP) deleted.push(k);
      else truncated = true;
    }
  }
  return truncated ? { created, modified, deleted, truncated } : { created, modified, deleted };
}
