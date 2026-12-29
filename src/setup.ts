import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "fs";
import path from "path";
import { appSettings } from "./ai-apps.js";
import { deleteKeychain, writeKeychain } from "./keychain.js";
import { installLoginItem, loginItemInstalled } from "./login-item.js";
import { loadOrCreatePairingToken } from "./pairing.js";
import { configDir } from "./paths.js";
import { yes, type Prompt } from "./prompt.js";
import { resolveSecret, SECRETS, type SecretName } from "./secrets.js";
import { ServiceClient } from "./service-client.js";
import { bridgePort, DEFAULT_PORT, saveBridgePort } from "./settings.js";
import { checkStatus } from "./status.js";
import { EXTENSION_URL } from "./version.js";

export interface SetupDeps {
  installLoginItem?: () => boolean;
  loginItemInstalled?: () => boolean;
  /** How long to wait for the user to paste the pairing code. */
  pairWaitMs?: number;
}

function stored(name: SecretName): string | undefined {
  try {
    return resolveSecret(name, { env: {} })?.value;
  } catch {
    return undefined;
  }
}

function fromEnvironment(name: SecretName): string | undefined {
  try {
    return resolveSecret(name, { keychain: () => undefined, envFiles: [] })?.value;
  } catch {
    return undefined;
  }
}

const envFile = () => path.join(configDir(), ".env");

function removeFromEnvFile(name: SecretName) {
  if (!existsSync(envFile())) return;
  const kept = readFileSync(envFile(), "utf8").split("\n").filter((l) => !l.startsWith(`${SECRETS[name].env}=`));
  writeFileSync(envFile(), kept.join("\n"), { mode: 0o600 });
}

/** Save a key in the system credential store, or with the user's OK in an owner-only file. */
export async function storeKey(prompt: Prompt, name: SecretName, value: string): Promise<void> {
  const spec = SECRETS[name];
  if (writeKeychain(spec.account, value, spec.label)) {
    removeFromEnvFile(name);
    return prompt.say(`Saved the ${spec.label} in the system credential store.`);
  }
  if (!(await yes(prompt, `This system has no credential store I can use. Save it unencrypted in ${envFile()}, readable only by you?`, false))) {
    return prompt.say(`Not saved. You can set ${spec.env} in the environment instead.`);
  }
  mkdirSync(configDir(), { recursive: true, mode: 0o700 });
  removeFromEnvFile(name);
  const old = existsSync(envFile()) ? readFileSync(envFile(), "utf8").replace(/\n*$/, "\n").replace(/^\n$/, "") : "";
  writeFileSync(envFile(), `${old}${spec.env}=${value}\n`, { mode: 0o600 });
  chmodSync(envFile(), 0o600);
  prompt.say(`Saved in ${envFile()}.`);
}

export function forgetKey(name: SecretName): void {
  deleteKeychain(SECRETS[name].account);
  removeFromEnvFile(name);
}

export async function askForKey(prompt: Prompt, name: SecretName, optional = false): Promise<void> {
  for (;;) {
    const typed = await prompt.askHidden(`Paste your ${SECRETS[name].label}${optional ? ", or press Enter to skip" : ""} (nothing will appear; paste once and press Enter):`);
    // With nothing on screen, it's natural to paste again.
    const value = typed.replace(/^(.{16,}?)\1+$/, "$1");
    if (!value && optional) return;
    if (!value) continue;
    if (value.startsWith("op://")) {
      prompt.say("That's a 1Password reference, not the key itself. Copy the key's value.");
      continue;
    }
    prompt.say(`Received ${value.length} characters.${value === typed ? "" : " It was pasted more than once, so I kept one copy."}`);
    try {
      return await storeKey(prompt, name, value);
    } catch (err) {
      prompt.say((err as Error).message);
    }
  }
}

async function keyStep(prompt: Prompt, name: SecretName, optional: boolean) {
  const label = SECRETS[name].label;
  if (stored(name)) {
    if (await yes(prompt, `Your ${label} is already saved. Keep it?`)) return;
    return askForKey(prompt, name, optional);
  }
  const env = fromEnvironment(name);
  if (env && (await yes(prompt, `Found your ${label} in this terminal's environment. Save a copy in the system credential store, so the popup works on its own?`))) {
    return storeKey(prompt, name, env);
  }
  if (!env) await askForKey(prompt, name, optional);
}

export async function runSetup(prompt: Prompt, options: { port?: number } = {}, deps: SetupDeps = {}): Promise<boolean> {
  prompt.say(`Companion for ProjectionLab setup\n\nInstall the browser extension first, if you haven't.\nEdge: ${EXTENSION_URL}\nChrome: https://mikesnowbie.github.io/projectionlab-companion/setup\n`);

  prompt.say("1. ProjectionLab key\n   In ProjectionLab: Account Settings > Plugins. Turn plugins on and copy the key.");
  await keyStep(prompt, "projectionlab", false);

  prompt.say("\n2. YNAB (optional)\n   Only for syncing account balances from YNAB. In YNAB: Account Settings > Developer Settings > New Token.");
  await keyStep(prompt, "ynab", true);

  if (options.port !== undefined && options.port !== bridgePort()) {
    const old = new ServiceClient({ start: false });
    await old.stopService().catch(() => {});
    old.close();
    saveBridgePort(options.port);
  }

  prompt.say("\n3. Background service\n   It links your AI apps to the extension. It accepts connections only from this computer.");
  const installed = (deps.loginItemInstalled ?? loginItemInstalled)();
  if (installed || (await yes(prompt, "Start it when you log in, so the extension's popup can sync with no AI app open?"))) {
    // Reinstalled even if present, so it points at the version being set up.
    if (!(deps.installLoginItem ?? installLoginItem)()) prompt.say("Couldn't set that up on this system. The service will start whenever an AI app needs it.");
  }

  const client = new ServiceClient();
  try {
    await client.link();
    if (!client.isConnected()) {
      const port = bridgePort();
      prompt.say(
        `\n4. Pair the extension\n   Click the extension's icon, open Connection, and paste this code. Don't share it.\n\n   ${loadOrCreatePairingToken()}\n` +
          (port === DEFAULT_PORT ? "" : `\n   Set Port to ${port}.\n`) +
          "\n   Waiting for the extension. Press Ctrl+C to finish later; nothing is lost."
      );
      const deadline = Date.now() + (deps.pairWaitMs ?? 10 * 60_000);
      while (!client.isConnected() && !client.getListenError() && Date.now() < deadline) await new Promise((r) => setTimeout(r, 200));
    } else prompt.say("\n4. The extension is already paired.");

    prompt.say("\nChecking the connections.");
    const checks = await checkStatus(client, false, prompt.say);
    prompt.say(`\n5. Connect your AI apps\n   Add the settings for each app you use. To see these again: projectionlab-companion apps\n\n${appSettings()}`);
    return checks.every((c) => c.state !== "problem");
  } finally {
    client.close();
  }
}
