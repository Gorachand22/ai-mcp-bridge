import fs from "node:fs/promises";
import path from "node:path";
import { EventEmitter } from "node:events";
import type { Logger } from "../logger.js";

const DEFAULT_MAX_LINES = 400;
const MAX_RETURN_BYTES = 32 * 1024;
const MAX_SCAN_DEPTH = 4;
const MAX_COMPANION_FILES = 200;
const SKIP_DIRS = new Set(["node_modules", ".git", ".venv", "__pycache__", "dist", ".next"]);

export interface SkillsConfigFile {
  customRoots: string[];
  disabledSkills: string[];
}

export interface SkillRootInfo {
  path: string;
  kind: "workspace" | "custom";
  exists: boolean;
  skillCount: number;
}

export interface SkillEntry {
  name: string;
  description: string;
  source: "workspace" | "custom";
  rootPath: string;
  dirPath: string;
  skillMdPath: string;
  enabled: boolean;
  companionFiles: string[];
}

export interface SkillSummary {
  name: string;
  description: string;
  source: "workspace" | "custom";
  rootPath: string;
  dirPath: string;
  enabled: boolean;
  companionFilesCount: number;
}

export interface SkillsSnapshot {
  roots: SkillRootInfo[];
  skills: SkillSummary[];
  totalCount: number;
  enabledCount: number;
}

export interface ReadSkillResult {
  name: string;
  description: string;
  source: "workspace" | "custom";
  file: string;
  startLine: number;
  endLine: number;
  totalLines: number;
  truncated: boolean;
  content: string;
  companionFiles: string[];
}

function unquoteYaml(val: string): string {
  const trimmed = val.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2)
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

export function parseSkillFrontmatter(raw: string, fallbackName: string): { name: string; description: string } {
  const normalized = raw.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
  let name = fallbackName;
  let description = "";
  let body = normalized;

  if (normalized.startsWith("---\n")) {
    const endIdx = normalized.indexOf("\n---", 4);
    if (endIdx !== -1) {
      const yamlBlock = normalized.slice(4, endIdx);
      body = normalized.slice(endIdx + 4);
      const lines = yamlBlock.split("\n");

      let currentKey: "name" | "description" | null = null;
      let blockStyle: ">" | "|" | null = null;
      let blockLines: string[] = [];

      const flushBlock = () => {
        if (currentKey === "description" && blockLines.length > 0) {
          description = blockStyle === "|"
            ? blockLines.join("\n").trim()
            : blockLines.map((l) => l.trim()).filter(Boolean).join(" ");
        }
        currentKey = null;
        blockStyle = null;
        blockLines = [];
      };

      for (const line of lines) {
        if (blockStyle && (/^[ \t]+/.test(line) || line.trim() === "")) {
          blockLines.push(line.replace(/^[ \t]{1,4}/, ""));
          continue;
        }
        flushBlock();

        const keyMatch = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(line);
        if (!keyMatch) continue;
        const key = keyMatch[1].toLowerCase();
        const rawVal = keyMatch[2].trim();

        if (key === "name" && rawVal) {
          name = unquoteYaml(rawVal) || fallbackName;
        } else if (key === "description") {
          if (rawVal === ">" || rawVal === ">-" || rawVal === "|" || rawVal === "|-") {
            currentKey = "description";
            blockStyle = rawVal.startsWith("|") ? "|" : ">";
            blockLines = [];
          } else {
            description = unquoteYaml(rawVal);
          }
        }
      }
      flushBlock();
    }
  }

  if (!description) {
    for (const line of body.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#") || trimmed === "---") continue;
      description = trimmed;
      break;
    }
  }

  if (description.length > 260) {
    description = `${description.slice(0, 257)}...`;
  }

  return { name, description };
}

async function pathExistsDir(target: string): Promise<boolean> {
  try {
    const stat = await fs.stat(target);
    return stat.isDirectory();
  } catch {
    return false;
  }
}

