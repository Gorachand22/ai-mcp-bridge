/** Write-side workspace tools: edits, patches, undo, create/move/delete. */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { z } from "zod";
import { BridgeError } from "../core/errors.js";
import { contentSha256, fileStatFingerprint } from "../filesystem/contentHash.js";
import {
  buildDirectoryDeletePreview,
  directoryExists,
  missingDirectoryChain,
  pathIsExistingFile,
} from "../workspace/directories.js";
import {
  applyMultiSurgicalEdit,
  applyPatchHunks,
  applySurgicalEdit,
  editFileLines,
  parseBeginPatch,
} from "../workspace/editing.js";
import { normalizeRelativePath } from "../security/sensitivePathDetector.js";
import { okText } from "./response.js";
import { isLikelyBinaryBuffer } from "../filesystem/binary.js";
import type { EditSnapshot } from "../workspace/editing.js";
import { okJson, runTool, type ToolHandlersContext } from "./toolRuntime.js";

export function registerEditTools(server: McpServer, ctx: ToolHandlersContext): void {
  const security = () => ctx.services.security;
  const editHistory = ctx.services.editHistory;

  server.registerTool(
    "write_file",
    {
      description:
        "Overwrite an existing file (or create if create_if_missing is true). Prefer edit_file or edit_lines for partial updates.",
      inputSchema: {
        path: z.string().describe("Workspace-relative file path"),
        content: z.string().describe("Full new file content"),
        create_if_missing: z.boolean().optional().describe("Create file and parent dirs if missing (default false)"),
      },
    },
    async ({ path: filePath, content, create_if_missing }) => {
      return runTool(ctx, "write_file", filePath, async () => {
        security().assertWriteSize(content);
        const resolved = await security().resolvePath(filePath);
        const snapshot = await resolved.fs.readFileIfExists(resolved.relativePath);
        if (snapshot === undefined) {
          if (!create_if_missing) {
            throw new BridgeError("FILE_NOT_FOUND", "File not found. Use create_file or pass create_if_missing: true.");
          }
          const decision = await ctx.permissions.requestCreatePermission(resolved.displayPath);
          if (decision === "deny") {
            throw new BridgeError("USER_PERMISSION_DENIED", "Create denied by policy.");
          }
          const parentDir = parentDirectoryOf(resolved.relativePath);
          const parents =
            parentDir && parentDir !== "." ? await missingDirectoryChain(resolved.fs, parentDir) : [];
          await resolved.fs.createFileWithParentsAtomic(resolved.relativePath, content, parents);
          editHistory.record({
            path: resolved.displayPath,
            previousContent: null,
            existed: false,
            tool: "write_file",
            timestamp: Date.now(),
          });
          ctx.services.context.recordAutomaticFact(`${resolved.displayPath} created`);
          return okText(`Created ${resolved.displayPath} (sha256:${contentSha256(content).slice(0, 12)})`);
        }

        const contentHashBefore = contentSha256(snapshot);
        const decision = await ctx.permissions.requestWritePermission(
          resolved.displayPath,
          snapshot,
          content
        );
        if (decision === "deny") {
          throw new BridgeError("USER_PERMISSION_DENIED", "Write denied by policy.");
        }
        await resolved.fs.writeFileAtomic(resolved.relativePath, content, {
          expectedContentHash: contentHashBefore,
        });
        editHistory.record({
          path: resolved.displayPath,
          previousContent: snapshot,
          existed: true,
          tool: "write_file",
          timestamp: Date.now(),
        });
        ctx.services.context.recordAutomaticFact(`${resolved.displayPath} modified`);
        return okText(`Wrote ${resolved.displayPath} (sha256:${contentSha256(content).slice(0, 12)})`);
      });
    }
  );

  server.registerTool(
    "edit_file",
    {
      description:
        "Surgically edit an existing file. Pass either single (old_string + new_string) OR atomic multi-hunk edits[] array in one call. Supports optional expected_hash conflict guard.",
      inputSchema: {
        path: z.string().describe("Workspace-relative file path"),
        old_string: z.string().optional().describe("Exact text block to replace (for single edit)"),
        new_string: z.string().optional().describe("Replacement text (for single edit)"),
        replace_all: z.boolean().optional().describe("Replace all occurrences (default false)"),
        edits: z
          .array(
            z.object({
              old_string: z.string().describe("Exact text block to replace"),
              new_string: z.string().describe("Replacement text"),
              replace_all: z.boolean().optional(),
            })
          )
          .min(1)
          .optional()
          .describe("Ordered list of atomic edits applied sequentially to the file"),
        expected_hash: z.string().optional().describe("Optional SHA-256 prefix or full hash from read_file to guard against concurrent edits"),
      },
    },
    async ({ path: filePath, old_string, new_string, replace_all, edits, expected_hash }) => {
      return runTool(ctx, "edit_file", filePath, async () => {
        const resolved = await security().resolvePath(filePath);
        const snapshot = await resolved.fs.readFileIfExists(resolved.relativePath);
        if (snapshot === undefined) {
          throw new BridgeError("FILE_NOT_FOUND", "File not found. Use create_file to create new files.");
        }

        const contentHashBefore = contentSha256(snapshot);
        if (expected_hash?.trim()) {
          const want = expected_hash.trim().toLowerCase();
          if (!contentHashBefore.toLowerCase().startsWith(want)) {
            throw new BridgeError(
              "FILE_CONFLICT",
              `File hash mismatch (expected ${want}, actual ${contentHashBefore.slice(0, 12)}). Re-read the file before editing.`
            );
          }
        }

        const edited = edits?.length
          ? applyMultiSurgicalEdit(snapshot, edits)
          : (() => {
              if (old_string === undefined || new_string === undefined) {
                throw new BridgeError(
                  "INVALID_ARGUMENT",
                  "Provide either (old_string and new_string) or edits[]."
                );
              }
              return applySurgicalEdit(snapshot, old_string, new_string, replace_all ?? false);
            })();

        security().assertWriteSize(edited.newContent);

        const decision = await ctx.permissions.requestWritePermission(
          resolved.displayPath,
          snapshot,
          edited.newContent,
          "edit_file"
        );
        if (decision === "deny") {
          throw new BridgeError("USER_PERMISSION_DENIED", "Edit denied by policy.");
        }

        await resolved.fs.writeFileAtomic(resolved.relativePath, edited.newContent, {
          expectedContentHash: contentHashBefore,
        });
        editHistory.record({
          path: resolved.displayPath,
          previousContent: snapshot,
          existed: true,
          tool: "edit_file",
          timestamp: Date.now(),
        });
        ctx.services.context.recordAutomaticFact(`${resolved.displayPath} edited`);
        const newHash = contentSha256(edited.newContent).slice(0, 12);
        return okText(
          `Edited ${resolved.displayPath} (${edited.replacements} replacement(s), +${edited.additions}/-${edited.removals} lines, sha256:${newHash})`
        );
      });
    }
  );

  server.registerTool(
    "edit_lines",
    {
      description:
        "Replace (or insert into) a file by 1-based inclusive line range [start_line, end_line]. Set end_line = start_line - 1 to insert without deleting lines.",
      inputSchema: {
        path: z.string().describe("Workspace-relative file path"),
        start_line: z.number().int().positive().describe("1-based start line"),
        end_line: z.number().int().nonnegative().describe("1-based inclusive end line (or start_line - 1 for pure insert)"),
        new_content: z.string().describe("Replacement text (empty string deletes the line range)"),
      },
    },
    async ({ path: filePath, start_line, end_line, new_content }) => {
      return runTool(ctx, "edit_lines", `${filePath}:${start_line}-${end_line}`, async () => {
        const resolved = await security().resolvePath(filePath);
        const snapshot = await resolved.fs.readFileIfExists(resolved.relativePath);
        if (snapshot === undefined) {
          throw new BridgeError("FILE_NOT_FOUND", "File not found.");
        }
        const edited = editFileLines(snapshot, start_line, end_line, new_content);
        security().assertWriteSize(edited.newContent);

        const contentHashBefore = contentSha256(snapshot);
        const decision = await ctx.permissions.requestWritePermission(
          resolved.displayPath,
          snapshot,
          edited.newContent,
          "edit_lines"
        );
        if (decision === "deny") {
          throw new BridgeError("USER_PERMISSION_DENIED", "Line edit denied by policy.");
        }

        await resolved.fs.writeFileAtomic(resolved.relativePath, edited.newContent, {
          expectedContentHash: contentHashBefore,
        });
        editHistory.record({
          path: resolved.displayPath,
          previousContent: snapshot,
          existed: true,
          tool: "edit_lines",
          timestamp: Date.now(),
        });
        ctx.services.context.recordAutomaticFact(`${resolved.displayPath} lines ${start_line}-${end_line} edited`);
        return okText(
          `Edited lines ${start_line}-${end_line} in ${resolved.displayPath} (+${edited.additions}/-${edited.removals} lines, sha256:${contentSha256(edited.newContent).slice(0, 12)})`
        );
      });
    }
  );

  server.registerTool(
    "apply_patch",
    {
      description:
        "Apply a multi-file patch in '*** Begin Patch' / '*** End Patch' format (supports '*** Update File:', '*** Add File:', '*** Delete File:').",
      inputSchema: {
        patch_text: z.string().describe("Full patch text in Begin/End Patch format"),
      },
    },
    async ({ patch_text }) => {
      return runTool(ctx, "apply_patch", "(patch)", async () => {
        const ops = parseBeginPatch(patch_text);
        if (ops.length === 0) {
          return okText("Patch contained no operations.");
        }

        const planned: Array<
          | {
              kind: "update";
              displayPath: string;
              resolved: Awaited<ReturnType<ReturnType<typeof security>["resolvePath"]>>;
              snapshot: string;
              newContent: string;
              hash: string;
            }
          | {
              kind: "add";
              displayPath: string;
              resolved: Awaited<ReturnType<ReturnType<typeof security>["resolvePath"]>>;
              content: string;
            }
          | {
              kind: "delete";
              displayPath: string;
              resolved: Awaited<ReturnType<ReturnType<typeof security>["resolvePath"]>>;
              snapshot: string;
            }
        > = [];

        for (const op of ops) {
          if (op.type === "update") {
            const resolved = await security().resolvePath(op.path);
            const snapshot = await resolved.fs.readFileIfExists(resolved.relativePath);
            if (snapshot === undefined) {
              throw new BridgeError("FILE_NOT_FOUND", `Patch target not found: ${op.path}`);
            }
            const newContent = applyPatchHunks(snapshot, op.hunks);
            security().assertWriteSize(newContent);
            const decision = await ctx.permissions.requestWritePermission(
              resolved.displayPath,
              snapshot,
              newContent,
              "apply_patch"
            );
            if (decision === "deny") {
              throw new BridgeError("USER_PERMISSION_DENIED", `Patch denied for ${resolved.displayPath}.`);
            }
            planned.push({
              kind: "update",
              displayPath: resolved.displayPath,
              resolved,
              snapshot,
              newContent,
              hash: contentSha256(snapshot),
            });
          } else if (op.type === "add") {
            security().assertWriteSize(op.content);
            const resolved = await security().resolvePath(op.path);
            if (await resolved.fs.fileExists(resolved.relativePath)) {
              throw new BridgeError("FILE_ALREADY_EXISTS", `File already exists: ${op.path}`);
            }
            const decision = await ctx.permissions.requestCreatePermission(resolved.displayPath);
            if (decision === "deny") {
              throw new BridgeError("USER_PERMISSION_DENIED", `Patch add denied for ${resolved.displayPath}.`);
            }
            planned.push({
              kind: "add",
              displayPath: resolved.displayPath,
              resolved,
              content: op.content,
            });
          } else if (op.type === "delete") {
            security().assertNotProtected(op.path, "delete");
            const resolved = await security().resolvePath(op.path);
            const snapshot = await resolved.fs.readFileIfExists(resolved.relativePath);
            if (snapshot === undefined) {
              throw new BridgeError("FILE_NOT_FOUND", `Delete target not found: ${op.path}`);
            }
            const decision = await ctx.permissions.requestDeletePermission(resolved.displayPath);
            if (decision === "deny") {
              throw new BridgeError("USER_PERMISSION_DENIED", `Patch delete denied for ${resolved.displayPath}.`);
            }
            planned.push({
              kind: "delete",
              displayPath: resolved.displayPath,
              resolved,
              snapshot,
            });
          }
        }

        const summary: string[] = [];
        for (const item of planned) {
          if (item.kind === "update") {
            await item.resolved.fs.writeFileAtomic(item.resolved.relativePath, item.newContent, {
              expectedContentHash: item.hash,
            });
            editHistory.record({
              path: item.displayPath,
              previousContent: item.snapshot,
              existed: true,
              tool: "apply_patch",
              timestamp: Date.now(),
            });
            summary.push(`M ${item.displayPath}`);
          } else if (item.kind === "add") {
            const parentDir = parentDirectoryOf(item.resolved.relativePath);
            const parents =
              parentDir && parentDir !== "." ? await missingDirectoryChain(item.resolved.fs, parentDir) : [];
            await item.resolved.fs.createFileWithParentsAtomic(
              item.resolved.relativePath,
              item.content,
              parents
            );
            editHistory.record({
              path: item.displayPath,
              previousContent: null,
              existed: false,
              tool: "apply_patch",
              timestamp: Date.now(),
            });
            summary.push(`A ${item.displayPath}`);
          } else if (item.kind === "delete") {
            await item.resolved.fs.deleteFile(item.resolved.relativePath);
            editHistory.record({
              path: item.displayPath,
              previousContent: item.snapshot,
              existed: true,
              tool: "apply_patch",
              timestamp: Date.now(),
            });
            summary.push(`D ${item.displayPath}`);
          }
        }

        ctx.services.context.recordAutomaticFact(`Patch applied (${summary.length} file(s))`);
        return okText(`Patch applied:\n${summary.join("\n")}`);
      });
    }
  );

  server.registerTool(
    "undo_edit",
    {
      description:
        "Undo file changes made through this bridge. By default reverts the whole latest operation (one tool call: every file a rename_symbol / apply_patch / move / delete touched). " +
        "Pass path to undo the latest operation touching that file, operationId to target a specific one, steps to undo several operations, or list: true to see the undo history without changing anything.",
      inputSchema: {
        path: z.string().optional().describe("Undo the latest operation that touched this workspace-relative path"),
        operationId: z.string().optional().describe("Undo a specific operation id from list: true"),
        steps: z.number().int().min(1).max(20).optional().describe("Undo this many latest operations (default 1)"),
        includeGroup: z
          .boolean()
          .optional()
          .describe("Default true: revert every file of the operation. false = only the given path"),
        list: z.boolean().optional().describe("Only list recent undoable operations"),
      },
    },
    async ({ path: filePath, operationId, steps, includeGroup, list }) => {
      return runTool(ctx, "undo_edit", filePath ?? operationId ?? "(latest)", async () => {
        if (list) {
          const ops = editHistory.listOperations(20);
          return okJson({ operations: ops, hint: ops.length ? "undo_edit({operationId}) or undo_edit({}) for the newest." : "Nothing to undo." });
        }
        const target = filePath ? (await security().resolvePath(filePath)).displayPath : undefined;
        const rounds = target || operationId ? 1 : steps ?? 1;
        const reverted: string[] = [];

        for (let round = 0; round < rounds; round++) {
          const batch = editHistory.popOperation({
            targetPath: target,
            operationId,
            wholeOperation: target ? includeGroup !== false : true,
          });
          if (batch.length === 0) {
            if (round === 0) {
              return okText(target ? `No undo history for ${target}.` : "No edit history available to undo.");
            }
            break;
          }
          // batch is newest-first, so changes unwind in reverse order of application.
          for (let i = 0; i < batch.length; i++) {
            try {
              reverted.push(await revertSnapshot(batch[i]!));
            } catch (err) {
              editHistory.restore(batch.slice(i));
              throw err;
            }
          }
        }
        return okText(reverted.filter(Boolean).join("\n") || "Nothing needed reverting (files already match).");
      });
    }
  );

  async function revertSnapshot(snap: EditSnapshot): Promise<string> {
    if (snap.movedTo) {
      const moved = await security().resolvePath(snap.movedTo);
      const original = await security().resolvePath(snap.path);
      if (!(await moved.fs.fileExists(moved.relativePath)) && !(await directoryExists(moved.fs, moved.relativePath))) {
        return `Skipped move undo: ${moved.displayPath} no longer exists`;
      }
      const decision = await ctx.permissions.requestMovePermission(moved.displayPath, original.displayPath);
      if (decision === "deny") throw new BridgeError("USER_PERMISSION_DENIED", "Undo denied by policy.");
      await moved.fs.movePath(moved.relativePath, original.relativePath);
      return `Moved back ${moved.displayPath} -> ${original.displayPath} (from ${snap.tool})`;
    }
    const resolved = await security().resolvePath(snap.path);
    if (snap.existed && snap.previousContent !== null) {
      const current = await resolved.fs.readFileIfExists(resolved.relativePath);
      if (current === snap.previousContent) return "";
      const decision = await ctx.permissions.requestWritePermission(
        resolved.displayPath,
        current ?? "",
        snap.previousContent,
        "undo_edit"
      );
      if (decision === "deny") throw new BridgeError("USER_PERMISSION_DENIED", "Undo denied by policy.");
      if (current === undefined) {
        const parentDir = parentDirectoryOf(resolved.relativePath);
        const parents = parentDir && parentDir !== "." ? await missingDirectoryChain(resolved.fs, parentDir) : [];
        await resolved.fs.createFileWithParentsAtomic(resolved.relativePath, snap.previousContent, parents);
        return `Restored deleted ${resolved.displayPath} (from ${snap.tool})`;
      }
      await resolved.fs.writeFileAtomic(resolved.relativePath, snap.previousContent, {});
      return `Reverted ${resolved.displayPath} (from ${snap.tool})`;
    }
    if (await resolved.fs.fileExists(resolved.relativePath)) {
      const decision = await ctx.permissions.requestDeletePermission(resolved.displayPath);
      if (decision === "deny") throw new BridgeError("USER_PERMISSION_DENIED", "Undo delete denied by policy.");
      await resolved.fs.deleteFile(resolved.relativePath);
      return `Removed newly created ${resolved.displayPath} (from ${snap.tool})`;
    }
    return "";
  }

  server.registerTool(
    "create_file",
    {
      description: "Create a new file (auto-creates missing parent directories).",
      inputSchema: {
        path: z.string().describe("Workspace-relative file path"),
        content: z.string().describe("Full file content"),
      },
    },
    async ({ path: filePath, content }) => {
      return runTool(ctx, "create_file", filePath, async () => {
        security().assertWriteSize(content);
        const resolved = await security().resolvePath(filePath);
        if (await resolved.fs.fileExists(resolved.relativePath)) {
          throw new BridgeError("FILE_ALREADY_EXISTS", "File already exists. Use write_file or edit_file to modify it.");
        }
        if (await directoryExists(resolved.fs, resolved.relativePath)) {
          throw new BridgeError("FILE_IS_DIRECTORY", "Cannot create file because the target path is an existing directory.");
        }
        const decision = await ctx.permissions.requestCreatePermission(resolved.displayPath);
        if (decision === "deny") {
          throw new BridgeError("USER_PERMISSION_DENIED", "Create denied by policy.");
        }
        const parentDir = parentDirectoryOf(resolved.relativePath);
        const parentDirsToCreate =
          parentDir && parentDir !== "." ? await missingDirectoryChain(resolved.fs, parentDir) : [];
        await resolved.fs.createFileWithParentsAtomic(resolved.relativePath, content, parentDirsToCreate);
        editHistory.record({
          path: resolved.displayPath,
          previousContent: null,
          existed: false,
          tool: "create_file",
          timestamp: Date.now(),
        });
        ctx.services.context.recordAutomaticFact(`${resolved.displayPath} created`);
        return okText(`Successfully created ${resolved.displayPath}`);
      });
    }
  );

  server.registerTool(
    "move_path",
    {
      description: "Move or rename a file or directory within the same workspace root.",
      inputSchema: {
        from: z.string().describe("Source workspace-relative path"),
        to: z.string().describe("Destination workspace-relative path"),
      },
    },
    async ({ from, to }) => {
      return runTool(ctx, "move_path", `${from} -> ${to}`, async () => {
        security().assertNotProtected(from, "delete");
        const src = await security().resolvePath(from);
        const dst = ctx.workspace.pickRootForRelative(to);
        if (src.rootName !== dst.rootName) {
          throw new BridgeError("OPERATION_NOT_SUPPORTED", "Cross-root move is not supported.");
        }
        await dst.fs.resolveRelativePath(dst.relativePath);
        const decision = await ctx.permissions.requestMovePermission(src.displayPath, dst.displayPath);
        if (decision === "deny") {
          throw new BridgeError("USER_PERMISSION_DENIED", "Move denied by policy.");
        }
        await src.fs.movePath(src.relativePath, dst.relativePath);
        editHistory.record({
          path: src.displayPath,
          movedTo: dst.displayPath,
          previousContent: null,
          existed: true,
          tool: "move_path",
          timestamp: Date.now(),
        });
        ctx.services.context.recordAutomaticFact(`Moved ${src.displayPath} -> ${dst.displayPath}`);
        return okText(`Moved ${src.displayPath} -> ${dst.displayPath}`);
      });
    }
  );

  server.registerTool(
    "delete_file",
    {
      description: "Delete a workspace file.",
      inputSchema: { path: z.string().describe("Workspace-relative file path") },
    },
    async ({ path: filePath }) => {
      return runTool(ctx, "delete_file", filePath, async () => {
        security().assertNotProtected(filePath, "delete");
        const resolved = await security().resolvePath(filePath);
        const stat = await resolved.fs.statRelative(resolved.relativePath);
        if (stat.isDirectory()) {
          throw new BridgeError("FILE_IS_DIRECTORY", "delete_file cannot delete directories. Use delete_directory.");
        }
        const fingerprintBefore = fileStatFingerprint(stat);
        const decision = await ctx.permissions.requestDeletePermission(resolved.displayPath);
        if (decision === "deny") {
          throw new BridgeError("USER_PERMISSION_DENIED", "File deletion denied by policy.");
        }
        const statAfter = await resolved.fs.statRelative(resolved.relativePath).catch(() => undefined);
        if (!statAfter) {
          throw new BridgeError("FILE_NOT_FOUND", "File no longer exists.");
        }
        if (fileStatFingerprint(statAfter) !== fingerprintBefore) {
          throw new BridgeError(
            "FILE_CHANGED_DURING_APPROVAL",
            "File changed while awaiting approval. Deletion was not applied."
          );
        }
        // Keep text files (up to 2 MB) in the undo journal; binaries are not undoable.
        let undoable: string | undefined;
        if (statAfter.size <= 2 * 1024 * 1024) {
          const raw = await fs.readFile(path.join(resolved.fs.root, resolved.relativePath)).catch(() => undefined);
          if (raw && !isLikelyBinaryBuffer(raw)) undoable = raw.toString("utf8");
        }
        await resolved.fs.deleteFile(resolved.relativePath);
        if (undoable !== undefined) {
          editHistory.record({
            path: resolved.displayPath,
            previousContent: undoable,
            existed: true,
            tool: "delete_file",
            timestamp: Date.now(),
          });
        }
        ctx.services.context.recordAutomaticFact(`${resolved.displayPath} deleted`);
        return okText(
          `Successfully deleted ${resolved.displayPath}${undoable === undefined ? " (binary/large file: not undoable)" : " (undo_edit can restore it)"}`
        );
      });
    }
  );

  server.registerTool(
    "create_directory",
    {
      description: "Create a directory (auto-creates missing parents).",
      inputSchema: { path: z.string().describe("Workspace-relative directory path") },
    },
    async ({ path: dirPath }) => {
      return runTool(ctx, "create_directory", dirPath, async () => {
        const resolved = await security().resolvePath(dirPath);
        if (await pathIsExistingFile(resolved.fs, resolved.relativePath)) {
          throw new BridgeError("PATH_IS_FILE", "Cannot create directory because the target path is an existing file.");
        }
        if (await directoryExists(resolved.fs, resolved.relativePath)) {
          return okText("Directory already exists.");
        }
        const decision = await ctx.permissions.requestCreateDirectoryPermission(resolved.displayPath);
        if (decision === "deny") {
          throw new BridgeError("USER_PERMISSION_DENIED", "Directory creation denied by policy.");
        }
        const directoriesToCreate = await missingDirectoryChain(resolved.fs, resolved.relativePath);
        if (directoriesToCreate.length === 0) {
          return okText("Directory already exists.");
        }
        await resolved.fs.createDirectoriesAtomic(directoriesToCreate);
        return okText(`Successfully created directory ${resolved.displayPath}`);
      });
    }
  );

  server.registerTool(
    "delete_directory",
    {
      description: "Delete a directory and its contents.",
      inputSchema: { path: z.string().describe("Workspace-relative directory path") },
    },
    async ({ path: dirPath }) => {
      return runTool(ctx, "delete_directory", dirPath, async () => {
        security().assertNotProtected(dirPath, "delete_directory");
        const resolved = await security().resolvePath(dirPath);
        const preview = await buildDirectoryDeletePreview(resolved.fs, resolved.relativePath);
        preview.relativePath = resolved.displayPath;
        const decision = await ctx.permissions.requestDeleteDirectoryPermission(preview);
        if (decision === "deny") {
          throw new BridgeError("USER_PERMISSION_DENIED", "Directory deletion denied by policy.");
        }
        await resolved.fs.deleteDirectoryRecursive(resolved.relativePath);
        return okText(`Successfully deleted directory ${resolved.displayPath}`);
      });
    }
  );
}

function parentDirectoryOf(relativeFilePath: string): string {
  const normalized = normalizeRelativePath(relativeFilePath);
  const slash = normalized.lastIndexOf("/");
  if (slash <= 0) {
    return ".";
  }
  return normalized.slice(0, slash);
}
