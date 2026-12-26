import type { Account, NormalizedExport, Plan } from "./types.js";
import { normalizeExport } from "./normalize.js";

/** In-memory cache of the last exportData() result, held in normalized form. */
export class Session {
  private _export: NormalizedExport | null = null;
  private _raw: unknown = null;
  private _exportedAt: Date | null = null;

  /** Accepts a raw ProjectionLab 5 exportData() payload and normalizes it. */
  set(raw: unknown) {
    this._export = normalizeExport(raw);
    this._raw = raw;
    this._exportedAt = new Date();
  }

  /** The raw payload behind the current export (for pre-write snapshots). */
  get raw(): unknown {
    return this._raw;
  }

  get(): NormalizedExport | null {
    return this._export;
  }

  get exportedAt(): Date | null {
    return this._exportedAt;
  }

  getAccounts(): Account[] {
    return this._export?.accounts ?? [];
  }

  getPlans(): Plan[] {
    return this._export?.plans ?? [];
  }

  findAccounts(nameQuery: string): Account[] {
    const q = nameQuery.toLowerCase().trim();
    const all = this.getAccounts();
    // An exact (case-insensitive) name wins over substring matches, so
    // "House" never becomes ambiguous with "House Insurance".
    const exact = all.filter((a) => (a.name ?? "").toLowerCase().trim() === q);
    if (exact.length > 0) return exact;
    return all.filter((a) => (a.name ?? "").toLowerCase().includes(q));
  }

  findPlans(nameQuery: string): Plan[] {
    const q = nameQuery.toLowerCase().trim();
    const all = this.getPlans();
    const exact = all.filter((p) => (p.name ?? "").toLowerCase().trim() === q);
    if (exact.length > 0) return exact;
    return all.filter((p) => (p.name ?? "").toLowerCase().includes(q));
  }

  clear() {
    this._export = null;
    this._raw = null;
    this._exportedAt = null;
  }
}
