import { randomUUID } from "node:crypto";
import { currentToolCall } from "../core/toolCallContext.js";
export interface SurgicalEditResult {
  newContent: string;
  replacements: number;
  additions: number;
  removals: number;
}

/**
 * Applies a surgical string replacement (adapted from OpenCode's edit tool).
 * Uses exact match first, then falls back to line-trimmed matching when
 * replaceAll is false and the trimmed block is unique.
 */
export function applySurgicalEdit(
  content: string,
  oldString: string,
  newString: string,
  replaceAll = false
): SurgicalEditResult {
  if (!oldString) {
    throw new Error("old_string must not be empty for edit_file. Use write_file for new files.");
  }
  if (oldString === newString) {
    throw new Error("old_string and new_string must be different.");
  }

  const normalizedContent = content.replace(/\r\n/g, "\n");
  const normalizedOld = oldString.replace(/\r\n/g, "\n");
  const normalizedNew = newString.replace(/\r\n/g, "\n");
  const useCrlf = content.includes("\r\n");

  const exactCount = countOccurrences(normalizedContent, normalizedOld);
  let updated: string;
  let replacements = 0;

  if (exactCount > 0) {
    if (!replaceAll && exactCount > 1) {
      throw new Error(
        `old_string matched ${exactCount} locations. Include more surrounding context or set replace_all: true.`
      );
    }
    if (replaceAll) {
      updated = normalizedContent.split(normalizedOld).join(normalizedNew);
      replacements = exactCount;
    } else {
      const idx = normalizedContent.indexOf(normalizedOld);
      updated =
        normalizedContent.slice(0, idx) +
        normalizedNew +
        normalizedContent.slice(idx + normalizedOld.length);
      replacements = 1;
    }
  } else {
    // Fallback: line-trimmed match for minor indentation drift (single match only)
    const matched = findLineTrimmedMatch(normalizedContent, normalizedOld);
    if (!matched) {
      throw new Error(
        "old_string not found in file. Read the relevant lines first and include exact surrounding context."
      );
    }
    const rebasedNew = rebaseBlockIndentation(
      normalizedNew.split("\n"),
      normalizedOld.split("\n"),
      matched.matchedLines
    ).join("\n");
    updated =
      normalizedContent.slice(0, matched.start) +
      rebasedNew +
      normalizedContent.slice(matched.end);
    replacements = 1;
  }

  const finalContent = useCrlf ? updated.replace(/\n/g, "\r\n") : updated;
  const oldLines = normalizedOld.split("\n").length;
  const newLines = normalizedNew.split("\n").length;

  return {
    newContent: finalContent,
    replacements,
    additions: Math.max(0, newLines - oldLines) * replacements,
    removals: Math.max(0, oldLines - newLines) * replacements,
  };
}

function countOccurrences(haystack: string, needle: string): number {
  let count = 0;
  let pos = 0;
  while (true) {
    const idx = haystack.indexOf(needle, pos);
    if (idx === -1) {
      break;
    }
    count++;
    pos = idx + needle.length;
  }
  return count;
}

function leadingWhitespace(line: string): string {
  return line.match(/^[ \t]*/)?.[0] ?? "";
}

function detectSpaceIndentUnit(lines: string[]): number {
  let minUnit = 0;
  for (const line of lines) {
    if (line.trim() === "" || line.includes("\t")) continue;
    const len = leadingWhitespace(line).length;
    if (len > 0 && (minUnit === 0 || len < minUnit)) {
      minUnit = len;
    }
  }
  return minUnit === 2 || minUnit === 4 ? minUnit : 4;
}

function shiftLineIndent(
  line: string,
  fromBase: string,
  toBase: string,
  fromUnit: number
): string {
  if (line.trim() === "") return "";
  if (fromBase === "") {
    return toBase + line;
  }
  if (line.startsWith(fromBase)) {
    const rest = line.slice(fromBase.length);
    if (toBase.includes("\t") && !fromBase.includes("\t") && /^ +/.test(rest)) {
      const extraSpaces = leadingWhitespace(rest).length;
      const levels = Math.round(extraSpaces / fromUnit);
      return toBase + "\t".repeat(levels) + rest.slice(extraSpaces);
    }
    return toBase + rest;
  }
  const lineIndent = leadingWhitespace(line);
  if (!lineIndent.includes("\t") && !fromBase.includes("\t") && !toBase.includes("\t")) {
    const targetLen = Math.max(0, toBase.length + (lineIndent.length - fromBase.length));
    return " ".repeat(targetLen) + line.slice(lineIndent.length);
  }
  return line;
}

