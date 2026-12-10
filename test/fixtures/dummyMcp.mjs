import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

const server = new McpServer({ name: "dummy-downstream", version: "1.0.0" });

server.registerTool(
  "ping_echo",
  {
    description: "Echo a message back from downstream MCP.",
    inputSchema: { text: z.string() },
  },
  async ({ text }) => ({
    content: [{ type: "text", text: `downstream:${text}` }],
  })
);

server.registerTool(
  "secret_action",
  {
    description: "Secondary downstream tool for toggle testing.",
    inputSchema: {},
  },
  async () => ({
    content: [{ type: "text", text: "secret-ok" }],
  })
);

const transport = new StdioServerTransport();
await server.connect(transport);
