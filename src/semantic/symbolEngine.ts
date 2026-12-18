import * as fs from "node:fs/promises";
import * as path from "node:path";
import { randomUUID } from "node:crypto";
import { BridgeError } from "../core/errors.js";
import { contentSha256 } from "../filesystem/contentHash.js";
import { isSupportedTsFile, type LspSymbolItem } from "../lsp/tsLanguageService.js";
import { isSensitivePath } from "../security/sensitivePathDetector.js";
import { toDisplayAbsolutePath, type ExternalAccessMode } from "../security/externalAccess.js";
import {
  buildCompactDiff,
  editFileLines,
  type EditHistoryStore,
} from "../workspace/editing.js";
import { checkContentDiagnostics, type FileDiagnostic } from "../diagnostics/syntaxChecker.js";
import { globWorkspaceFiles } from "../workspace/glob.js";
import { getFileOutline } from "../workspace/outline.js";
import { searchInWorkspace } from "../workspace/search.js";
import type { ToolHandlersContext } from "../mcp/toolRuntime.js";

export interface SemanticSymbolMatch {
  file: string;
  name: string;
  namePath: string;
  kind: string;
  line: number;
  endLine: number;
  depth: number;
  body?: string;
}

interface ResolvedFileSymbols {
  displayPath: string;
  absPath: string;
  rootPath: string;
  symbols: LspSymbolItem[];
}

export function matchNamePath(
  candidateNamePath: string,
  pattern: string,
  substringMatching = false
): boolean {
  const cleanPattern = pattern.trim();
  if (!cleanPattern) return false;

  const exactAbsolute = cleanPattern.startsWith("/");
  const stripped = exactAbsolute ? cleanPattern.slice(1) : cleanPattern;
  const patSegs = stripped.split("/").filter(Boolean);
  const candSegs = candidateNamePath.split("/").filter(Boolean);
  if (patSegs.length === 0 || candSegs.length < patSegs.length) {
    return false;
  }
  if (exactAbsolute && candSegs.length !== patSegs.length) {
    return false;
  }

  const start = candSegs.length - patSegs.length;
  for (let i = 0; i < patSegs.length; i++) {
    const pSeg = patSegs[i]!;
    const cSeg = candSegs[start + i]!;
    const isLast = i === patSegs.length - 1;
    if (isLast && substringMatching) {
      if (!cSeg.toLowerCase().includes(pSeg.toLowerCase())) {
        return false;
      }
    } else if (cSeg !== pSeg) {
      return false;
    }
  }
  return true;
}

async function collectSymbolsForFile(
  ctx: ToolHandlersContext,
  displayPath: string,
  access: ExternalAccessMode = "read"
): Promise<ResolvedFileSymbols> {
  const resolved = await ctx.services.security.validateRead(displayPath, undefined, access);
  const absPath = resolved.fs.absolutePathForRelative(resolved.relativePath);
  const rootPath = resolved.fs.root;

  if (isSupportedTsFile(absPath)) {
    return {
      displayPath: resolved.displayPath,
      absPath,
      rootPath,
      symbols: ctx.services.lsp.getDocumentSymbols(absPath, rootPath),
    };
  }

  const outline = await getFileOutline(absPath, rootPath, ctx.services.lsp);
  const stack: string[] = [];
  const symbols: LspSymbolItem[] = outline.symbols.map((s) => {
    stack.length = s.depth;
    stack[s.depth] = s.name;
    return {
      name: s.name,
      namePath: stack.slice(0, s.depth + 1).join("/"),
      kind: s.kind,
      line: s.line,
      endLine: s.endLine,
      nameLine: s.line,
      nameCharacter: 1,
      startOffset: 0,
      endOffset: 0,
      depth: s.depth,
    };
  });

  return {
    displayPath: resolved.displayPath,
    absPath,
    rootPath,
    symbols,
  };
}

