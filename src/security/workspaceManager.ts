import * as fs from "node:fs/promises";
import * as path from "node:path";
import { WorkspaceFilesystem, WorkspacePathError } from "../workspace/filesystem.js";
import { normalizeRelativePath } from "./sensitivePathDetector.js";
import {
  DEFAULT_EXTERNAL_ACCESS_POLICY,
  formatAllowedDrives,
  isDriveAllowed,
  isExplicitAbsolutePath,
  isPathAtOrInside,
  isProtectedBridgeTarget,
  normalizePathInput,
  toDisplayAbsolutePath,
  type ExternalAccessMode,
  type ExternalAccessPolicy,
} from "./externalAccess.js";

export interface WorkspaceRootInput {
  name?: string;
  path: string;
}

export interface ResolvedWorkspacePath {
  /** Path relative to the root (no multi-root folder prefix). */
  relativePath: string;
  /** Path shown to users and MCP clients (workspace-relative or normalized external absolute path). */
  displayPath: string;
  fs: WorkspaceFilesystem;
  rootName: string;
  /** True when the resolved location lies outside the open IDE/CLI workspace roots. */
  isExternal?: boolean;
}

export interface WorkspaceManagerOptions {
  getExternalPolicy?: () => ExternalAccessPolicy;
  forbiddenDirs?: () => string[];
}

export interface ResolvePathOptions {
  preferParentForExistingDir?: boolean;
}

export class WorkspaceManager {
  private constructor(
    private readonly entries: { name: string; fs: WorkspaceFilesystem }[],
    private readonly getExternalPolicy?: () => ExternalAccessPolicy,
    private readonly forbiddenDirs?: () => string[]
  ) {}

  static async create(
    folders: readonly (string | WorkspaceRootInput)[],
    options?: WorkspaceManagerOptions
  ): Promise<WorkspaceManager> {
    if (!folders.length) {
      throw new WorkspacePathError("No workspace roots were provided.");
    }
    const entries: { name: string; fs: WorkspaceFilesystem }[] = [];
    for (const folder of folders) {
      const folderPath = typeof folder === "string" ? folder : folder.path;
      const folderName =
        typeof folder === "string"
          ? path.basename(path.resolve(folderPath)) || "workspace"
          : folder.name?.trim() || path.basename(path.resolve(folderPath)) || "workspace";
      const fsApi = await WorkspaceFilesystem.create(folderPath);
      entries.push({ name: folderName, fs: fsApi });
    }
    return new WorkspaceManager(entries, options?.getExternalPolicy, options?.forbiddenDirs);
  }

  get roots(): { name: string; path: string }[] {
    return this.entries.map((e) => ({ name: e.name, path: e.fs.root }));
  }

  get primary(): WorkspaceFilesystem {
    return this.entries[0]!.fs;
  }

  get filesystem(): WorkspaceFilesystem {
    return this.primary;
  }

  get externalPolicy(): ExternalAccessPolicy {
    return this.getExternalPolicy?.() ?? DEFAULT_EXTERNAL_ACCESS_POLICY;
  }

  pickRootForRelative(relativePath: string): ResolvedWorkspacePath {
    const normalized = normalizeRelativePath(relativePath);
    if (!normalized || normalized === ".") {
      const first = this.entries[0]!;
      return {
        relativePath: ".",
        displayPath: ".",
        fs: first.fs,
        rootName: first.name,
        isExternal: false,
      };
    }

    const segments = normalized.split("/").filter(Boolean);
    if (this.entries.length > 1 && segments.length > 1) {
      const head = segments[0]!;
      const match = this.entries.find((e) => e.name === head);
      if (match) {
        const inner = segments.slice(1).join("/");
        return {
          relativePath: inner || ".",
          displayPath: `${match.name}/${inner}`.replace(/\/$/, ""),
          fs: match.fs,
          rootName: match.name,
          isExternal: false,
        };
      }
    }

    const first = this.entries[0]!;
    return {
      relativePath: normalized,
      displayPath: normalized,
      fs: first.fs,
      rootName: first.name,
      isExternal: false,
    };
  }

