import { EventEmitter } from "node:events";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { redactSecrets } from "../execution/outputRedaction.js";

export type AuditResult = "ALLOWED" | "TOOL_ERROR" | "DENIED" | "APPROVED" | "ERROR";

export interface AuditRecord {
  timestamp: string;
  operation: string;
  path?: string;
  client?: string;
  permission?: string;
  result: AuditResult;
  durationMs?: number;
  detail?: string;
  argsSummary?: string;
  responseSummary?: string;
}

const MAX_RECORDS = 2000;
const MAX_DEBUG_LOG_BYTES = 2 * 1024 * 1024;
const MAX_SUMMARY_CHARS = 500;

export class AuditEngine extends EventEmitter {
  private readonly logPath: string;
  private readonly debugLogPath: string;
  private enabled: boolean;
  private writeChain: Promise<void> = Promise.resolve();

  constructor(dataDir: string, enabled: boolean) {
    super();
    this.logPath = path.join(dataDir, "audit.jsonl");
    this.debugLogPath = path.join(dataDir, "mcp-debug.log");
    this.enabled = enabled;
  }

  getDebugLogPath(): string {
    return this.debugLogPath;
  }

  getAuditJsonlPath(): string {
    return this.logPath;
  }

  setEnabled(enabled: boolean): void {
    this.enabled = enabled;
  }

  record(entry: Omit<AuditRecord, "timestamp">): Promise<void> {
    if (!this.enabled) {
      return Promise.resolve();
    }
    const line: AuditRecord = {
      timestamp: new Date().toISOString(),
      ...entry,
      argsSummary: entry.argsSummary ? sanitizeSummary(entry.argsSummary) : undefined,
      responseSummary: entry.responseSummary ? sanitizeSummary(entry.responseSummary) : undefined,
    };

    const run = this.writeChain.then(async () => {
      await fs.mkdir(path.dirname(this.logPath), { recursive: true });
      await fs.appendFile(this.logPath, `${JSON.stringify(line)}\n`, "utf8");
      await fs.appendFile(this.debugLogPath, formatDebugTrace(line), "utf8");
      await this.rotateIfNeeded();
      this.emit("record", line);
    });
    this.writeChain = run.catch(() => undefined);
    return run;
  }

  async readRecent(limit = 100): Promise<AuditRecord[]> {
    try {
      const raw = await fs.readFile(this.logPath, "utf8");
      const lines = raw.trim().split("\n").filter(Boolean);
      return lines.slice(-limit).map((l) => JSON.parse(l) as AuditRecord);
    } catch (err: unknown) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === "ENOENT") {
        return [];
      }
      throw err;
    }
  }

  async clear(): Promise<void> {
    await fs.unlink(this.logPath).catch(() => undefined);
    await fs.unlink(this.debugLogPath).catch(() => undefined);
    this.emit("record");
  }

  private async rotateIfNeeded(): Promise<void> {
    try {
      const raw = await fs.readFile(this.logPath, "utf8");
      const lines = raw.split("\n").filter(Boolean);
      if (lines.length > MAX_RECORDS) {
        const trimmed = lines.slice(-MAX_RECORDS).join("\n") + "\n";
        await fs.writeFile(this.logPath, trimmed, "utf8");
      }
    } catch {
      // ignore rotation errors
    }

    try {
      const st = await fs.stat(this.debugLogPath);
      if (st.size > MAX_DEBUG_LOG_BYTES) {
        const rawLog = await fs.readFile(this.debugLogPath, "utf8");
        const half = rawLog.slice(Math.floor(rawLog.length / 2));
        const firstLineBreak = half.indexOf("\n[");
        await fs.writeFile(
          this.debugLogPath,
          firstLineBreak >= 0 ? half.slice(firstLineBreak + 1) : half,
          "utf8"
        );
      }
    } catch {
      // ignore rotation errors
    }
  }
}

export function sanitizeSummary(text: string, maxChars = MAX_SUMMARY_CHARS): string {
  const redacted = redactSecrets(text).replace(/\r?\n+/g, " \\n ").trim();
  if (redacted.length <= maxChars) {
    return redacted;
  }
  return `${redacted.slice(0, maxChars)}… (+${redacted.length - maxChars} chars)`;
}

function formatDebugTrace(r: AuditRecord): string {
  const parts = [
    `[${r.timestamp}] [${r.client ?? "client"}] ${r.operation}${r.path ? ` (${r.path})` : ""} => ${r.result}${r.durationMs !== undefined ? ` (${r.durationMs}ms)` : ""}${r.detail ? ` [${r.detail}]` : ""}`,
  ];
  if (r.argsSummary) {
    parts.push(`  args: ${r.argsSummary}`);
  }
  if (r.responseSummary) {
    parts.push(`  resp: ${r.responseSummary}`);
  }
  return `${parts.join("\n")}\n`;
}