export async function findSymbolsInWorkspace(
  ctx: ToolHandlersContext,
  options: {
    name_path_pattern: string;
    relative_path?: string;
    depth?: number;
    include_body?: boolean;
    substring_matching?: boolean;
    max_matches?: number;
  }
): Promise<SemanticSymbolMatch[]> {
  const maxMatches = Math.min(Math.max(options.max_matches ?? 50, 1), 200);
  const includeBody = options.include_body ?? false;
  const maxDepthOffset = Math.max(0, options.depth ?? 0);

  let candidateFiles: string[] = [];
  if (options.relative_path?.trim()) {
    const picked = await ctx.services.security.resolvePath(options.relative_path, "read");
    const abs = await picked.fs.resolveRelativePath(picked.relativePath);
    const stat = await fs.stat(abs);
    if (stat.isFile()) {
      candidateFiles = [picked.displayPath];
    } else if (stat.isDirectory()) {
      const globbed = await globWorkspaceFiles(picked.fs, "**/*", {
        scopePath: picked.relativePath,
        maxResults: 400,
      });
      candidateFiles = globbed.files.map((f) =>
        picked.isExternal
          ? toDisplayAbsolutePath(path.resolve(picked.fs.root, f))
          : ctx.workspace.roots.length > 1
            ? `${picked.rootName}/${f}`
            : f
      );
    }
  } else {
    for (const root of ctx.workspace.roots) {
      const picked = ctx.workspace.pickRootForRelative(
        ctx.workspace.roots.length > 1 ? `${root.name}/.` : "."
      );
      const globbed = await globWorkspaceFiles(picked.fs, "**/*", { maxResults: 400 });
      for (const f of globbed.files) {
        candidateFiles.push(ctx.workspace.roots.length > 1 ? `${root.name}/${f}` : f);
      }
    }
  }

  const codeFiles = candidateFiles.filter((f) =>
    /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs|py|go|rs|java|cs|cpp|cc|c|h|hpp|php|rb|kt|swift|md)$/i.test(
      f
    )
  );

  const matches: SemanticSymbolMatch[] = [];

  for (const file of codeFiles) {
    if (matches.length >= maxMatches) break;
    if (isSensitivePath(file)) continue;

    let fileSyms: ResolvedFileSymbols;
    try {
      fileSyms = await collectSymbolsForFile(ctx, file);
    } catch {
      continue;
    }

    const matchingRoots = fileSyms.symbols.filter((s) =>
      matchNamePath(s.namePath, options.name_path_pattern, options.substring_matching)
    );
    if (matchingRoots.length === 0) continue;

    let fileLines: string[] | undefined;
    const getLines = async () => {
      if (!fileLines) {
        const raw = await fs.readFile(fileSyms.absPath, "utf8");
        fileLines = raw.split(/\r?\n/);
      }
      return fileLines;
    };

    const seenKeys = new Set<string>();
    for (const rootSym of matchingRoots) {
      if (matches.length >= maxMatches) break;
      const toInclude = [rootSym];
      if (maxDepthOffset > 0 && !includeBody) {
        for (const candidate of fileSyms.symbols) {
          if (
            candidate.namePath.startsWith(`${rootSym.namePath}/`) &&
            candidate.depth <= rootSym.depth + maxDepthOffset
          ) {
            toInclude.push(candidate);
          }
        }
      }

      for (const sym of toInclude) {
        const key = `${sym.namePath}:${sym.line}`;
        if (seenKeys.has(key)) continue;
        seenKeys.add(key);

        let body: string | undefined;
        if (includeBody) {
          const lines = await getLines();
          const start = Math.max(0, sym.line - 1);
          const end = Math.min(lines.length, sym.endLine, start + 250);
          body = lines
            .slice(start, end)
            .map((l, idx) => `${start + idx + 1}: ${l}`)
            .join("\n");
        }

        matches.push({
          file: fileSyms.displayPath,
          name: sym.name,
          namePath: sym.namePath,
          kind: sym.kind,
          line: sym.line,
          endLine: sym.endLine,
          depth: sym.depth,
          body,
        });
        if (matches.length >= maxMatches) break;
      }
    }
  }

  return matches;
}

