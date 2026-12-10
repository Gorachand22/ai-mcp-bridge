import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { WorkspaceFilesystem } from "./filesystem.js";
import { compileGlob } from "./glob.js";
import { isSensitivePath, normalizeRelativePath } from "../security/sensitivePathDetector.js";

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

export interface SearchMatch {
  file: string;
  line: number;
  text: string;
  contextBefore?: string[];
  contextAfter?: string[];
}

export interface SearchFileSummary {
  file: string;
  matchCount: number;
  firstLine: number;
}

export interface SearchOptions {
  allowSensitiveTargets?: boolean;
  maxFileBytes?: number;
  isRegex?: boolean;
  caseSensitive?: boolean;
  include?: string;
  exclude?: string;
  maxResults?: number;
  filesOnly?: boolean;
  contextLines?: number;
  maxLineLength?: number;
}

export async function searchInWorkspace(
  fsApi: WorkspaceFilesystem,
  query: string,
  scopePath?: string,
  options?: SearchOptions
): Promise<SearchMatch[]> {
  if (!query.trim()) {
    return [];
  }

  const allowSensitive = options?.allowSensitiveTargets ?? false;
  const maxFileBytes = options?.maxFileBytes ?? 2 * 1024 * 1024;
  const maxMatches = Math.min(Math.max(options?.maxResults ?? 200, 1), 500);
  const caseSensitive = options?.caseSensitive ?? true;
  const contextLines = Math.min(Math.max(options?.contextLines ?? 0, 0), 5);
  const maxLineLength = Math.min(Math.max(options?.maxLineLength ?? 300, 80), 2000);
  const includeMatcher = options?.include?.trim() ? compileGlob(options.include.trim()) : undefined;
  const excludeMatcher = options?.exclude?.trim() ? compileGlob(options.exclude.trim()) : undefined;

  let regex: RegExp | undefined;
  if (options?.isRegex) {
    regex = new RegExp(query, caseSensitive ? "" : "i");
  } else if (!caseSensitive) {
    query = query.toLowerCase();
  }

  const matchLine = (line: string): boolean => {
    if (regex) {
      return regex.test(line);
    }
    return caseSensitive ? line.includes(query) : line.toLowerCase().includes(query);
  };

  const workspaceRoot = fsApi.rootReal;
  const matches: SearchMatch[] = [];

  if (scopePath) {
    const displayScope = normalizeRelativePath(scopePath);
    const abs = await fsApi.resolveRelativePath(displayScope);
    const stat = await fs.stat(abs);

    if (stat.isFile()) {
      if (isSensitivePath(displayScope) && !allowSensitive) {
        throw new Error("Sensitive file search requires approval before reading.");
      }
      await searchFile(
        abs,
        workspaceRoot,
        matchLine,
        matches,
        maxMatches,
        allowSensitive,
        maxFileBytes,
        includeMatcher,
        excludeMatcher,
        contextLines,
        maxLineLength
      );
      return matches;
    }

    if (stat.isDirectory()) {
      await walkAndSearch(
        abs,
        workspaceRoot,
        matchLine,
        matches,
        maxMatches,
        allowSensitive,
        maxFileBytes,
        includeMatcher,
        excludeMatcher,
        contextLines,
        maxLineLength
      );
      return matches;
    }
  }

  await walkAndSearch(
    workspaceRoot,
    workspaceRoot,
    matchLine,
    matches,
    maxMatches,
    allowSensitive,
    maxFileBytes,
    includeMatcher,
    excludeMatcher,
    contextLines,
    maxLineLength
  );
  return matches;
}

export function summarizeSearchByFile(matches: SearchMatch[]): SearchFileSummary[] {
  const map = new Map<string, SearchFileSummary>();
  for (const m of matches) {
    const existing = map.get(m.file);
    if (existing) {
      existing.matchCount++;
    } else {
      map.set(m.file, { file: m.file, matchCount: 1, firstLine: m.line });
    }
  }
  return [...map.values()];
}

