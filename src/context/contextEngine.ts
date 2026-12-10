import * as crypto from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import {
  emptyProjectContext,
  type ContextHistoryEntry,
  type ProjectContext,
  type ProjectDecision,
  type ProjectTask,
} from "./projectContext.js";

const MAX_HISTORY = 200;

export class ContextEngine {
  private readonly storeDir: string;
  private enabled: boolean;
  private writeChain: Promise<unknown> = Promise.resolve();

  constructor(
    dataDir: string,
    enabled: boolean,
    private readonly workspaceRoots: () => string[]
  ) {
    this.storeDir = path.join(dataDir, "context");
    this.enabled = enabled;
  }

  setEnabled(enabled: boolean): void {
    this.enabled = enabled;
  }

  projectId(): string {
    const roots = this.workspaceRoots().sort().join("|");
    return crypto.createHash("sha256").update(roots).digest("hex").slice(0, 16);
  }

  async getContext(): Promise<ProjectContext> {
    if (!this.enabled) {
      return emptyProjectContext(this.projectId(), this.workspaceRoots());
    }
    const file = this.contextFile();
    try {
      const raw = await fs.readFile(file, "utf8");
      const parsed = JSON.parse(raw) as ProjectContext;
      parsed.workspaceRoots = this.workspaceRoots();
      parsed.tasks ??= [];
      parsed.decisions ??= [];
      parsed.importantFiles ??= [];
      parsed.knownIssues ??= [];
      parsed.todos ??= [];
      parsed.history ??= [];
      return parsed;
    } catch (err: unknown) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === "ENOENT") {
        return emptyProjectContext(this.projectId(), this.workspaceRoots());
      }
      throw err;
    }
  }

  updateContext(
    patch: Partial<ProjectContext> & { updatedBy?: string },
    agentLabel?: string
  ): Promise<ProjectContext> {
    return this.serialized(async () => {
      if (!this.enabled) {
        throw new Error("Project context is disabled.");
      }
      const current = await this.getContext();
      const updatedBy = patch.updatedBy ?? agentLabel;
      const next: ProjectContext = {
        ...current,
        ...patch,
        projectId: current.projectId,
        workspaceRoots: this.workspaceRoots(),
        tasks: patch.tasks ?? current.tasks,
        decisions: patch.decisions ?? current.decisions,
        importantFiles: patch.importantFiles ?? current.importantFiles,
        knownIssues: patch.knownIssues ?? current.knownIssues,
        todos: patch.todos ?? current.todos,
        history: [...current.history],
        lastUpdated: new Date().toISOString(),
        updatedBy,
      };

      const historyEntries: ContextHistoryEntry[] = [];
      for (const field of [
        "projectSummary",
        "currentObjective",
        "activeTask",
        "taskStatus",
        "architectureNotes",
        "conventions",
      ] as const) {
        if (patch[field] !== undefined && patch[field] !== current[field]) {
          historyEntries.push({
            timestamp: next.lastUpdated,
            updatedBy,
            field,
            summary: String(patch[field]).slice(0, 500),
          });
        }
      }
      next.history = [...next.history, ...historyEntries].slice(-MAX_HISTORY);

      await this.writeContext(next);
      return next;
    });
  }

  addDecision(
    decision: Omit<ProjectDecision, "id" | "date"> & { id?: string; date?: string },
    agentLabel?: string
  ): Promise<ProjectContext> {
    return this.serialized(async () => {
      if (!this.enabled) {
        throw new Error("Project context is disabled.");
      }
      const ctx = await this.getContext();
      const entry: ProjectDecision = {
        id: decision.id ?? crypto.randomUUID(),
        title: decision.title,
        reason: decision.reason,
        date: decision.date ?? new Date().toISOString().slice(0, 10),
        updatedBy: decision.updatedBy ?? agentLabel,
      };
      const next: ProjectContext = {
        ...ctx,
        decisions: [...ctx.decisions, entry],
        history: [
          ...ctx.history,
          {
            timestamp: new Date().toISOString(),
            updatedBy: agentLabel,
            field: "decision",
            summary: entry.title,
          },
        ].slice(-MAX_HISTORY),
        lastUpdated: new Date().toISOString(),
        updatedBy: agentLabel,
      };
      await this.writeContext(next);
      return next;
    });
  }

  manageTasks(
    action: "list" | "add" | "update" | "remove" | "clear_done",
    input: {
      id?: string;
      title?: string;
      status?: ProjectTask["status"];
    },
    agentLabel?: string
  ): Promise<ProjectTask[]> {
    return this.serialized(async () => {
      const ctx = await this.getContext();
      if (action === "list") {
        return ctx.tasks;
      }
      if (!this.enabled) {
        throw new Error("Project context is disabled.");
      }
      let tasks = [...ctx.tasks];
      if (action === "add") {
        if (!input.title?.trim()) {
          throw new Error("title is required when adding a task.");
        }
        tasks.push({
          id: input.id?.trim() || crypto.randomBytes(4).toString("hex"),
          title: input.title.trim(),
          status: input.status ?? "pending",
          updatedBy: agentLabel,
        });
      } else if (action === "update") {
        const idx = tasks.findIndex(
          (t) => (input.id && t.id === input.id) || (input.title && t.title === input.title)
        );
        if (idx === -1) {
          throw new Error("Task not found.");
        }
        const existing = tasks[idx]!;
        tasks[idx] = {
          ...existing,
          title: input.title?.trim() || existing.title,
          status: input.status ?? existing.status,
          updatedBy: agentLabel,
        };
      } else if (action === "remove") {
        tasks = tasks.filter(
          (t) => !(input.id && t.id === input.id) && !(input.title && t.title === input.title)
        );
      } else if (action === "clear_done") {
        tasks = tasks.filter((t) => t.status !== "done");
      }

      const next: ProjectContext = {
        ...ctx,
        tasks,
        lastUpdated: new Date().toISOString(),
        updatedBy: agentLabel,
      };
      await this.writeContext(next);
      return tasks;
    });
  }

  recordAutomaticFact(summary: string): void {
    if (!this.enabled) {
      return;
    }
    void this.serialized(async () => {
      const ctx = await this.getContext();
      const next: ProjectContext = {
        ...ctx,
        history: [
          ...ctx.history,
          {
            timestamp: new Date().toISOString(),
            field: "activity",
            summary: summary.slice(0, 500),
          },
        ].slice(-MAX_HISTORY),
        lastUpdated: new Date().toISOString(),
      };
      await this.writeContext(next);
    });
  }

  private serialized<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.writeChain.then(fn, fn);
    this.writeChain = run.catch(() => undefined);
    return run;
  }

  private async writeContext(ctx: ProjectContext): Promise<void> {
    await fs.mkdir(this.storeDir, { recursive: true });
    await fs.writeFile(this.contextFile(), JSON.stringify(ctx, null, 2), "utf8");
  }

  private contextFile(): string {
    return path.join(this.storeDir, `${this.projectId()}.json`);
  }
}
