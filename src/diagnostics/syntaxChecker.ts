import { spawn } from "node:child_process";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { detectPython, type PythonInfo } from "../execution/environmentInfo.js";
import { isSupportedTsFile } from "../lsp/tsLanguageService.js";
import type { ToolHandlersContext } from "../mcp/toolRuntime.js";
import { isSensitivePath } from "../security/sensitivePathDetector.js";
import { globWorkspaceFiles } from "../workspace/glob.js";

export interface FileDiagnostic {
  file: string;
  line: number;
  column: number;
  severity: "error" | "warning" | "info" | "hint";
  message: string;
  source: string;
  code: string | number;
}

let cachedPython: PythonInfo | null | undefined;
let cachedRuff: { cmd: string; prefixArgs: string[] } | null | undefined;

async function getPython(): Promise<PythonInfo | null> {
  if (cachedPython === undefined) {
    cachedPython = await detectPython().catch(() => null);
  }
  return cachedPython;
}

export async function hasRuffTool(): Promise<boolean> {
  return (await getRuff()) !== null;
}

async function getRuff(): Promise<{ cmd: string; prefixArgs: string[] } | null> {
  if (cachedRuff !== undefined) return cachedRuff;
  const direct = await runProcessStdin("ruff", ["--version"], undefined, 1500);
  if (direct && direct.code === 0) {
    cachedRuff = { cmd: "ruff", prefixArgs: [] };
    return cachedRuff;
  }
  const py = await getPython();
  if (py) {
    const mod = await runProcessStdin(py.path, ["-m", "ruff", "--version"], undefined, 1500);
    if (mod && mod.code === 0) {
      cachedRuff = { cmd: py.path, prefixArgs: ["-m", "ruff"] };
      return cachedRuff;
    }
  }
  cachedRuff = null;
  return null;
}

const PY_CHECK_ONE = `
import ast, json, sys
name = sys.argv[1] if len(sys.argv) > 1 else "<string>"
src = sys.stdin.read()
try:
    ast.parse(src, filename=name)
except SyntaxError as e:
    print(json.dumps({
        "line": int(e.lineno or 1),
        "column": int(e.offset or 1),
        "message": f"{type(e).__name__}: {e.msg}",
        "code": type(e).__name__,
    }))
`.trim();

const PY_CHECK_BATCH = `
import ast, json, sys
items = json.load(sys.stdin)
out = []
for item in items:
    display, abs_path = item["file"], item["abs"]
    try:
        with open(abs_path, "r", encoding="utf-8", errors="replace") as f:
            src = f.read()
        ast.parse(src, filename=display)
    except SyntaxError as e:
        out.append({
            "file": display,
            "line": int(e.lineno or 1),
            "column": int(e.offset or 1),
            "message": f"{type(e).__name__}: {e.msg}",
            "code": type(e).__name__,
        })
    except OSError:
        pass
print(json.dumps(out))
`.trim();

function runProcessStdin(
  command: string,
  args: string[],
  stdinText?: string,
  timeoutMs = 3500,
  cwd?: string
): Promise<{ code: number; stdout: string } | null> {
  return new Promise((resolve) => {
    let stdout = "";
    let done = false;
    const child = spawn(command, args, {
      cwd,
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
    });
    const finish = (val: { code: number; stdout: string } | null) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(val);
    };
    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // ignore
      }
      finish(null);
    }, timeoutMs);
    child.stdout.on("data", (d) => {
      if (stdout.length < 512 * 1024) stdout += String(d);
    });
    child.on("error", () => finish(null));
    child.on("close", (code) => {
      if (code === null) {
        finish(null);
        return;
      }
      finish({ code, stdout: stdout.trim() });
    });
    try {
      if (stdinText !== undefined) {
        child.stdin.end(stdinText, "utf8");
      } else {
        child.stdin.end();
      }
    } catch {
      finish(null);
    }
  });
}

async function runPythonStdin(
  pythonPath: string,
  args: string[],
  stdinText: string,
  timeoutMs = 3500
): Promise<string | null> {
  const res = await runProcessStdin(pythonPath, args, stdinText, timeoutMs);
  return res && res.code === 0 ? res.stdout : null;
}

interface RuffFinding {
  code?: string | null;
  message?: string;
  filename?: string;
  location?: { row?: number; column?: number };
}

function mapRuffFinding(item: RuffFinding, fileDisplay: string): FileDiagnostic {
  const code = item.code ?? "E999";
  const isError =
    !item.code ||
    code === "E999" ||
    code === "F821" ||
    code === "F822" ||
    code === "F823" ||
    code.startsWith("E9") ||
    code.startsWith("PLE");
  return {
    file: fileDisplay,
    line: Number(item.location?.row ?? 1) || 1,
    column: Number(item.location?.column ?? 1) || 1,
    severity: isError ? "error" : "warning",
    message: item.message ?? "Python lint issue",
    source: "ruff",
    code,
  };
}