async function findSkillDirs(rootDir: string, depth = 0, out: string[] = []): Promise<string[]> {
  if (depth > MAX_SCAN_DEPTH) return out;
  let entries;
  try {
    entries = await fs.readdir(rootDir, { withFileTypes: true });
  } catch {
    return out;
  }

  const hasSkillMd = entries.some((e) => e.isFile() && e.name.toLowerCase() === "skill.md");
  if (hasSkillMd) {
    out.push(rootDir);
    return out;
  }

  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    if (SKIP_DIRS.has(entry.name) || entry.name.startsWith(".git")) continue;
    await findSkillDirs(path.join(rootDir, entry.name), depth + 1, out);
  }
  return out;
}

async function collectCompanionFiles(skillDir: string): Promise<string[]> {
  const files: string[] = [];

  async function walk(current: string, relPrefix: string, depth: number): Promise<void> {
    if (depth > MAX_SCAN_DEPTH || files.length >= MAX_COMPANION_FILES) return;
    let entries;
    try {
      entries = await fs.readdir(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (files.length >= MAX_COMPANION_FILES) break;
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) continue;
        const nextRel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
        await walk(path.join(current, entry.name), nextRel, depth + 1);
      } else if (entry.isFile()) {
        if (depth === 0 && entry.name.toLowerCase() === "skill.md") continue;
        const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
        files.push(rel);
      }
    }
  }

  await walk(skillDir, "", 0);
  files.sort((a, b) => a.localeCompare(b));
  return files;
}

function sliceLinesWithCap(
  content: string,
  offset = 1,
  limit = DEFAULT_MAX_LINES
): { slice: string; startLine: number; endLine: number; totalLines: number; truncated: boolean } {
  const lines = content.replace(/\r\n/g, "\n").split("\n");
  const totalLines = lines.length;
  const startLine = Math.max(1, Math.min(offset, Math.max(1, totalLines)));
  const maxEnd = Math.min(totalLines, startLine + Math.max(1, limit) - 1);

  const output: string[] = [];
  let bytes = 0;
  let endLine = startLine - 1;
  let byteTruncated = false;

  for (let i = startLine - 1; i < maxEnd; i++) {
    const formatted = `${i + 1}: ${lines[i]}`;
    const lineBytes = Buffer.byteLength(formatted, "utf8") + 1;
    if (output.length > 0 && bytes + lineBytes > MAX_RETURN_BYTES) {
      byteTruncated = true;
      break;
    }
    output.push(formatted);
    bytes += lineBytes;
    endLine = i + 1;
  }

  const truncated = byteTruncated || endLine < totalLines;
  return {
    slice: output.join("\n"),
    startLine,
    endLine: Math.max(startLine, endLine),
    totalLines,
    truncated
  };
}

export class SkillsManager extends EventEmitter {
  private readonly configPath: string;
  private customRoots: string[] = [];
  private disabledSkills = new Set<string>();
  private roots: SkillRootInfo[] = [];
  private entries: SkillEntry[] = [];

  constructor(
    dataDir: string,
    private readonly log: Logger,
    private readonly getWorkspaceRoots: () => string[]
  ) {
    super();
    this.configPath = path.join(dataDir, "skills-config.json");
  }

  async init(): Promise<void> {
    await this.loadConfig();
    await this.reload();
  }

  private async loadConfig(): Promise<void> {
    try {
      const raw = await fs.readFile(this.configPath, "utf8");
      const parsed = JSON.parse(raw) as Partial<SkillsConfigFile>;
      this.customRoots = Array.isArray(parsed.customRoots)
        ? parsed.customRoots.filter((r): r is string => typeof r === "string" && r.trim().length > 0).map((r) => path.resolve(r.trim()))
        : [];
      this.disabledSkills = new Set(
        Array.isArray(parsed.disabledSkills)
          ? parsed.disabledSkills.filter((s): s is string => typeof s === "string").map((s) => s.toLowerCase())
          : []
      );
    } catch {
      this.customRoots = [];
      this.disabledSkills = new Set();
    }
  }