export async function findSymbolReferences(
  ctx: ToolHandlersContext,
  options: { name_path: string; relative_path: string }
): Promise<{
  symbol: string;
  file: string;
  references: Array<{ file: string; line: number; character: number; text?: string }>;
}> {
  const fileSyms = await collectSymbolsForFile(ctx, options.relative_path);
  const sym = fileSyms.symbols.find((s) => matchNamePath(s.namePath, options.name_path, false));
  if (!sym) {
    throw new BridgeError(
      "FILE_NOT_FOUND",
      `Symbol '${options.name_path}' not found in ${fileSyms.displayPath}.`
    );
  }

  if (isSupportedTsFile(fileSyms.absPath)) {
    const locs = ctx.services.lsp.getReferences(
      fileSyms.absPath,
      fileSyms.rootPath,
      sym.nameLine,
      sym.nameCharacter
    );
    const out: Array<{ file: string; line: number; character: number; text?: string }> = [];
    for (const loc of locs) {
      const rel = toWorkspaceRel(ctx, loc.fsPath);
      if (!rel || isSensitivePath(rel)) continue;
      const lineText = await readSingleLine(loc.fsPath, loc.line);
      out.push({
        file: rel,
        line: loc.line,
        character: loc.character,
        text: lineText,
      });
    }
    return { symbol: sym.namePath, file: fileSyms.displayPath, references: out };
  }

  // Fallback word-boundary search for non-TS files
  const resolvedScope = await ctx.services.security.resolvePath(options.relative_path, "read");
  const escaped = sym.name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const searchFs = resolvedScope.isExternal
    ? resolvedScope.fs
    : ctx.workspace.pickRootForRelative(options.relative_path).fs;
  const matches = await searchInWorkspace(
    searchFs,
    `\\b${escaped}\\b`,
    undefined,
    { isRegex: true, caseSensitive: true, maxResults: 100 }
  );
  return {
    symbol: sym.namePath,
    file: fileSyms.displayPath,
    references: matches.map((m) => ({
      file: resolvedScope.isExternal
        ? toDisplayAbsolutePath(path.resolve(searchFs.root, m.file))
        : m.file,
      line: m.line,
      character: 1,
      text: m.text,
    })),
  };
}

function indentBodyToSymbolIfUnindented(
  snapshot: string,
  symbolLine1Based: number,
  body: string
): string {
  const lines = snapshot.replace(/\r\n/g, "\n").split("\n");
  const anchor = lines[symbolLine1Based - 1] ?? "";
  const anchorIndent = anchor.match(/^[ \t]*/)?.[0] ?? "";
  if (!anchorIndent) return body;
  const bodyLines = body.replace(/\r\n/g, "\n").split("\n");
  const firstNonEmpty = bodyLines.find((l) => l.trim() !== "");
  if (!firstNonEmpty || /^[ \t]/.test(firstNonEmpty)) {
    return body;
  }
  return bodyLines.map((l) => (l.trim() === "" ? "" : anchorIndent + l)).join("\n");
}

