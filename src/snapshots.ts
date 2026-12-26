import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from "fs";
import path from "path";
import { configDir } from "./paths.js";

/**
 * Local backups taken before every write, so any change can be rolled back.
 * Stored owner-only (0600) in <config dir>/snapshots. Secrets are redacted;
 * plan content is kept whole, because a rollback has to restore it exactly.
 */
const KEEP = 50;
const SECRET_KEY = /^(key|api_?key|plugin_?key|plugin_?api_?key|token|access_?token|secret)$/i;

export function snapshotDir(): string {
  return path.join(configDir(), "snapshots");
}

export function redactSecrets<T>(value: T): T {
  if (Array.isArray(value)) return value.map((v) => redactSecrets(v)) as T;
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = SECRET_KEY.test(k) && typeof v === "string" ? "[REDACTED]" : redactSecrets(v);
    }
    return out as T;
  }
  return value;
}

export interface SnapshotInfo {
  name: string;
  takenAt: string;
  reason: string;
  bytes: number;
}

export function saveSnapshot(rawExport: unknown, reason: string): string {
  const dir = snapshotDir();
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
  const safeReason = reason.replace(/[^a-z0-9_-]/gi, "_").slice(0, 40);
  let name = `${stamp}-${safeReason}.json`;
  for (let i = 2; existsSync(path.join(dir, name)); i++) name = `${stamp}-${safeReason}-${i}.json`;
  const file = path.join(dir, name);
  writeFileSync(file, JSON.stringify({ reason, takenAt: new Date().toISOString(), export: redactSecrets(rawExport) }), { mode: 0o600 });
  chmodSync(file, 0o600);
  prune(dir);
  return name;
}

function prune(dir: string) {
  const files = readdirSync(dir).filter((f) => f.endsWith(".json")).sort();
  for (const f of files.slice(0, Math.max(0, files.length - KEEP))) unlinkSync(path.join(dir, f));
}

export function listSnapshots(): SnapshotInfo[] {
  const dir = snapshotDir();
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => f.endsWith(".json"))
    .sort()
    .reverse()
    .map((name) => {
      const m = /^(\d{8}T\d{6}Z)-(.+?)(?:-\d+)?\.json$/.exec(name);
      const t = m?.[1];
      return {
        name,
        takenAt: t ? `${t.slice(0, 4)}-${t.slice(4, 6)}-${t.slice(6, 8)}T${t.slice(9, 11)}:${t.slice(11, 13)}:${t.slice(13, 15)}Z` : "",
        reason: m?.[2] ?? "",
        bytes: statSync(path.join(dir, name)).size,
      };
    });
}

export function loadSnapshot(name: string): unknown {
  if (!/^[\w.-]+\.json$/.test(name) || name.includes("..")) throw new Error(`Not a snapshot name: ${name}`);
  const file = path.join(snapshotDir(), name);
  if (!existsSync(file)) throw new Error(`No snapshot named ${name}. Use list_snapshots.`);
  return (JSON.parse(readFileSync(file, "utf8")) as { export: unknown }).export;
}
