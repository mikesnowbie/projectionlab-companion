import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, statSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const home = mkdtempSync(join(tmpdir(), "plc-tools-"));
process.env.PROJECTIONLAB_COMPANION_HOME = home;
process.env.PROJECTIONLAB_COMPANION_QUIET = "1";

const { registerTools } = await import("../dist/tools.js");
const { Session } = await import("../dist/session.js");
const { snapshotDir } = await import("../dist/snapshots.js");
const { FakeBridge } = await import("../demo/fakes.mjs");

// ── synthetic fixtures: invented names, round numbers, implausible years ──────
const API_KEY = "fake-plugin-key-for-tests";

function plExport() {
  return {
    schema: 1,
    exportedAt: 4102444800000, // 2100-01-01
    documents: {
      currentFinances: {
        accounts: {
          brokerage: { id: "brokerage", kind: "account", type: "taxable", name: "Example Brokerage", order: 0, balance: 10000, notes: "private note" },
          rainy: { id: "rainy", kind: "account", type: "savings", name: "Rainy Day Fund", order: 1, balance: 2000 },
          card: { id: "card", kind: "account", type: "credit-card", name: "Example Card", order: 2, balance: 300 },
          house: { id: "house", kind: "real-asset", type: "real-estate", name: "Imaginary House", order: 3, value: 100000 },
        },
        household: { people: { me: { name: "Test Person", birthYear: 2150 } } },
      },
      plans: [
        { id: "p1", name: "Plan Alpha", variables: { inflation: 3, investmentReturn: 6 } },
        { id: "p2", name: "Plan Beta", variables: { inflation: 2 } },
      ],
      settings: { plugins: { apiKey: API_KEY } },
      accountHistory: {},
    },
  };
}

const YNAB_TOKEN = "fake-ynab-token";
let ynabAccounts;
function fakeYnabFetch(url, init) {
  assert.equal(init.headers.Authorization, `Bearer ${YNAB_TOKEN}`);
  const u = new URL(url);
  let data;
  if (u.pathname === "/v1/budgets") data = { budgets: [{ id: "budget-1", name: "Example Budget" }] };
  else if (/^\/v1\/budgets\/[^/]+\/accounts$/.test(u.pathname)) data = { accounts: ynabAccounts };
  else return Promise.resolve(new Response("{}", { status: 404 }));
  return Promise.resolve(new Response(JSON.stringify({ data }), { status: 200 }));
}

function setup({ requireConfirm = true } = {}) {
  const handlers = {};
  const server = { registerTool: (name, _schema, handler) => (handlers[name] = handler) };
  const bridge = new FakeBridge(plExport(), API_KEY);
  registerTools(server, bridge, new Session(), API_KEY, { requireConfirm, ynabFetch: fakeYnabFetch, ynabToken: () => YNAB_TOKEN });
  const call = async (name, args = {}) => {
    const r = await handlers[name](args);
    return { ...r, body: r.structuredContent, text: r.content.map((c) => c.text).join("\n") };
  };
  return { bridge, call, handlers };
}

beforeEach(() => {
  rmSync(join(home, "snapshots"), { recursive: true, force: true });
  rmSync(join(home, "ynab-mapping.json"), { force: true });
  ynabAccounts = [
    { id: "y-brokerage", name: "Example Brokerage", type: "otherAsset", on_budget: false, balance: 12_500_000, closed: false, deleted: false },
    { id: "y-card", name: "Example Card", type: "creditCard", on_budget: true, balance: -450_000, closed: false, deleted: false },
    { id: "y-cash-1", name: "Rainy Day Savings", type: "savings", on_budget: true, balance: 1_000_000, closed: false, deleted: false },
    { id: "y-cash-2", name: "Rainy Day Checking", type: "checking", on_budget: true, balance: 1_500_000, closed: false, deleted: false },
    { id: "y-old", name: "Closed Account", type: "checking", on_budget: true, balance: 0, closed: true, deleted: false },
  ];
});

const balanceOf = (bridge, id) => bridge.raw.documents.currentFinances.accounts[id].balance;

test("a write without confirm_id only previews", async () => {
  const { bridge, call } = setup();
  const r = await call("update_account_balance", { account_name: "Example Brokerage", new_balance: 11000 });
  assert.equal(r.body.preview, true);
  assert.match(r.body.confirm_id, /^bal-/);
  assert.deepEqual(r.body.changes.map((c) => [c.before, c.after, c.change]), [[10000, 11000, 1000]]);
  assert.equal(balanceOf(bridge, "brokerage"), 10000);
  assert.equal(bridge.calls.includes("updateAccountValues"), false);
});

test("applying with the preview's confirm_id snapshots, writes, and verifies", async () => {
  const { bridge, call } = setup();
  const { body: preview } = await call("update_account_balance", { account_name: "Example Brokerage", new_balance: 11000 });
  const r = await call("update_account_balance", { account_name: "Example Brokerage", new_balance: 11000, confirm_id: preview.confirm_id });
  assert.equal(r.body.success, true);
  assert.equal(r.body.before, 10000);
  assert.equal(r.body.after, 11000);
  assert.equal(balanceOf(bridge, "brokerage"), 11000);
  assert.ok(r.body.snapshot);
});

