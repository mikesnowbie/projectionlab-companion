import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "fs";
import path from "path";
import { configDir } from "./paths.js";
import type { Account } from "./types.js";
import { resolveCurrentValue } from "./normalize.js";

/**
 * Read-only YNAB access plus the saved YNAB -> ProjectionLab account mapping.
 * Only GET requests are made; the token is never logged or returned.
 */
export const YNAB_API = "https://api.ynab.com/v1";

export interface YnabAccount {
  id: string;
  name: string;
  type: string;
  onBudget: boolean;
  /** Dollars. Liabilities (cards, loans) are negative in YNAB. */
  balance: number;
}

export interface YnabBudget {
  id: string;
  name: string;
  lastModified?: string;
}

export type Fetch = typeof fetch;

export class YnabError extends Error {}

async function ynabGet(token: string, pathname: string, fetchImpl: Fetch): Promise<Record<string, unknown>> {
  let res: Response;
  try {
    res = await fetchImpl(`${YNAB_API}${pathname}`, {
      headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
      signal: AbortSignal.timeout(15_000),
    });
  } catch (err) {
    throw new YnabError(`Could not reach YNAB: ${(err as Error).name === "TimeoutError" ? "timed out" : "network error"}.`);
  }
  if (res.status === 401) throw new YnabError("YNAB rejected the access token. Create a new one in YNAB Developer Settings.");
  if (res.status === 404) throw new YnabError("YNAB could not find that budget. Use ynab_list_accounts without a budget to pick one.");
  if (res.status === 429) throw new YnabError("YNAB's rate limit (200 requests an hour) was reached. Try again later.");
  if (!res.ok) throw new YnabError(`YNAB returned HTTP ${res.status}.`);
  const body = (await res.json()) as { data?: Record<string, unknown> };
  return body.data ?? {};
}

export async function listBudgets(token: string, fetchImpl: Fetch = fetch): Promise<YnabBudget[]> {
  const data = await ynabGet(token, "/budgets", fetchImpl);
  return ((data.budgets as Array<Record<string, unknown>>) ?? []).map((b) => ({
    id: String(b.id),
    name: String(b.name),
    ...(typeof b.last_modified_on === "string" ? { lastModified: b.last_modified_on } : {}),
  }));
}

/**
 * "last-used" follows whichever budget was opened last, so a mapping saved
 * against it could silently point at a different budget later. Pin it to a
 * real id: the most recently changed budget.
 */
export function newestBudget(budgets: YnabBudget[]): YnabBudget {
  if (budgets.length === 0) throw new YnabError("This YNAB account has no budgets.");
  return budgets.reduce((a, b) => ((b.lastModified ?? "") > (a.lastModified ?? "") ? b : a));
}

export async function resolveBudgetId(token: string, budgetId: string, fetchImpl: Fetch = fetch): Promise<string> {
  return budgetId === "last-used" ? newestBudget(await listBudgets(token, fetchImpl)).id : budgetId;
}

/** Open accounts only (closed and deleted ones are skipped). */
export async function listAccounts(token: string, budgetId: string, fetchImpl: Fetch = fetch): Promise<YnabAccount[]> {
  if (!/^[a-z0-9-]+$/i.test(budgetId)) throw new YnabError("Budget id must be a YNAB id or last-used.");
  const data = await ynabGet(token, `/budgets/${encodeURIComponent(budgetId)}/accounts`, fetchImpl);
  return ((data.accounts as Array<Record<string, unknown>>) ?? [])
    .filter((a) => !a.closed && !a.deleted)
    .map((a) => ({
      id: String(a.id),
      name: String(a.name),
      type: String(a.type),
      onBudget: a.on_budget === true,
      balance: Math.round(Number(a.balance)) / 1000, // milliunits -> dollars
    }));
}

// ── mapping ──────────────────────────────────────────────────────────────────

export interface MappingEntry {
  ynabAccountId: string;
  ynabName?: string;
  projectionlabAccountId: string;
  projectionlabName?: string;
}

export interface YnabMapping {
  version: 1;
  budgetId: string;
  entries: MappingEntry[];
}

export function mappingPath(): string {
  return path.join(configDir(), "ynab-mapping.json");
}

export function loadMapping(file = mappingPath()): YnabMapping | null {
  if (!existsSync(file)) return null;
  const m = JSON.parse(readFileSync(file, "utf8")) as YnabMapping;
  if (m.version !== 1 || !Array.isArray(m.entries)) throw new Error(`${file} is not a mapping this version understands.`);
  return m;
}

export function saveMapping(mapping: YnabMapping, file = mappingPath()): void {
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  writeFileSync(file, JSON.stringify(mapping, null, 2) + "\n", { mode: 0o600 });
  chmodSync(file, 0o600);
}

