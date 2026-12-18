import * as fs from "node:fs/promises";
import * as path from "node:path";
import { BridgeError } from "../core/errors.js";
import { WorkspacePathError } from "../workspace/filesystem.js";
import type { ResolvePathOptions, WorkspaceManager, ResolvedWorkspacePath } from "./workspaceManager.js";
import { isExplicitAbsolutePath, normalizePathInput, type ExternalAccessMode } from "./externalAccess.js";
import {
  isSensitivePath,
  isSensitiveDirectoryPath,
  requiresReadPermission,
  normalizeRelativePath,
} from "./sensitivePathDetector.js";
import { isProtectedPath, protectedPathMessage } from "./protectedPaths.js";
import type { BridgeLimits } from "../config/limits.js";
import { isLikelyBinaryBuffer, detectMimeHint } from "../filesystem/binary.js";

export type FileOperation =
  | "read"
  | "search"
  | "write"
  | "create"
  | "delete"
  | "create_directory"
  | "delete_directory";

export interface PathClassification {
  sensitive: boolean;
  protected: boolean;
  requiresReadPrompt: boolean;
}

export class SecurityEngine {
  constructor(
    private readonly workspace: WorkspaceManager,
    readonly limits: BridgeLimits
  ) {}

  classify(relativePath: string): PathClassification {
    const display = normalizeRelativePath(relativePath);
    return {
      sensitive: isSensitivePath(display) || isSensitiveDirectoryPath(display),
      protected: false,
      requiresReadPrompt: requiresReadPermission(display),
    };
  }

  assertNotProtected(targetPath: string, operation: FileOperation): void {
    const cleaned = normalizePathInput(targetPath || "");
    if (isExplicitAbsolutePath(cleaned)) {
      const abs = path.resolve(cleaned);
      if (path.dirname(abs) === abs) {
        throw new BridgeError("PROTECTED_PATH", "Operations deleting or moving a drive or filesystem root are forbidden.");
      }
      const normalizedAbs = abs.replace(/\\/g, "/");
      if (/(?:^|\/)\.git(?:\/|$)/i.test(normalizedAbs)) {
        throw new BridgeError("PROTECTED_PATH", protectedPathMessage(".git"));
      }
      if (/(?:^|\/)node_modules(?:\/|$)/i.test(normalizedAbs)) {
        throw new BridgeError("PROTECTED_PATH", protectedPathMessage("node_modules"));
      }
      return;
    }

    const picked = this.workspace.pickRootForRelative(targetPath);
    const inner = picked.relativePath;

    if (operation === "delete_directory" && isProtectedPath(inner, "delete")) {
      throw new BridgeError("PROTECTED_PATH", protectedPathMessage(inner));
    }
    if (operation === "delete" && isProtectedPath(inner, "delete")) {
      throw new BridgeError("PROTECTED_PATH", protectedPathMessage(inner));
    }
  }

  async resolvePath(
    targetPath: string,
    access: ExternalAccessMode = "read",
    opts?: ResolvePathOptions
  ): Promise<ResolvedWorkspacePath> {
    try {
      return await this.workspace.resolve(targetPath, access, opts);
    } catch (err) {
      throw mapPathError(err);
    }
  }

  async validateRead(
    relativePath: string,
    maxBytesOverride?: number,
    access: ExternalAccessMode = "read"
  ): Promise<ResolvedWorkspacePath & { size: number }> {
    const resolved = await this.resolvePath(relativePath, access);
    const stat = await resolved.fs.statRelative(resolved.relativePath);
    if (stat.isDirectory()) {
      throw new BridgeError("FILE_IS_DIRECTORY", `Path is a directory, not a file: ${resolved.displayPath}`);
    }
    const maxAllowed = maxBytesOverride ?? this.limits.maxReadFileSize;
    if (stat.size > maxAllowed) {
      throw new BridgeError(
        "FILE_TOO_LARGE",
        `File exceeds maximum readable size (${maxAllowed} bytes).`
      );
    }
    return { ...resolved, size: stat.size };
  }

  async readTextOrBinaryMetadata(
    relativePath: string
  ): Promise<{ kind: "text"; content: string } | { kind: "binary"; meta: string }> {
    const validated = await this.validateRead(relativePath);
    const abs = await validated.fs.resolveRelativePath(validated.relativePath);
    const buf = await fs.readFile(abs);
    if (isLikelyBinaryBuffer(buf)) {
      const mime = detectMimeHint(validated.displayPath);
      return {
        kind: "binary",
        meta: [
          `Binary file. Text content is not available through read_file.`,
          `Path: ${validated.displayPath}`,
          `Size: ${validated.size} bytes`,
          mime ? `Type hint: ${mime}` : "",
          mime?.startsWith("image/") ? `Tip: Call media('${validated.displayPath}') to inspect this image visually.` : "",
          mime?.startsWith("audio/") ? `Tip: Call media('${validated.displayPath}') to load/inspect this audio file.` : "",
          mime?.startsWith("video/") ? `Tip: Call media('${validated.displayPath}') to extract keyframes, audio, or metadata from this video.` : "",
        ]
          .filter(Boolean)
          .join("\n"),
      };
    }
    return { kind: "text", content: buf.toString("utf8") };
  }

  async readImageBase64(relativePath: string): Promise<{
    displayPath: string;
    mimeType: string;
    base64: string;
    size: number;
  }> {
    const validated = await this.validateRead(relativePath);
    const mime = detectMimeHint(validated.displayPath);
    if (!mime || !mime.startsWith("image/")) {
      throw new BridgeError(
        "OPERATION_NOT_SUPPORTED",
        `Unsupported image type for ${validated.displayPath}. Supported: .png, .jpg, .jpeg, .webp, .gif`
      );
    }
    const abs = await validated.fs.resolveRelativePath(validated.relativePath);
    const buf = await fs.readFile(abs);
    return {
      displayPath: validated.displayPath,
      mimeType: mime,
      base64: buf.toString("base64"),
      size: buf.length,
    };
  }

  assertWriteSize(content: string): void {
    const bytes = Buffer.byteLength(content, "utf8");
    if (bytes > this.limits.maxWriteFileSize) {
      throw new BridgeError(
        "FILE_TOO_LARGE",
        `Content exceeds maximum writable size (${this.limits.maxWriteFileSize} bytes).`
      );
    }
  }

  mapError(err: unknown): BridgeError | Error {
    if (err instanceof BridgeError) {
      return err;
    }
    return mapPathError(err);
  }
}

function mapPathError(err: unknown): BridgeError {
  if (err instanceof WorkspacePathError) {
    const msg = err.message;
    if (msg.includes("symlink")) {
      return new BridgeError("SYMLINK_ESCAPE", msg);
    }
    if (msg.includes("outside") || msg.includes("traversal")) {
      return new BridgeError("PATH_OUTSIDE_WORKSPACE", msg);
    }
    if (msg.includes("not found")) {
      return new BridgeError("FILE_NOT_FOUND", msg);
    }
    if (msg.includes("already exists")) {
      return new BridgeError("FILE_ALREADY_EXISTS", msg);
    }
    if (msg.includes("directory")) {
      return new BridgeError("FILE_IS_DIRECTORY", msg);
    }
    return new BridgeError("PATH_OUTSIDE_WORKSPACE", msg);
  }
  if (err instanceof Error) {
    return new BridgeError("OPERATION_NOT_SUPPORTED", err.message);
  }
  return new BridgeError("OPERATION_NOT_SUPPORTED", "Operation failed.");
}
