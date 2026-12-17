import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { TsLanguageServiceManager } from "../lsp/tsLanguageService.js";
import { isSupportedTsFile } from "../lsp/tsLanguageService.js";

export interface OutlineSymbol {
  name: string;
  kind: string;
  line: number;
  endLine: number;
  depth: number;
}

export async function getFileOutline(
  absPath: string,
  rootPath: string,
  lsp: TsLanguageServiceManager
): Promise<{ language: string; symbols: OutlineSymbol[] }> {
  const ext = path.extname(absPath).toLowerCase();
  if (isSupportedTsFile(absPath)) {
    const tsSymbols = lsp.getDocumentSymbols(absPath, rootPath);
    return {
      language: ext.slice(1) || "ts",
      symbols: tsSymbols,
    };
  }

  const content = await fs.readFile(absPath, "utf8");
  const lines = content.split(/\r?\n/);

  if (ext === ".py") {
    return { language: "python", symbols: parsePythonOutline(lines) };
  }
  if (ext === ".md" || ext === ".mdx") {
    return { language: "markdown", symbols: parseMarkdownOutline(lines) };
  }
  if (ext === ".json") {
    return { language: "json", symbols: parseJsonOutline(content, lines) };
  }
  if ([".go", ".rs", ".java", ".cs", ".cpp", ".cc", ".c", ".h", ".hpp", ".php", ".rb", ".kt", ".swift"].includes(ext)) {
    return { language: ext.slice(1), symbols: parseBraceLanguageOutline(lines) };
  }
  return { language: ext.slice(1) || "text", symbols: [] };
}

export async function readSymbolSource(
  absPath: string,
  rootPath: string,
  symbolName: string,
  lsp: TsLanguageServiceManager,
  maxLines = 250
): Promise<{
  found: boolean;
  matches: Array<{ name: string; kind: string; startLine: number; endLine: number; code: string }>;
}> {
  const { symbols } = await getFileOutline(absPath, rootPath, lsp);
  const query = symbolName.trim();
  const shortQuery = query.includes(".") ? query.split(".").pop()! : query;

  const matched = symbols.filter(
    (s) => s.name === query || s.name === shortQuery || s.name.toLowerCase() === query.toLowerCase()
  );
  if (matched.length === 0) {
    return { found: false, matches: [] };
  }

  const content = await fs.readFile(absPath, "utf8");
  const lines = content.split(/\r?\n/);

  const out = matched.slice(0, 5).map((sym) => {
    const startIdx = Math.max(0, sym.line - 1);
    const boundedEnd = Math.min(lines.length, Math.max(sym.endLine, sym.line), startIdx + maxLines);
    const code = lines
      .slice(startIdx, boundedEnd)
      .map((l, idx) => `${startIdx + idx + 1}: ${l}`)
      .join("\n");
    return {
      name: sym.name,
      kind: sym.kind,
      startLine: startIdx + 1,
      endLine: boundedEnd,
      code,
    };
  });

  return { found: true, matches: out };
}

function parsePythonOutline(lines: string[]): OutlineSymbol[] {
  const symbols: OutlineSymbol[] = [];
  const stack: Array<{ indent: number; sym: OutlineSymbol }> = [];
  const defRegex = /^(\s*)(?:async\s+)?(def|class)\s+([A-Za-z_][A-Za-z0-9_]*)/;

  let tripleQuote: '"""' | "'''" | null = null;
  let bracketDepth = 0;

  const trimTrailingBlankEnd = (startLine1: number, exclusiveEnd0: number): number => {
    let end0 = exclusiveEnd0 - 1;
    while (end0 >= startLine1 && (lines[end0] ?? "").trim() === "") {
      end0--;
    }
    return Math.max(startLine1, end0 + 1);
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const startedMultiline = tripleQuote !== null || bracketDepth > 0;

    // Scan string / bracket state so column-0 docstring lines or multiline calls never close blocks.
    let singleQuote: "'" | '"' | null = null;
    for (let c = 0; c < line.length; c++) {
      const ch = line[c]!;
      if (tripleQuote) {
        if (ch === "\\") {
          c++;
          continue;
        }
        if (line.startsWith(tripleQuote, c)) {
          tripleQuote = null;
          c += 2;
        }
        continue;
      }
      if (singleQuote) {
        if (ch === "\\") {
          c++;
          continue;
        }
        if (ch === singleQuote) {
          singleQuote = null;
        }
        continue;
      }
      if (ch === "#") break;
      if (line.startsWith('"""', c)) {
        tripleQuote = '"""';
        c += 2;
        continue;
      }
      if (line.startsWith("'''", c)) {
        tripleQuote = "'''";
        c += 2;
        continue;
      }
      if (ch === "'" || ch === '"') {
        singleQuote = ch;
        continue;
      }
      if (ch === "(" || ch === "[" || ch === "{") bracketDepth++;
      else if (ch === ")" || ch === "]" || ch === "}") bracketDepth = Math.max(0, bracketDepth - 1);
    }

    if (startedMultiline) {
      continue;
    }

    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) {
      continue;
    }
    const indent = line.length - line.trimStart().length;
    while (stack.length > 0 && indent <= stack[stack.length - 1]!.indent) {
      const closed = stack.pop()!;
      closed.sym.endLine = trimTrailingBlankEnd(closed.sym.line, i);
    }
    const m = line.match(defRegex);
    if (m) {
      const sym: OutlineSymbol = {
        name: m[3]!,
        kind: m[2] === "class" ? "class" : "function",
        line: i + 1,
        endLine: lines.length,
        depth: stack.length,
      };
      symbols.push(sym);
      stack.push({ indent, sym });
    }
  }

  while (stack.length > 0) {
    const closed = stack.pop()!;
    closed.sym.endLine = trimTrailingBlankEnd(closed.sym.line, lines.length);
  }
  return symbols.slice(0, 300);
}

