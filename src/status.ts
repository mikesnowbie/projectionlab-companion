import type { ServiceClient } from "./service-client.js";
import { SERVER_VERSION } from "./version.js";
import { resolveSecret, type ResolvedSecret, type SecretName } from "./secrets.js";
import { checkApiKey } from "./tools.js";
import { listBudgets } from "./ynab.js";

export interface Check {
  state: "ok" | "problem" | "note";
  text: string;
}

const SOURCE = { environment: "from this terminal's environment", keychain: "in the system credential store", "env-file": "in a .env file" };

function find(name: SecretName, env?: NodeJS.ProcessEnv): ResolvedSecret | undefined {
  try {
    return resolveSecret(name, env ? { env } : {});
  } catch {
    return undefined; // a 1Password reference that was never filled in
  }
}

/** Walk the chain from here to ProjectionLab and stop at the first broken link. Never prints a key. */
export async function checkStatus(client: ServiceClient, wait = true): Promise<Check[]> {
  const out: Check[] = [];
  const add = (state: Check["state"], text: string) => out.push({ state, text });

  if (wait) await client.settle();
  else await client.link().catch(() => {});
  const key = find("projectionlab");
  if (key) add("ok", `ProjectionLab key found ${SOURCE[key.source]}.`);
  else add("problem", "No ProjectionLab key. Run `projectionlab-companion key set projectionlab`.");
  if (key?.source === "environment" && !find("projectionlab", {})) {
    add("note", "The extension's popup can't sync yet: it needs the key stored by `projectionlab-companion setup`.");
  }

  const linkProblem = client.getListenError();
  if (linkProblem) {
    add("problem", linkProblem.message);
    return out;
  }
  add("ok", `Background service running (version ${client.serviceVersion ?? SERVER_VERSION}).`);

  if (!client.isConnected()) {
    const refusal = client.getRefusal();
    if (refusal === "pairing") add("problem", "The extension has a different pairing code. Run `projectionlab-companion pairing-code` and paste it into the extension's popup.");
    else if (refusal === "version") add("problem", "The extension and this program are different versions. Update both.");
    else add("problem", "The extension isn't connected. Open your browser, check that Companion for ProjectionLab is installed, and paste the pairing code into its popup.");
    return out;
  }
  add("ok", "Extension connected.");

  if (key) {
    try {
      await checkApiKey(client, key.value);
      add("ok", "ProjectionLab is open and accepts the key.");
    } catch (err) {
      add("problem", `ProjectionLab: ${(err as Error).message.split(key.value).join("[key]")}`);
    }
  }
  add("note", client.editsAllowed() ? "Edits are allowed." : 'Edits are off. Turn on "Allow edits" in the extension\'s popup to let apps change ProjectionLab.');

  const ynab = find("ynab");
  if (!ynab) add("note", "YNAB sync isn't set up (optional).");
  else {
    try {
      await listBudgets(ynab.value);
      add("ok", "YNAB accepts the token.");
    } catch (err) {
      add("problem", `YNAB: ${(err as Error).message.split(ynab.value).join("[token]")}`);
    }
  }
  return out;
}

export function printChecks(checks: Check[]): string {
  const mark = { ok: "OK     ", problem: "PROBLEM", note: "NOTE   " };
  return checks.map((c) => `${mark[c.state]}  ${c.text}`).join("\n");
}
