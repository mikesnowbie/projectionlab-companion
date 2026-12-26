import { test } from "node:test";
import assert from "node:assert/strict";
import { normalizeExport, resolveCurrentValue, writeFieldFor, flattenHistory, categoryOfV5, UnrecognizedExportError } from "../dist/normalize.js";
import { Session } from "../dist/session.js";

// Synthetic fixtures: the structure of a ProjectionLab 5 export, with invented names, round numbers, and impossible years.
const v5 = {
  schema: 5,
  exportedAt: 4102444800000,
  documents: {
    currentFinances: {
      schema: 2,
      accounts: {
        "a-2": { id: "a-2", kind: "real-asset", type: "real-estate", name: "House", owner: "joint", order: 1, value: 400000, purchasePrice: 300000 },
        "a-1": { id: "a-1", kind: "account", type: "roth-ira", name: "Roth IRA", owner: "me", order: 0, balance: 12000, costBasis: 1000 },
        "a-3": { id: "a-3", kind: "account", type: "savings", name: "Cash", owner: "joint", order: 2, balance: 500 },
        "a-4": { id: "a-4", kind: "account", type: "mortgage", name: "Loan", owner: "joint", order: 3, balance: 9000 },
      },
      household: {
        partnerStatus: "partner",
        people: {
          me: { id: "me", name: "Test Person A", birthYear: 2150, birthMonth: 3, lifeExpectancy: 97, color: "x", icon: "y", character: { hair: "z" } },
          spouse: { id: "spouse", name: "Test Person B", birthYear: 2152, birthMonth: 8, lifeExpectancy: 94 },
        },
      },
      location: { country: "US", state: "ZZ" },
    },
    plans: [{ id: "p1", name: "Plan One", variables: { inflation: 3 } }],
    settings: { seenVersion: "5.0.0" },
    accountHistory: {
      "a-1": { 2101: { balance: { "2101-03-21": 10, "2101-11-11": 12 } }, 2100: { balance: { "2100-12-31": 8 } } },
    },
  },
};

test("V5 export: accounts, categories, ordering", () => {
  const n = normalizeExport(v5);
  assert.equal(n.format, "v5-documents");
  assert.deepEqual(n.accounts.map((a) => a.name), ["Roth IRA", "House", "Cash", "Loan"]);
  const by = Object.fromEntries(n.accounts.map((a) => [a.name, a]));
  assert.equal(by["Roth IRA"]._category, "investment");
  assert.equal(by["House"]._category, "asset");
  assert.equal(by["Cash"]._category, "savings");
  assert.equal(by["Loan"]._category, "debt");
});

test("V5 export: current value and write field depend on kind", () => {
  const by = Object.fromEntries(normalizeExport(v5).accounts.map((a) => [a.name, a]));
  assert.equal(resolveCurrentValue(by["Roth IRA"]), 12000);
  assert.equal(resolveCurrentValue(by["House"]), 400000); // `value`, not purchasePrice
  assert.equal(writeFieldFor(by["House"]), "value");
  assert.equal(writeFieldFor(by["Roth IRA"]), "balance");
});

test("V5 export: household drops avatar cosmetics, keeps ages", () => {
  const h = normalizeExport(v5).household;
  assert.equal(h.people.me.birthYear, 2150);
  assert.equal(h.people.spouse.lifeExpectancy, 94);
  assert.equal("character" in h.people.me, false);
  assert.equal(h.location.state, "ZZ");
});

test("V5 export: account history is flattened and sorted across years", () => {
  const n = normalizeExport(v5);
  assert.deepEqual(n.accountHistory["a-1"].map((p) => p.date), ["2100-12-31", "2101-03-21", "2101-11-11"]);
  assert.deepEqual(flattenHistory(undefined), []);
});

test("V4 export is rejected with a clear message", () => {
  const v4 = { today: { investmentAccounts: [] }, plans: [], progress: {}, settings: {} };
  assert.throws(() => normalizeExport(v4), /V4 export/);
});

test("unrecognized export shape fails loudly instead of returning empty data", () => {
  assert.throws(() => normalizeExport({ something: 1 }), UnrecognizedExportError);
  assert.throws(() => normalizeExport(null), UnrecognizedExportError);
});

test("Session: exact name beats substring; plans found in V5 documents", () => {
  const s = new Session();
  s.set({ ...v5, documents: { ...v5.documents, currentFinances: { ...v5.documents.currentFinances, accounts: {
    h: { id: "h", kind: "real-asset", type: "real-estate", name: "House", value: 1, order: 0 },
    hi: { id: "hi", kind: "real-asset", type: "other", name: "House Insurance", value: 2, order: 1 },
  } } } });
  assert.equal(s.findAccounts("house").length, 1);
  assert.equal(s.findAccounts("insur").length, 1);
  assert.equal(s.getPlans()[0].name, "Plan One");
});

test("categoryOfV5 handles unseen kinds conservatively", () => {
  assert.equal(categoryOfV5({ kind: "account", type: "brokerage" }), "investment");
  assert.equal(categoryOfV5({ kind: "debt", type: "x" }), "debt");
});
