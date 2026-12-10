import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { okText } from "./response.js";
import { okJson, runTool, type ToolHandlersContext } from "./toolRuntime.js";

export function registerSkillsTools(server: McpServer, ctx: ToolHandlersContext): void {
  server.registerTool(
    "load_skill",
    {
      description:
        "List available agent skills (name, short description, source, companion file count). Lightweight discovery index — call get_skill(name) to read full instructions for a chosen skill.",
      inputSchema: {
        query: z
          .string()
          .optional()
          .describe("Optional case-insensitive substring filter against skill name or description")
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
      description:
        "Load a skill's SKILL.md instructions (bounded to 400 lines / 32KB) plus its companion file list, or read a specific companion file (e.g. references/guide.md) inside that skill.",
      inputSchema: {
        name: z.string().min(1).describe("Exact skill name returned by load_skill"),
        file: z
          .string()
          .optional()
          .describe("Optional relative companion file path inside the skill folder (defaults to SKILL.md)"),
        offset: z.number().int().min(1).optional().describe("1-based start line (default 1)"),
        limit: z.number().int().min(1).max(800).optional().describe("Max lines to return (default 400)")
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
