/** Persistent project memory: context, decisions, tasks, workspace/editor info. */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { okCompactJson } from "./response.js";
import { runTool, type ToolHandlersContext } from "./toolRuntime.js";

export function registerContextTools(server: McpServer, ctx: ToolHandlersContext): void {
  server.registerTool(
    "get_project_context",
    {
      description: "Read saved project notes: summary, objective, tasks, decisions, known issues.",
      inputSchema: {},
    },
    async () =>
      runTool(ctx, "get_project_context", undefined, async () => {
        const project = await ctx.services.context.getContext();
        return okCompactJson(project);
      })
  );

  server.registerTool(
    "update_project_context",
    {
      description: "Save project notes so later chats can continue.",
      inputSchema: {
        projectSummary: z.string().optional(),
        currentObjective: z.string().optional(),
        activeTask: z.string().optional(),
        taskStatus: z.enum(["pending", "in_progress", "done"]).optional(),
        knownIssues: z.array(z.string()).optional(),
        todos: z.array(z.string()).optional(),
        architectureNotes: z.string().optional(),
        conventions: z.string().optional(),
      },
    },
    async (patch) =>
      runTool(ctx, "update_project_context", undefined, async () => {
        const updated = await ctx.services.context.updateContext(patch, ctx.getClientLabel());
        return okCompactJson(updated);
      })
  );

  server.registerTool(
    "add_project_decision",
    {
      description: "Record an architecture decision in the project notes.",
      inputSchema: {
        title: z.string().min(1),
        reason: z.string().optional(),
      },
    },
    async ({ title, reason }) =>
      runTool(ctx, "add_project_decision", title, async () => {
        const updated = await ctx.services.context.addDecision(
          { title, reason },
          ctx.getClientLabel()
        );
        return okCompactJson({ count: updated.decisions.length, latest: updated.decisions.at(-1) });
      })
  );

  server.registerTool(
    "manage_tasks",
    {
      description: "Persistent task checklist: list, add, update, remove, clear_done.",
      inputSchema: {
        action: z.enum(["list", "add", "update", "remove", "clear_done"]),
        id: z.string().optional().describe("Task id (for update/remove)"),
        title: z.string().optional().describe("Task title (required for add; optional match/rename for update)"),
        status: z.enum(["pending", "in_progress", "done"]).optional().describe("Task status"),
      },
    },
    async ({ action, id, title, status }) =>
      runTool(ctx, "manage_tasks", `${action}:${id ?? title ?? ""}`, async () => {
        const tasks = await ctx.services.context.manageTasks(
          action,
          { id, title, status },
          ctx.getClientLabel()
        );
        return okCompactJson({ tasks });
      })
  );
}
