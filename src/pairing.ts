import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "fs";
import path from "path";
import { randomBytes } from "crypto";
import { configDir } from "./paths.js";

/**
 * The pairing code shared by this server and the companion extension. It is
 * random, created on first run, and stored owner-only in the config dir. It is
 * independent of the ProjectionLab API key, so the extension never needs the
 * key and rotating the key never breaks pairing.
 */
export function pairingTokenPath(): string {
  return path.join(configDir(), "pairing-token");
}

export function loadOrCreatePairingToken(): string {
  if (process.env.PROJECTIONLAB_PAIRING_TOKEN) return process.env.PROJECTIONLAB_PAIRING_TOKEN;
  const file = pairingTokenPath();
  if (existsSync(file)) {
    const token = readFileSync(file, "utf8").trim();
    if (token.length >= 32) return token;
  }
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const token = randomBytes(32).toString("base64url");
  writeFileSync(file, token + "\n", { mode: 0o600 });
  chmodSync(file, 0o600);
  return token;
}