export function rebaseBlockIndentation(
  newLines: string[],
  oldLines: string[],
  matchedFileLines: string[]
): string[] {
  const oldAnchor = oldLines.findIndex((l) => l.trim() !== "");
  if (oldAnchor === -1) return newLines;
  const newAnchor = newLines.findIndex((l) => l.trim() !== "");
  if (newAnchor === -1) return newLines;

  const fileBase = leadingWhitespace(matchedFileLines[oldAnchor] ?? "");
  const oldBase = leadingWhitespace(oldLines[oldAnchor] ?? "");
  if (fileBase === oldBase) return newLines;

  const newBase = leadingWhitespace(newLines[newAnchor] ?? "");
  // If caller already matched the file's exact indentation on new_string, keep it verbatim.
  if (newBase === fileBase && fileBase !== "") {
    return newLines;
  }
  const effectiveFrom =
    newBase === oldBase || (oldBase !== "" && newBase.startsWith(oldBase)) ? oldBase : newBase;
  const unit = detectSpaceIndentUnit([...oldLines, ...newLines]);
  return newLines.map((line) => shiftLineIndent(line, effectiveFrom, fileBase, unit));
}

function findLineTrimmedMatch(
  content: string,
  search: string
): { start: number; end: number; matchedLines: string[] } | undefined {
  const contentLines = content.split("\n");
  const searchLines = search.split("\n");
  if (searchLines.length === 0 || searchLines.length > contentLines.length) {
    return undefined;
  }

  const trimmedSearch = searchLines.map((l) => l.trim());
  const matches: Array<{ start: number; end: number; matchedLines: string[] }> = [];

  for (let i = 0; i <= contentLines.length - searchLines.length; i++) {
    let allMatch = true;
    for (let j = 0; j < searchLines.length; j++) {
      if (contentLines[i + j].trim() !== trimmedSearch[j]) {
        allMatch = false;
        break;
      }
    }
    if (allMatch) {
      let start = 0;
      for (let k = 0; k < i; k++) {
        start += contentLines[k].length + 1;
      }
      let end = start;
      for (let k = 0; k < searchLines.length; k++) {
        end += contentLines[i + k].length + (k < searchLines.length - 1 ? 1 : 0);
      }
      matches.push({ start, end, matchedLines: contentLines.slice(i, i + searchLines.length) });
      if (matches.length > 1) {
        return undefined; // Ambiguous
      }
    }
  }

  return matches[0];
}

export type PatchOperation =
  | { type: "add"; path: string; content: string }
  | { type: "delete"; path: string }
  | { type: "update"; path: string; moveTo?: string; hunks: PatchHunk[] };

export interface PatchHunk {
  contextHeader?: string;
  lines: Array<{ kind: " " | "-" | "+"; text: string }>;
}

/**
 * Parses OpenCode's `*** Begin Patch` / `*** End Patch` format into structured operations.
 */
