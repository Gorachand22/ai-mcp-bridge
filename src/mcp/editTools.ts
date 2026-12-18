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
  insertAroundSymbol,
  renameWorkspaceSymbol,
  replaceSymbolBody,
} from "../semantic/symbolEngine.js";
import {
  applyMultiSurgicalEdit,
  applyPatchHunks,
  applySurgicalEdit,
  buildCompactDiff,
  editFileLines,
  parseBeginPatch,
} from "../workspace/editing.js";
import {
  checkContentDiagnostics,
  formatDiagnosticsSummary,
  type FileDiagnostic,
} from "../diagnostics/syntaxChecker.js";
import { isSupportedTsFile } from "../lsp/tsLanguageService.js";
import { isSensitivePath, normalizeRelativePath } from "../security/sensitivePathDetector.js";
import type { ResolvedWorkspacePath } from "../security/workspaceManager.js";
import { okCompactJson, okText } from "./response.js";
import { isLikelyBinaryBuffer } from "../filesystem/binary.js";
import type { EditSnapshot } from "../workspace/editing.js";
import { okJson, runTool, type ToolHandlersContext } from "./toolRuntime.js";

async function checkEditedDiagnostics(
  ctx: ToolHandlersContext,
  resolved: { displayPath: string; relativePath: string; fs: { root: string; absolutePathForRelative(p: string): string } },
  content: string,
  virtual: boolean
): Promise<FileDiagnostic[]> {
  return checkContentDiagnostics(
    ctx,
    resolved.displayPath,
    resolved.fs.root,
    resolved.fs.absolutePathForRelative(resolved.relativePath),
    content,
    { virtual }
  );
}

