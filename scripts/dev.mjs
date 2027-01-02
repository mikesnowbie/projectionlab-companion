// Runs the copy built in this folder beside an installed one. It has its own
// settings, port, pairing code, saved keys and background service, so neither
// copy can stop or change the other.
//
//   npm run dev:companion -- build     compile, and stop the old build's service
//   npm run dev:companion -- <command> any projectionlab-companion command
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

const DEV_PORT = 31742;
const root = fileURLToPath(new URL("..", import.meta.url));
const main = new URL("../dist/main.js", import.meta.url);
const [command, sub] = process.argv.slice(2);

function stop(message) {
  console.error(message);
  process.exit(1);
}

if (command === "build") {
  const built = spawnSync(process.execPath, ["node_modules/typescript/bin/tsc"], { cwd: root, stdio: "inherit" });
  if (built.status !== 0) process.exit(built.status ?? 1);
  // A running service keeps the code it started with.
  process.argv.splice(2, 1, "service", "stop");
} else if (!existsSync(main)) {
  stop("Nothing is built yet. Run: npm run dev:companion -- build");
}

// These would write settings that start this build without its own home, as if it were the installed copy.
if (command === "setup") {
  stop(`The development copy is set up in two steps:
  npm run dev:companion -- key set projectionlab
  npm run dev:companion -- pairing-code
Then paste the code into the development extension's popup and set its Port to ${DEV_PORT}.`);
}
if (command === "apps") stop(`The development copy is added to Claude Code, from this folder, with:\n  claude mcp add projectionlab-dev -- node "${fileURLToPath(import.meta.url)}" mcp`);
if (command === "service" && sub === "install") stop("The development copy does not start at login.");

delete process.env.PROJECTIONLAB_COMPANION_HOME;
delete process.env.PROJECTIONLAB_PAIRING_TOKEN;
const { configDir } = await import("../dist/paths.js");
process.env.PROJECTIONLAB_COMPANION_HOME = `${configDir()}-dev`;

const { bridgePort, DEFAULT_PORT, saveBridgePort } = await import("../dist/settings.js");
if (bridgePort() === DEFAULT_PORT) saveBridgePort(DEV_PORT);

if (command !== "mcp") console.error(`Development copy, port ${bridgePort()}. Where a message says "projectionlab-companion", use "npm run dev:companion --".\n`);
await import(main.href);