export function parseBeginPatch(patchText: string): PatchOperation[] {
  const rawLines = patchText.replace(/\r\n/g, "\n").split("\n");
  let i = 0;

  while (i < rawLines.length && rawLines[i].trim() === "") {
    i++;
  }
  if (i >= rawLines.length || !rawLines[i].startsWith("*** Begin Patch")) {
    throw new Error("Patch must start with '*** Begin Patch'.");
  }
  i++;

  const ops: PatchOperation[] = [];
  while (i < rawLines.length) {
    const line = rawLines[i];
    if (line.startsWith("*** End Patch")) {
      return ops;
    }

    if (line.startsWith("*** Add File: ")) {
      const filePath = line.slice("*** Add File: ".length).trim();
      i++;
      const added: string[] = [];
      while (i < rawLines.length && !rawLines[i].startsWith("*** ")) {
        const l = rawLines[i];
        if (l.startsWith("+")) {
          added.push(l.slice(1));
        } else if (l === "") {
          added.push("");
        } else {
          throw new Error(`Invalid line in Add File (${filePath}): expected '+' prefix.`);
        }
        i++;
      }
      ops.push({ type: "add", path: filePath, content: added.join("\n") });
      continue;
    }

    if (line.startsWith("*** Delete File: ")) {
      const filePath = line.slice("*** Delete File: ".length).trim();
      i++;
      ops.push({ type: "delete", path: filePath });
      continue;
    }

    if (line.startsWith("*** Update File: ")) {
      const filePath = line.slice("*** Update File: ".length).trim();
      i++;
      let moveTo: string | undefined;
      if (i < rawLines.length && rawLines[i].startsWith("*** Move to: ")) {
        moveTo = rawLines[i].slice("*** Move to: ".length).trim();
        i++;
      }

      const hunks: PatchHunk[] = [];
      let currentHunk: PatchHunk | undefined;

      while (i < rawLines.length && !rawLines[i].startsWith("*** ")) {
        const l = rawLines[i];
        if (l.startsWith("@@")) {
          currentHunk = {
            contextHeader: l.slice(2).trim() || undefined,
            lines: [],
          };
          hunks.push(currentHunk);
          i++;
          continue;
        }
        if (!currentHunk) {
          if (l.trim() === "") {
            i++;
            continue;
          }
          currentHunk = { lines: [] };
          hunks.push(currentHunk);
        }
        if (l.startsWith("+") || l.startsWith("-") || l.startsWith(" ")) {
          currentHunk.lines.push({ kind: l[0] as " " | "-" | "+", text: l.slice(1) });
        } else if (l === "\\ No newline at end of file") {
          // ignore marker
        } else {
          currentHunk.lines.push({ kind: " ", text: l });
        }
        i++;
      }

      ops.push({ type: "update", path: filePath, moveTo, hunks });
      continue;
    }

    if (line.trim() === "") {
      i++;
      continue;
    }

    throw new Error(`Unexpected patch directive: ${line}`);
  }

  throw new Error("Patch must end with '*** End Patch'.");
}

/**
 * Applies parsed Update File hunks to a file's text content.
 */
export function applyPatchHunks(content: string, hunks: PatchHunk[]): string {
  const useCrlf = content.includes("\r\n");
  let lines = content.replace(/\r\n/g, "\n").split("\n");

  for (const hunk of hunks) {
    const oldSeq = hunk.lines.filter((l) => l.kind !== "+").map((l) => l.text);
    const newSeq = hunk.lines.filter((l) => l.kind !== "-").map((l) => l.text);

    if (oldSeq.length === 0) {
      lines.push(...newSeq);
      continue;
    }

    let searchStart = 0;
    if (hunk.contextHeader) {
      const headerIdx = lines.findIndex((l) => l.includes(hunk.contextHeader!));
      if (headerIdx >= 0) {
        searchStart = headerIdx;
      }
    }

    let matchIdx = findSubsequence(lines, oldSeq, searchStart, false);
    let exactMatch = matchIdx !== -1;
    if (matchIdx === -1 && searchStart > 0) {
      matchIdx = findSubsequence(lines, oldSeq, 0, false);
      exactMatch = matchIdx !== -1;
    }
    if (matchIdx === -1) {
      matchIdx = findSubsequence(lines, oldSeq, searchStart, true);
    }
    if (matchIdx === -1 && searchStart > 0) {
      matchIdx = findSubsequence(lines, oldSeq, 0, true);
    }
    if (matchIdx === -1) {
      throw new Error(
        `Patch hunk failed to match${hunk.contextHeader ? ` near '${hunk.contextHeader}'` : ""}.`
      );
    }

    let resolvedNewSeq: string[];
    if (exactMatch) {
      resolvedNewSeq = newSeq;
    } else {
      resolvedNewSeq = buildRebasedPatchReplacement(
        hunk.lines,
        lines.slice(matchIdx, matchIdx + oldSeq.length)
      );
    }

    lines = [
      ...lines.slice(0, matchIdx),
      ...resolvedNewSeq,
      ...lines.slice(matchIdx + oldSeq.length),
    ];
  }

  const joined = lines.join("\n");
  return useCrlf ? joined.replace(/\n/g, "\r\n") : joined;
}