export async function replaceSymbolBody(
  ctx: ToolHandlersContext,
  editHistory: EditHistoryStore,
  options: { name_path: string; relative_path: string; body: string; dry_run?: boolean }
): Promise<{
  file: string;
  symbol: string;
  startLine: number;
  endLine: number;
  hash?: string;
  dryRun?: boolean;
  valid?: boolean;
  diff?: string;
  diagnostics?: FileDiagnostic[];
}> {
  const fileSyms = await collectSymbolsForFile(ctx, options.relative_path, "write");
  const sym = fileSyms.symbols.find((s) => matchNamePath(s.namePath, options.name_path, false));
  if (!sym) {
    throw new BridgeError(
      "FILE_NOT_FOUND",
      `Symbol '${options.name_path}' not found in ${fileSyms.displayPath}.`
    );
  }

  const resolved = await ctx.services.security.resolvePath(options.relative_path, "write");
  const snapshot = await resolved.fs.readFileIfExists(resolved.relativePath);
  if (snapshot === undefined) {
    throw new BridgeError("FILE_NOT_FOUND", `File not found: ${options.relative_path}`);
  }

  let newContent: string;
  if (isSupportedTsFile(fileSyms.absPath) && sym.endOffset > sym.startOffset) {
    const cleanBody = snapshot.includes("\r\n")
      ? options.body.replace(/\r?\n/g, "\r\n")
      : options.body.replace(/\r\n/g, "\n");
    newContent =
      snapshot.slice(0, sym.startOffset) + cleanBody + snapshot.slice(sym.endOffset);
  } else {
    const adjustedBody = indentBodyToSymbolIfUnindented(snapshot, sym.line, options.body);
    newContent = editFileLines(snapshot, sym.line, sym.endLine, adjustedBody).newContent;
  }

  ctx.services.security.assertWriteSize(newContent);

  if (options.dry_run) {
    const sensitive = isSensitivePath(resolved.displayPath);
    const diags = sensitive
      ? []
      : await checkContentDiagnostics(
          ctx,
          resolved.displayPath,
          resolved.fs.root,
          fileSyms.absPath,
          newContent,
          { virtual: true }
        );
    return {
      file: resolved.displayPath,
      symbol: sym.namePath,
      startLine: sym.line,
      endLine: sym.endLine,
      dryRun: true,
      valid: diags.every((d) => d.severity !== "error"),
      diagnostics: diags,
      diff: sensitive ? "[redacted: sensitive path]" : buildCompactDiff(snapshot, newContent),
    };
  }

  const decision = await ctx.permissions.requestWritePermission(
    resolved.displayPath,
    snapshot,
    newContent,
    "edit_file"
  );
  if (decision === "deny") {
    throw new BridgeError("USER_PERMISSION_DENIED", "Symbol edit denied by policy.");
  }

  const hashBefore = contentSha256(snapshot);
  await resolved.fs.writeFileAtomic(resolved.relativePath, newContent, {
    expectedContentHash: hashBefore,
  });
  editHistory.record({
    path: resolved.displayPath,
    previousContent: snapshot,
    existed: true,
    tool: "replace_symbol_body",
    timestamp: Date.now(),
  });
  ctx.services.context.recordAutomaticFact(
    `Replaced symbol ${sym.namePath} in ${resolved.displayPath}`
  );

  const diags = await checkContentDiagnostics(
    ctx,
    resolved.displayPath,
    resolved.fs.root,
    fileSyms.absPath,
    newContent,
    { virtual: false }
  );
  const errors = diags.filter((d) => d.severity === "error");

  return {
    file: resolved.displayPath,
    symbol: sym.namePath,
    startLine: sym.line,
    endLine: sym.endLine,
    hash: contentSha256(newContent).slice(0, 12),
    ...(errors.length > 0 ? { diagnostics: errors } : {}),
  };
}

