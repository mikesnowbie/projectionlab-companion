import { createHash } from "crypto";
import os from "os";
import path from "path";
import { fileURLToPath } from "url";

export const APP_NAME = "projectionlab-companion";

/** Per-user config dir: $XDG_CONFIG_HOME/projectionlab-companion, else ~/.config/projectionlab-companion. */
export function configDir(): string {
  if (process.env.PROJECTIONLAB_COMPANION_HOME) return process.env.PROJECTIONLAB_COMPANION_HOME;
  const base = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config");
  return path.join(base, APP_NAME);
}

/** Name for things stored outside the config dir. A relocated config dir gets its own, so test runs never touch real ones. */
export function instanceName(): string {
  const home = process.env.PROJECTIONLAB_COMPANION_HOME;
  return home ? `${APP_NAME}-${createHash("sha256").update(home).digest("hex").slice(0, 8)}` : APP_NAME;
}

/** Where log files go: ~/Library/Logs on macOS, the config dir elsewhere. */
export function logDir(): string {
  if (process.platform === "darwin" && !process.env.PROJECTIONLAB_COMPANION_HOME) {
    return path.join(os.homedir(), "Library", "Logs", APP_NAME);
  }
  return path.join(configDir(), "logs");
}

/** The repository root (one level above dist/ or src/). */
export function repoRoot(): string {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
}