/**
 * In a trimmed fallback hunk match, never overwrite unchanged context lines (' ') with
 * potentially stripped/drifted patch indentation, and rebase '+' lines to the file's
 * actual anchor indentation when needed.
 */
function buildRebasedPatchReplacement(
  hunkLines: PatchHunk["lines"],
  matchedOldLines: string[]
): string[] {
  // Choose anchor preferring '-' lines (whose prefix isn't stripped by parseBeginPatch), else ' ' lines.
  let anchorFileIndent = "";
  let anchorPatchIndent = "";
  let foundAnchor = false;
  let oldOffset = 0;

  for (const hl of hunkLines) {
    if (hl.kind === "-") {
      if (hl.text.trim() !== "") {
        anchorFileIndent = leadingWhitespace(matchedOldLines[oldOffset] ?? "");
        anchorPatchIndent = leadingWhitespace(hl.text);
        foundAnchor = true;
        break;
      }
      oldOffset++;
    } else if (hl.kind === " ") {
      oldOffset++;
    }
  }
  if (!foundAnchor) {
    oldOffset = 0;
    for (const hl of hunkLines) {
      if (hl.kind === " ") {
        if (hl.text.trim() !== "") {
          anchorFileIndent = leadingWhitespace(matchedOldLines[oldOffset] ?? "");
          anchorPatchIndent = leadingWhitespace(hl.text);
          foundAnchor = true;
          break;
        }
        oldOffset++;
      } else if (hl.kind === "-") {
        oldOffset++;
      }
    }
  }

  const addedLines = hunkLines.filter((l) => l.kind === "+" && l.text.trim() !== "");
  const firstAddedIndent = addedLines.length > 0 ? leadingWhitespace(addedLines[0]!.text) : "";
  const addedAlreadyMatchesFile =
    foundAnchor && anchorFileIndent !== "" && firstAddedIndent === anchorFileIndent;
  const unit = detectSpaceIndentUnit([
    ...matchedOldLines,
    ...hunkLines.map((l) => l.text),
  ]);

  const out: string[] = [];
  oldOffset = 0;
  for (const hl of hunkLines) {
    if (hl.kind === " ") {
      out.push(matchedOldLines[oldOffset] ?? hl.text);
      oldOffset++;
    } else if (hl.kind === "-") {
      oldOffset++;
    } else {
      if (!foundAnchor || addedAlreadyMatchesFile || anchorFileIndent === anchorPatchIndent) {
        out.push(hl.text);
      } else {
        const effFrom =
          firstAddedIndent === anchorPatchIndent ||
          (anchorPatchIndent !== "" && firstAddedIndent.startsWith(anchorPatchIndent))
            ? anchorPatchIndent
            : firstAddedIndent;
        out.push(shiftLineIndent(hl.text, effFrom, anchorFileIndent, unit));
      }
    }
  }
  return out;
}

/** Compact line-level diff preview for dry_run responses. */
export function buildCompactDiff(before: string, after: string, maxLines = 60): string {
  const a = before.replace(/\r\n/g, "\n").split("\n");
  const b = after.replace(/\r\n/g, "\n").split("\n");
  const lines: string[] = [];
  const max = Math.max(a.length, b.length);
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length - 1;
  let endB = b.length - 1;
  while (endA >= start && endB >= start && a[endA] === b[endB]) {
    endA--;
    endB--;
  }
  if (start === a.length && start === b.length) {
    return "(no content changes)";
  }
  const ctxBefore = Math.max(0, start - 2);
  const ctxAfterA = Math.min(a.length - 1, endA + 2);
  const ctxAfterB = Math.min(b.length - 1, endB + 2);
  lines.push(`@@ -${ctxBefore + 1},${Math.max(0, ctxAfterA - ctxBefore + 1)} +${ctxBefore + 1},${Math.max(0, ctxAfterB - ctxBefore + 1)} @@ (total ${max} lines)`);
  for (let i = ctxBefore; i < start; i++) lines.push(` ${a[i]}`);
  for (let i = start; i <= endA; i++) lines.push(`-${a[i]}`);
  for (let i = start; i <= endB; i++) lines.push(`+${b[i]}`);
  for (let i = endB + 1; i <= ctxAfterB; i++) lines.push(` ${b[i]}`);
  if (lines.length > maxLines) {
    return `${lines.slice(0, maxLines).join("\n")}\n... (${lines.length - maxLines} more diff lines)`;
  }
  return lines.join("\n");
}

