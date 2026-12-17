/** Persistent project memory: context, decisions, tasks, workspace/editor info. */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { BridgeError } from "../core/errors.js";
import { okCompactJson } from "./response.js";
import { runTool, type ToolHandlersContext } from "./toolRuntime.js";

export function registerContextTools(server: McpServer, ctx: ToolHandlersContext): void {
  server.registerTool(
    "memory",
    {
      description:
        "Persistent workspace notes & task checklist across chats: get (read context), update_context, add_decision (title, reason?), or tasks (task_action: list/add/update/remove/clear_done).",
      inputSchema: {
        action: z
          .enum(["get", "update_context", "add_decision", "tasks"])
          .optional()
          .describe("Operation (default 'get')"),
        projectSummary: z.string().optional(),
        currentObjective: z.string().optional(),
        activeTask: z.string().optional(),
        taskStatus: z.enum(["pending", "in_progress", "done"]).optional(),
        knownIssues: z.array(z.string()).optional(),
        todos: z.array(z.string()).optional(),
        architectureNotes: z.string().optional(),
        conventions: z.string().optional(),
        title: z.string().optional().describe("Decision title (add_decision) or task title (tasks)"),
        reason: z.string().optional().describe("Reason for architectural decision"),
        task_action: z
          .enum(["list", "add", "update", "remove", "clear_done"])
          .optional()
          .describe("Sub-action when action='tasks' (default 'list')"),
        id: z.string().optional().describe("Task id (tasks update/remove)"),
        status: z.enum(["pending", "in_progress", "done"]).optional().describe("Task status"),
      },
    },
    async ({
      action = "get",
      projectSummary,
      currentObjective,
      activeTask,
      taskStatus,
      knownIssues,
      todos,
      architectureNotes,
      conventions,
      title,
      reason,
      task_action = "list",
      id,
      status,
    }) => {
      const targetLabel =
        action === "tasks" ? `tasks:${task_action}:${id ?? title ?? ""}` : action === "add_decision" ? title : action;
      return runTool(ctx, "memory", targetLabel, async () => {
        if (action === "get") {
          const project = await ctx.services.context.getContext();
          return okCompactJson(project);
        }

        if (action === "update_context") {
          const updated = await ctx.services.context.updateContext(
            {
              projectSummary,
              currentObjective,
              activeTask,
              taskStatus,
              knownIssues,
              todos,
              architectureNotes,
              conventions,
            },
            ctx.getClientLabel()
          );
          return okCompactJson(updated);
        }

        if (action === "add_decision") {
          if (!title?.trim()) {
            throw new BridgeError("INVALID_ARGUMENT", "title is required for action='add_decision'.");
          }
          const updated = await ctx.services.context.addDecision(
            { title, reason },
            ctx.getClientLabel()
          );
          return okCompactJson({ count: updated.decisions.length, latest: updated.decisions.at(-1) });
        }

        const tasks = await ctx.services.context.manageTasks(
          task_action,
          { id, title, status },
          ctx.getClientLabel()
        );
        return okCompactJson({ tasks });
      });
    }
  );
}
