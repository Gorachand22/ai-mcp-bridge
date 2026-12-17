import * as fs from "node:fs";
import * as path from "node:path";
import ts from "typescript";

export interface LspSymbolItem {
  name: string;
  namePath: string;
  kind: string;
  line: number;
  endLine: number;
  nameLine: number;
  nameCharacter: number;
  startOffset: number;
  endOffset: number;
  depth: number;
}

export interface LspRenameSpan {
  fsPath: string;
  start: number;
  length: number;
}

export interface LspLocationItem {
  fsPath: string;
  line: number;
  character: number;
}

export interface DiagnosticItem {
  fsPath: string;
  line: number;
  column: number;
  severity: "error" | "warning" | "info" | "hint";
  message: string;
  source: string;
  code: number;
}

const TS_EXTENSIONS = new Set([".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"]);

export function isSupportedTsFile(filePath: string): boolean {
  return TS_EXTENSIONS.has(path.extname(filePath).toLowerCase());
}

interface RootServiceState {
  rootPath: string;
  service: ts.LanguageService;
  fileVersions: Map<string, string>;
}

export class TsLanguageServiceManager {
  private readonly services = new Map<string, RootServiceState>();
  private readonly virtualOverrides = new Map<string, { version: string; content: string }>();

  dispose(): void {
    for (const state of this.services.values()) {
      state.service.dispose();
    }
    this.services.clear();
    this.virtualOverrides.clear();
  }

  invalidateRoot(rootPath: string): void {
    const normalizedRoot = path.resolve(rootPath);
    const existing = this.services.get(normalizedRoot);
    if (existing) {
      existing.service.dispose();
      this.services.delete(normalizedRoot);
    }
  }

  getDocumentSymbols(absoluteFilePath: string, rootPath: string): LspSymbolItem[] {
    if (!isSupportedTsFile(absoluteFilePath)) {
      return [];
    }
    const normalized = path.resolve(absoluteFilePath);
    const state = this.ensureService(rootPath, normalized);
    const tree = state.service.getNavigationTree(normalized);
    if (!tree) {
      return [];
    }
    const sourceFile = state.service.getProgram()?.getSourceFile(normalized);
    if (!sourceFile) {
      return [];
    }
    const out: LspSymbolItem[] = [];
    const walk = (item: ts.NavigationTree, depth: number, parentPath: string): void => {
      if (out.length >= 300) {
        return;
      }
      const isRootScript = item.kind === ts.ScriptElementKind.scriptElement;
      const curPath = isRootScript
        ? ""
        : parentPath
          ? `${parentPath}/${item.text}`
          : item.text;

      if (!isRootScript && item.spans.length > 0) {
        const span = item.spans[0]!;
        const nameSpan = item.nameSpan ?? span;
        const start = sourceFile.getLineAndCharacterOfPosition(span.start);
        const end = sourceFile.getLineAndCharacterOfPosition(span.start + span.length);
        const namePos = sourceFile.getLineAndCharacterOfPosition(nameSpan.start);
        out.push({
          name: item.text,
          namePath: curPath,
          kind: item.kind,
          line: start.line + 1,
          endLine: end.line + 1,
          nameLine: namePos.line + 1,
          nameCharacter: namePos.character + 1,
          startOffset: span.start,
          endOffset: span.start + span.length,
          depth,
        });
      }
      for (const child of item.childItems ?? []) {
        walk(child, isRootScript ? depth : depth + 1, curPath);
      }
    };
    walk(tree, 0, "");
    return out;
  }

  findRenameSpans(
    absoluteFilePath: string,
    rootPath: string,
    line: number,
    character: number
  ): LspRenameSpan[] {
    if (!isSupportedTsFile(absoluteFilePath)) {
      return [];
    }
    const normalized = path.resolve(absoluteFilePath);
    const state = this.ensureService(rootPath, normalized);
    const offset = this.positionToOffset(state.service, normalized, line, character);
    if (offset === undefined) {
      return [];
    }
    const locs = state.service.findRenameLocations(normalized, offset, false, false, {
      providePrefixAndSuffixTextForRename: false,
    });
    if (!locs) {
      return [];
    }
    return locs.map((loc) => ({
      fsPath: path.resolve(loc.fileName),
      start: loc.textSpan.start,
      length: loc.textSpan.length,
    }));
  }

  getDefinition(
    absoluteFilePath: string,
    rootPath: string,
    line: number,
    character: number
  ): LspLocationItem[] {
    if (!isSupportedTsFile(absoluteFilePath)) {
      return [];
    }
    const normalized = path.resolve(absoluteFilePath);
    const state = this.ensureService(rootPath, normalized);
    const offset = this.positionToOffset(state.service, normalized, line, character);
    if (offset === undefined) {
      return [];
    }
    const defs = state.service.getDefinitionAtPosition(normalized, offset) ?? [];
    return this.spansToLocations(state.service, defs);
  }