/** Problems that make a mapping unsafe to apply, checked before saving and before syncing. */
export function mappingProblems(entries: MappingEntry[], ynab: YnabAccount[], pl: Account[]): string[] {
  const problems: string[] = [];
  const ynabIds = new Set(ynab.map((a) => a.id));
  const plIds = new Set(pl.map((a) => a.id));
  const seen = new Set<string>();
  for (const e of entries) {
    if (seen.has(e.ynabAccountId)) problems.push(`YNAB account ${e.ynabName ?? e.ynabAccountId} is mapped twice.`);
    seen.add(e.ynabAccountId);
    if (!ynabIds.has(e.ynabAccountId)) problems.push(`YNAB account ${e.ynabName ?? e.ynabAccountId} is closed, deleted, or not in this budget.`);
    if (!plIds.has(e.projectionlabAccountId)) problems.push(`ProjectionLab account ${e.projectionlabName ?? e.projectionlabAccountId} no longer exists.`);
  }
  return problems;
}

// ── suggestions ──────────────────────────────────────────────────────────────

function tokens(name: string): Set<string> {
  return new Set(name.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim().split(/\s+/).filter((t) => t.length > 1));
}

export function nameSimilarity(a: string, b: string): number {
  const ta = tokens(a);
  const tb = tokens(b);
  if (ta.size === 0 || tb.size === 0) return 0;
  let shared = 0;
  for (const t of ta) if (tb.has(t)) shared++;
  return shared / (ta.size + tb.size - shared);
}

export interface Suggestion {
  ynabAccountId: string;
  ynabName: string;
  projectionlabAccountId: string;
  projectionlabName: string;
  score: number;
}

/** One-to-one proposals by name similarity, best matches first. Never saved automatically. */
export function suggestMapping(ynab: YnabAccount[], pl: Account[], minScore = 0.34): Suggestion[] {
  const pairs: Suggestion[] = [];
  for (const y of ynab) {
    for (const p of pl) {
      const score = nameSimilarity(y.name, p.name);
      if (score >= minScore) {
        pairs.push({ ynabAccountId: y.id, ynabName: y.name, projectionlabAccountId: p.id, projectionlabName: p.name, score: Math.round(score * 100) / 100 });
      }
    }
  }
  pairs.sort((a, b) => b.score - a.score);
  const usedY = new Set<string>();
  const usedP = new Set<string>();
  const out: Suggestion[] = [];
  for (const s of pairs) {
    if (usedY.has(s.ynabAccountId) || usedP.has(s.projectionlabAccountId)) continue;
    usedY.add(s.ynabAccountId);
    usedP.add(s.projectionlabAccountId);
    out.push(s);
  }
  return out;
}

// ── sync targets ─────────────────────────────────────────────────────────────

export interface SyncTarget {
  account: Account;
  newValue: number;
  sources: Array<{ ynabAccountId: string; ynabName: string; balance: number }>;
  note?: string;
}

/**
 * The value each mapped ProjectionLab account should take. Several YNAB
 * accounts may feed one ProjectionLab account (their balances are summed).
 * YNAB stores liabilities as negative numbers; ProjectionLab debts are
 * positive, so the sign is flipped for ProjectionLab debt accounts.
 */
export function syncTargets(mapping: YnabMapping, ynab: YnabAccount[], pl: Account[]): SyncTarget[] {
  const ynabById = new Map(ynab.map((a) => [a.id, a]));
  const plById = new Map(pl.map((a) => [a.id, a]));
  const grouped = new Map<string, SyncTarget>();
  for (const e of mapping.entries) {
    const y = ynabById.get(e.ynabAccountId);
    const p = plById.get(e.projectionlabAccountId);
    if (!y || !p) continue;
    const t = grouped.get(p.id) ?? { account: p, newValue: 0, sources: [] };
    t.sources.push({ ynabAccountId: y.id, ynabName: y.name, balance: y.balance });
    grouped.set(p.id, t);
  }
  for (const t of grouped.values()) {
    const total = t.sources.reduce((n, s) => n + s.balance, 0);
    const isDebt = t.account._category === "debt";
    t.newValue = Math.round((isDebt ? -total : total) * 100) / 100;
    if (isDebt && total > 0) t.note = "YNAB shows a positive balance on a liability (a credit); ProjectionLab will show a negative debt.";
    if (!isDebt && total < 0) t.note = "YNAB shows a negative balance for a non-debt ProjectionLab account. Check the mapping.";
    if (Math.abs(t.newValue - resolveCurrentValue(t.account)) < 0.005) t.note = t.note ?? "Already matches.";
  }
  return [...grouped.values()];
}