  async resolve(
    targetPath: string,
    access: ExternalAccessMode = "read",
    opts?: ResolvePathOptions
  ): Promise<ResolvedWorkspacePath> {
    const cleaned = normalizePathInput(targetPath || "");
    if (!cleaned || cleaned === ".") {
      return this.pickRootForRelative(".");
    }

    const hasTraversal = cleaned.replace(/\\/g, "/").split("/").includes("..");
    if (isExplicitAbsolutePath(cleaned) || hasTraversal) {
      const absCandidate = isExplicitAbsolutePath(cleaned)
        ? path.resolve(cleaned)
        : path.resolve(this.primary.root, cleaned);

      // Check if this absolute or ../ path actually stays inside an open workspace folder.
      const workspaceMatch = await this.matchOpenWorkspaceEntry(absCandidate);
      if (workspaceMatch) {
        await workspaceMatch.fs.resolveRelativePath(workspaceMatch.relativePath);
        return workspaceMatch;
      }

      // If neither external mode nor traversal fallback should succeed, preserve standard traversal error when external is off.
      const policy = this.externalPolicy;
      const enabledForMode = access === "write" ? policy.allowExternalWrite : policy.allowExternalRead;
      if (!enabledForMode) {
        if (!isExplicitAbsolutePath(cleaned)) {
          const picked = this.pickRootForRelative(cleaned);
          await picked.fs.resolveRelativePath(picked.relativePath);
          return picked;
        }
        throw new WorkspacePathError(
          `Path resolves outside the workspace (${access === "write" ? "Allow external folder write" : "Allow external folder read"} is OFF in Control Center → Security).`
        );
      }

      return this.resolveExternal(absCandidate, policy, opts);
    }

    const picked = this.pickRootForRelative(cleaned);
    await picked.fs.resolveRelativePath(picked.relativePath);
    return picked;
  }

  async resolveAbsolute(
    targetPath: string,
    access: ExternalAccessMode = "read",
    opts?: ResolvePathOptions
  ): Promise<ResolvedWorkspacePath & { absolutePath: string }> {
    const resolved = await this.resolve(targetPath, access, opts);
    const absolutePath = await resolved.fs.resolveRelativePath(resolved.relativePath);
    return { ...resolved, absolutePath };
  }

  allFilesystems(): WorkspaceFilesystem[] {
    return this.entries.map((e) => e.fs);
  }

  /**
   * Formats an absolute filesystem path for display/tool round-trips, returning
   * undefined when the path lies outside open workspaces and external access
   * (or drive policy / protected storage rules) disallows it.
   */
  toDisplayPath(fsPath: string, access: ExternalAccessMode = "read"): string | undefined {
    const abs = path.resolve(fsPath);
    for (const entry of this.entries) {
      const useDeclared = isPathAtOrInside(entry.fs.root, abs);
      const useReal = !useDeclared && isPathAtOrInside(entry.fs.rootReal, abs);
      if (useDeclared || useReal) {
        const base = useDeclared ? entry.fs.root : entry.fs.rootReal;
        const rel = path.relative(base, abs).replace(/\\/g, "/") || ".";
        return this.entries.length > 1
          ? rel === "."
            ? entry.name
            : `${entry.name}/${rel}`
          : rel;
      }
    }
    const policy = this.externalPolicy;
    const enabled = access === "write" ? policy.allowExternalWrite : policy.allowExternalRead;
    if (!enabled) return undefined;
    if (isProtectedBridgeTarget(abs, this.forbiddenDirs?.() ?? [])) return undefined;
    if (!isDriveAllowed(abs, policy.allowedDrives)) return undefined;
    return toDisplayAbsolutePath(abs);
  }