test("a confirm_id goes stale if ProjectionLab changed after the preview", async () => {
  const { bridge, call } = setup();
  const { body: preview } = await call("update_account_balance", { account_name: "Example Brokerage", new_balance: 11000 });
  bridge.raw.documents.currentFinances.accounts.brokerage.balance = 10500; // edited in the app meanwhile
  const r = await call("update_account_balance", { account_name: "Example Brokerage", new_balance: 11000, confirm_id: preview.confirm_id });
  assert.equal(r.isError, true);
  assert.match(r.text, /no longer matches/);
  assert.equal(balanceOf(bridge, "brokerage"), 10500);
});

test("a confirm_id cannot be reused for different arguments", async () => {
  const { bridge, call } = setup();
  const { body: preview } = await call("update_account_balance", { account_name: "Example Brokerage", new_balance: 11000 });
  const r = await call("update_account_balance", { account_name: "Example Brokerage", new_balance: 99000, confirm_id: preview.confirm_id });
  assert.equal(r.isError, true);
  assert.equal(balanceOf(bridge, "brokerage"), 10000);
});

test("CLI mode applies directly, as scripts with their own confirmation expect", async () => {
  const { bridge, call } = setup({ requireConfirm: false });
  const r = await call("update_account_balance", { account_name: "Example Brokerage", new_balance: 11000 });
  assert.equal(r.body.success, true);
  assert.equal(balanceOf(bridge, "brokerage"), 11000);
});

test("a write that resolves but does not land is reported as failed", async () => {
  const { bridge, call } = setup({ requireConfirm: false });
  bridge.dropWrites = true;
  const r = await call("update_account_balance", { account_name: "Example Brokerage", new_balance: 11000 });
  assert.equal(r.isError, true);
  assert.match(r.text, /did not take effect/);
});

test("real assets are written through `value`", async () => {
  const { bridge, call } = setup({ requireConfirm: false });
  await call("update_account_balance", { account_name: "Imaginary House", new_balance: 120000 });
  assert.equal(bridge.raw.documents.currentFinances.accounts.house.value, 120000);
});

test("batch update refuses ambiguous names and writes nothing", async () => {
  const { bridge, call } = setup({ requireConfirm: false });
  const r = await call("update_account_balances", { updates: [{ account_name: "Example", new_balance: 1 }, { account_name: "Rainy Day Fund", new_balance: 2 }] });
  assert.equal(r.body.success, false);
  assert.match(r.body.errors[0], /ambiguous/);
  assert.equal(bridge.calls.includes("updateAccountValues"), false);
});

test("plan edit refuses if any plan changed after the preview", async () => {
  const { bridge, call } = setup();
  const { body: preview } = await call("update_plan_assumption", { plan_name: "Plan Alpha", assumption_key: "inflation", new_value: 4 });
  assert.equal(preview.preview, true);
  bridge.raw.documents.plans[1].variables.inflation = 2.5; // the other plan was saved in the app
  const r = await call("update_plan_assumption", { plan_name: "Plan Alpha", assumption_key: "inflation", new_value: 4, confirm_id: preview.confirm_id });
  assert.equal(r.isError, true);
  assert.equal(bridge.raw.documents.plans[0].variables.inflation, 3);
  assert.equal(bridge.raw.documents.plans[1].variables.inflation, 2.5); // not overwritten
});

test("plan edit applies with a fresh confirm_id and keeps the other plans", async () => {
  const { bridge, call } = setup();
  const { body: preview } = await call("update_plan_assumption", { plan_name: "Plan Alpha", assumption_key: "inflation", new_value: 4 });
  const r = await call("update_plan_assumption", { plan_name: "Plan Alpha", assumption_key: "inflation", new_value: 4, confirm_id: preview.confirm_id });
  assert.equal(r.body.success, true);
  assert.equal(bridge.raw.documents.plans[0].variables.inflation, 4);
  assert.equal(bridge.raw.documents.plans[1].name, "Plan Beta");
});

test("snapshots are owner-only and never contain the API key", async () => {
  const { call } = setup({ requireConfirm: false });
  const r = await call("update_account_balance", { account_name: "Example Brokerage", new_balance: 11000 });
  const file = join(snapshotDir(), r.body.snapshot);
  if (process.platform !== "win32") assert.equal(statSync(file).mode & 0o777, 0o600);
  const text = readFileSync(file, "utf8");
  assert.equal(text.includes(API_KEY), false);
  assert.match(text, /\[REDACTED\]/);
});

