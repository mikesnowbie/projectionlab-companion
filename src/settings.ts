import { existsSync, mkdirSync, readFileSync, writeFileSync } from "fs";
import path from "path";
import { configDir } from "./paths.js";

/**
 * Not 3741, the port earlier versions used: scripts written for those check
 * that 3741 is free before every call. Must match DEFAULT_PORT in
 * extension/allowlist.js (a test checks).
 */
export const DEFAULT_PORT = 31741;

interface Settings {
  port?: number;
}

const file = () => path.join(configDir(), "settings.json");

export function isValidPort(n: unknown): n is number {
  return typeof n === "number" && Number.isInteger(n) && n >= 1024 && n <= 65535;
}

function load(): Settings {
  try {
    return existsSync(file()) ? (JSON.parse(readFileSync(file(), "utf8")) as Settings) : {};
  } catch {
    return {};
  }
}

/**
 * The port the extension connects to. Saved in a file rather than read from
 * each app's environment, so it doesn't depend on which app started the service.
 */
export function bridgePort(): number {
  const { port } = load();
  return isValidPort(port) ? port : DEFAULT_PORT;
}

export function saveBridgePort(port: number): void {
  mkdirSync(configDir(), { recursive: true, mode: 0o700 });
  writeFileSync(file(), JSON.stringify({ ...load(), port }, null, 2) + "\n", { mode: 0o600 });
}
