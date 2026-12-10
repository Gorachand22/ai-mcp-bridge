import { execFile, spawn } from "node:child_process";
import type { WorkspaceManager } from "../security/workspaceManager.js";
import { detectProject } from "./testRunner.js";

export interface EnvironmentInfo {
  os: string;
  arch: string;
  workspaceRoot: string;
  workspaceFolders: string[];
  nodeVersion: string;
  npmVersion: string | null;
  pythonVersion: string | null;
  gitVersion: string | null;
  dockerAvailable: boolean;
  packageManager: string | null;
  projectKind: string;
}

export async function gatherEnvironmentInfo(workspace: WorkspaceManager): Promise<EnvironmentInfo> {
  const root = workspace.primary.root;
  const project = await detectProject(root);

  const [npmVersion, pythonVersion, gitVersion, dockerAvailable] = await Promise.all([
    runVersionCommand("npm --version"),
    detectPython().then((p) => p?.version ?? null),
    runVersionCommand("git --version"),
    checkDocker(),
  ]);

  return {
    os: process.platform,
    arch: process.arch,
    workspaceRoot: root,
    workspaceFolders: workspace.roots.map((r) => r.path),
    nodeVersion: process.version,
    npmVersion,
    pythonVersion,
    gitVersion,
    dockerAvailable,
    packageManager: project.packageManager ?? null,
    projectKind: project.kind,
  };
}

async function runVersionCommand(command: string): Promise<string | null> {
  return new Promise((resolve) => {
    const shell = process.platform === "win32" ? process.env.ComSpec ?? "cmd.exe" : "/bin/sh";
    const args =
      process.platform === "win32" ? ["/d", "/s", "/c", command] : ["-c", command];
    const safeEnv: NodeJS.ProcessEnv = {};
    for (const k of [
      "PATH",
      "Path",
      "PATHEXT",
      "SystemRoot",
      "WINDIR",
      "COMSPEC",
      "USERPROFILE",
      "HOME",
      "LOCALAPPDATA",
      "APPDATA",
      "PROGRAMDATA",
      "ProgramData",
    ]) {
      if (process.env[k] !== undefined) safeEnv[k] = process.env[k];
    }
    const child = spawn(shell, args, {
      windowsHide: true,
      env: safeEnv,
    });
    let out = "";
    let done = false;
    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      try {
        child.kill("SIGKILL");
      } catch {
        // ignore
      }
      resolve(null);
    }, 5000);
    child.stdout.on("data", (d) => {
      out += String(d);
    });
    child.stderr.on("data", (d) => {
      out += String(d);
    });
    child.on("error", () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(null);
    });
    child.on("close", (code) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (code !== 0) {
        resolve(null);
        return;
      }
      resolve(out.trim() || null);
    });
  });
}

export interface PythonInfo {
  path: string;
  version: string;
}

/**
 * Finds a real Python interpreter without side effects. On Windows, `python` may resolve to
 * the Microsoft Store alias (WindowsApps), which opens the Store instead of running Python; it is
 * skipped. The Python Install Manager shim (PyManager) is used only when no real install answers.
 */
export async function detectPython(): Promise<PythonInfo | null> {
  if (process.platform !== "win32") {
    for (const exe of ["python3", "python"]) {
      const version = await execVersion(exe);
      if (version) return { path: exe, version };
    }
    return null;
  }
  const where = await runVersionCommand("where python");
  const all = (where ?? "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.toLowerCase().endsWith("python.exe") && !isStoreAlias(l));
  // Real installs first; the Python Install Manager shim (PyManager) last, since it can
  // download a runtime when none is installed.
  const ordered = [...all.filter((l) => !isPyManager(l)), ...all.filter(isPyManager)];
  for (const candidate of ordered) {
    const version = await execVersion(candidate);
    if (version) return { path: candidate, version };
  }
  return null;
}

/** The Microsoft Store alias opens the Store / installs Python instead of running it. */
function isStoreAlias(p: string): boolean {
  return p.toLowerCase().includes("\\windowsapps\\");
}

function isPyManager(p: string): boolean {
  return p.toLowerCase().includes("\\pymanager\\");
}

/** Runs `<exe> --version` directly (no shell, so paths with spaces or quotes are safe). */
function execVersion(exe: string): Promise<string | null> {
  return new Promise((resolve) => {
    execFile(exe, ["--version"], { timeout: 5000, windowsHide: true }, (err, stdout, stderr) => {
      if (err) return resolve(null);
      const out = `${stdout}${stderr}`.trim();
      resolve(out || null);
    });
  });
}

async function checkDocker(): Promise<boolean> {
  const v = await runVersionCommand("docker --version");
  return Boolean(v);
}