  private async saveConfig(): Promise<void> {
    const payload: SkillsConfigFile = {
      customRoots: this.customRoots,
      disabledSkills: Array.from(this.disabledSkills).sort()
    };
    await fs.mkdir(path.dirname(this.configPath), { recursive: true });
    await fs.writeFile(this.configPath, JSON.stringify(payload, null, 2), "utf8");
  }

  async addRoot(dirPath: string): Promise<SkillsSnapshot> {
    const resolved = path.resolve(dirPath.trim());
    if (!resolved) {
      throw new Error("Skill folder path cannot be empty.");
    }
    const exists = await pathExistsDir(resolved);
    if (!exists) {
      throw new Error(`Directory not found: ${resolved}`);
    }
    if (!this.customRoots.some((r) => r.toLowerCase() === resolved.toLowerCase())) {
      this.customRoots.push(resolved);
      await this.saveConfig();
    }
    await this.reload();
    return this.getSnapshot();
  }

  async removeRoot(dirPath: string): Promise<SkillsSnapshot> {
    const target = path.resolve(dirPath.trim()).toLowerCase();
    const before = this.customRoots.length;
    this.customRoots = this.customRoots.filter((r) => r.toLowerCase() !== target);
    if (this.customRoots.length !== before) {
      await this.saveConfig();
    }
    await this.reload();
    return this.getSnapshot();
  }

  async setSkillEnabled(name: string, enabled: boolean): Promise<SkillsSnapshot> {
    const key = name.trim().toLowerCase();
    if (enabled) {
      this.disabledSkills.delete(key);
    } else {
      this.disabledSkills.add(key);
    }
    await this.saveConfig();
    await this.reload();
    return this.getSnapshot();
  }

  async reload(): Promise<SkillsSnapshot> {
    const candidateRoots: Array<{ path: string; kind: "workspace" | "custom" }> = [];
    const seenRootKeys = new Set<string>();

    for (const ws of this.getWorkspaceRoots()) {
      for (const rel of [".agents/skills", ".agent/skills"]) {
        const candidate = path.resolve(ws, rel);
        const key = candidate.toLowerCase();
        if (seenRootKeys.has(key)) continue;
        if (await pathExistsDir(candidate)) {
          seenRootKeys.add(key);
          candidateRoots.push({ path: candidate, kind: "workspace" });
        }
      }
    }

    for (const custom of this.customRoots) {
      const resolved = path.resolve(custom);
      const key = resolved.toLowerCase();
      if (seenRootKeys.has(key)) continue;
      seenRootKeys.add(key);
      candidateRoots.push({ path: resolved, kind: "custom" });
    }

    const scannedRoots: SkillRootInfo[] = [];
    const scannedEntries: SkillEntry[] = [];
    const seenSkillNames = new Set<string>();

    for (const root of candidateRoots) {
      const exists = await pathExistsDir(root.path);
      if (!exists) {
        scannedRoots.push({ path: root.path, kind: root.kind, exists: false, skillCount: 0 });
        continue;
      }

      const skillDirs = await findSkillDirs(root.path);
      let countForRoot = 0;

      for (const skillDir of skillDirs) {
        const dirEntries = await fs.readdir(skillDir).catch(() => [] as string[]);
        const mdFile = dirEntries.find((f) => f.toLowerCase() === "skill.md");
        if (!mdFile) continue;

        const skillMdPath = path.join(skillDir, mdFile);
        const raw = await fs.readFile(skillMdPath, "utf8").catch(() => "");
        if (!raw) continue;

        const fallbackName = path.basename(skillDir);
        const parsed = parseSkillFrontmatter(raw, fallbackName);
        const key = parsed.name.toLowerCase();
        if (seenSkillNames.has(key)) continue;
        seenSkillNames.add(key);

        const companionFiles = await collectCompanionFiles(skillDir);
        const enabled = !this.disabledSkills.has(key);

        scannedEntries.push({
          name: parsed.name,
          description: parsed.description,
          source: root.kind,
          rootPath: root.path,
          dirPath: skillDir,
          skillMdPath,
          enabled,
          companionFiles
        });
        countForRoot++;
      }

      scannedRoots.push({
        path: root.path,
        kind: root.kind,
        exists: true,
        skillCount: countForRoot
      });
    }

    scannedEntries.sort((a, b) => a.name.localeCompare(b.name));
    this.roots = scannedRoots;
    this.entries = scannedEntries;
    this.log.info(`Skills loaded: ${scannedEntries.filter((e) => e.enabled).length}/${scannedEntries.length} enabled across ${scannedRoots.length} root(s)`);
    this.emit("change");
    return this.getSnapshot();
  }

