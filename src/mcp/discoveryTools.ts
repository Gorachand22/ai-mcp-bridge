import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { BridgeError } from "../core/errors.js";
import type { McpContentBlock } from "./response.js";
import { okCompactJson } from "./response.js";
import type { ToolHandlersContext } from "./toolRuntime.js";
import { runTool } from "./toolRuntime.js";

export function registerDiscoveryTools(server: McpServer, ctx: ToolHandlersContext): void {
  const hub = () => ctx.services.hub;

  server.registerTool(
    "discover_local_mcps",
    {
      description:
        "Discover configured local downstream MCP servers (e.g. browser, reverse-engineering, database, or custom tools), their live connection status, and tool counts.",
      inputSchema: {},
    },
    async () =>
      runTool(ctx, "discover_local_mcps", undefined, async () => {
        const snap = hub().getSnapshot();
        return okCompactJson({
          servers: snap.servers.map((s) => ({
            name: s.name,
            transport: s.transport,
            enabled: s.enabled,
            status: s.status,
            totalTools: s.tools.length,
            enabledTools: s.enabledToolCount,
            error: s.error ?? null,
          })),
        });
      })
  );

  server.registerTool(
    "list_local_mcp_tools",
    {
      description:
        "List or search tools available on a connected downstream MCP server. Pass namesOnly: true to list up to 500 names in 1 call, or toolName to fetch full inputSchema.",
      inputSchema: {
        server: z.string().describe("Downstream MCP server name from discover_local_mcps"),
        query: z.string().optional().describe("Optional keyword filter across tool names and descriptions"),
        toolName: z.string().optional().describe("Optional exact tool name to fetch full inputSchema"),
        namesOnly: z.boolean().optional().describe("Return tool names only (up to 500 in 1 call; huge token/round-trip saver)"),
        offset: z.number().int().nonnegative().optional().describe("Pagination offset (default 0)"),
        limit: z.number().int().positive().max(500).optional().describe("Max tools per page (default 40, or 500 when namesOnly=true)"),
      },
    },
    async ({ server: serverName, query, toolName, namesOnly, offset, limit }) =>
      runTool(ctx, "list_local_mcp_tools", serverName, async () => {
        try {
          const res = hub().listToolsForDiscovery(serverName, {
            query,
            toolName,
            namesOnly,
            offset,
            limit,
          });
          return okCompactJson(res);
        } catch (err: unknown) {
          throw new BridgeError(
            "OPERATION_NOT_SUPPORTED",
            err instanceof Error ? err.message : String(err)
          );
        }
      })
  );

  server.registerTool(
    "call_local_mcp_tool",
    {
      description:
        "Execute a tool on a connected downstream local MCP server (use discover_local_mcps and list_local_mcp_tools first to inspect name and schema).",
      inputSchema: {
        server: z.string().describe("Downstream MCP server name"),
        tool: z.string().describe("Exact tool name on that downstream server"),
        arguments: z.record(z.unknown()).optional().describe("Arguments object matching the tool's inputSchema"),
      },
    },
    async ({ server: serverName, tool: toolName, arguments: toolArgs }) =>
      runTool(ctx, "call_local_mcp_tool", `${serverName}:${toolName}`, async () => {
        if (ctx.permissions.isTurboMode() === false) {
          const decision = await ctx.permissions.requestCommandPermission(
            `${serverName}.${toolName}`,
            "call_local_mcp_tool"
          );
          if (decision === "deny") {
            throw new BridgeError(
              "USER_PERMISSION_DENIED",
              `Downstream tool call '${serverName}.${toolName}' denied by policy.`
            );
          }
        }
        try {
          const res = await hub().callDownstreamTool(serverName, toolName, toolArgs ?? {});
          const mapped: McpContentBlock[] = res.content.map((block) => {
            if (block.type === "image" && typeof block.data === "string" && typeof block.mimeType === "string") {
              return { type: "image", data: block.data, mimeType: block.mimeType };
            }
            if (block.type === "audio" && typeof block.data === "string" && typeof block.mimeType === "string") {
              return { type: "audio", data: block.data, mimeType: block.mimeType };
            }
            if (block.type === "text" && typeof block.text === "string") {
              return { type: "text", text: block.text };
            }
            return { type: "text", text: JSON.stringify(block) };
          });
          return {
            content: mapped,
            isError: res.isError,
          };
        } catch (err: unknown) {
          throw new BridgeError(
            "OPERATION_NOT_SUPPORTED",
            err instanceof Error ? err.message : String(err)
          );
        }
      })
  );
}
