import * as fs from "node:fs";
import { spawn } from "node:child_process";
import * as path from "node:path";
import { BridgeError } from "../core/errors.js";
import { isSensitivePath, normalizeRelativePath } from "../security/sensitivePathDetector.js";

const DEFAULT_MAX_DIFF_BYTES = 64 * 1024;
const SKIP_DISCOVERY_DIRS = new Set(["node_modules", ".git", ".venv", "__pycache__", "dist", ".next"]);

export interface GitDiffOptions {
  statOnly?: boolean;
  maxBytes?: number;
}

export interface GitRepoOverview {
  isRepository: boolean;
  repoRoot: string | null;
  nestedRepos: string[];
}

type RepoResolution =
  | { ok: true; repoRoot: string; scopeRel?: string }
  | { ok: false; message: string };

export class GitContextProvider {
  constructor(private readonly cwd: string) {}

  private findEnclosingRepo(startDir: string): string | null {
    let dir = path.resolve(startDir);
    while (true) {
      if (fs.existsSync(path.join(dir, ".git"))) {
        return dir;
      }
      const parent = path.dirname(dir);
      if (parent === dir) {
        return null;
      }
      dir = parent;
    }
  }

  private discoverNestedRepos(maxDepth = 2): string[] {
    const found: string[] = [];
    const walk = (dir: string, rel: string, depth: number) => {
      if (depth > maxDepth || found.length >= 12) return;
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      if (depth > 0 && entries.some((e) => e.name === ".git")) {
        found.push(rel);
        return;
      }
      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        if (SKIP_DISCOVERY_DIRS.has(entry.name)) continue;
        const nextRel = rel ? `${rel}/${entry.name}` : entry.name;
        walk(path.join(dir, entry.name), nextRel, depth + 1);
      }
    };
    walk(this.cwd, "", 0);
    return found;
  }

  private resolveScope(scopePath?: string): RepoResolution {
    let probeDir = this.cwd;
    let absTarget: string | undefined;

    if (scopePath?.trim()) {
      const cleanRel = normalizeRelativePath(scopePath);
      const candidate = path.resolve(this.cwd, cleanRel);
      const relCheck = path.relative(this.cwd, candidate);
      if (relCheck.startsWith("..") || path.isAbsolute(relCheck)) {
        throw new BridgeError("PATH_OUTSIDE_WORKSPACE", `Path escapes workspace: ${scopePath}`);
      }
      absTarget = candidate;
      try {
        const stat = fs.statSync(candidate);
        probeDir = stat.isDirectory() ? candidate : path.dirname(candidate);
      } catch {
        probeDir = path.dirname(candidate);
      }
    }

    const repoRoot = this.findEnclosingRepo(probeDir);
    if (repoRoot) {
      let scopeRel: string | undefined;
      if (absTarget && absTarget !== repoRoot) {
        const relToRepo = path.relative(repoRoot, absTarget).replace(/\\/g, "/");
        if (relToRepo && relToRepo !== ".") {
          scopeRel = relToRepo;
        }
      }
      return { ok: true, repoRoot, scopeRel };
    }

    const nested = this.discoverNestedRepos(2);
    if (nested.length > 0) {
      return {
        ok: false,
        message: `Not a git repository at workspace root (${this.cwd}). Detected nested git repo(s): ${nested.join(", ")}. Pass path: "${nested[0]}" to inspect one.`,
      };
    }

    return {
      ok: false,
      message: `Not a git repository (no .git directory found at ${this.cwd} or nested subfolders).`,
    };
  }

  async getOverview(): Promise<GitRepoOverview> {
    const repoRoot = this.findEnclosingRepo(this.cwd);
    const nestedRepos = repoRoot ? [] : this.discoverNestedRepos(2);
    return {
      isRepository: Boolean(repoRoot),
      repoRoot,
      nestedRepos,
    };
  }

  async status(scopePath?: string): Promise<string> {
    const res = this.resolveScope(scopePath);
    if (!res.ok) return res.message;

    const args = ["status", "--porcelain=v1", "-b"];
    if (res.scopeRel) {
      args.push("--", res.scopeRel);
    }
    const out = await this.runGit(args, res.repoRoot);
    const branchLine = out.split("\n").find((l) => l.startsWith("##"));
    const branch = branchLine?.replace(/^##\s*/, "").split("...")[0] ?? "unknown";
    const lines = out.split("\n").filter((l) => l && !l.startsWith("##"));
    const modified: string[] = [];
    const untracked: string[] = [];
    const deleted: string[] = [];
    const staged: string[] = [];

    for (const line of lines) {
      const code = line.slice(0, 2);
      const file = line.slice(3).trim();
      if (code.includes("?")) {
        untracked.push(file);
      } else if (code[0] !== " " && code[0] !== "?") {
        staged.push(file);
      }
      if (code[1] === "M") {
        modified.push(file);
      }
      if (code[1] === "D" || code === " D") {
        deleted.push(file);
      }
    }

    return [
      `Repo: ${res.repoRoot}`,
      `Branch: ${branch}`,
      `Modified: ${modified.length ? modified.join(", ") : "(none)"}`,
      `Untracked: ${untracked.length ? untracked.join(", ") : "(none)"}`,
      `Deleted: ${deleted.length ? deleted.join(", ") : "(none)"}`,
      `Staged: ${staged.length ? staged.join(", ") : "(none)"}`,
    ].join("\n");
  }

  async branch(scopePath?: string): Promise<string> {
    const res = this.resolveScope(scopePath);
    if (!res.ok) return res.message;

    const branch = (await this.runGit(["rev-parse", "--abbrev-ref", "HEAD"], res.repoRoot)).trim();
    const upstream = (await this.runGit(["rev-parse", "--abbrev-ref", "@{upstream}"], res.repoRoot).catch(() => "")).trim();
    return [`Current branch: ${branch}`, upstream ? `Upstream: ${upstream}` : ""].filter(Boolean).join("\n");
  }

  async log(maxCount = 20, scopePath?: string): Promise<string> {
    const res = this.resolveScope(scopePath);
    if (!res.ok) return res.message;

    const args = ["log", "-n", String(maxCount), "--oneline"];
    if (res.scopeRel) {
      args.push("--", res.scopeRel);
    }
    const out = await this.runGit(args, res.repoRoot);
    return out.trim() || "No commits.";
  }

  async show(revision: string, options?: GitDiffOptions, scopePath?: string): Promise<string> {
    const res = this.resolveScope(scopePath);
    if (!res.ok) return res.message;

    const rev = revision?.trim() || "HEAD";
    const maxBytes = options?.maxBytes ?? DEFAULT_MAX_DIFF_BYTES;
    const stat = await this.runGit(["show", "--stat", rev], res.repoRoot);
    if (options?.statOnly) {
      return stat.trim() || "Empty commit.";
    }
    const full = await this.runGit(["show", rev], res.repoRoot);
    if (Buffer.byteLength(full, "utf8") > maxBytes) {
      return `${stat.trim()}\n\n${full.slice(0, maxBytes)}\n\n(show output truncated — exceeds ${maxBytes} bytes; pass statOnly: true or larger maxBytes)`;
    }
    return `${stat.trim()}\n\n${full}`.trim();
  }

  async stagedDiff(relativePath?: string, options?: GitDiffOptions): Promise<string> {
    const res = this.resolveScope(relativePath);
    if (!res.ok) return res.message;

    const maxBytes = options?.maxBytes ?? DEFAULT_MAX_DIFF_BYTES;
    const statArgs = ["diff", "--cached", "--stat"];
    if (res.scopeRel) {
      statArgs.push("--", res.scopeRel);
    }
    const stat = await this.runGit(statArgs, res.repoRoot);
    if (options?.statOnly) {
      return stat.trim() || "No staged changes.";
    }
    const args = ["diff", "--cached"];
    if (res.scopeRel) {
      args.push("--", res.scopeRel);
    }
    const full = await this.runGit(args, res.repoRoot);
    if (!full.trim()) {
      return "No staged changes.";
    }
    if (Buffer.byteLength(full, "utf8") > maxBytes) {
      return `${stat.trim()}\n\n${full.slice(0, maxBytes)}\n\n(staged diff truncated — exceeds ${maxBytes} bytes)`;
    }
    return full.trim();
  }

  async diff(relativePath?: string, includeSensitive = false, options?: GitDiffOptions): Promise<string> {
    if (relativePath) {
      const norm = normalizeRelativePath(relativePath);
      if (isSensitivePath(norm) && !includeSensitive) {
        throw new BridgeError(
          "SENSITIVE_ACCESS_DENIED",
          "Diff for sensitive paths requires explicit policy approval."
        );
      }
    }
    const res = this.resolveScope(relativePath);
    if (!res.ok) return res.message;

    const maxBytes = options?.maxBytes ?? DEFAULT_MAX_DIFF_BYTES;
    const args = ["diff", "--stat"];
    if (res.scopeRel) {
      args.push("--", res.scopeRel);
    }
    const stat = await this.runGit(args, res.repoRoot);
    if (options?.statOnly) {
      return stat.trim() || "No diff.";
    }
    const fullDiffArgs = ["diff"];
    if (res.scopeRel) {
      fullDiffArgs.push("--", res.scopeRel);
    }
    const full = await this.runGit(fullDiffArgs, res.repoRoot);
    if (!full.trim() && !stat.trim()) {
      return "No diff.";
    }
    if (Buffer.byteLength(full, "utf8") > maxBytes) {
      return `${stat.trim()}\n\n${full.slice(0, maxBytes)}\n\n(diff truncated — exceeds ${maxBytes} bytes; pass path or statOnly: true)`;
    }
    return `${stat.trim()}\n\n${full}`.trim() || "No diff.";
  }

  async stage(paths?: string[]): Promise<string> {
    if (!paths || paths.length === 0) {
      throw new BridgeError(
        "INVALID_ARGUMENT",
        "Specify explicit paths (or ['.']) to stage so sensitive files are not staged blindly."
      );
    }
    for (const p of paths) {
      const norm = normalizeRelativePath(p);
      if (norm !== "." && isSensitivePath(norm)) {
        throw new BridgeError(
          "SENSITIVE_ACCESS_DENIED",
          `Refusing to stage sensitive path: ${norm}`
        );
      }
    }
    const firstScope = paths[0] !== "." ? paths[0] : undefined;
    const res = this.resolveScope(firstScope);
    if (!res.ok) {
      throw new BridgeError("OPERATION_NOT_SUPPORTED", res.message);
    }

    const repoRelativePaths = paths.map((p) => {
      const norm = normalizeRelativePath(p);
      if (norm === ".") {
        return ".";
      }
      const abs = path.resolve(this.cwd, norm);
      return path.relative(res.repoRoot, abs).replace(/\\/g, "/") || ".";
    });
    await this.runGit(["add", "--", ...repoRelativePaths], res.repoRoot);
    return await this.status(firstScope);
  }

  async commit(message: string, scopePath?: string): Promise<string> {
    const trimmed = message.trim();
    if (!trimmed) {
      throw new BridgeError("INVALID_ARGUMENT", "Commit message must not be empty.");
    }
    const res = this.resolveScope(scopePath);
    if (!res.ok) {
      throw new BridgeError("OPERATION_NOT_SUPPORTED", res.message);
    }
    const out = await this.runGit(["commit", "-m", trimmed], res.repoRoot);
    return out.trim() || "Committed.";
  }

  private runGit(args: string[], repoCwd = this.cwd): Promise<string> {
    return new Promise((resolve, reject) => {
      const child = spawn("git", args, {
        cwd: repoCwd,
        windowsHide: true,
        env: process.env,
      });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (d) => {
        stdout += String(d);
      });
      child.stderr.on("data", (d) => {
        stderr += String(d);
      });
      child.on("error", (err) => {
        reject(new BridgeError("OPERATION_NOT_SUPPORTED", `Git not available: ${err.message}`));
      });
      child.on("close", (code) => {
        if (code !== 0) {
          reject(
            new BridgeError(
              "OPERATION_NOT_SUPPORTED",
              stderr.trim() || `git ${args.join(" ")} failed with code ${code}`
            )
          );
          return;
        }
        resolve(stdout);
      });
    });
  }
}

export function gitProviderForRoot(workspaceRoot: string): GitContextProvider {
  return new GitContextProvider(path.resolve(workspaceRoot));
}