  getReferences(
    absoluteFilePath: string,
    rootPath: string,
    line: number,
    character: number
  ): LspLocationItem[] {
    if (!isSupportedTsFile(absoluteFilePath)) {
      return [];
    }
    const normalized = path.resolve(absoluteFilePath);
    const state = this.ensureService(rootPath, normalized);
    const offset = this.positionToOffset(state.service, normalized, line, character);
    if (offset === undefined) {
      return [];
    }
    const refs = state.service.findReferences(normalized, offset) ?? [];
    const spans = refs.flatMap((group) => group.references);
    return this.spansToLocations(state.service, spans);
  }

  getHover(
    absoluteFilePath: string,
    rootPath: string,
    line: number,
    character: number
  ): string[] {
    if (!isSupportedTsFile(absoluteFilePath)) {
      return [];
    }
    const normalized = path.resolve(absoluteFilePath);
    const state = this.ensureService(rootPath, normalized);
    const offset = this.positionToOffset(state.service, normalized, line, character);
    if (offset === undefined) {
      return [];
    }
    const info = state.service.getQuickInfoAtPosition(normalized, offset);
    if (!info) {
      return [];
    }
    const parts: string[] = [];
    const display = ts.displayPartsToString(info.displayParts);
    if (display) {
      parts.push(display);
    }
    const docs = ts.displayPartsToString(info.documentation);
    if (docs) {
      parts.push(docs);
    }
    return parts;
  }

  getVirtualDiagnostics(
    rootPath: string,
    absoluteFilePath: string,
    content: string
  ): DiagnosticItem[] {
    if (!isSupportedTsFile(absoluteFilePath)) {
      return [];
    }
    const normalized = path.resolve(absoluteFilePath);
    this.virtualOverrides.set(normalized, {
      version: `virtual-${Date.now()}-${Math.random()}`,
      content,
    });
    try {
      return this.getDiagnostics(rootPath, normalized);
    } finally {
      this.virtualOverrides.delete(normalized);
    }
  }

  getDiagnostics(rootPath: string, absoluteFileFilter?: string): DiagnosticItem[] {
    const normalizedRoot = path.resolve(rootPath);
    const normalizedFilter = absoluteFileFilter ? path.resolve(absoluteFileFilter) : undefined;
    if (normalizedFilter && !isSupportedTsFile(normalizedFilter)) {
      return [];
    }
    const state = this.ensureService(normalizedRoot, normalizedFilter);
    const program = state.service.getProgram();
    if (!program) {
      return [];
    }

    const targets: string[] = normalizedFilter
      ? [normalizedFilter]
      : program
          .getSourceFiles()
          .map((sf) => path.resolve(sf.fileName))
          .filter(
            (f) =>
              f.startsWith(normalizedRoot) &&
              !f.includes(`${path.sep}node_modules${path.sep}`) &&
              !f.endsWith(".d.ts")
          )
          .slice(0, 200);

    const items: DiagnosticItem[] = [];
    for (const fileName of targets) {
      const diagnostics = [
        ...state.service.getSyntacticDiagnostics(fileName),
        ...state.service.getSemanticDiagnostics(fileName),
      ];
      for (const diag of diagnostics) {
        if (!diag.file || diag.start === undefined) {
          continue;
        }
        const pos = diag.file.getLineAndCharacterOfPosition(diag.start);
        items.push({
          fsPath: path.resolve(diag.file.fileName),
          line: pos.line + 1,
          column: pos.character + 1,
          severity: categoryToSeverity(diag.category),
          message: ts.flattenDiagnosticMessageText(diag.messageText, "\n"),
          source: "typescript",
          code: diag.code,
        });
        if (items.length >= 200) {
          return items;
        }
      }
    }
    return items;
  }

