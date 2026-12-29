#!/usr/bin/env node
import { existsSync, rmSync } from "fs";
import type { SecretName } from "./secrets.js";

// Keep the terminal readable: details go to the log file. `mcp` keeps its log
// on stderr, where AI apps collect it.
const [command, ...args] = process.argv.slice(2);

const HELP = `Companion for ProjectionLab

  projectionlab-companion setup            Set everything up, or change it later
      --port <number>                      Use another port for the extension
  projectionlab-companion status           Check each part and say what's wrong
  projectionlab-companion apps             Show the settings to paste into AI apps
  projectionlab-companion pairing-code     Show the code to paste into the extension
  projectionlab-companion key set|remove projectionlab|ynab
  projectionlab-companion service start|stop|install|uninstall
                                           install starts it at login
  projectionlab-companion call <tool> ['<json>']
                                           Run one tool from a script
  projectionlab-companion mcp              The MCP server. AI apps run this.
  projectionlab-companion uninstall        Remove what setup created
`;

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

async function quietly() {
  const { logger } = await import("./logger.js");
  for (const t of logger.transports) if ((t as { name?: string }).name === "console") t.silent = true;
}

async function withClient<T>(work: (c: import("./service-client.js").ServiceClient) => Promise<T>, start?: false): Promise<T> {
  const { ServiceClient } = await import("./service-client.js");
  const client = new ServiceClient({ start });
  try {
    return await work(client);
  } finally {
    client.close();
  }
}

async function stopService(): Promise<boolean> {
  return withClient((c) => c.stopService().then(() => true, () => false), false);
}

async function uninstall() {
  const { terminalPrompt, yes } = await import("./prompt.js");
  const { removeLoginItem } = await import("./login-item.js");
  const { forgetKey } = await import("./setup.js");
  const { configDir, logDir } = await import("./paths.js");
  const prompt = terminalPrompt();
  if (!(await yes(prompt, "Stop the background service and stop starting it at login?"))) return;
  removeLoginItem();
  await stopService();
  if (await yes(prompt, "Delete the saved ProjectionLab key and YNAB token?")) (["projectionlab", "ynab"] as const).forEach(forgetKey);
  if (existsSync(configDir()) && (await yes(prompt, `Delete ${configDir()}, with your YNAB mapping, pairing code, backups of past changes, and logs? This can't be undone.`, false))) {
    for (const dir of [configDir(), logDir()]) rmSync(dir, { recursive: true, force: true });
  }
  prompt.say("Done. Remove the extension from your browser, the settings from your AI apps, then run: npm uninstall -g projectionlab-companion");
}

function secretName(value: string | undefined): SecretName {
  if (value !== "projectionlab" && value !== "ynab") fail("Say which key: projectionlab or ynab.");
  return value;
}

async function main() {
  if (Number(process.versions.node.split(".")[0]) < 26) fail(`This needs Node.js 26 or newer. You have ${process.versions.node}.`);
  if (command === "mcp" && process.stdin.isTTY) {
    console.error("AI apps start this themselves, so there is nothing to do here. Press Ctrl+C to leave.\nTo connect an AI app, run: projectionlab-companion apps\n");
  }
  if (command === "mcp") return void (await import("./index.js"));
  if (command === "call") {
    const { callTool } = await import("./cli.js");
    return callTool(args);
  }
  await quietly();
  switch (command) {
    case "setup": {
      const { terminalPrompt } = await import("./prompt.js");
      const { runSetup } = await import("./setup.js");
      const { isValidPort } = await import("./settings.js");
      let port: number | undefined;
      if (args[0] === "--port") {
        port = Number(args[1]);
        if (!isValidPort(port)) fail("The port must be a number from 1024 to 65535.");
      } else if (args.length) fail(HELP);
      process.exit((await runSetup(terminalPrompt(), { port })) ? 0 : 1);
    }
    case "status": {
      const { checkStatus } = await import("./status.js");
      console.error("Checking. This can take half a minute if the service was not running.\n");
      const checks = await withClient((c) => checkStatus(c, true, (line) => console.log(line)));
      process.exit(checks.some((c) => c.state === "problem") ? 1 : 0);
    }
    case "apps":
      return console.log((await import("./ai-apps.js")).appSettings());
    case "pairing-code": {
      console.error("Paste this into the extension's popup, under Connection. Don't share it.");
      return console.log((await import("./pairing.js")).loadOrCreatePairingToken());
    }
    case "key": {
      const name = secretName(args[1]);
      const setup = await import("./setup.js");
      if (args[0] === "set") return setup.askForKey((await import("./prompt.js")).terminalPrompt(), name);
      if (args[0] !== "remove") fail(HELP);
      setup.forgetKey(name);
      return console.log("Removed.");
    }
    case "service": {
      const login = await import("./login-item.js");
      if (args[0] === "start") {
        await withClient((c) => c.link());
        return console.log("Running.");
      }
      if (args[0] === "stop") return console.log((await stopService()) ? "Stopped. It starts again when an app needs it." : "It wasn't running.");
      if (args[0] === "install") return login.installLoginItem() ? console.log("It will start when you log in.") : fail("Couldn't set that up on this system.");
      if (args[0] === "uninstall") {
        login.removeLoginItem();
        return console.log("It no longer starts at login.");
      }
      fail(HELP);
    }
    case "uninstall":
      return uninstall();
    case "version":
    case "--version":
    case "-v":
      return console.log((await import("./version.js")).SERVER_VERSION);
    case undefined:
    case "help":
    case "--help":
    case "-h":
    case "-help":
      return console.log(HELP);
    default:
      fail(`Unknown command "${command}".\n\n${HELP}`);
  }
}

main().catch((err) => fail((err as Error).message));
