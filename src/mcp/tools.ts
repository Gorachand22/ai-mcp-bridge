import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { ToolHandlersContext } from "./toolRuntime.js";
import { registerWorkspaceReadTools } from "./workspaceTools.js";
import { registerEditTools } from "./editTools.js";
import { registerGitTools } from "./gitTools.js";
import { registerContextTools } from "./contextTools.js";
import { registerExecutionTools } from "./executionTools.js";
import { registerLspTools } from "./lspTools.js";
import { registerDiscoveryTools } from "./discoveryTools.js";
import { registerSemanticTools } from "./semanticTools.js";
import { registerSkillsTools } from "./skillsTools.js";
import { registerMediaTools } from "./mediaTools.js";
import { registerAgentTools } from "./agentTools.js";

export { okJson, runTool, runWithToolArgs, validateAuthorizedRead, type ToolHandlersContext } from "./toolRuntime.js";

/** Registers every built-in tool group on a session's MCP server. */
export function registerMcpTools(server: McpServer, ctx: ToolHandlersContext): void {
  registerWorkspaceReadTools(server, ctx);
  registerEditTools(server, ctx);
  registerGitTools(server, ctx);
  registerContextTools(server, ctx);
  registerExecutionTools(server, ctx);
  registerLspTools(server, ctx);
  registerDiscoveryTools(server, ctx);
  registerSemanticTools(server, ctx, ctx.services.editHistory);
  registerSkillsTools(server, ctx);
  registerMediaTools(server, ctx);
  registerAgentTools(server, ctx);
}
