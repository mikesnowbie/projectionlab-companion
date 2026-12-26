import type {
  Account,
  AccountCategory,
  Household,
  HouseholdPerson,
  HistoryPoint,
  NormalizedExport,
  Plan,
  RawExport,
} from "./types.js";

/**
 * The ONE place that knows the shape of ProjectionLab's exportData() payload.
 *
 * ProjectionLab 5 (Plugin API version 2) returns
 *   { schema, exportedAt, documents: { currentFinances: { accounts: {<id>: ...},
 *     household, location }, plans[], settings, accountHistory } }
 * The older V4 shape ({ today, plans[], progress, settings }) is rejected with
 * a clear error: V5 is the only ProjectionLab release this project supports.
 */

type Obj = Record<string, unknown>;

function isObj(v: unknown): v is Obj {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

// ── category inference ────────────────────────────────────────────────────────
// V5 has a single id-keyed account map with `kind` ("account" | "real-asset" |
// "debt") and `type`. Observed live: kind=account with retirement, Roth,
// taxable and 529 types; kind=real-asset with real-estate/car/other. Savings
// and debt categories are inferred from the type string and have not been
// observed live; re-verify the first time one appears.
const SAVINGS_TYPE = /(^|[-_ ])(savings|checking|cash|money-?market|cd|emergency)/i;
const DEBT_TYPE = /(loan|mortgage|credit|debt|heloc|line-of-credit|liabilit)/i;

export function categoryOfV5(a: Obj): AccountCategory {
  const kind = typeof a.kind === "string" ? a.kind : "";
  const type = typeof a.type === "string" ? a.type : "";
  if (kind === "real-asset") return "asset";
  if (kind === "debt" || DEBT_TYPE.test(type)) return "debt";
  if (SAVINGS_TYPE.test(type)) return "savings";
  return "investment";
}

// Field-name priority per category. V5: kind=account -> `balance`;
// kind=real-asset -> `value` (never `purchasePrice`, which is the original price).
const VALUE_FIELD_ORDER: Record<string, string[]> = {
  asset: ["value", "balance"],
  savings: ["balance", "value"],
  investment: ["balance", "value"],
  debt: ["balance", "value"],
};

export function valueFieldsFor(category: string | undefined): string[] {
  return (category && VALUE_FIELD_ORDER[category]) || ["balance", "value"];
}

export function resolveCurrentValue(a: Account): number {
  for (const field of valueFieldsFor(a._category)) {
    const v = a[field];
    if (typeof v === "number") return v;
  }
  return 0;
}

/** The field a balance write must target for this account. */
export function writeFieldFor(a: Account): "balance" | "value" {
  return a._category === "asset" ? "value" : "balance";
}

// ── accounts ──────────────────────────────────────────────────────────────────
function accountsV5(documents: Obj): Account[] {
  const cf = isObj(documents.currentFinances) ? documents.currentFinances : {};
  const map = isObj(cf.accounts) ? cf.accounts : {};
  const out: Account[] = [];
  for (const [id, raw] of Object.entries(map)) {
    if (!isObj(raw)) continue;
    out.push({ ...(raw as Obj), id: (raw.id as string) ?? id, _category: categoryOfV5(raw) } as Account);
  }
  out.sort((a, b) => (a.order ?? 1e9) - (b.order ?? 1e9));
  return out;
}

// ── household ─────────────────────────────────────────────────────────────────
function pickPerson(p: unknown): HouseholdPerson | undefined {
  if (!isObj(p)) return undefined;
  // `character`, `color`, `icon` are avatar cosmetics: deliberately dropped.
  const { character: _c, color: _col, icon: _i, ...rest } = p as Obj;
  return rest as HouseholdPerson;
}

function householdV5(documents: Obj): Household {
  const cf = isObj(documents.currentFinances) ? documents.currentFinances : {};
  const hh = isObj(cf.household) ? cf.household : {};
  const people = isObj(hh.people) ? hh.people : {};
  const out: Household = { partnerStatus: hh.partnerStatus as string | undefined, people: {} };
  for (const [k, v] of Object.entries(people)) out.people[k] = pickPerson(v);
  if (isObj(cf.location)) out.location = cf.location;
  return out;
}

// ── history ───────────────────────────────────────────────────────────────────
/** accountHistory[<id>][<year>].balance[<yyyy-mm-dd>] -> sorted [{date, balance}] */
export function flattenHistory(entry: unknown): HistoryPoint[] {
  const out: HistoryPoint[] = [];
  if (!isObj(entry)) return out;
  for (const yearNode of Object.values(entry)) {
    if (!isObj(yearNode) || !isObj(yearNode.balance)) continue;
    for (const [date, balance] of Object.entries(yearNode.balance)) {
      if (typeof balance === "number") out.push({ date, balance });
    }
  }
  return out.sort((a, b) => a.date.localeCompare(b.date));
}

function historyV5(documents: Obj): Record<string, HistoryPoint[]> {
  const h = isObj(documents.accountHistory) ? documents.accountHistory : {};
  const out: Record<string, HistoryPoint[]> = {};
  for (const [id, entry] of Object.entries(h)) out[id] = flattenHistory(entry);
  return out;
}

// ── entry point ───────────────────────────────────────────────────────────────
export class UnrecognizedExportError extends Error {}

export function normalizeExport(raw: unknown): NormalizedExport {
  if (!isObj(raw)) throw new UnrecognizedExportError("exportData() returned a non-object payload");
  const r: RawExport = raw;

  if (isObj(r.documents)) {
    const d = r.documents;
    return {
      format: "v5-documents",
      schema: typeof r.schema === "number" ? r.schema : undefined,
      exportedAt: typeof r.exportedAt === "number" ? r.exportedAt : undefined,
      accounts: accountsV5(d),
      plans: (Array.isArray(d.plans) ? d.plans : []) as Plan[],
      household: householdV5(d),
      accountHistory: historyV5(d),
      settings: isObj(d.settings) ? d.settings : {},
    };
  }

  if (isObj(r.today) || Array.isArray(r.plans)) {
    throw new UnrecognizedExportError(
      "This looks like a ProjectionLab V4 export ({ today, plans, progress, settings }). " +
        "Only ProjectionLab 5 (Plugin API version 2) is supported; reload the ProjectionLab tab to get the current app."
    );
  }

  throw new UnrecognizedExportError(
    `Unrecognized exportData() shape (top-level keys: ${Object.keys(r).join(", ") || "none"}). ` +
      "ProjectionLab may have changed its export format again. Run describe_plugin_api and re-check src/normalize.ts."
  );
}