  getSnapshot(): SkillsSnapshot {
    const skills: SkillSummary[] = this.entries.map((e) => ({
      name: e.name,
      description: e.description,
      source: e.source,
      rootPath: e.rootPath,
      dirPath: e.dirPath,
      enabled: e.enabled,
      companionFilesCount: e.companionFiles.length
    }));
    return {
      roots: [...this.roots],
      skills,
      totalCount: skills.length,
      enabledCount: skills.filter((s) => s.enabled).length
    };
  }

  listEnabledSkills(query?: string): SkillSummary[] {
    const q = query?.trim().toLowerCase();
    return this.entries
      .filter((e) => e.enabled)
      .filter((e) => !q || e.name.toLowerCase().includes(q) || e.description.toLowerCase().includes(q))
      .map((e) => ({
        name: e.name,
        description: e.description,
        source: e.source,
        rootPath: e.rootPath,
        dirPath: e.dirPath,
        enabled: e.enabled,
        companionFilesCount: e.companionFiles.length
      }));
  }

  async readSkill(name: string, file?: string, offset?: number, limit?: number): Promise<ReadSkillResult> {
    const key = name.trim().toLowerCase();
    const entry = this.entries.find((e) => e.name.toLowerCase() === key);
    if (!entry) {
      throw new Error(`Skill "${name}" not found. Call load_skill to list available skills.`);
    }
    if (!entry.enabled) {
      throw new Error(`Skill "${entry.name}" is currently disabled in the Skills tab.`);
    }

    const realSkillDir = await fs.realpath(entry.dirPath);
    let targetPath = entry.skillMdPath;
    let displayFile = path.basename(entry.skillMdPath);

    if (file && file.trim() && file.trim().toLowerCase() !== "skill.md") {
      const requested = file.trim().replace(/^[/\\]+/, "");
      const candidate = path.resolve(realSkillDir, requested);
      const rel = path.relative(realSkillDir, candidate);
      if (rel.startsWith("..") || path.isAbsolute(rel)) {
        throw new Error(`Path "${file}" escapes the skill directory.`);
      }
      const realCandidate = await fs.realpath(candidate).catch(() => {
        throw new Error(`Companion file "${file}" not found in skill "${entry.name}".`);
      });
      const realRel = path.relative(realSkillDir, realCandidate);
      if (realRel.startsWith("..") || path.isAbsolute(realRel)) {
        throw new Error(`Path "${file}" resolves outside the skill directory.`);
      }
      const stat = await fs.stat(realCandidate);
      if (!stat.isFile()) {
        throw new Error(`"${file}" is not a readable file.`);
      }
      targetPath = realCandidate;
      displayFile = realRel.split(path.sep).join("/");
    }

    const raw = await fs.readFile(targetPath, "utf8");
    const sliced = sliceLinesWithCap(raw, offset, limit);

    return {
      name: entry.name,
      description: entry.description,
      source: entry.source,
      file: displayFile,
      startLine: sliced.startLine,
      endLine: sliced.endLine,
      totalLines: sliced.totalLines,
      truncated: sliced.truncated,
      content: sliced.slice,
      companionFiles: entry.companionFiles
    };
  }
}