function parseMarkdownOutline(lines: string[]): OutlineSymbol[] {
  const symbols: OutlineSymbol[] = [];
  const stack: OutlineSymbol[] = [];
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i]!.match(/^(#{1,6})\s+(.+?)\s*$/);
    if (!m) {
      continue;
    }
    const level = m[1]!.length;
    while (stack.length > 0 && stack[stack.length - 1]!.depth >= level - 1) {
      const prev = stack.pop()!;
      prev.endLine = i;
    }
    const sym: OutlineSymbol = {
      name: m[2]!,
      kind: `h${level}`,
      line: i + 1,
      endLine: lines.length,
      depth: level - 1,
    };
    symbols.push(sym);
    stack.push(sym);
  }
  return symbols.slice(0, 300);
}

function parseJsonOutline(content: string, lines: string[]): OutlineSymbol[] {
  try {
    const parsed = JSON.parse(content) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return [];
    }
    const out: OutlineSymbol[] = [];
    for (const key of Object.keys(parsed)) {
      const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const re = new RegExp(`^\\s*"${escaped}"\\s*:`);
      const idx = lines.findIndex((l) => re.test(l));
      if (idx !== -1) {
        out.push({ name: key, kind: "property", line: idx + 1, endLine: idx + 1, depth: 0 });
      }
      if (out.length >= 200) break;
    }
    return out;
  } catch {
    return [];
  }
}

function parseBraceLanguageOutline(lines: string[]): OutlineSymbol[] {
  const symbols: OutlineSymbol[] = [];
  const declRe =
    /^\s*(?:pub(?:lic)?|private|protected|static|async|export|virtual|override|inline|\s)*(?:(class|struct|interface|enum|trait|impl|fn|func|function|def|module)\s+([A-Za-z_][A-Za-z0-9_:<>*]*)|(?:[A-Za-z_][\w<>\[\]*&\s]*\s+)([A-Za-z_][A-Za-z0-9_]*)\s*\([^;]*\)\s*\{)/;

  let braceDepth = 0;
  const openStack: Array<{ depth: number; sym: OutlineSymbol }> = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("//") || trimmed.startsWith("/*") || trimmed.startsWith("*")) {
      continue;
    }
    const m = line.match(declRe);
    if (m) {
      const kind = m[1] ?? "function";
      const name = (m[2] ?? m[3] ?? "").trim();
      if (name && !["if", "for", "while", "switch", "catch", "match"].includes(name)) {
        const sym: OutlineSymbol = {
          name,
          kind,
          line: i + 1,
          endLine: i + 1,
          depth: openStack.length,
        };
        symbols.push(sym);
        if (line.includes("{")) {
          openStack.push({ depth: braceDepth + 1, sym });
        }
      }
    }
    for (const ch of line) {
      if (ch === "{") braceDepth++;
      else if (ch === "}") {
        braceDepth = Math.max(0, braceDepth - 1);
        while (openStack.length > 0 && braceDepth < openStack[openStack.length - 1]!.depth) {
          const closed = openStack.pop()!;
          closed.sym.endLine = i + 1;
        }
      }
    }
  }
  return symbols.slice(0, 300);
}
