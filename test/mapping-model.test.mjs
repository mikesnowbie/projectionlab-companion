import { test } from "node:test";
import assert from "node:assert/strict";
import { fillSuggestions, groupRows, optionsFor, rowTotal, startMapping, toEntries, unusedYnab } from "../extension/mapping-model.js";

const pl = [
  { id: "rainy", name: "Rainy Day Fund", category: "savings", currentValue: 2000 },
  { id: "card", name: "Example Card", category: "debt", currentValue: 300 },
];
const ynab = [
  { id: "y1", name: "Savings A", balance: 1000.1 },
  { id: "y2", name: "Savings B", balance: 500.2 },
  { id: "y3", name: "Card", balance: -450 },
];
const pair = (ynabAccountId, projectionlabAccountId) => ({ ynabAccountId, projectionlabAccountId });
const data = (over = {}) => ({ budgetId: "b1", ynabAccounts: ynab, projectionlabAccounts: pl, mapping: null, suggestions: [pair("y3", "card")], ...over });

test("with nothing saved, the page starts from suggestions and says so", () => {
  const s = startMapping(data());
  assert.equal(s.suggested, true);
  assert.deepEqual(toEntries(s.rows), [pair("y3", "card")]);
});

test("a saved mapping wins over suggestions, and pairs whose account is gone are reported", () => {
  const entries = [pair("y1", "rainy"), pair("y2", "rainy"), pair("closed", "card")];
  const s = startMapping(data({ mapping: { budgetId: "b1", entries } }));
  assert.equal(s.suggested, false);
  assert.deepEqual(toEntries(s.rows), entries.slice(0, 2));
  assert.deepEqual(s.dropped, [entries[2]]);
});

test("a mapping saved for another budget is not shown as this budget's", () => {
  const s = startMapping(data({ mapping: { budgetId: "b2", entries: [pair("y1", "rainy")] } }));
  assert.equal(s.suggested, true);
});

test("a YNAB account used in one dropdown is disabled in every other", () => {
  const { rows } = startMapping(data());
  assert.equal(optionsFor(rows, "", ynab).find((o) => o.value === "y3").disabled, true);
  assert.equal(optionsFor(rows, "y3", ynab).find((o) => o.value === "y3").disabled, false);
  assert.deepEqual(unusedYnab(rows, ynab).map((a) => a.id), ["y1", "y2"]);
});

test("totals add several YNAB accounts and flip the sign for debts", () => {
  const { rows } = startMapping(data({ mapping: { budgetId: "b1", entries: [pair("y1", "rainy"), pair("y2", "rainy"), pair("y3", "card")] } }));
  assert.equal(rowTotal(rows[0], ynab), 1500.3);
  assert.equal(rowTotal(rows[1], ynab), 450);
  assert.equal(rowTotal({ account: pl[0], ynabIds: [""] }, ynab), null);
});

test("filling in suggestions never replaces a choice or reuses an account", () => {
  const rows = [{ account: pl[0], ynabIds: ["y3"] }, { account: pl[1], ynabIds: [""] }];
  assert.equal(fillSuggestions(rows, [pair("y1", "rainy"), pair("y3", "card")]), 0);
  assert.equal(fillSuggestions(rows, [pair("y2", "card")]), 1);
  assert.deepEqual(toEntries(rows), [pair("y3", "rainy"), pair("y2", "card")]);
});

test("accounts are grouped, and an unknown category is still shown", () => {
  const rows = [...pl, { id: "x", name: "Odd", category: "new-kind" }].map((account) => ({ account, ynabIds: [] }));
  assert.deepEqual(groupRows(rows).map((g) => g.title), ["Savings", "Debts", "Other"]);
});