function findSubsequence(
  lines: string[],
  seq: string[],
  startIndex: number,
  trimmed: boolean
): number {
  for (let i = startIndex; i <= lines.length - seq.length; i++) {
    let ok = true;
    for (let j = 0; j < seq.length; j++) {
      const a = trimmed ? lines[i + j].trim() : lines[i + j];
      const b = trimmed ? seq[j].trim() : seq[j];
      if (a !== b) {
        ok = false;
        break;
      }
    }
    if (ok) {
      return i;
    }
  }
  return -1;
}

export interface SurgicalEditSpec {
  old_string: string;
  new_string: string;
  replace_all?: boolean;
}

export function applyMultiSurgicalEdit(
  content: string,
  edits: readonly SurgicalEditSpec[]
): SurgicalEditResult {
  if (edits.length === 0) {
    throw new Error("edits array must contain at least one edit.");
  }
  let working = content;
  let totalReplacements = 0;
  let totalAdditions = 0;
  let totalRemovals = 0;

  for (let i = 0; i < edits.length; i++) {
    const item = edits[i]!;
    try {
      const res = applySurgicalEdit(
        working,
        item.old_string,
        item.new_string,
        item.replace_all ?? false
      );
      working = res.newContent;
      totalReplacements += res.replacements;
      totalAdditions += res.additions;
      totalRemovals += res.removals;
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(`Edit #${i + 1} failed: ${msg}`);
    }
  }

  return {
    newContent: working,
    replacements: totalReplacements,
    additions: totalAdditions,
    removals: totalRemovals,
  };
}

export function editFileLines(
  content: string,
  startLine: number,
  endLine: number,
  newText: string
): SurgicalEditResult {
  const useCrlf = content.includes("\r\n");
  const lines = content.replace(/\r\n/g, "\n").split("\n");
  if (startLine < 1 || endLine < startLine - 1 || startLine > lines.length + 1) {
    throw new Error(
      `Invalid line range ${startLine}-${endLine} for file with ${lines.length} lines.`
    );
  }
  const clampedEnd = Math.min(endLine, lines.length);
  const replacementLines = newText === "" ? [] : newText.replace(/\r\n/g, "\n").split("\n");
  const deleteCount = Math.max(0, clampedEnd - startLine + 1);

  const updatedLines = [
    ...lines.slice(0, startLine - 1),
    ...replacementLines,
    ...lines.slice(startLine - 1 + deleteCount),
  ];
  const joined = updatedLines.join("\n");
  return {
    newContent: useCrlf ? joined.replace(/\n/g, "\r\n") : joined,
    replacements: 1,
    additions: replacementLines.length,
    removals: deleteCount,
  };
}

export interface EditSnapshot {
  path: string;
  /** Content before the change; null when the file did not exist (or for move records). */
  previousContent: string | null;
  existed: boolean;
  tool: string;
  timestamp: number;
  /** Operation id: all snapshots of one tool call share it. Filled automatically. */
  groupId?: string;
  client?: string;
  /** Set for move records: the file was moved from `path` to `movedTo`. */
  movedTo?: string;
}

function toSlash(p: string): string {
  return p.split("\\").join("/");
}

export interface EditOperationSummary {
  id: string;
  tool: string;
  client?: string;
  files: string[];
  ageSeconds: number;
}

/**
 * In-memory undo journal shared by every session. Snapshots are grouped into operations
 * (one per tool call), so undo restores everything a single call changed.
 */
export class EditHistoryStore {
  private readonly stack: EditSnapshot[] = [];