async function walkAndSearch(
  startDir: string,
  workspaceRoot: string,
  matchLine: (line: string) => boolean,
  matches: SearchMatch[],
  maxMatches: number,
  allowSensitiveTargets: boolean,
  maxFileBytes: number,
  includeMatcher?: RegExp,
  excludeMatcher?: RegExp,
  contextLines = 0,
  maxLineLength = 300
): Promise<void> {
  const dirQueue: string[] = [startDir];

  while (dirQueue.length > 0 && matches.length < maxMatches) {
    const dirs = dirQueue.splice(0, 16);
    const candidateFiles: string[] = [];

    await Promise.all(
      dirs.map(async (dir) => {
        if (matches.length >= maxMatches) {
          return;
        }
        let entries;
        try {
          entries = await fs.readdir(dir, { withFileTypes: true });
        } catch {
          return;
        }

        for (const entry of entries) {
          const full = path.join(dir, entry.name);
          if (entry.isDirectory()) {
            if (!DEFAULT_IGNORE_DIRS.has(entry.name)) {
              dirQueue.push(full);
            }
          } else if (entry.isFile()) {
            candidateFiles.push(full);
          }
        }
      })
    );

    for (let i = 0; i < candidateFiles.length && matches.length < maxMatches; i += 16) {
      const batch = candidateFiles.slice(i, i + 16);
      await Promise.all(
        batch.map((filePath) =>
          searchFile(
            filePath,
            workspaceRoot,
            matchLine,
            matches,
            maxMatches,
            allowSensitiveTargets,
            maxFileBytes,
            includeMatcher,
            excludeMatcher,
            contextLines,
            maxLineLength
          )
        )
      );
    }
  }
}

async function searchFile(
  filePath: string,
  workspaceRoot: string,
  matchLine: (line: string) => boolean,
  matches: SearchMatch[],
  maxMatches: number,
  allowSensitiveTargets: boolean,
  maxFileBytes: number,
  includeMatcher?: RegExp,
  excludeMatcher?: RegExp,
  contextLines = 0,
  maxLineLength = 300
): Promise<void> {
  if (matches.length >= maxMatches) {
    return;
  }

  const relativeFile = path.relative(workspaceRoot, filePath).replace(/\\/g, "/");
  if (isSensitivePath(relativeFile) && !allowSensitiveTargets) {
    return;
  }
  if (includeMatcher && !includeMatcher.test(relativeFile)) {
    return;
  }
  if (excludeMatcher && excludeMatcher.test(relativeFile)) {
    return;
  }

  try {
    const stat = await fs.stat(filePath);
    if (stat.size > maxFileBytes || stat.size === 0) {
      return;
    }
    const content = await fs.readFile(filePath, "utf8");
    const lines = content.split(/\r?\n/);
    for (let idx = 0; idx < lines.length; idx++) {
      if (matches.length >= maxMatches) {
        return;
      }
      const line = lines[idx]!;
      if (matchLine(line)) {
        const trimmed = line.trimEnd();
        const text =
          trimmed.length > maxLineLength ? `${trimmed.slice(0, maxLineLength)}…` : trimmed;
        const match: SearchMatch = {
          file: relativeFile,
          line: idx + 1,
          text,
        };
        if (contextLines > 0) {
          match.contextBefore = lines
            .slice(Math.max(0, idx - contextLines), idx)
            .map((l) => (l.length > maxLineLength ? `${l.slice(0, maxLineLength)}…` : l));
          match.contextAfter = lines
            .slice(idx + 1, Math.min(lines.length, idx + 1 + contextLines))
            .map((l) => (l.length > maxLineLength ? `${l.slice(0, maxLineLength)}…` : l));
        }
        matches.push(match);
      }
    }
  } catch {
    // Skip unreadable files
  }
}