async function checkPythonWithRuff(
  displayPath: string,
  content: string,
  rootPath?: string
): Promise<FileDiagnostic[]> {
  const ruff = await getRuff();
  if (!ruff) return [];
  const res = await runProcessStdin(
    ruff.cmd,
    [...ruff.prefixArgs, "check", "--output-format", "json", "--no-fix", "--stdin-filename", displayPath, "-"],
    content,
    3500,
    rootPath
  );
  if (!res || (res.code !== 0 && res.code !== 1) || !res.stdout) return [];
  try {
    const parsed = JSON.parse(res.stdout) as RuffFinding[];
    if (!Array.isArray(parsed)) return [];
    return parsed.map((item) => mapRuffFinding(item, displayPath));
  } catch {
    return [];
  }
}

export function checkJsonSyntax(displayPath: string, content: string): FileDiagnostic[] {
  try {
    JSON.parse(content);
    return [];
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    let line = 1;
    let column = 1;
    const lineColMatch = msg.match(/line\s+(\d+)\s+column\s+(\d+)/i);
    if (lineColMatch) {
      line = Number.parseInt(lineColMatch[1]!, 10) || 1;
      column = Number.parseInt(lineColMatch[2]!, 10) || 1;
    } else {
      const posMatch = msg.match(/position\s+(\d+)/i);
      if (posMatch) {
        const pos = Math.min(content.length, Number.parseInt(posMatch[1]!, 10) || 0);
        const prefix = content.slice(0, pos);
        const lines = prefix.split("\n");
        line = lines.length;
        column = (lines.at(-1)?.length ?? 0) + 1;
      }
    }
    return [
      {
        file: displayPath,
        line,
        column,
        severity: "error",
        message: msg,
        source: "json",
        code: "JSON_SYNTAX",
      },
    ];
  }
}

export async function checkPythonSyntax(
  displayPath: string,
  content: string,
  rootPath?: string
): Promise<FileDiagnostic[]> {
  const [astRes, ruffRes] = await Promise.all([
    (async (): Promise<FileDiagnostic[]> => {
      const py = await getPython();
      if (!py) return [];
      const raw = await runPythonStdin(py.path, ["-c", PY_CHECK_ONE, displayPath], content);
      if (!raw) return [];
      try {
        const parsed = JSON.parse(raw) as {
          line: number;
          column: number;
          message: string;
          code: string;
        };
        return [
          {
            file: displayPath,
            line: parsed.line,
            column: parsed.column,
            severity: "error",
            message: parsed.message,
            source: "python-ast",
            code: parsed.code,
          },
        ];
      } catch {
        return [];
      }
    })(),
    checkPythonWithRuff(displayPath, content, rootPath),
  ]);
  return mergePythonDiagnostics(astRes, ruffRes);
}

function mergePythonDiagnostics(
  astDiags: readonly FileDiagnostic[],
  ruffDiags: readonly FileDiagnostic[]
): FileDiagnostic[] {
  if (ruffDiags.length === 0) return [...astDiags];
  const astErrorKeys = new Set(astDiags.map((d) => `${d.file}:${d.line}`));
  const filteredRuff = ruffDiags.filter((d) => {
    if ((d.code === "E999" || String(d.message).toLowerCase().includes("syntax")) && astErrorKeys.has(`${d.file}:${d.line}`)) {
      return false;
    }
    return true;
  });
  return [...astDiags, ...filteredRuff];
}

export async function checkContentDiagnostics(
  ctx: ToolHandlersContext,
  displayPath: string,
  rootPath: string,
  absPath: string,
  content: string,
  options?: { virtual?: boolean }
): Promise<FileDiagnostic[]> {
  const ext = path.extname(displayPath).toLowerCase();
  if (isSupportedTsFile(absPath)) {
    const raw = options?.virtual
      ? ctx.services.lsp.getVirtualDiagnostics(rootPath, absPath, content)
      : ctx.services.lsp.getDiagnostics(rootPath, absPath);
    return raw.map((d) => ({
      file: displayPath,
      line: d.line,
      column: d.column,
      severity: d.severity,
      message: d.message,
      source: d.source,
      code: d.code,
    }));
  }
  if (ext === ".py") {
    return checkPythonSyntax(displayPath, content, rootPath);
  }
  if (ext === ".json") {
    return checkJsonSyntax(displayPath, content);
  }
  return [];
}

