// The mapping page's logic, with no DOM or chrome.* calls so it can be tested in Node.
//
// A row is one ProjectionLab account: { account, ynabIds: [] }. Each id in
// ynabIds is one dropdown; "" is a dropdown nobody has chosen yet.

const usd = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });

export function money(n) {
  return usd.format(Math.abs(n) < 0.005 ? 0 : n);
}

export function signedMoney(n) {
  return n > 0.005 ? `+${money(n)}` : money(n);
}

/**
 * Start from the saved mapping, or from name suggestions when nothing is saved
 * for this budget. Saved pairs whose account is gone are left out and listed
 * in `dropped`, so the page can say so before the user saves.
 */
export function startMapping(data) {
  const saved = data.mapping?.budgetId === data.budgetId ? data.mapping.entries : [];
  const suggested = saved.length === 0;
  const ynabIds = new Set(data.ynabAccounts.map((a) => a.id));
  const plIds = new Set(data.projectionlabAccounts.map((a) => a.id));
  const kept = [];
  const dropped = [];
  for (const e of suggested ? data.suggestions : saved) {
    (ynabIds.has(e.ynabAccountId) && plIds.has(e.projectionlabAccountId) ? kept : dropped).push(e);
  }
  const rows = data.projectionlabAccounts.map((account) => ({
    account,
    ynabIds: kept.filter((e) => e.projectionlabAccountId === account.id).map((e) => e.ynabAccountId),
  }));
  return { rows, dropped, suggested: suggested && kept.length > 0 };
}

/** Fill only empty rows, only with YNAB accounts nobody uses yet. Returns how many were filled. */
export function fillSuggestions(rows, suggestions) {
  const used = new Set(rows.flatMap((r) => r.ynabIds));
  let filled = 0;
  for (const s of suggestions) {
    const row = rows.find((r) => r.account.id === s.projectionlabAccountId);
    if (!row || row.ynabIds.some(Boolean) || used.has(s.ynabAccountId)) continue;
    row.ynabIds = [s.ynabAccountId];
    used.add(s.ynabAccountId);
    filled++;
  }
  return filled;
}

/** Choices for one dropdown. A YNAB account used elsewhere is shown but disabled, so it is never counted twice. */
export function optionsFor(rows, current, ynabAccounts) {
  const usedBy = new Map(rows.flatMap((r) => r.ynabIds.filter(Boolean).map((id) => [id, r.account.name])));
  return ynabAccounts.map((a) => {
    const taken = a.id !== current && usedBy.has(a.id);
    return {
      value: a.id,
      label: taken ? `${a.name} (used by ${usedBy.get(a.id)})` : `${a.name}, ${money(a.balance)}`,
      disabled: taken,
    };
  });
}

/** What a sync would write for this row today, or null if nothing feeds it. Same rule as syncTargets() on the server. */
export function rowTotal(row, ynabAccounts) {
  const picked = ynabAccounts.filter((a) => row.ynabIds.includes(a.id));
  if (picked.length === 0) return null;
  const total = picked.reduce((n, a) => n + a.balance, 0);
  return Math.round((row.account.category === "debt" ? -total : total) * 100) / 100;
}

export function toEntries(rows) {
  return rows.flatMap((r) =>
    r.ynabIds.filter(Boolean).map((ynabAccountId) => ({ ynabAccountId, projectionlabAccountId: r.account.id }))
  );
}

export function unusedYnab(rows, ynabAccounts) {
  const used = new Set(rows.flatMap((r) => r.ynabIds));
  return ynabAccounts.filter((a) => !used.has(a.id));
}

const GROUPS = [
  ["savings", "Savings"],
  ["investment", "Investments"],
  ["asset", "Real assets"],
  ["debt", "Debts"],
];

export function groupRows(rows) {
  const known = new Set(GROUPS.map(([key]) => key));
  return [...GROUPS, ["other", "Other"]]
    .map(([key, title]) => ({
      title,
      rows: rows.filter((r) => (key === "other" ? !known.has(r.account.category) : r.account.category === key)),
    }))
    .filter((g) => g.rows.length > 0);
}