  private async matchOpenWorkspaceEntry(absCandidate: string): Promise<ResolvedWorkspacePath | undefined> {
    const realOrAbs = await this.resolveExistingRealOrSelf(absCandidate);
    for (const entry of this.entries) {
      const insideDeclared = isPathAtOrInside(entry.fs.root, absCandidate);
      const insideReal = isPathAtOrInside(entry.fs.rootReal, realOrAbs);
      if (insideDeclared && insideReal) {
        const rel = path.relative(entry.fs.root, absCandidate).replace(/\\/g, "/") || ".";
        const display =
          this.entries.length > 1
            ? rel === "."
              ? entry.name
              : `${entry.name}/${rel}`
            : rel;
        return {
          relativePath: rel,
          displayPath: display,
          fs: entry.fs,
          rootName: entry.name,
          isExternal: false,
        };
      }
    }
    return undefined;
  }

  private assertExternalAllowed(absOrReal: string, policy: ExternalAccessPolicy): void {
    if (isProtectedBridgeTarget(absOrReal, this.forbiddenDirs?.() ?? [])) {
      throw new WorkspacePathError("Access to bridge credential/configuration storage is forbidden.");
    }
    if (!isDriveAllowed(absOrReal, policy.allowedDrives)) {
      throw new WorkspacePathError(
        `Drive access denied for external path (${absOrReal}). Allowed drives: ${formatAllowedDrives(policy.allowedDrives)}.`
      );
    }
  }

  private async resolveExternal(
    absCandidate: string,
    policy: ExternalAccessPolicy,
    opts?: ResolvePathOptions
  ): Promise<ResolvedWorkspacePath> {
    this.assertExternalAllowed(absCandidate, policy);
    const realTarget = await this.resolveExistingRealOrSelf(absCandidate);
    this.assertExternalAllowed(realTarget, policy);

    const guard = (resolvedRealPath: string) => {
      this.assertExternalAllowed(resolvedRealPath, this.externalPolicy);
    };

    const existingStat = await fs.stat(absCandidate).catch(() => undefined);
    const isDriveRoot = path.dirname(absCandidate) === absCandidate;
    if (existingStat?.isDirectory() && !opts?.preferParentForExistingDir) {
      const extFs = WorkspaceFilesystem.createExternalRoot(absCandidate, realTarget, guard);
      return {
        relativePath: ".",
        displayPath: toDisplayAbsolutePath(absCandidate),
        fs: extFs,
        rootName: toDisplayAbsolutePath(absCandidate),
        isExternal: true,
      };
    }

    // For files, missing paths, or directories targeted for delete/move: root at deepest existing ancestor directory.
    let anchor = isDriveRoot ? absCandidate : path.dirname(absCandidate);
    while (true) {
      const st = await fs.stat(anchor).catch(() => undefined);
      if (st?.isDirectory()) break;
      const parent = path.dirname(anchor);
      if (parent === anchor) {
        throw new WorkspacePathError(`External parent path is not accessible: ${absCandidate}`);
      }
      anchor = parent;
    }

    const anchorReal = await fs.realpath(anchor).catch(() => anchor);
    this.assertExternalAllowed(anchor, policy);
    this.assertExternalAllowed(anchorReal, policy);

    const rel = path.relative(anchor, absCandidate).replace(/\\/g, "/") || ".";
    const extFs = WorkspaceFilesystem.createExternalRoot(anchor, anchorReal, guard);
    return {
      relativePath: rel,
      displayPath: toDisplayAbsolutePath(absCandidate),
      fs: extFs,
      rootName: toDisplayAbsolutePath(anchor),
      isExternal: true,
    };
  }

  private async resolveExistingRealOrSelf(absPath: string): Promise<string> {
    let cur = path.resolve(absPath);
    const missingSuffix: string[] = [];
    while (true) {
      try {
        const real = await fs.realpath(cur);
        return missingSuffix.length > 0 ? path.join(real, ...missingSuffix.reverse()) : real;
      } catch (err: unknown) {
        if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
          return absPath;
        }
        const parent = path.dirname(cur);
        if (parent === cur) return absPath;
        missingSuffix.push(path.basename(cur));
        cur = parent;
      }
    }
  }
}
