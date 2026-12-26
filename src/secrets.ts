import { existsSync, readFileSync } from "fs";
import path from "path";
import dotenv from "dotenv";
import { readKeychain } from "./keychain.js";
import { configDir, repoRoot } from "./paths.js";

/**
 * Secrets this project reads. Each one is looked up in this order, first hit wins:
 *
 *   1. The process environment. This is how `op run` (1Password CLI) and any
 *      other secret manager inject a value at launch.
 *   2. The system credential store (keychain.ts), where `setup` saves them.
 *   3. A `.env` file in the config dir, then in the repo root. Both are outside
 *      version control (.gitignore) and are read without touching process.env.
 *
 * A value that is still an `op://` reference means the process was not started
 * under `op run`; that is reported instead of being sent anywhere as a key.
 */
export const SECRETS = {
  projectionlab: { env: "PROJECTIONLAB_API_KEY", account: "projectionlab-api-key", label: "ProjectionLab Plugin API key" },
  ynab: { env: "YNAB_ACCESS_TOKEN", account: "ynab-access-token", label: "YNAB personal access token" },
} as const;

export type SecretName = keyof typeof SECRETS;

export class SecretError extends Error {}

export interface SecretSources {
  env?: NodeJS.ProcessEnv;
  keychain?: (account: string) => string | undefined;
  envFiles?: string[];
}

export function defaultEnvFiles(): string[] {
  return [path.join(configDir(), ".env"), path.join(repoRoot(), ".env")];
}

function readEnvFile(file: string, key: string): string | undefined {
  if (!existsSync(file)) return undefined;
  return dotenv.parse(readFileSync(file))[key] || undefined;
}

export interface ResolvedSecret {
  value: string;
  source: "environment" | "keychain" | "env-file";
}

export function resolveSecret(name: SecretName, sources: SecretSources = {}): ResolvedSecret | undefined {
  const spec = SECRETS[name];
  const env = sources.env ?? process.env;
  const keychain = sources.keychain ?? readKeychain;
  const files = sources.envFiles ?? defaultEnvFiles();

  const check = (value: string | undefined, source: ResolvedSecret["source"]) => {
    if (!value) return undefined;
    if (value.startsWith("op://")) {
      throw new SecretError(
        `${spec.env} is a 1Password reference (op://...), not a key. Start this with ` +
          "`op run --env-file=<file> -- projectionlab-companion ...`, or store the key with `projectionlab-companion setup`."
      );
    }
    return { value: value.trim(), source };
  };

  const fromEnv = check(env[spec.env], "environment");
  if (fromEnv) return fromEnv;
  const fromKeychain = check(keychain(spec.account), "keychain");
  if (fromKeychain) return fromKeychain;
  for (const file of files) {
    const hit = check(readEnvFile(file, spec.env), "env-file");
    if (hit) return hit;
  }
  return undefined;
}

export function requireSecret(name: SecretName, sources: SecretSources = {}): string {
  const hit = resolveSecret(name, sources);
  if (!hit) {
    const spec = SECRETS[name];
    throw new SecretError(
      `${spec.label} not found. Run \`projectionlab-companion key set ${name}\` in a terminal to store it, ` +
        `or set ${spec.env} (for example through \`op run\`).`
    );
  }
  return hit.value;
}