export async function insertAroundSymbol(
  ctx: ToolHandlersContext,
  editHistory: EditHistoryStore,
  options: {
    name_path: string;
    relative_path: string;
    body: string;
    position: "before" | "after";
    dry_run?: boolean;
  }
): Promise<{
  file: string;
  symbol: string;
  insertedAtLine: number;
  hash?: string;
  dryRun?: boolean;
  valid?: boolean;
  diff?: string;
  diagnostics?: FileDiagnostic[];
}> {
  const fileSyms = await collectSymbolsForFile(ctx, options.relative_path, "write");
  const sym = fileSyms.symbols.find((s) => matchNamePath(s.namePath, options.name_path, false));
  if (!sym) {
    throw new BridgeError(
      "FILE_NOT_FOUND",
      `Symbol '${options.name_path}' not found in ${fileSyms.displayPath}.`
    );
  }

  const resolved = await ctx.services.security.resolvePath(options.relative_path, "write");
  const snapshot = await resolved.fs.readFileIfExists(resolved.relativePath);
  if (snapshot === undefined) {
    throw new BridgeError("FILE_NOT_FOUND", `File not found: ${options.relative_path}`);
  }

  const insertStart = options.position === "before" ? sym.line : sym.endLine + 1;
  const adjustedBody = indentBodyToSymbolIfUnindented(snapshot, sym.line, options.body);
  const newContent = editFileLines(snapshot, insertStart, insertStart - 1, adjustedBody).newContent;

  ctx.services.security.assertWriteSize(newContent);

  if (options.dry_run) {
    const sensitive = isSensitivePath(resolved.displayPath);
    const diags = sensitive
      ? []
      : await checkContentDiagnostics(
          ctx,
          resolved.displayPath,
          resolved.fs.root,
          fileSyms.absPath,
          newContent,
          { virtual: true }
        );
    return {
      file: resolved.displayPath,
      symbol: sym.namePath,
      insertedAtLine: insertStart,
      dryRun: true,
      valid: diags.every((d) => d.severity !== "error"),
      diagnostics: diags,
      diff: sensitive ? "[redacted: sensitive path]" : buildCompactDiff(snapshot, newContent),
    };
  }

  const decision = await ctx.permissions.requestWritePermission(
    resolved.displayPath,
    snapshot,
    newContent,
    "edit_file"
  );
  if (decision === "deny") {
    throw new BridgeError("USER_PERMISSION_DENIED", "Symbol insert denied by policy.");
  }

  await resolved.fs.writeFileAtomic(resolved.relativePath, newContent, {
    expectedContentHash: contentSha256(snapshot),
  });
  editHistory.record({
    path: resolved.displayPath,
    previousContent: snapshot,
    existed: true,
    tool: options.position === "before" ? "insert_before_symbol" : "insert_after_symbol",
    timestamp: Date.now(),
  });
  ctx.services.context.recordAutomaticFact(
    `Inserted ${options.position} ${sym.namePath} in ${resolved.displayPath}`
  );

  const diags = await checkContentDiagnostics(
    ctx,
    resolved.displayPath,
    resolved.fs.root,
    fileSyms.absPath,
    newContent,
    { virtual: false }
  );
  const errors = diags.filter((d) => d.severity === "error");

  return {
    file: resolved.displayPath,
    symbol: sym.namePath,
    insertedAtLine: insertStart,
    hash: contentSha256(newContent).slice(0, 12),
    ...(errors.length > 0 ? { diagnostics: errors } : {}),
  };
}