export async function collectWorkspaceSyntaxDiagnostics(
  ctx: ToolHandlersContext,
  fileFilter?: string
): Promise<FileDiagnostic[]> {
  const out: FileDiagnostic[] = [];

  if (fileFilter) {
    const resolved = await ctx.services.security.resolvePath(fileFilter, "read");
    const ext = path.extname(resolved.displayPath).toLowerCase();
    if (ext !== ".py" && ext !== ".json") return [];
    const absPath = await resolved.fs.resolveRelativePath(resolved.relativePath);
    try {
      const text = await fs.readFile(absPath, "utf8");
      if (ext === ".json") return checkJsonSyntax(resolved.displayPath, text);
      return await checkPythonSyntax(resolved.displayPath, text, resolved.fs.root);
    } catch {
      return [];
    }
  }

  const pyBatch: Array<{ file: string; abs: string }> = [];
  for (const root of ctx.workspace.roots) {
    const picked = ctx.workspace.pickRootForRelative(
      ctx.workspace.roots.length > 1 ? `${root.name}/.` : "."
    );
    const [pyFiles, jsonFiles] = await Promise.all([
      globWorkspaceFiles(picked.fs, "**/*.py", { maxResults: 60 }).then((r) => r.files).catch(() => []),
      globWorkspaceFiles(picked.fs, "**/*.json", { maxResults: 60 }).then((r) => r.files).catch(() => []),
    ]);

    for (const f of pyFiles) {
      if (isSensitivePath(f)) continue;
      const display = ctx.workspace.roots.length > 1 ? `${root.name}/${f}` : f;
      pyBatch.push({ file: display, abs: picked.fs.absolutePathForRelative(f) });
    }
    for (const f of jsonFiles) {
      if (isSensitivePath(f)) continue;
      const display = ctx.workspace.roots.length > 1 ? `${root.name}/${f}` : f;
      try {
        const text = await fs.readFile(picked.fs.absolutePathForRelative(f), "utf8");
        out.push(...checkJsonSyntax(display, text));
      } catch {
        // ignore unreadable files
      }
    }
  }

  if (pyBatch.length > 0) {
    const batchSlice = pyBatch.slice(0, 60);
    const py = await getPython();
    const ruff = await getRuff();
    const [pyRaw, ruffRes] = await Promise.all([
      py
        ? runPythonStdin(py.path, ["-c", PY_CHECK_BATCH], JSON.stringify(batchSlice), 5000)
        : Promise.resolve(null),
      ruff
        ? runProcessStdin(
            ruff.cmd,
            [...ruff.prefixArgs, "check", "--output-format", "json", "--no-fix", ...batchSlice.map((b) => b.abs)],
            undefined,
            5000,
            ctx.workspace.primary.root
          )
        : Promise.resolve(null),
    ]);

    const astDiags: FileDiagnostic[] = [];
    if (pyRaw) {
      try {
        const parsed = JSON.parse(pyRaw) as Array<{
          file: string;
          line: number;
          column: number;
          message: string;
          code: string;
        }>;
        for (const item of parsed) {
          astDiags.push({
            file: item.file,
            line: item.line,
            column: item.column,
            severity: "error",
            message: item.message,
            source: "python-ast",
            code: item.code,
          });
        }
      } catch {
        // ignore parse failure
      }
    }

    const ruffDiags: FileDiagnostic[] = [];
    if (ruffRes && (ruffRes.code === 0 || ruffRes.code === 1) && ruffRes.stdout) {
      const absToDisplay = new Map(batchSlice.map((b) => [path.resolve(b.abs).toLowerCase(), b.file]));
      try {
        const parsed = JSON.parse(ruffRes.stdout) as RuffFinding[];
        if (Array.isArray(parsed)) {
          for (const item of parsed) {
            const absKey = item.filename ? path.resolve(item.filename).toLowerCase() : "";
            const display = absToDisplay.get(absKey) ?? item.filename ?? "python";
            ruffDiags.push(mapRuffFinding(item, display));
          }
        }
      } catch {
        // ignore parse failure
      }
    }

    out.push(...mergePythonDiagnostics(astDiags, ruffDiags));
  }

  return out;
}

export function formatDiagnosticsSummary(diags: readonly FileDiagnostic[]): string {
  const errors = diags.filter((d) => d.severity === "error");
  if (errors.length === 0) return "";
  const shown = errors
    .slice(0, 5)
    .map((d) => `  L${d.line}:${d.column} [${d.source}] ${d.message}`);
  const extra = errors.length > 5 ? `\n  ... (+${errors.length - 5} more error(s))` : "";
  return `\n[DIAGNOSTICS: ${errors.length} error(s) detected]\n${shown.join("\n")}${extra}`;
}
