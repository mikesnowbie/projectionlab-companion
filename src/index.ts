import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createMcpServer } from "./server.js";
import { logger } from "./logger.js";
import { requireSecret } from "./secrets.js";
import { ServiceClient } from "./service-client.js";

/** The MCP server an AI app starts. One per app; they all share the background service. */
let apiKey: string;
try {
  apiKey = requireSecret("projectionlab");
} catch (err) {
  logger.error((err as Error).message);
  process.exit(1);
}

const transport = new StdioServerTransport();
await createMcpServer(new ServiceClient(), apiKey).connect(transport);
// The app closing its end is the signal to leave; the service keeps running.
process.stdin.on("end", () => process.exit(0));
process.stdin.on("close", () => process.exit(0));
logger.info("projectionlab-companion MCP server ready");