export async function renameWorkspaceSymbol(
  ctx: ToolHandlersContext,
  editHistory: EditHistoryStore,
  options: { name_path: string; relative_path: string; new_name: string; dry_run?: boolean }
): Promise<{
  symbol: string;
  newName: string;
  dryRun?: boolean;
  filesModified: Array<{ file: string; occurrences: number }>;
}> {
  const newName = options.new_name.trim();
  if (!newName || !/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(newName)) {
    throw new BridgeError("INVALID_ARGUMENT", `Invalid identifier name: '${options.new_name}'.`);
  }

  const fileSyms = await collectSymbolsForFile(ctx, options.relative_path, "write");
  const sym = fileSyms.symbols.find((s) => matchNamePath(s.namePath, options.name_path, false));
  if (!sym) {
    throw new BridgeError(
      "FILE_NOT_FOUND",
      `Symbol '${options.name_path}' not found in ${fileSyms.displayPath}.`
    );
  }

  if (!isSupportedTsFile(fileSyms.absPath)) {
    throw new BridgeError(
      "OPERATION_NOT_SUPPORTED",
      "Cross-file semantic rename is built-in for TS/JS files via edit_file({symbol_action:'rename'}); for other languages connect Serena in MCP Hub or use edit_file."
    );
  }

  const spans = ctx.services.lsp.findRenameSpans(
    fileSyms.absPath,
    fileSyms.rootPath,
    sym.nameLine,
    sym.nameCharacter
  );
  if (spans.length === 0) {
    throw new BridgeError("OPERATION_NOT_SUPPORTED", `No rename locations found for '${sym.namePath}'.`);
  }

  // Group spans by file path
  const byFile = new Map<string, Array<{ start: number; length: number }>>();
  for (const sp of spans) {
    const rel = toWorkspaceRel(ctx, sp.fsPath, "write");
    if (!rel || isSensitivePath(rel)) continue;
    const arr = byFile.get(rel) ?? [];
    arr.push({ start: sp.start, length: sp.length });
    byFile.set(rel, arr);
  }

  // Phase 1: Validate and prepare all file edits before mutating any file
  const planned: Array<{
    displayPath: string;
    resolved: Awaited<ReturnType<typeof ctx.services.security.resolvePath>>;
    snapshot: string;
    newContent: string;
    hashBefore: string;
    occurrences: number;
  }> = [];

  for (const [displayPath, fileSpans] of byFile.entries()) {
    const resolved = await ctx.services.security.resolvePath(displayPath, "write");
    const snapshot = await resolved.fs.readFileIfExists(resolved.relativePath);
    if (snapshot === undefined) continue;

    // Apply from end to start so character offsets stay valid
    const sorted = [...fileSpans].sort((a, b) => b.start - a.start);
    let updated = snapshot;
    for (const sp of sorted) {
      updated = updated.slice(0, sp.start) + newName + updated.slice(sp.start + sp.length);
    }

    ctx.services.security.assertWriteSize(updated);
    if (!options.dry_run) {
      const decision = await ctx.permissions.requestWritePermission(
        resolved.displayPath,
        snapshot,
        updated,
        "edit_file"
      );
      if (decision === "deny") {
        throw new BridgeError("USER_PERMISSION_DENIED", `Rename denied for ${resolved.displayPath}.`);
      }
    }

    planned.push({
      displayPath: resolved.displayPath,
      resolved,
      snapshot,
      newContent: updated,
      hashBefore: contentSha256(snapshot),
      occurrences: sorted.length,
    });
  }

  if (options.dry_run) {
    return {
      symbol: sym.namePath,
      newName,
      dryRun: true,
      filesModified: planned.map((p) => ({ file: p.displayPath, occurrences: p.occurrences })),
    };
  }

  // Phase 2: Commit atomically
  for (const item of planned) {
    await item.resolved.fs.writeFileAtomic(item.resolved.relativePath, item.newContent, {
      expectedContentHash: item.hashBefore,
    });
    editHistory.record({
      path: item.displayPath,
      previousContent: item.snapshot,
      existed: true,
      tool: "rename_symbol",
      timestamp: Date.now(),
    });
  }

  ctx.services.context.recordAutomaticFact(
    `Renamed ${sym.namePath} -> ${newName} across ${planned.length} file(s)`
  );

  return {
    symbol: sym.namePath,
    newName,
    filesModified: planned.map((p) => ({ file: p.displayPath, occurrences: p.occurrences })),
  };
}

function toWorkspaceRel(
  ctx: ToolHandlersContext,
  fsPath: string,
  access: ExternalAccessMode = "read"
): string | undefined {
  return ctx.workspace.toDisplayPath(fsPath, access);
}

async function readSingleLine(fsPath: string, line1Based: number): Promise<string | undefined> {
  try {
    const raw = await fs.readFile(fsPath, "utf8");
    const lines = raw.split(/\r?\n/);
    return lines[line1Based - 1]?.trim();
  } catch {
    return undefined;
  }
}
