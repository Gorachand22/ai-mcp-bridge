import * as fs from "node:fs/promises";
import * as path from "node:path";
import { BridgeError } from "../core/errors.js";
import type { ExternalAccessMode } from "../security/externalAccess.js";
import type { WorkspaceManager } from "../security/workspaceManager.js";
import { WorkspacePathError } from "../workspace/filesystem.js";

export async function resolveCommandCwd(
  workspace: WorkspaceManager,
  cwdRelative?: string,
  access: ExternalAccessMode = "write"
): Promise<string> {
  if (cwdRelative === undefined || cwdRelative.trim() === "" || cwdRelative.trim() === ".") {
    return workspace.primary.root;
  }

  let resolved;
  try {
    resolved = await workspace.resolveAbsolute(cwdRelative, access);
  } catch (err) {
    if (err instanceof WorkspacePathError) {
      const code = err.message.includes("symlink") ? "SYMLINK_ESCAPE" : "PATH_OUTSIDE_WORKSPACE";
      throw new BridgeError(code, err.message);
    }
    throw err;
  }
  const stat = await fs.stat(resolved.absolutePath).catch(() => undefined);
  if (!stat?.isDirectory()) {
    throw new BridgeError("OPERATION_NOT_SUPPORTED", "cwd must be an existing accessible directory.");
  }
  return resolved.absolutePath;
}

export function isPathInsideRoot(root: string, target: string): boolean {
  const rootNorm = path.resolve(root);
  const targetNorm = path.resolve(target);
  const rel = path.relative(rootNorm, targetNorm);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}
