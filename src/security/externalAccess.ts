import { spawn } from "node:child_process";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

export type ExternalAccessMode = "read" | "write";

export interface ExternalAccessPolicy {
  allowExternalRead: boolean;
  allowExternalWrite: boolean;
  /** Windows drive letters (e.g. ["D", "F"]) or ["*"] for all drives; empty [] blocks all external paths. */
  allowedDrives: string[];
}

export interface DetectedDrive {
  id: string;
  label: string;
  kind: string;
}

export const DEFAULT_EXTERNAL_ACCESS_POLICY: ExternalAccessPolicy = {
  allowExternalRead: false,
  allowExternalWrite: false,
  allowedDrives: ["*"],
};

const DRIVE_RE = /^([a-zA-Z]):(?:[\\/]|$)/;
const PROTECTED_BRIDGE_BASENAMES = new Set([
  "auth-token",
  "oauth-store.json",
  "mcp-hub-config.json",
  "tool-permissions.json",
  "skills-config.json",
]);

/** Normalizes an allowed-drives setting list to uppercase letters (`C`, `D`, ...) or `*`. */
export function normalizeAllowedDrives(raw: unknown): string[] {
  if (!Array.isArray(raw)) return ["*"];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const cleaned = item.trim().replace(/:+$/, "").toUpperCase();
    if (!cleaned) continue;
    if (cleaned === "*" || cleaned === "ALL") {
      return ["*"];
    }
    if (/^[A-Z]$/.test(cleaned) || cleaned === "/") {
      if (!seen.has(cleaned)) {
        seen.add(cleaned);
        out.push(cleaned);
      }
    }
  }
  return out;
}

/** Normalizes external Windows drive syntax (`D:` -> `D:/`, backslashes -> `/`). */
export function normalizePathInput(rawPath: string): string {
  const trimmed = rawPath.trim();
  if (/^[a-zA-Z]:$/.test(trimmed)) {
    return `${trimmed[0]!.toUpperCase()}:/`;
  }
  return trimmed;
}

