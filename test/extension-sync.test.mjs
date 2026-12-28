// The real background worker, bridge, and request handler talking over a real
// socket. Only chrome.*, ProjectionLab, and YNAB are stand-ins.
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import WebSocket from "ws";
import { FakeBridge, demoExport, demoYnabAccounts, fakeYnab } from "../demo/fakes.mjs";

const home = mkdtempSync(join(tmpdir(), "plc-sync-"));
process.env.PROJECTIONLAB_COMPANION_HOME = home;
process.env.PROJECTIONLAB_COMPANION_QUIET = "1";
const { ExtensionBridge } = await import("../dist/extension-bridge.js");
const { createRequestHandler } = await import("../dist/companion-requests.js");

const PAIRING = "test-pairing-code-0123456789abcdefghijklmnop";
const API_KEY = "fake-plugin-key-for-tests";
const YNAB_TOKEN = "fake-ynab-token";
const PAGE = "chrome-extension://demo-extension/";

let bridge, page, ynabAccounts, onMessage;
const stored = { local: {}, session: {} };
const changeListeners = [];

function storageArea(name) {
  return {
    get: async () => ({ ...stored[name] }),
    set: async (values) => {
      const changes = Object.fromEntries(Object.entries(values).map(([k, newValue]) => [k, { newValue }]));
      Object.assign(stored[name], values);
      for (const l of changeListeners) l(changes, name);
    },
  };
}
const tab = { asleep: false, waiting: [], calls: 0, onActivate() {} };
const event = () => ({ addListener() {} });

/** Send a message the way an extension page does. Resolves undefined if the worker ignores the sender. */
function send(msg, sender = { id: "demo-extension", url: `${PAGE}popup.html` }) {
  return new Promise((resolve) => onMessage(msg, sender, resolve) || resolve(undefined));
}
const ask = (op, params) => send({ type: "ask-server", op, params });

before(async () => {
  const port = 39_700 + Math.floor(Math.random() * 200);
  bridge = new ExtensionBridge(port, { pairingToken: PAIRING });
  await bridge.ready();
  stored.local = { pairingToken: PAIRING, bridgePort: port, allowEdits: false };

  globalThis.WebSocket = WebSocket;
  globalThis.chrome = {
    storage: { local: storageArea("local"), session: storageArea("session"), onChanged: { addListener: (l) => changeListeners.push(l) } },
    action: { setBadgeText: async () => {}, setBadgeBackgroundColor: async () => {} },
    alarms: { create() {}, onAlarm: event() },
    tabs: { query: async () => [{ id: 1, active: true }], update: async () => tab.onActivate(), onUpdated: event() },
    scripting: { executeScript: async ({ args: callArgs }) => {
      if (tab.asleep) return new Promise((r) => tab.waiting.push(r));
      if (!callArgs) return [{ result: true }];
      const [method, args] = callArgs;
      tab.calls++;
      return [{ result: await page.execute(method, args).then((value) => ({ value }), (e) => ({ error: e.message })) }];
    } },
    runtime: {
      id: "demo-extension",
      getURL: (p) => PAGE + p,
      getManifest: () => ({ version: "0.0.0" }),
      onInstalled: event(),
      onStartup: event(),
      onMessage: { addListener: (l) => (onMessage = l) },
    },
  };
  await import("../extension/background.js");
});

after(async () => {
  await chrome.storage.local.set({ pairingToken: "" }); // the worker closes its socket and stops retrying
  await bridge.close();
});

beforeEach(async () => {
  rmSync(join(home, "ynab-mapping.json"), { force: true });
  page = new FakeBridge(demoExport(), API_KEY);
  ynabAccounts = demoYnabAccounts();
  const budgets = [
    { id: "old-budget", name: "Old", last_modified_on: "2099-01-01" },
    { id: "demo-budget", name: "Example Household", last_modified_on: "2100-01-01" },
  ];
  bridge.setRequestHandler(createRequestHandler(bridge, API_KEY, { ynabToken: () => YNAB_TOKEN, ynabFetch: fakeYnab({ token: YNAB_TOKEN, budgets, accounts: () => ynabAccounts }) }));
  await chrome.storage.local.set({ allowEdits: true });
});

const balance = (id) => page.raw.documents.currentFinances.accounts[id].balance;
const entries = [
  { ynabAccountId: "y-rainy", projectionlabAccountId: "rainy" },
  { ynabAccountId: "y-vacation", projectionlabAccountId: "rainy" },
  { ynabAccountId: "y-card", projectionlabAccountId: "card" },
];
const saveMapping = () => ask("ynab.save", { budgetId: "demo-budget", entries });

