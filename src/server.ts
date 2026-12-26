import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Session } from "./session.js";
import { registerTools } from "./tools.js";
import type { Bridge } from "./types.js";
import { SERVER_VERSION } from "./version.js";

export function createMcpServer(bridge: Bridge, apiKey: string): McpServer {
  const server = new McpServer({
    name: "projectionlab-companion",
    version: SERVER_VERSION,
    description: "Read and update ProjectionLab scenarios, accounts, and assumptions",
  });
  registerTools(server, bridge, new Session(), apiKey);
  return server;
}