export function registerEditTools(server: McpServer, ctx: ToolHandlersContext): void {
  const security = () => ctx.services.security;
  const editHistory = ctx.services.editHistory;

  server.registerTool(
    "write_file",
    {
      description:
        "Create or overwrite a workspace file (parent folders auto-created). Pass create_only: true to fail if it exists, or overwrite_only: true to fail if missing. dry_run: true previews diff & diagnostics.",
      inputSchema: {
        path: z.string(),
        content: z.string(),
        create_only: z.boolean().optional().describe("Fail with FILE_ALREADY_EXISTS if target exists"),
        overwrite_only: z.boolean().optional().describe("Fail with FILE_NOT_FOUND if target does not exist"),
        create_if_missing: z.boolean().optional().describe("Legacy alias (default true; pass false for overwrite_only)"),
        dry_run: z.boolean().optional().describe("Preview diff and diagnostics without writing to disk"),
      },
    },
    async ({ path: filePath, content, create_only, overwrite_only, create_if_missing, dry_run }) => {
      return runTool(ctx, "write_file", filePath, async () => {
        security().assertWriteSize(content);
        const resolved = await security().resolvePath(filePath, "write");
        const snapshot = await resolved.fs.readFileIfExists(resolved.relativePath);
        if (snapshot === undefined && (overwrite_only || create_if_missing === false)) {
          throw new BridgeError("FILE_NOT_FOUND", "File not found.");
        }
        if (snapshot === undefined && (await directoryExists(resolved.fs, resolved.relativePath))) {
          throw new BridgeError("FILE_IS_DIRECTORY", "Target path is an existing directory.");
        }
        if (snapshot !== undefined && create_only) {
          throw new BridgeError("FILE_ALREADY_EXISTS", "File already exists. Omit create_only or use edit_file.");
        }

        if (dry_run) {
          const sensitive = isSensitivePath(resolved.displayPath);
          const diags = sensitive ? [] : await checkEditedDiagnostics(ctx, resolved, content, true);
          return okCompactJson({
            dryRun: true,
            action: snapshot === undefined ? "create" : "overwrite",
            path: resolved.displayPath,
            bytes: Buffer.byteLength(content, "utf8"),
            valid: diags.every((d) => d.severity !== "error"),
            diagnostics: diags,
            diff: sensitive ? "[redacted: sensitive path]" : buildCompactDiff(snapshot ?? "", content),
          });
        }

        if (snapshot === undefined) {
          const decision = await ctx.permissions.requestCreatePermission(resolved.displayPath);
          if (decision === "deny") {
            throw new BridgeError("USER_PERMISSION_DENIED", "Create denied by policy.");
          }
          const parentDir = parentDirectoryOf(resolved.relativePath);
          const parents =
            parentDir && parentDir !== "." ? await missingDirectoryChain(resolved.fs, parentDir) : [];
          await resolved.fs.createFileWithParentsAtomic(resolved.relativePath, content, parents);
          if (isSupportedTsFile(resolved.displayPath)) {
            ctx.services.lsp.invalidateRoot(resolved.fs.root);
          }
          editHistory.record({
            path: resolved.displayPath,
            previousContent: null,
            existed: false,
            tool: "write_file",
            timestamp: Date.now(),
          });
          ctx.services.context.recordAutomaticFact(`${resolved.displayPath} created`);
          const diags = await checkEditedDiagnostics(ctx, resolved, content, false);
          return okText(
            `Created ${resolved.displayPath} (sha256:${contentSha256(content).slice(0, 12)})${formatDiagnosticsSummary(diags)}`
          );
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
        const diags = await checkEditedDiagnostics(ctx, resolved, content, false);
        return okText(
          `Wrote ${resolved.displayPath} (sha256:${contentSha256(content).slice(0, 12)})${formatDiagnosticsSummary(diags)}`
        );
      });
    }
  );

  server.registerTool(
    "edit_file",
    {
      description:
        "Surgical workspace edits with auto-indentation & diagnostics: (1) old_string/new_string or edits[] + expected_hash; (2) start_line/end_line/new_content; (3) patch_text (multi-file Begin/End Patch); (4) symbol_action ('replace'|'insert_before'|'insert_after'|'rename'). Pass dry_run: true to preview diff & diagnostics.",
      inputSchema: {
        path: z.string().optional().describe("Target workspace-relative file (required except with patch_text)"),
        old_string: z.string().optional().describe("Exact text block to replace"),
        new_string: z.string().optional().describe("Replacement text"),
        replace_all: z.boolean().optional().describe("Replace all occurrences (default false)"),
        edits: z
          .array(
            z.object({
              old_string: z.string(),
              new_string: z.string(),
              replace_all: z.boolean().optional(),
            })
          )
          .min(1)
          .optional()
          .describe("Atomic ordered replacements in the file"),
        expected_hash: z.string().optional().describe("sha256 hash prefix from read_file"),
        start_line: z.number().int().positive().optional().describe("1-based start line for line-range mode"),
        end_line: z.number().int().nonnegative().optional().describe("1-based inclusive end line (or start_line - 1 to insert)"),
        new_content: z.string().optional().describe("Replacement text for line-range mode"),
        patch_text: z.string().optional().describe("Multi-file '*** Begin Patch' ... '*** End Patch' payload"),
        symbol_action: z
          .enum(["replace", "insert_before", "insert_after", "rename"])
          .optional()
          .describe("Semantic symbol edit mode"),
        symbol: z.string().optional().describe("Symbol name path (e.g. 'fn' or 'Class/method') for symbol_action"),
        name_path: z.string().optional().describe("Alias for symbol"),
        body: z.string().optional().describe("Replacement/inserted code block for symbol_action"),
        new_name: z.string().optional().describe("New name for symbol_action='rename'"),
        dry_run: z.boolean().optional().describe("Preview diff and diagnostics without modifying disk"),
      },
    },
    async (args) => {
      if (args.patch_text !== undefined) {
        return runTool(ctx, "edit_file", "(patch)", () =>
          applyPatchPayload(ctx, editHistory, args.patch_text!, args.dry_run)
        );
      }

      const filePath = args.path?.trim();
      if (!filePath) {
        return runTool(ctx, "edit_file", "(missing path)", async () => {
          throw new BridgeError("INVALID_ARGUMENT", "path is required unless patch_text is provided.");
        });
      }

      if (args.symbol_action) {
        const sym = (args.symbol ?? args.name_path ?? "").trim();
        return runTool(ctx, "edit_file", `${filePath}#${sym || args.symbol_action}`, async () => {
          if (!sym) {
            throw new BridgeError("INVALID_ARGUMENT", "symbol (or name_path) is required with symbol_action.");
          }
          if (args.symbol_action === "rename") {
            const nextName = (args.new_name ?? args.new_string ?? "").trim();
            if (!nextName) {
              throw new BridgeError("INVALID_ARGUMENT", "new_name is required for symbol_action='rename'.");
            }
            const res = await renameWorkspaceSymbol(ctx, editHistory, {
              name_path: sym,
              relative_path: filePath,
              new_name: nextName,
              dry_run: args.dry_run,
            });
            return okCompactJson(res);
          }
          const codeBlock = args.body ?? args.new_content ?? args.new_string;
          if (codeBlock === undefined) {
            throw new BridgeError("INVALID_ARGUMENT", "body (or new_string) is required with symbol_action.");
          }
          if (args.symbol_action === "replace") {
            const res = await replaceSymbolBody(ctx, editHistory, {
              name_path: sym,
              relative_path: filePath,
              body: codeBlock,
              dry_run: args.dry_run,
            });
            return okCompactJson(res);
          }
          const res = await insertAroundSymbol(ctx, editHistory, {
            name_path: sym,
            relative_path: filePath,
            body: codeBlock,
            position: args.symbol_action === "insert_before" ? "before" : "after",
            dry_run: args.dry_run,
          });
          return okCompactJson(res);
        });
      }

      const targetLabel =
        args.start_line !== undefined ? `${filePath}:${args.start_line}-${args.end_line ?? args.start_line}` : filePath;

      return runTool(ctx, "edit_file", targetLabel, async () => {
        const resolved = await security().resolvePath(filePath, "write");
        const snapshot = await resolved.fs.readFileIfExists(resolved.relativePath);
        if (snapshot === undefined) {
          throw new BridgeError("FILE_NOT_FOUND", "File not found. Use write_file to create new files.");
        }

        const contentHashBefore = contentSha256(snapshot);
        if (args.expected_hash?.trim()) {
          const want = args.expected_hash.trim().toLowerCase();
          if (!contentHashBefore.toLowerCase().startsWith(want)) {
            throw new BridgeError(
              "FILE_CONFLICT",
              `File hash mismatch (expected ${want}, actual ${contentHashBefore.slice(0, 12)}). Re-read the file before editing.`
            );
          }
        }

        if (args.start_line !== undefined) {
          const endLine = args.end_line ?? args.start_line;
          const lineContent = args.new_content ?? args.new_string ?? "";
          const edited = editFileLines(snapshot, args.start_line, endLine, lineContent);
          security().assertWriteSize(edited.newContent);

          if (args.dry_run) {
            const sensitive = isSensitivePath(resolved.displayPath);
            const diags = sensitive ? [] : await checkEditedDiagnostics(ctx, resolved, edited.newContent, true);
            return okCompactJson({
              dryRun: true,
              path: resolved.displayPath,
              startLine: args.start_line,
              endLine,
              valid: diags.every((d) => d.severity !== "error"),
              diagnostics: diags,
              diff: sensitive ? "[redacted: sensitive path]" : buildCompactDiff(snapshot, edited.newContent),
            });
          }

          const decision = await ctx.permissions.requestWritePermission(
            resolved.displayPath,
            snapshot,
            edited.newContent,
            "edit_file"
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
            tool: "edit_file",
            timestamp: Date.now(),
          });
          ctx.services.context.recordAutomaticFact(
            `${resolved.displayPath} lines ${args.start_line}-${endLine} edited`
          );
          const diags = await checkEditedDiagnostics(ctx, resolved, edited.newContent, false);
          return okText(
            `Edited lines ${args.start_line}-${endLine} in ${resolved.displayPath} (+${edited.additions}/-${edited.removals} lines, sha256:${contentSha256(edited.newContent).slice(0, 12)})${formatDiagnosticsSummary(diags)}`
          );
        }

        const edited = args.edits?.length
          ? applyMultiSurgicalEdit(snapshot, args.edits)
          : (() => {
              if (args.old_string === undefined || args.new_string === undefined) {
                throw new BridgeError(
                  "INVALID_ARGUMENT",
                  "Provide (old_string + new_string), edits[], start_line, patch_text, or symbol_action."
                );
              }
              return applySurgicalEdit(snapshot, args.old_string, args.new_string, args.replace_all ?? false);
            })();

        security().assertWriteSize(edited.newContent);

        if (args.dry_run) {
          const sensitive = isSensitivePath(resolved.displayPath);
          const diags = sensitive ? [] : await checkEditedDiagnostics(ctx, resolved, edited.newContent, true);
          return okCompactJson({
            dryRun: true,
            path: resolved.displayPath,
            replacements: edited.replacements,
            additions: edited.additions,
            removals: edited.removals,
            valid: diags.every((d) => d.severity !== "error"),
            diagnostics: diags,
            diff: sensitive ? "[redacted: sensitive path]" : buildCompactDiff(snapshot, edited.newContent),
          });
        }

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
        const diags = await checkEditedDiagnostics(ctx, resolved, edited.newContent, false);
        return okText(
          `Edited ${resolved.displayPath} (${edited.replacements} replacement(s), +${edited.additions}/-${edited.removals} lines, sha256:${newHash})${formatDiagnosticsSummary(diags)}`
        );
      });
    }
  );

  server.registerTool(
    "manage_fs",
    {
      description:
        "Manage files & folders: mkdir (path, parents auto-created), move (from, to), delete_file (path, undoable <=2MB), delete_dir (path). Supports dry_run: true.",
      inputSchema: {
        action: z.enum(["mkdir", "move", "delete_file", "delete_dir"]).describe("Filesystem action"),
        path: z.string().optional().describe("Target workspace-relative path (for mkdir, delete_file, delete_dir; or source fallback for move)"),
        from: z.string().optional().describe("Source path for action='move'"),
        to: z.string().optional().describe("Destination path for action='move'"),
        dry_run: z.boolean().optional().describe("Validate/preview without modifying disk"),
      },
    },
    async ({ action, path: targetPath, from, to, dry_run }) => {
      const label = action === "move" ? `${from ?? targetPath ?? "?"} -> ${to ?? "?"}` : targetPath ?? "(missing)";
      return runTool(ctx, "manage_fs", label, async () => {
        if (action === "mkdir") {
          const dirPath = targetPath?.trim();
          if (!dirPath) throw new BridgeError("INVALID_ARGUMENT", "path is required for action='mkdir'.");
          const resolved = await security().resolvePath(dirPath, "write", {
            preferParentForExistingDir: true,
          });
          if (await pathIsExistingFile(resolved.fs, resolved.relativePath)) {
            throw new BridgeError("PATH_IS_FILE", "Cannot create directory because the target path is an existing file.");
          }
          if (await directoryExists(resolved.fs, resolved.relativePath)) {
            return okText("Directory already exists.");
          }
          if (dry_run) {
            return okCompactJson({ dryRun: true, action: "mkdir", path: resolved.displayPath, valid: true });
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
        }

        if (action === "move") {
          const srcInput = (from ?? targetPath)?.trim();
          const dstInput = to?.trim();
          if (!srcInput || !dstInput) {
            throw new BridgeError("INVALID_ARGUMENT", "from and to are required for action='move'.");
          }
          security().assertNotProtected(srcInput, "delete");
          security().assertNotProtected(dstInput, "write");
          const src = await security().resolvePath(srcInput, "write", {
            preferParentForExistingDir: true,
          });
          const dst = await security().resolvePath(dstInput, "write", {
            preferParentForExistingDir: true,
          });
          if (!src.isExternal && !dst.isExternal && src.rootName !== dst.rootName) {
            throw new BridgeError("OPERATION_NOT_SUPPORTED", "Cross-root move is not supported.");
          }
          await dst.fs.resolveRelativePath(dst.relativePath);
          if (dry_run) {
            const srcExists =
              (await src.fs.fileExists(src.relativePath)) || (await directoryExists(src.fs, src.relativePath));
            if (!srcExists) throw new BridgeError("FILE_NOT_FOUND", `Source path not found: ${srcInput}`);
            const dstExists =
              (await dst.fs.fileExists(dst.relativePath)) || (await directoryExists(dst.fs, dst.relativePath));
            if (dstExists) throw new BridgeError("FILE_ALREADY_EXISTS", `Destination already exists: ${dstInput}`);
            return okCompactJson({ dryRun: true, action: "move", from: src.displayPath, to: dst.displayPath, valid: true });
          }
          const decision = await ctx.permissions.requestMovePermission(src.displayPath, dst.displayPath);
          if (decision === "deny") {
            throw new BridgeError("USER_PERMISSION_DENIED", "Move denied by policy.");
          }
          await moveResolvedPath(src, dst);
          if (isSupportedTsFile(src.displayPath) || isSupportedTsFile(dst.displayPath)) {
            ctx.services.lsp.invalidateRoot(src.fs.root);
            if (dst.fs.root !== src.fs.root) {
              ctx.services.lsp.invalidateRoot(dst.fs.root);
            }
          }
          editHistory.record({
            path: src.displayPath,
            movedTo: dst.displayPath,
            previousContent: null,
            existed: true,
            tool: "manage_fs",
            timestamp: Date.now(),
          });
          ctx.services.context.recordAutomaticFact(`Moved ${src.displayPath} -> ${dst.displayPath}`);
          return okText(`Moved ${src.displayPath} -> ${dst.displayPath}`);
        }

        if (action === "delete_file") {
          const filePath = targetPath?.trim();
          if (!filePath) throw new BridgeError("INVALID_ARGUMENT", "path is required for action='delete_file'.");
          security().assertNotProtected(filePath, "delete");
          const resolved = await security().resolvePath(filePath, "write");
          const stat = await resolved.fs.statRelative(resolved.relativePath);
          if (stat.isDirectory()) {
            throw new BridgeError("FILE_IS_DIRECTORY", "Use action='delete_dir' to delete directories.");
          }
          if (dry_run) {
            return okCompactJson({
              dryRun: true,
              action: "delete_file",
              path: resolved.displayPath,
              bytes: stat.size,
              valid: true,
            });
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
          let undoable: string | undefined;
          if (statAfter.size <= 2 * 1024 * 1024) {
            const raw = await fs.readFile(path.join(resolved.fs.root, resolved.relativePath)).catch(() => undefined);
            if (raw && !isLikelyBinaryBuffer(raw)) undoable = raw.toString("utf8");
          }
          await resolved.fs.deleteFile(resolved.relativePath);
          if (isSupportedTsFile(resolved.displayPath)) {
            ctx.services.lsp.invalidateRoot(resolved.fs.root);
          }
          if (undoable !== undefined) {
            editHistory.record({
              path: resolved.displayPath,
              previousContent: undoable,
              existed: true,
              tool: "manage_fs",
              timestamp: Date.now(),
            });
          }
          ctx.services.context.recordAutomaticFact(`${resolved.displayPath} deleted`);
          return okText(
            `Successfully deleted ${resolved.displayPath}${undoable === undefined ? " (binary/large file: not undoable)" : " (undo_edit can restore it)"}`
          );
        }

        const dirPath = targetPath?.trim();
        if (!dirPath) throw new BridgeError("INVALID_ARGUMENT", "path is required for action='delete_dir'.");
        security().assertNotProtected(dirPath, "delete_directory");
        const resolved = await security().resolvePath(dirPath, "write", {
          preferParentForExistingDir: true,
        });
        const preview = await buildDirectoryDeletePreview(resolved.fs, resolved.relativePath);
        preview.relativePath = resolved.displayPath;
        if (dry_run) {
          return okCompactJson({
            dryRun: true,
            action: "delete_dir",
            ...preview,
            valid: true,
          });
        }
        const decision = await ctx.permissions.requestDeleteDirectoryPermission(preview);
        if (decision === "deny") {
          throw new BridgeError("USER_PERMISSION_DENIED", "Directory deletion denied by policy.");
        }
        await resolved.fs.deleteDirectoryRecursive(resolved.relativePath);
        ctx.services.lsp.invalidateRoot(resolved.fs.root);
        return okText(`Successfully deleted directory ${resolved.displayPath}`);
      });
    }
  );

  server.registerTool(
    "undo_edit",
    {
      description: "Undo bridge changes. Default: the whole last operation (every file, delete and move it made). path/operationId to target one, steps for several, list: true to view history.",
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
        const target = filePath ? (await security().resolvePath(filePath, "write")).displayPath : undefined;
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
      const moved = await security().resolvePath(snap.movedTo, "write", {
        preferParentForExistingDir: true,
      });
      const original = await security().resolvePath(snap.path, "write", {
        preferParentForExistingDir: true,
      });
      if (!(await moved.fs.fileExists(moved.relativePath)) && !(await directoryExists(moved.fs, moved.relativePath))) {
        return `Skipped move undo: ${moved.displayPath} no longer exists`;
      }
      const decision = await ctx.permissions.requestMovePermission(moved.displayPath, original.displayPath);
      if (decision === "deny") throw new BridgeError("USER_PERMISSION_DENIED", "Undo denied by policy.");
      await moveResolvedPath(moved, original);
      return `Moved back ${moved.displayPath} -> ${original.displayPath} (from ${snap.tool})`;
    }
    const resolved = await security().resolvePath(snap.path, "write");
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

}

async function applyPatchPayload(
  ctx: ToolHandlersContext,
  editHistory: ToolHandlersContext["services"]["editHistory"],
  patch_text: string,
  dry_run?: boolean
) {
  const security = () => ctx.services.security;
  const ops = parseBeginPatch(patch_text);
  if (ops.length === 0) {
    return okText("Patch contained no operations.");
  }

  const virtualContent = new Map<string, string | null>();
  const initialDisk = new Map<string, string | null>();

  const readVirtual = async (
    resolved: Awaited<ReturnType<ReturnType<typeof security>["resolvePath"]>>
  ): Promise<string | undefined> => {
    if (virtualContent.has(resolved.displayPath)) {
      const v = virtualContent.get(resolved.displayPath);
      return v === null ? undefined : v;
    }
    const disk = await resolved.fs.readFileIfExists(resolved.relativePath);
    initialDisk.set(resolved.displayPath, disk ?? null);
    virtualContent.set(resolved.displayPath, disk ?? null);
    return disk;
  };

  const planned: Array<
    | {
        kind: "update";
        displayPath: string;
        resolved: Awaited<ReturnType<ReturnType<typeof security>["resolvePath"]>>;
        snapshot: string;
        newContent: string;
        moveToResolved?: Awaited<ReturnType<ReturnType<typeof security>["resolvePath"]>>;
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
      const resolved = await security().resolvePath(op.path, "write");
      const snapshot = await readVirtual(resolved);
      if (snapshot === undefined) {
        throw new BridgeError("FILE_NOT_FOUND", `Patch target not found: ${op.path}`);
      }
      const newContent = applyPatchHunks(snapshot, op.hunks);
      security().assertWriteSize(newContent);

      let moveToResolved: Awaited<ReturnType<ReturnType<typeof security>["resolvePath"]>> | undefined;
      if (op.moveTo && op.moveTo !== op.path) {
        security().assertNotProtected(op.path, "delete");
        security().assertNotProtected(op.moveTo, "write");
        const dst = await security().resolvePath(op.moveTo, "write", {
          preferParentForExistingDir: true,
        });
        if (!resolved.isExternal && !dst.isExternal && dst.rootName !== resolved.rootName) {
          throw new BridgeError("OPERATION_NOT_SUPPORTED", "Cross-root move in edit_file patch is not supported.");
        }
        await dst.fs.resolveRelativePath(dst.relativePath);
        if (dst.displayPath !== resolved.displayPath) {
          const dstCurrent = await readVirtual(dst);
          if (dstCurrent !== undefined || (await directoryExists(dst.fs, dst.relativePath))) {
            throw new BridgeError("FILE_ALREADY_EXISTS", `Move destination already exists: ${op.moveTo}`);
          }
          moveToResolved = dst;
        }
      }

      if (!dry_run) {
        const decision = await ctx.permissions.requestWritePermission(
          resolved.displayPath,
          snapshot,
          newContent,
          "edit_file"
        );
        if (decision === "deny") {
          throw new BridgeError("USER_PERMISSION_DENIED", `Patch denied for ${resolved.displayPath}.`);
        }
        if (moveToResolved) {
          const moveDecision = await ctx.permissions.requestMovePermission(
            resolved.displayPath,
            moveToResolved.displayPath
          );
          if (moveDecision === "deny") {
            throw new BridgeError("USER_PERMISSION_DENIED", `Patch move denied for ${resolved.displayPath}.`);
          }
        }
      }

      if (moveToResolved) {
        virtualContent.set(resolved.displayPath, null);
        virtualContent.set(moveToResolved.displayPath, newContent);
      } else {
        virtualContent.set(resolved.displayPath, newContent);
      }
      planned.push({
        kind: "update",
        displayPath: resolved.displayPath,
        resolved,
        snapshot,
        newContent,
        moveToResolved,
      });
    } else if (op.type === "add") {
      security().assertWriteSize(op.content);
      const resolved = await security().resolvePath(op.path, "write");
      const existing = await readVirtual(resolved);
      if (existing !== undefined) {
        throw new BridgeError("FILE_ALREADY_EXISTS", `File already exists: ${op.path}`);
      }
      if (!dry_run) {
        const decision = await ctx.permissions.requestCreatePermission(resolved.displayPath);
        if (decision === "deny") {
          throw new BridgeError("USER_PERMISSION_DENIED", `Patch add denied for ${resolved.displayPath}.`);
        }
      }
      virtualContent.set(resolved.displayPath, op.content);
      planned.push({
        kind: "add",
        displayPath: resolved.displayPath,
        resolved,
        content: op.content,
      });
    } else if (op.type === "delete") {
      security().assertNotProtected(op.path, "delete");
      const resolved = await security().resolvePath(op.path, "write");
      const snapshot = await readVirtual(resolved);
      if (snapshot === undefined) {
        throw new BridgeError("FILE_NOT_FOUND", `Delete target not found: ${op.path}`);
      }
      if (!dry_run) {
        const decision = await ctx.permissions.requestDeletePermission(resolved.displayPath);
        if (decision === "deny") {
          throw new BridgeError("USER_PERMISSION_DENIED", `Patch delete denied for ${resolved.displayPath}.`);
        }
      }
      virtualContent.set(resolved.displayPath, null);
      planned.push({
        kind: "delete",
        displayPath: resolved.displayPath,
        resolved,
        snapshot,
      });
    }
  }

  if (dry_run) {
    const allDiags: FileDiagnostic[] = [];
    const previews: Array<{ op: string; path: string; moveTo?: string; diff?: string }> = [];
    for (const item of planned) {
      if (item.kind === "update") {
        const target = item.moveToResolved ?? item.resolved;
        const sensitive = isSensitivePath(item.displayPath) || isSensitivePath(target.displayPath);
        if (!sensitive) {
          allDiags.push(...(await checkEditedDiagnostics(ctx, target, item.newContent, true)));
        }
        previews.push({
          op: item.moveToResolved ? "R" : "M",
          path: item.displayPath,
          moveTo: item.moveToResolved?.displayPath,
          diff: sensitive ? "[redacted]" : buildCompactDiff(item.snapshot, item.newContent, 40),
        });
      } else if (item.kind === "add") {
        const sensitive = isSensitivePath(item.displayPath);
        if (!sensitive) {
          allDiags.push(...(await checkEditedDiagnostics(ctx, item.resolved, item.content, true)));
        }
        previews.push({
          op: "A",
          path: item.displayPath,
          diff: sensitive ? "[redacted]" : buildCompactDiff("", item.content, 40),
        });
      } else {
        previews.push({ op: "D", path: item.displayPath });
      }
    }
    return okCompactJson({
      dryRun: true,
      valid: allDiags.every((d) => d.severity !== "error"),
      operations: previews,
      diagnostics: allDiags,
    });
  }

  const summary: string[] = [];
  const allDiags: FileDiagnostic[] = [];
  let tsStructureChanged = false;
  const tsRoots = new Set<string>();

  for (const item of planned) {
    if (item.kind === "update") {
      const diskBefore = await item.resolved.fs.readFileIfExists(item.resolved.relativePath);
      if (diskBefore === undefined) {
        throw new BridgeError("FILE_NOT_FOUND", `Patch target disappeared: ${item.displayPath}`);
      }
      await item.resolved.fs.writeFileAtomic(item.resolved.relativePath, item.newContent, {
        expectedContentHash: contentSha256(diskBefore),
      });
      editHistory.record({
        path: item.displayPath,
        previousContent: diskBefore,
        existed: true,
        tool: "edit_file",
        timestamp: Date.now(),
      });
      if (item.moveToResolved) {
        await moveResolvedPath(item.resolved, item.moveToResolved);
        editHistory.record({
          path: item.displayPath,
          movedTo: item.moveToResolved.displayPath,
          previousContent: null,
          existed: true,
          tool: "edit_file",
          timestamp: Date.now(),
        });
        if (isSupportedTsFile(item.displayPath) || isSupportedTsFile(item.moveToResolved.displayPath)) {
          tsStructureChanged = true;
          tsRoots.add(item.resolved.fs.root);
          tsRoots.add(item.moveToResolved.fs.root);
        }
        summary.push(`R ${item.displayPath} -> ${item.moveToResolved.displayPath}`);
        allDiags.push(...(await checkEditedDiagnostics(ctx, item.moveToResolved, item.newContent, false)));
      } else {
        summary.push(`M ${item.displayPath}`);
        allDiags.push(...(await checkEditedDiagnostics(ctx, item.resolved, item.newContent, false)));
      }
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
        tool: "edit_file",
        timestamp: Date.now(),
      });
      if (isSupportedTsFile(item.displayPath)) {
        tsStructureChanged = true;
        tsRoots.add(item.resolved.fs.root);
      }
      summary.push(`A ${item.displayPath}`);
      allDiags.push(...(await checkEditedDiagnostics(ctx, item.resolved, item.content, false)));
    } else if (item.kind === "delete") {
      await item.resolved.fs.deleteFile(item.resolved.relativePath);
      editHistory.record({
        path: item.displayPath,
        previousContent: item.snapshot,
        existed: true,
        tool: "edit_file",
        timestamp: Date.now(),
      });
      if (isSupportedTsFile(item.displayPath)) {
        tsStructureChanged = true;
        tsRoots.add(item.resolved.fs.root);
      }
      summary.push(`D ${item.displayPath}`);
    }
  }

  if (tsStructureChanged) {
    for (const root of tsRoots) ctx.services.lsp.invalidateRoot(root);
  }

  ctx.services.context.recordAutomaticFact(`Patch applied (${summary.length} file(s))`);
  return okText(`Patch applied:\n${summary.join("\n")}${formatDiagnosticsSummary(allDiags)}`);
}

