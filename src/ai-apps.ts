import { distFile, stableNode } from "./login-item.js";

/**
 * Settings to paste into AI apps. Full paths, because apps started from a
 * dock or start menu usually can't find `node` by name.
 */
export function appSettings(command = [stableNode(), distFile("main.js"), "mcp"]): string {
  const [exe, ...args] = command;
  const json = JSON.stringify({ mcpServers: { projectionlab: { command: exe, args } } }, null, 2);
  const shell = command.map((c) => (/[^\w@%+=:,./\\-]/.test(c) ? `"${c}"` : c)).join(" ");
  const toml = `[mcp_servers.projectionlab]\ncommand = ${JSON.stringify(exe)}\nargs = ${JSON.stringify(args)}`;
  return `Claude Desktop: Settings > Developer > Edit Config, then add this. If the file already lists other servers, add only the "projectionlab" part.
${indent(json)}

Claude Code: run
  claude mcp add --scope user projectionlab -- ${shell}

ChatGPT desktop: Settings > MCP servers > Add server, choose STDIO, then
  Command:   ${exe}
${args.map((a, i) => `  Argument ${i + 1}: ${a}`).join("\n")}
  Use it in a local task. ChatGPT on the web can't reach this computer.

Codex: shares ChatGPT desktop's settings. Or add to ~/.codex/config.toml
${indent(toml)}

Any other app that can start a local (stdio) MCP server
  Command:   ${exe}
  Arguments: ${args.join("  ")}

Restart the app afterward.`;
}

const indent = (s: string) => s.replace(/^/gm, "  ");
