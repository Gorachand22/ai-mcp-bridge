import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { okText } from "./response.js";
import { okJson, runTool, type ToolHandlersContext } from "./toolRuntime.js";

export function registerSkillsTools(server: McpServer, ctx: ToolHandlersContext): void {
  server.registerTool(
    "load_skill",
    {
      description: "List available skills; then read one with get_skill.",
      inputSchema: {
        query: z
          .string()
          .optional()
          .describe("Filter")
      }
    },
    async ({ query }) =>
      runTool(ctx, "load_skill", query ?? "all", async () => {
        const skills = ctx.services.skills.listEnabledSkills(query);
        const snapshot = ctx.services.skills.getSnapshot();
        return okJson({
          enabledCount: skills.length,
          totalDiscovered: snapshot.totalCount,
          roots: snapshot.roots.map((r) => ({
            path: r.path,
            kind: r.kind,
            exists: r.exists,
            skillCount: r.skillCount
          })),
          skills: skills.map((s) => ({
            name: s.name,
            description: s.description,
            source: s.source,
            companionFilesCount: s.companionFilesCount
          }))
        });
      })
  );

  server.registerTool(
    "get_skill",
    {
      description: "Read a skill's SKILL.md (bounded) or one of its companion files.",
      inputSchema: {
        name: z.string().min(1),
        file: z
          .string()
          .optional()
          .describe("Companion file (default SKILL.md)"),
        offset: z.number().int().min(1).optional().describe("1-based start line (default 1)"),
        limit: z.number().int().min(1).max(800).optional().describe("Default 400")
      }
    },
    async ({ name, file, offset, limit }) =>
      runTool(ctx, "get_skill", file ? `${name}:${file}` : name, async () => {
        const res = await ctx.services.skills.readSkill(name, file, offset, limit);
        const header = [
          `# Skill: ${res.name} (${res.source})`,
          `File: ${res.file} | Lines ${res.startLine}-${res.endLine} of ${res.totalLines}${res.truncated ? " [TRUNCATED — pass offset=" + (res.endLine + 1) + " to continue]" : ""}`,
          res.companionFiles.length > 0
            ? `Companion files (${res.companionFiles.length}): ${res.companionFiles.slice(0, 40).join(", ")}${res.companionFiles.length > 40 ? `, ... (+${res.companionFiles.length - 40} more)` : ""}`
            : "Companion files: none",
          "",
          res.content
        ].join("\n");
        return okText(header);
      })
  );
}