test("the mapping page loads accounts, a real budget id, and suggestions, but no secrets", async () => {
  const { result } = await ask("ynab.load");
  assert.equal(result.budgetId, "demo-budget");
  assert.equal(result.mapping, null);
  assert.equal(result.projectionlabAccounts.length, 7);
  assert.ok(result.suggestions.some((s) => s.ynabAccountId === "y-card" && s.projectionlabAccountId === "card"));
  const text = JSON.stringify(result);
  for (const secret of [API_KEY, YNAB_TOKEN, PAIRING]) assert.equal(text.includes(secret), false);
});

test("map, preview, and apply from the extension, with no assistant involved", async () => {
  assert.deepEqual((await ask("ynab.preview")).result, { needsMapping: true });
  assert.equal((await saveMapping()).result.saved, true);
  assert.equal((await ask("ynab.load")).result.mapping.entries.length, 3);

  const { result: preview } = await ask("ynab.preview");
  assert.deepEqual(preview.changes.map((c) => [c.id, c.after]), [["rainy", 15650], ["card", 512.86]]);
  assert.equal(balance("rainy"), 15000);

  const { result: applied } = await ask("ynab.apply", { confirmId: preview.confirm_id });
  assert.equal(applied.success, true);
  assert.equal(applied.applied, 2);
  assert.ok(existsSync(join(home, "snapshots", applied.snapshot)));
  assert.equal(balance("rainy"), 15650);
  assert.equal(balance("card"), 512.86);
  assert.equal(stored.session.lastSync.text, "2 of 2 updated.");
});

test("apply refuses if YNAB moved after the preview, and says so plainly", async () => {
  await saveMapping();
  const { result: preview } = await ask("ynab.preview");
  ynabAccounts[1].balance += 5000;
  const r = await ask("ynab.apply", { confirmId: preview.confirm_id });
  assert.match(r.error, /changed since this preview/);
  assert.equal(balance("rainy"), 15000);
});

test("apply without a confirmation is an error, not a preview or a write", async () => {
  await saveMapping();
  assert.match((await ask("ynab.apply", {})).error, /Bad confirmation/);
  assert.equal(page.calls.includes("updateAccountValues"), false);
});

test("Allow edits off blocks a sync from the popup too", async () => {
  await saveMapping();
  const { result: preview } = await ask("ynab.preview");
  await chrome.storage.local.set({ allowEdits: false });
  const { result } = await ask("ynab.apply", { confirmId: preview.confirm_id });
  assert.equal(result.success, false);
  assert.match(result.results[0].error, /Allow edits/);
  assert.equal(page.calls.includes("updateAccountValues"), false);
});

test("an empty mapping can be saved, which turns syncing off", async () => {
  await saveMapping();
  assert.equal((await ask("ynab.save", { budgetId: "demo-budget", entries: [] })).result.saved, true);
  assert.deepEqual((await ask("ynab.preview")).result, { needsMapping: true });
});

test("bad mappings are refused and the saved one is kept", async () => {
  await saveMapping();
  const twice = await ask("ynab.save", { budgetId: "demo-budget", entries: [entries[0], { ...entries[0], projectionlabAccountId: "card" }] });
  assert.equal(twice.result.saved, false);
  assert.match((await ask("ynab.save", { budgetId: "../x", entries })).error, /Bad budget id/);
  assert.match((await ask("ynab.save", { budgetId: "demo-budget", entries: [{}] })).error, /Bad YNAB account id/);
  assert.equal(JSON.parse(readFileSync(join(home, "ynab-mapping.json"))).entries.length, 3);
});

test("only the extension's own pages are heard, and only for listed requests", async () => {
  const msg = { type: "ask-server", op: "ynab.load" };
  assert.equal(await send(msg, { id: "demo-extension", url: "https://app.projectionlab.com/" }), undefined);
  assert.equal(await send(msg, { id: "another-extension", url: `${PAGE}popup.html` }), undefined);
  assert.match((await ask("export.everything")).error, /Unknown request/);
});

test("a sleeping ProjectionLab tab is woken before the call is sent", async () => {
  Object.assign(tab, { asleep: true, calls: 0, onActivate: () => (tab.asleep = false) });
  await bridge.execute("validateApiKey", [{ key: API_KEY }]);
  assert.equal(tab.calls, 1);
});

test("a tab that won't wake gives a clear error, and the call is never sent to it", { timeout: 25_000 }, async () => {
  Object.assign(tab, { asleep: true, calls: 0, onActivate() {} });
  try {
    await assert.rejects(bridge.execute("validateApiKey", [{ key: API_KEY }]), /tab isn't responding/);
    assert.equal(tab.calls, 0);
  } finally {
    tab.asleep = false;
  }
});

// Last, because it drops the connection.
test("if the server goes away during an apply, the user is told some changes may have landed", async () => {
  bridge.setRequestHandler(() => new Promise(() => {}));
  const waiting = ask("ynab.apply", { confirmId: "x" });
  await new Promise((r) => setTimeout(r, 50));
  const { bridgePort } = stored.local;
  await chrome.storage.local.set({ bridgePort }); // forces a reconnect
  assert.match((await waiting).error, /may already be updated/);
});
