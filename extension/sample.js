// Sample mode: the popup and mapping page on invented accounts, with nothing
// installed or connected. While it is on, ui.js sends every request here
// instead of to the background worker, so nothing can reach ProjectionLab,
// YNAB, or the companion server. Its state is cleared when the browser closes.

import { rowTotal } from "./mapping-model.js";

const KEY = "sample";
const BUDGET = "sample-budget";
const ynab = (id, name, type, balance) => ({ id, name, type, balance });
const pl = (id, name, category, currentValue) => ({ id, name, category, currentValue });

const YNAB = [
  ynab("y-checking", "Everyday Checking", "checking", 2875.4),
  ynab("y-rainy", "Rainy Day Fund", "savings", 12500),
  ynab("y-vacation", "Vacation Savings", "savings", 3150),
  ynab("y-brokerage", "Index Brokerage", "otherAsset", 43310.25),
  ynab("y-card", "Travel Card", "creditCard", -512.86),
  ynab("y-loan", "Car Loan", "autoLoan", -8840),
];
const PL = [
  pl("checking", "Everyday Checking", "savings", 3200),
  pl("rainy", "Rainy Day Fund", "savings", 15000),
  pl("brokerage", "Index Fund Brokerage", "investment", 42000),
  pl("retire", "Example 401(k)", "investment", 88000),
  pl("card", "Travel Card", "debt", 640),
  pl("loan", "Car Loan", "debt", 9100),
];
const pair = (ynabAccountId, projectionlabAccountId) => ({ ynabAccountId, projectionlabAccountId });
const SUGGESTIONS = [pair("y-checking", "checking"), pair("y-rainy", "rainy"), pair("y-brokerage", "brokerage"), pair("y-card", "card"), pair("y-loan", "loan")];

export const newSample = () => ({ entries: SUGGESTIONS, balances: Object.fromEntries(PL.map((a) => [a.id, a.currentValue])) });

/** Answers one request. Returns the reply and the state to keep. */
export function answerSample(state, op, params = {}) {
  const accounts = PL.map((a) => ({ ...a, currentValue: state.balances[a.id] }));
  const changes = accounts.flatMap((account) => {
    const ynabIds = state.entries.filter((e) => e.projectionlabAccountId === account.id).map((e) => e.ynabAccountId);
    const after = rowTotal({ account, ynabIds }, YNAB);
    if (after === null || after === account.currentValue) return [];
    return [{ id: account.id, account: account.name, before: account.currentValue, after, change: Math.round((after - account.currentValue) * 100) / 100 }];
  });
  switch (op) {
    case "ynab.load":
      return {
        state,
        result: {
          budgets: [{ id: BUDGET, name: "Example Household" }],
          budgetId: BUDGET,
          ynabAccounts: YNAB,
          projectionlabAccounts: accounts,
          mapping: { budgetId: BUDGET, entries: state.entries },
          suggestions: SUGGESTIONS,
        },
      };
    case "ynab.save":
      return { state: { ...state, entries: params.entries }, result: { saved: true } };
    case "ynab.preview": {
      if (!state.entries.length) return { state, result: { needsMapping: true } };
      const used = new Set(state.entries.map((e) => e.ynabAccountId));
      const unmappedYnabAccounts = YNAB.filter((a) => !used.has(a.id)).map((a) => a.name);
      return { state, result: { changes, unmappedYnabAccounts, confirm_id: "sample" } };
    }
    case "ynab.apply":
      return {
        state: { ...state, balances: { ...state.balances, ...Object.fromEntries(changes.map((c) => [c.id, c.after])) } },
        result: { applied: changes.length, results: changes.map((c) => ({ account: c.account, status: "ok" })) },
      };
    default:
      throw new Error("Unknown request.");
  }
}

const read = async () => (await chrome.storage.session.get(KEY))[KEY];
export const sampleOn = async () => Boolean(await read());
export const startSample = () => chrome.storage.session.set({ [KEY]: newSample() });
export const stopSample = () => chrome.storage.session.remove(KEY);

export async function askSample(op, params) {
  const { state, result } = answerSample(await read(), op, params);
  await chrome.storage.session.set({ [KEY]: state });
  return result;
}