  private ensureService(rootPath: string, extraFile?: string): RootServiceState {
    const normalizedRoot = path.resolve(rootPath);
    let existing = this.services.get(normalizedRoot);
    if (!existing) {
      const { fileNames, options } = loadProjectConfig(normalizedRoot);
      const fileVersions = new Map<string, string>();
      const trackedFiles = new Set(fileNames.map((f) => path.resolve(f)));
      if (extraFile) {
        trackedFiles.add(path.resolve(extraFile));
      }

      const host: ts.LanguageServiceHost = {
        getScriptFileNames: () => {
          const all = new Set(trackedFiles);
          for (const v of this.virtualOverrides.keys()) all.add(v);
          return Array.from(all);
        },
        getScriptVersion: (fileName) => {
          const resolved = path.resolve(fileName);
          const v = this.virtualOverrides.get(resolved);
          if (v) return v.version;
          try {
            const stat = fs.statSync(resolved);
            const ver = `${stat.mtimeMs}:${stat.size}`;
            fileVersions.set(resolved, ver);
            return ver;
          } catch {
            return fileVersions.get(resolved) ?? "0";
          }
        },
        getScriptSnapshot: (fileName) => {
          const resolved = path.resolve(fileName);
          const v = this.virtualOverrides.get(resolved);
          if (v) return ts.ScriptSnapshot.fromString(v.content);
          try {
            const text = fs.readFileSync(fileName, "utf8");
            return ts.ScriptSnapshot.fromString(text);
          } catch {
            return undefined;
          }
        },
        getCurrentDirectory: () => normalizedRoot,
        getCompilationSettings: () => options,
        getDefaultLibFileName: (opts) => ts.getDefaultLibFilePath(opts),
        fileExists: (f) => this.virtualOverrides.has(path.resolve(f)) || ts.sys.fileExists(f),
        readFile: (f, enc) => this.virtualOverrides.get(path.resolve(f))?.content ?? ts.sys.readFile(f, enc),
        readDirectory: ts.sys.readDirectory,
        directoryExists: ts.sys.directoryExists,
        getDirectories: ts.sys.getDirectories,
      };

      const service = ts.createLanguageService(host, ts.createDocumentRegistry());
      existing = { rootPath: normalizedRoot, service, fileVersions };
      this.services.set(normalizedRoot, existing);
      return existing;
    }

    if (extraFile) {
      const normalizedExtra = path.resolve(extraFile);
      if (!existing.fileVersions.has(normalizedExtra)) {
        // Recreate if a brand-new file was added outside initial tsconfig scan
        existing.service.dispose();
        this.services.delete(normalizedRoot);
        return this.ensureService(normalizedRoot, normalizedExtra);
      }
    }
    return existing;
  }

  private positionToOffset(
    service: ts.LanguageService,
    fileName: string,
    line: number,
    character: number
  ): number | undefined {
    const sf = service.getProgram()?.getSourceFile(fileName);
    if (!sf) {
      return undefined;
    }
    const zeroLine = Math.max(0, line - 1);
    const zeroChar = Math.max(0, character - 1);
    const lineStarts = sf.getLineStarts();
    if (zeroLine >= lineStarts.length) {
      return undefined;
    }
    return sf.getPositionOfLineAndCharacter(zeroLine, zeroChar);
  }

  private spansToLocations(
    service: ts.LanguageService,
    items: ReadonlyArray<{ fileName: string; textSpan: ts.TextSpan }>
  ): LspLocationItem[] {
    const program = service.getProgram();
    const out: LspLocationItem[] = [];
    const seen = new Set<string>();
    for (const item of items) {
      const sf = program?.getSourceFile(item.fileName);
      if (!sf) {
        continue;
      }
      const pos = sf.getLineAndCharacterOfPosition(item.textSpan.start);
      const fsPath = path.resolve(item.fileName);
      const key = `${fsPath}:${pos.line + 1}:${pos.character + 1}`;
      if (seen.has(key)) {
        continue;
      }
      seen.add(key);
      out.push({
        fsPath,
        line: pos.line + 1,
        character: pos.character + 1,
      });
      if (out.length >= 100) {
        break;
      }
    }
    return out;
  }
}

function loadProjectConfig(rootPath: string): {
  fileNames: string[];
  options: ts.CompilerOptions;
} {
  const configPath = ts.findConfigFile(rootPath, ts.sys.fileExists, "tsconfig.json");
  if (configPath) {
    const readRes = ts.readConfigFile(configPath, ts.sys.readFile);
    if (!readRes.error) {
      const parsed = ts.parseJsonConfigFileContent(
        readRes.config,
        ts.sys,
        path.dirname(configPath)
      );
      return {
        fileNames: parsed.fileNames,
        options: { ...parsed.options, allowJs: true },
      };
    }
  }
  const discovered = ts.sys.readDirectory(
    rootPath,
    [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"],
    ["node_modules", ".git", "dist", "build"],
    undefined,
    300
  );
  return {
    fileNames: discovered,
    options: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.NodeNext,
      moduleResolution: ts.ModuleResolutionKind.NodeNext,
      allowJs: true,
      checkJs: false,
      strict: true,
      skipLibCheck: true,
    },
  };
}

function categoryToSeverity(cat: ts.DiagnosticCategory): "error" | "warning" | "info" | "hint" {
  switch (cat) {
    case ts.DiagnosticCategory.Error:
      return "error";
    case ts.DiagnosticCategory.Warning:
      return "warning";
    case ts.DiagnosticCategory.Message:
      return "info";
    default:
      return "hint";
  }
}
