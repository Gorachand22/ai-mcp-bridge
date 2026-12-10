import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { WorkspaceFilesystem } from "./filesystem.js";
import { isSensitivePath, isSensitiveDirectoryPath, normalizeRelativePath } from "../security/sensitivePathDetector.js";

const DEFAULT_IGNORE_DIRS = new Set([
  "node_modules",
  ".git",
  "dist",
  "build",
  "coverage",
  ".next",
  "target",
  "vendor",
  ".venv",
  "__pycache__",
]);

export interface ListDirEntry {
  path: string;
  type: "dir" | "file";
  size?: number;
  children?: number;
  depth: number;
}

export interface ListDirOptions {
  depth?: number;
  includeHidden?: boolean;
  includeIgnored?: boolean;
  allowSensitive?: boolean;
  maxEntries?: number;
}

export async function listWorkspaceDir(
  fsApi: WorkspaceFilesystem,
  relativeDir = ".",
  options?: ListDirOptions
): Promise<{ entries: ListDirEntry[]; truncated: boolean }> {
  const maxDepth = Math.min(Math.max(options?.depth ?? 1, 1), 4);
  const maxEntries = Math.min(Math.max(options?.maxEntries ?? 200, 1), 500);
  const includeHidden = options?.includeHidden ?? false;
  const includeIgnored = options?.includeIgnored ?? false;
  const allowSensitive = options?.allowSensitive ?? false;

  const norm = normalizeRelativePath(relativeDir || ".");
  const absTarget = await fsApi.resolveRelativePath(norm);
  const stat = await fs.stat(absTarget);
  if (!stat.isDirectory()) {
    throw new Error(`Path is not a directory: ${norm}`);
  }

  const rootReal = fsApi.rootReal;
  const entries: ListDirEntry[] = [];
  let truncated = false;

  const walk = async (dirAbs: string, currentDepth: number): Promise<void> => {
    if (truncated || currentDepth > maxDepth) {
      return;
    }

    let rawEntries;
    try {
      rawEntries = await fs.readdir(dirAbs, { withFileTypes: true });
    } catch {
      return;
    }

    rawEntries.sort((a, b) => {
      if (a.isDirectory() !== b.isDirectory()) {
        return a.isDirectory() ? -1 : 1;
      }
      return a.name.localeCompare(b.name);
    });

    for (const item of rawEntries) {
      if (entries.length >= maxEntries) {
        truncated = true;
        return;
      }
      if (!includeHidden && item.name.startsWith(".")) {
        continue;
      }
      if (item.isDirectory() && !includeIgnored && DEFAULT_IGNORE_DIRS.has(item.name)) {
        continue;
      }

      const full = path.join(dirAbs, item.name);
      const rel = path.relative(rootReal, full).replace(/\\/g, "/");
      if (!allowSensitive && (isSensitivePath(rel) || isSensitiveDirectoryPath(rel))) {
        continue;
      }

      if (item.isDirectory()) {
        const childNames = await fs.readdir(full).catch(() => []);
        entries.push({
          path: rel,
          type: "dir",
          children: childNames.length,
          depth: currentDepth,
        });
        if (currentDepth < maxDepth) {
          await walk(full, currentDepth + 1);
        }
      } else if (item.isFile()) {
        const st = await fs.stat(full).catch(() => undefined);
        entries.push({
          path: rel,
          type: "file",
          size: st?.size,
          depth: currentDepth,
        });
      }
    }
  };

  await walk(absTarget, 1);
  return { entries, truncated };
}