function parentDirectoryOf(relativeFilePath: string): string {
  const normalized = normalizeRelativePath(relativeFilePath);
  const slash = normalized.lastIndexOf("/");
  if (slash <= 0) {
    return ".";
  }
  return normalized.slice(0, slash);
}

async function moveResolvedPath(
  src: ResolvedWorkspacePath,
  dst: ResolvedWorkspacePath
): Promise<void> {
  if (src.fs.root === dst.fs.root) {
    await src.fs.movePath(src.relativePath, dst.relativePath);
    return;
  }
  const fromAbs = await src.fs.resolveRelativePath(src.relativePath);
  await fs.stat(fromAbs).catch((err: unknown) => {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
      throw new BridgeError("FILE_NOT_FOUND", `Source path not found: ${src.displayPath}`);
    }
    throw err;
  });
  const toAbs = await dst.fs.resolveRelativePath(dst.relativePath);
  const destExists = await fs
    .stat(toAbs)
    .then(() => true)
    .catch(() => false);
  if (destExists) {
    throw new BridgeError("FILE_ALREADY_EXISTS", `Destination already exists: ${dst.displayPath}`);
  }
  await fs.mkdir(path.dirname(toAbs), { recursive: true });
  try {
    await fs.rename(fromAbs, toAbs);
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException)?.code === "EXDEV") {
      await fs.cp(fromAbs, toAbs, { recursive: true, errorOnExist: true });
      await fs.rm(fromAbs, { recursive: true, force: false });
      return;
    }
    throw err;
  }
}
