import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { BridgeError } from "../core/errors.js";
import { okText } from "./response.js";
import { okJson, runTool, type ToolHandlersContext } from "./toolRuntime.js";

export function registerSkillsTools(server: McpServer, ctx: ToolHandlersContext): void {
  server.registerTool(
    "skills",
    {
      description:
        "Browse or read installed skills: omit name (with optional query) to list skills; pass name (and optional companion file + start_line/end_line or offset/limit) to read SKILL.md.",
      inputSchema: {
        name: z.string().optional().describe("Skill name to read (omit to list skills)"),
        file: z.string().optional().describe("Companion file inside the skill folder (default SKILL.md)"),
        query: z.string().optional().describe("Filter string when listing skills"),
        start_line: z.number().int().min(1).optional().describe("1-based start line"),
        end_line: z.number().int().min(1).optional().describe("1-based inclusive end line"),
        offset: z.number().int().min(1).optional().describe("1-based start line (alias for start_line, default 1)"),
        limit: z.number().int().min(1).max(800).optional().describe("Max lines (default 400)"),
      },
    },
    async ({ name, file, query, start_line, end_line, offset, limit }) => {
      if (!name?.trim()) {
        return runTool(ctx, "skills", query ?? "all", async () => {
          const skills = ctx.services.skills.listEnabledSkills(query);
          const snapshot = ctx.services.skills.getSnapshot();
          return okJson({
            enabledCount: skills.length,
            totalDiscovered: snapshot.totalCount,
            roots: snapshot.roots.map((r) => ({
              path: r.path,
              kind: r.kind,
              exists: r.exists,
              skillCount: r.skillCount,
            })),
            skills: skills.map((s) => ({
              name: s.name,
              description: s.description,
              source: s.source,
              companionFilesCount: s.companionFilesCount,
            })),
          });
        });
      }

      return runTool(ctx, "skills", file ? `${name}:${file}` : name, async () => {
        const effStart = start_line ?? offset;
        let effLimit = limit;
        if (end_line !== undefined) {
          const s = effStart ?? 1;
          if (end_line < s) {
            throw new BridgeError("INVALID_ARGUMENT", `end_line (${end_line}) must be >= start_line (${s}).`);
          }
          effLimit = Math.min(800, end_line - s + 1);
        }
        const res = await ctx.services.skills.readSkill(name, file, effStart, effLimit);
        const header = [
          `# Skill: ${res.name} (${res.source})`,
          `File: ${res.file} | Lines ${res.startLine}-${res.endLine} of ${res.totalLines}${res.truncated ? " [TRUNCATED — pass start_line=" + (res.endLine + 1) + " to continue]" : ""}`,
          res.companionFiles.length > 0
            ? `Companion files (${res.companionFiles.length}): ${res.companionFiles.slice(0, 40).join(", ")}${res.companionFiles.length > 40 ? `, ... (+${res.companionFiles.length - 40} more)` : ""}`
            : "Companion files: none",
          "",
          res.content,
        ].join("\n");
        return okText(header);
      });
    }
  );
}