test("rollback previews, then restores the values from before a write", async () => {
  const { bridge, call } = setup();
  const p1 = await call("update_account_balance", { account_name: "Rainy Day Fund", new_balance: 2500 });
  const w = await call("update_account_balance", { account_name: "Rainy Day Fund", new_balance: 2500, confirm_id: p1.body.confirm_id });
  assert.equal(balanceOf(bridge, "rainy"), 2500);

  const list = await call("list_snapshots", {});
  assert.equal(list.body.snapshots[0].name, w.body.snapshot);

  const preview = await call("rollback", { snapshot: w.body.snapshot, scope: "accounts" });
  assert.deepEqual(preview.body.accountChanges.map((c) => [c.account, c.before, c.after]), [["Rainy Day Fund", 2500, 2000]]);
  const done = await call("rollback", { snapshot: w.body.snapshot, scope: "accounts", confirm_id: preview.body.confirm_id });
  assert.equal(done.body.success, true);
  assert.equal(balanceOf(bridge, "rainy"), 2000);
});

test("rollback refuses names that try to leave the snapshot folder", async () => {
  const { call } = setup();
  const r = await call("rollback", { snapshot: "../ynab-mapping.json", scope: "accounts" });
  assert.equal(r.isError, true);
});

test("get_account never returns free-text notes", async () => {
  const { call } = setup();
  const r = await call("get_account", { account_name: "Example Brokerage" });
  assert.equal("notes" in r.body.account, false);
});

// ── YNAB sync ────────────────────────────────────────────────────────────────

test("YNAB: list skips closed accounts and converts milliunits", async () => {
  const { call } = setup();
  const r = await call("ynab_list_accounts", {});
  assert.equal(r.body.accounts.some((a) => a.name === "Closed Account"), false);
  assert.equal(r.body.accounts.find((a) => a.id === "y-card").balance, -450);
});

test("YNAB: suggestions are one-to-one by name and save nothing", async () => {
  const { call } = setup();
  const r = await call("suggest_ynab_mapping", {});
  const pairs = Object.fromEntries(r.body.suggestions.map((s) => [s.ynabAccountId, s.projectionlabAccountId]));
  assert.equal(pairs["y-brokerage"], "brokerage");
  assert.equal(pairs["y-card"], "card");
  assert.equal((await call("get_ynab_mapping")).body.mapping, null);
});

async function mapAll(call) {
  return call("set_ynab_mapping", {
    budget_id: "budget-1",
    entries: [
      { ynab_account_id: "y-brokerage", projectionlab_account_id: "brokerage" },
      { ynab_account_id: "y-card", projectionlab_account_id: "card" },
      { ynab_account_id: "y-cash-1", projectionlab_account_id: "rainy" },
      { ynab_account_id: "y-cash-2", projectionlab_account_id: "rainy" },
    ],
  });
}

test("YNAB: mapping is validated, saved owner-only, and keyed by id", async () => {
  const { call } = setup();
  const bad = await call("set_ynab_mapping", { entries: [{ ynab_account_id: "y-old", projectionlab_account_id: "nope" }] });
  assert.equal(bad.body.saved, false);
  assert.equal(bad.body.problems.length, 2);
  const ok = await mapAll(call);
  assert.equal(ok.body.saved, true);
  if (process.platform !== "win32") assert.equal(statSync(ok.body.file).mode & 0o777, 0o600);
});

test("YNAB: sync previews summed balances and flips liability signs", async () => {
  const { bridge, call } = setup();
  await mapAll(call);
  const r = await call("sync_ynab_balances", {});
  assert.equal(r.body.preview, true);
  const after = Object.fromEntries(r.body.changes.map((c) => [c.id, c.after]));
  assert.deepEqual(after, { brokerage: 12500, card: 450, rainy: 2500 });
  assert.equal(balanceOf(bridge, "brokerage"), 10000);
});

test("YNAB: sync applies with confirm_id and verifies", async () => {
  const { bridge, call } = setup();
  await mapAll(call);
  const { body: preview } = await call("sync_ynab_balances", {});
  const r = await call("sync_ynab_balances", { confirm_id: preview.confirm_id });
  assert.equal(r.body.success, true);
  assert.equal(r.body.applied, 3);
  assert.equal(balanceOf(bridge, "card"), 450);
  assert.equal(balanceOf(bridge, "rainy"), 2500);
});

test("YNAB: a balance that moves in YNAB after the preview makes the confirm_id stale", async () => {
  const { bridge, call } = setup();
  await mapAll(call);
  const { body: preview } = await call("sync_ynab_balances", {});
  ynabAccounts[0].balance = 13_000_000;
  const r = await call("sync_ynab_balances", { confirm_id: preview.confirm_id });
  assert.equal(r.isError, true);
  assert.equal(balanceOf(bridge, "brokerage"), 10000);
});

test("YNAB: a rejected token is reported without echoing it", async () => {
  const handlers = {};
  const server = { registerTool: (name, _s, h) => (handlers[name] = h) };
  registerTools(server, new FakeBridge(plExport(), API_KEY), new Session(), API_KEY, {
    requireConfirm: true,
    ynabToken: () => YNAB_TOKEN,
    ynabFetch: () => Promise.resolve(new Response("{}", { status: 401 })),
  });
  const r = await handlers.ynab_list_accounts({});
  const text = r.content[0].text;
  assert.match(text, /rejected the access token/);
  assert.equal(text.includes(YNAB_TOKEN), false);
});