/** Formats an absolute filesystem path for MCP display (`D:/dir/file` or `/dir/file`). */
export function toDisplayAbsolutePath(absPath: string): string {
  const resolved = path.resolve(absPath).replace(/\\/g, "/");
  return resolved.replace(/^([a-z]):\//, (_, d: string) => `${d.toUpperCase()}:/`);
}

/** True when `rawPath` uses an explicit Windows drive prefix or POSIX root. */
export function isExplicitAbsolutePath(rawPath: string): boolean {
  const trimmed = rawPath.trim();
  return DRIVE_RE.test(trimmed) || path.isAbsolute(trimmed);
}

/** Returns uppercase drive letter (`"C"`, `"D"`, ...) on Windows, or `null` on POSIX. */
export function driveLetterOf(absPath: string): string | null {
  if (process.platform !== "win32") return null;
  const resolved = path.resolve(absPath);
  const m = resolved.match(DRIVE_RE);
  return m ? m[1]!.toUpperCase() : null;
}

/** Checks whether `absPath` sits on an allowed drive/root according to `allowedDrives`. */
export function isDriveAllowed(absPath: string, allowedDrives: readonly string[]): boolean {
  if (allowedDrives.length === 0) return false;
  if (allowedDrives.includes("*")) return true;
  if (process.platform !== "win32") {
    return allowedDrives.includes("/");
  }
  const letter = driveLetterOf(absPath);
  if (!letter) return false;
  return allowedDrives.some((d) => d.toUpperCase() === letter);
}

/** Formats drive allowlist concisely for user-facing error messages. */
export function formatAllowedDrives(allowedDrives: readonly string[]): string {
  if (allowedDrives.includes("*")) return "all drives";
  if (allowedDrives.length === 0) return "none";
  return allowedDrives.map((d) => (d === "/" ? "/" : `${d}:`)).join(", ");
}

/** Returns true if `targetAbs` falls strictly at or inside `parentAbs`. */
export function isPathAtOrInside(parentAbs: string, targetAbs: string): boolean {
  const pNorm = path.resolve(parentAbs);
  const tNorm = path.resolve(targetAbs);
  if (process.platform === "win32") {
    const pLow = pNorm.toLowerCase();
    const tLow = tNorm.toLowerCase();
    if (tLow === pLow) return true;
    const sep = pLow.endsWith("\\") ? "" : "\\";
    return tLow.startsWith(`${pLow}${sep}`);
  }
  const rel = path.relative(pNorm, tNorm);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

/**
 * Always protects the bridge's own credential/config directories & files even when external
 * folder access is turned on, so remote AIs cannot read `auth-token` or escalate config.
 */
export function isProtectedBridgeTarget(absPath: string, forbiddenRoots: readonly string[]): boolean {
  const resolved = path.resolve(absPath);
  const homeBridgeDir = path.join(os.homedir(), ".ai-mcp-bridge");
  for (const root of [...forbiddenRoots, homeBridgeDir]) {
    if (root && isPathAtOrInside(root, resolved)) {
      return true;
    }
  }
  const base = path.basename(resolved).toLowerCase();
  if (PROTECTED_BRIDGE_BASENAMES.has(base)) {
    return true;
  }
  return false;
}

/** Auto-detects ready local drives on Windows (`C`, `D`, `F`, ...) or `/` on POSIX. */
export async function detectAvailableDrives(): Promise<DetectedDrive[]> {
  if (process.platform !== "win32") {
    return [{ id: "/", label: "/", kind: "Root" }];
  }

  const fromPs = await queryWindowsDrivesViaDotNet();
  if (fromPs.length > 0) {
    return fromPs;
  }

  // Fast fallback: stat C..Z concurrently so even minimal environments without PowerShell work.
  const letters = "CDEFGHIJKLMNOPQRSTUVWXYZ".split("");
  const found: DetectedDrive[] = [];
  await Promise.all(
    letters.map(async (letter) => {
      const root = `${letter}:\\`;
      const ok = await fs
        .stat(root)
        .then((s) => s.isDirectory())
        .catch(() => false);
      if (ok) {
        found.push({ id: letter, label: `${letter}:`, kind: "Drive" });
      }
    })
  );
  found.sort((a, b) => a.id.localeCompare(b.id));
  return found;
}

function queryWindowsDrivesViaDotNet(): Promise<DetectedDrive[]> {
  return new Promise((resolve) => {
    let out = "";
    let settled = false;
    const finish = (drives: DetectedDrive[]) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(drives);
    };
    const script =
      "[System.IO.DriveInfo]::GetDrives() | Where-Object { $_.IsReady } | ForEach-Object { [pscustomobject]@{ id = $_.Name.Substring(0,1).ToUpper(); label = ($_.Name.Substring(0,1).ToUpper() + ':'); kind = $_.DriveType.ToString() } } | ConvertTo-Json -Compress";
    let child;
    try {
      child = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], {
        windowsHide: true,
        stdio: ["ignore", "pipe", "ignore"],
      });
    } catch {
      finish([]);
      return;
    }
    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // ignore
      }
      finish([]);
    }, 3000);
    child.stdout?.on("data", (d) => {
      if (out.length < 32 * 1024) out += String(d);
    });
    child.on("error", () => finish([]));
    child.on("close", (code) => {
      if (code !== 0 || !out.trim()) {
        finish([]);
        return;
      }
      try {
        const parsed = JSON.parse(out.trim()) as DetectedDrive | DetectedDrive[];
        const arr = Array.isArray(parsed) ? parsed : [parsed];
        const valid = arr
          .filter((d) => d && typeof d.id === "string" && /^[A-Z]$/i.test(d.id))
          .map((d) => ({
            id: d.id.toUpperCase(),
            label: `${d.id.toUpperCase()}:`,
            kind: d.kind || "Fixed",
          }))
          .sort((a, b) => a.id.localeCompare(b.id));
        finish(valid);
      } catch {
        finish([]);
      }
    });
  });
}
