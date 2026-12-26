// Sample mode must look like the real thing and must never reach it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FakeBridge, demoExport, demoYnabAccounts, fakeYnab } from "../demo/fakes.mjs";

process.env.PROJECTIONLAB_COMPANION_HOME = mkdtempSync(join(tmpdir(), "plc-sample-"));
process.env.PROJECTIONLAB_COMPANION_QUIET = "1";
const { createRequestHandler } = await import("../dist/companion-requests.js");
const { answerSample, newSample } = await import("../extension/sample.js");

test("sample replies have the same shape as the real ones", async () => {
  const real = createRequestHandler(new FakeBridge(demoExport(), "k"), "k", {
    ynabToken: () => "t",
    ynabFetch: fakeYnab({ token: "t", budgets: [{ id: "b", name: "B", last_modified_on: "2100-01-01" }], accounts: demoYnabAccounts }),
  });
  let state = newSample();
  const sample = (op, params) => {
    const r = answerSample(state, op, params);
    state = r.state;
    return r.result;
  };
  const has = (a, b, what) => { for (const k of Object.keys(a)) assert.ok(k in b, `${what}: real reply has no "${k}"`); };

  const [s, r] = [sample("ynab.load"), await real("ynab.load", {})];
  has(s, r, "load");
  has(s.ynabAccounts[0], r.ynabAccounts[0], "YNAB account");
  has(s.projectionlabAccounts[0], r.projectionlabAccounts[0], "ProjectionLab account");
  assert.deepEqual(sample("ynab.save", { entries: s.suggestions }).saved, (await real("ynab.save", { budgetId: "b", entries: r.suggestions })).saved);

  const [sp, rp] = [sample("ynab.preview"), await real("ynab.preview", {})];
  has(sp, rp, "preview");
  // Same invented accounts, so the same rules must give the same numbers.
  for (const c of sp.changes) {
    const same = rp.changes.find((x) => x.account === c.account);
    assert.deepEqual([c.before, c.after, c.change], [same.before, same.after, same.change], c.account);
  }
  const [sa, ra] = [sample("ynab.apply"), await real("ynab.apply", { confirmId: rp.confirm_id })];
  has(sa, ra, "apply");
  has(sa.results[0], ra.results[0], "apply result");
  assert.equal(sample("ynab.preview").changes.length, 0);
});

test("in sample mode nothing is sent to the background worker", async () => {
  const session = { sample: newSample() };
  globalThis.chrome = {
    storage: { session: { get: async (k) => ({ [k]: session[k] }), set: async (v) => Object.assign(session, v), remove: async (k) => delete session[k] } },
    runtime: { sendMessage: async () => ({ result: "real" }) },
  };
  const { askServer } = await import("../extension/ui.js");
  const { stopSample } = await import("../extension/sample.js");
  chrome.runtime.sendMessage = async () => assert.fail("sent a real request");
  for (const op of ["ynab.load", "ynab.preview", "ynab.apply"]) await askServer(op);
  await stopSample();
  chrome.runtime.sendMessage = async () => ({ result: "real" });
  assert.equal(await askServer("ynab.load"), "real");
});