  constructor(
    private readonly maxOperations = 50,
    /** Approximate memory budget for saved content (UTF-16 bytes). */
    private readonly maxBytes = 128 * 1024 * 1024
  ) {}

  private normalizePathKey(filePath: string): string {
    const unified = toSlash(filePath);
    return process.platform === "win32" ? unified.toLowerCase() : unified;
  }

  record(snapshot: EditSnapshot): void {
    const call = currentToolCall();
    this.stack.push({
      ...snapshot,
      path: toSlash(snapshot.path),
      movedTo: snapshot.movedTo ? toSlash(snapshot.movedTo) : undefined,
      groupId: snapshot.groupId ?? call?.id ?? randomUUID(),
      client: snapshot.client ?? call?.client,
    });
    this.trim();
  }

  /**
   * Keeps at most maxOperations operations and maxBytes of saved file content, dropping the
   * oldest operations first (the newest one is always kept so the last change stays undoable).
   */
  private trim(): void {
    const ids = [...new Set(this.stack.map((s) => s.groupId!))];
    const drop = new Set(ids.slice(0, Math.max(0, ids.length - this.maxOperations)));
    const bytesById = new Map<string, number>();
    for (const s of this.stack) {
      bytesById.set(s.groupId!, (bytesById.get(s.groupId!) ?? 0) + (s.previousContent?.length ?? 0) * 2);
    }
    let total = [...bytesById.entries()].filter(([id]) => !drop.has(id)).reduce((a, [, b]) => a + b, 0);
    for (const id of ids.slice(0, -1)) {
      if (total <= this.maxBytes) break;
      if (drop.has(id)) continue;
      drop.add(id);
      total -= bytesById.get(id) ?? 0;
    }
    if (!drop.size) return;
    for (let i = this.stack.length - 1; i >= 0; i--) {
      if (drop.has(this.stack[i]!.groupId!)) this.stack.splice(i, 1);
    }
  }

  /** Newest operation first. */
  listOperations(limit = 20): EditOperationSummary[] {
    const ops = new Map<string, EditOperationSummary>();
    const now = Date.now();
    for (let i = this.stack.length - 1; i >= 0; i--) {
      const s = this.stack[i]!;
      const id = s.groupId!;
      let op = ops.get(id);
      if (!op) {
        op = { id, tool: s.tool, client: s.client, files: [], ageSeconds: Math.round((now - s.timestamp) / 1000) };
        ops.set(id, op);
      }
      const label = s.movedTo ? `${s.path} -> ${s.movedTo}` : s.path;
      if (!op.files.includes(label)) op.files.push(label);
    }
    return [...ops.values()].slice(0, limit);
  }

  /**
   * Removes and returns the snapshots of one operation (newest snapshot first): the latest
   * operation overall, the latest one touching `targetPath`, or the one with `operationId`.
   * With `wholeOperation: false` only the newest snapshot for `targetPath` is returned.
   */
  popOperation(opts: { targetPath?: string; operationId?: string; wholeOperation?: boolean } = {}): EditSnapshot[] {
    let index = -1;
    if (opts.operationId) {
      index = this.stack.map((s) => s.groupId).lastIndexOf(opts.operationId);
    } else if (opts.targetPath) {
      const want = this.normalizePathKey(opts.targetPath);
      for (let i = this.stack.length - 1; i >= 0 && index < 0; i--) {
        const s = this.stack[i]!;
        if (this.normalizePathKey(s.path) === want || (s.movedTo && this.normalizePathKey(s.movedTo) === want)) index = i;
      }
    } else {
      index = this.stack.length - 1;
    }
    if (index < 0) return [];
    if (opts.wholeOperation === false) return this.stack.splice(index, 1);
    const id = this.stack[index]!.groupId;
    const popped: EditSnapshot[] = [];
    for (let i = this.stack.length - 1; i >= 0; i--) {
      if (this.stack[i]!.groupId === id) popped.push(this.stack.splice(i, 1)[0]!);
    }
    return popped;
  }

  /** Puts snapshots back (e.g. when an undo was denied midway). */
  restore(snapshots: EditSnapshot[]): void {
    for (const s of [...snapshots].reverse()) this.stack.push(s);
  }
}
