import { realpathSync } from "fs";
import { pathToFileURL } from "url";
import { Session } from "./session.js";
import { registerTools } from "./tools.js";
import { logger } from "./logger.js";
import { requireSecret } from "./secrets.js";
import { ServiceClient } from "./service-client.js";
import type { Bridge } from "./types.js";

/**
 * Run one tool without an AI app, for scripts and cron. Shares every tool
 * handler with the MCP server through a stub that records handlers instead of
 * wiring them to a transport.
 *
 *   projectionlab-companion call <tool> ['<json args>']
 *   node dist/cli.js <tool> ['<json args>']        (older form, still supported)
 *
 * Needs ProjectionLab open in a browser tab with the companion extension. It
 * goes through the shared background service, so it can run while AI apps are
 * connected.
 */
type ToolHandler = (args: Record<string, unknown>) => Promise<{
  isError?: boolean;
  content: { type: "text"; text: string }[];
  structuredContent?: unknown;
}>;

const handlers: Record<string, ToolHandler> = {};

const stubServer = {
  registerTool(name: string, _schema: unknown, handler: ToolHandler) {
    handlers[name] = handler;
  },
} as unknown as Parameters<typeof registerTools>[0];

async function waitForConnection(bridge: Bridge, timeoutMs: number): Promise<void> {
  const start = Date.now();
  while (!bridge.isConnected()) {
    // Some problems never resolve by waiting: fail at once with the reason.
    const listenError = bridge.getListenError();
    if (listenError) throw listenError;
    if (Date.now() - start > timeoutMs) {
      throw new Error(
        `ProjectionLab browser companion did not connect within ${timeoutMs / 1000}s. ` +
          "Make sure the ProjectionLab tab is open and the companion extension is installed and paired."
      );
    }
    await new Promise((r) => setTimeout(r, 500));
  }
}

export async function callTool(argv: string[]): Promise<never> {
  const [toolName, argsJson] = argv;

  if (!toolName) {
    console.error("usage: projectionlab-companion call <tool_name> ['<json args>']");
    console.error("available tools: run with an unknown name to list them, or see README.");
    process.exit(1);
  }

  let apiKey: string;
  try {
    apiKey = requireSecret("projectionlab");
  } catch (e) {
    console.error((e as Error).message);
    process.exit(1);
  }

  const bridge = new ServiceClient();
  const session = new Session();
  // The CLI applies writes without a preview step: its caller is a person or
  // their own script with its own confirmation, not an AI agent. The
  // extension's "Allow edits" switch still applies.
  registerTools(stubServer, bridge, session, apiKey, { requireConfirm: false });

  const handler = handlers[toolName];
  if (!handler) {
    console.error(`Unknown tool "${toolName}". Available: ${Object.keys(handlers).join(", ")}`);
    process.exit(1);
  }

  let args: Record<string, unknown> = {};
  if (argsJson) {
    try {
      args = JSON.parse(argsJson);
    } catch (e) {
      console.error(`Failed to parse args JSON: ${(e as Error).message}`);
      process.exit(1);
    }
  }

  try {
    console.error("Waiting for ProjectionLab browser companion to connect...");
    await waitForConnection(bridge, 45_000);
    console.error("Connected. Running tool...");

    const result = await handler(args);

    if (result.isError) {
      console.error(result.content.map((c) => c.text).join("\n"));
      process.exit(1);
    }

    if (result.structuredContent !== undefined) {
      console.log(JSON.stringify(result.structuredContent, null, 2));
    } else {
      console.log(result.content.map((c) => c.text).join("\n"));
    }
    process.exit(0);
  } catch (e) {
    logger.error("CLI tool execution failed", { error: (e as Error).message });
    console.error(`error: ${(e as Error).message}`);
    process.exit(1);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) await callTool(process.argv.slice(2));
