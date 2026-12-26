import { DEFAULT_PORT } from "./allowlist.js";
import { startSample } from "./sample.js";
import { askServer, el, showSampleBanner } from "./ui.js";
import { money, signedMoney } from "./mapping-model.js";

const $ = (id) => document.getElementById(id);
let confirmId = null;
let changeCount = 0;
// In sample mode a sync changes only the sample, so the real edit switch neither applies nor moves.
const sample = await showSampleBanner();
const mayApply = () => sample || $("allowEdits").checked;

// ── connection and the edit switch ───────────────────────────────────────────
chrome.storage.local.get(["pairingToken", "bridgePort", "allowEdits"]).then((r) => {
  if (r.pairingToken) $("pairingToken").value = r.pairingToken;
  else $("start").hidden = sample;
  $("connection").open = !r.pairingToken && !sample;
  $("connection").hidden = sample;
  $("port").value = r.bridgePort || DEFAULT_PORT;
  $("allowEdits").checked = r.allowEdits === true;
  $("allowEdits").disabled = sample;
  showApply();
});

async function showStatus() {
  const { status, lastSync } = await chrome.storage.session.get(["status", "lastSync"]);
  $("status").hidden = sample;
  if (sample) return;
  $("status").textContent = status?.detail ?? "Status unknown.";
  $("lastSync").textContent = lastSync ? `Last sync ${new Date(lastSync.at).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}: ${lastSync.text}` : "";
}
showStatus();
chrome.storage.onChanged.addListener((changes, area) => area === "session" && showStatus());

// The edit switch takes effect at once, without Save.
$("allowEdits").addEventListener("change", async () => {
  await chrome.storage.local.set({ allowEdits: $("allowEdits").checked });
  showApply();
});

$("sample").addEventListener("click", async () => {
  await startSample();
  location.reload();
});

$("save").addEventListener("click", async () => {
  const port = parseInt($("port").value, 10);
  await chrome.storage.local.set({ pairingToken: $("pairingToken").value.trim(), bridgePort: port >= 1024 && port <= 65535 ? port : DEFAULT_PORT });
  $("start").hidden = Boolean($("pairingToken").value.trim());
  $("saved").textContent = "Saved.";
  setTimeout(() => ($("saved").textContent = ""), 2500);
});

// ── YNAB sync ────────────────────────────────────────────────────────────────
function showApply() {
  $("apply").hidden = !confirmId;
  $("apply").disabled = !mayApply();
  $("apply").textContent = `Apply ${changeCount} ${changeCount === 1 ? "change" : "changes"} to ProjectionLab`;
  $("applyHint").hidden = !confirmId || mayApply();
}

function setPreview(id, count = 0) {
  confirmId = id;
  changeCount = count;
  showApply();
}

function show(...nodes) {
  $("result").replaceChildren(...nodes.filter(Boolean));
}

const message = (text, kind = "") => el("p", { class: `message ${kind}`, textContent: text });

function changesTable(changes) {
  return el(
    "div",
    { class: "scroll" },
    el(
      "table",
      {},
      el("thead", {}, el("tr", {}, el("th", { textContent: "Account" }), ...["Now", "YNAB", "Change"].map((t) => el("th", { class: "num", textContent: t })))),
      el(
        "tbody",
        {},
        ...changes.map((c) =>
          el(
            "tr",
            {},
            el("td", { textContent: c.account }),
            el("td", { class: "num", textContent: money(c.before) }),
            el("td", { class: "num", textContent: money(c.after) }),
            el("td", { class: "num", textContent: signedMoney(c.change) })
          )
        )
      )
    )
  );
}

function showPreview(r) {
  if (r.needsMapping) return show(message("No accounts are mapped yet. Choose Map accounts to start."));
  if (r.problems) return show(message(`${r.problems.join(" ")} Choose Map accounts to fix it.`, "warn"));
  // "Already matches." is a note about rows the table leaves out.
  const notes = (r.sources ?? []).filter((s) => s.note && s.note !== "Already matches.").map((s) => message(`${s.projectionlabAccount}: ${s.note}`, "warn"));
  const unmapped = r.unmappedYnabAccounts?.length ? el("p", { class: "hint", textContent: `Not mapped, so not synced: ${r.unmappedYnabAccounts.join(", ")}.` }) : null;
  if (!r.changes?.length) return show(message("Every mapped balance already matches YNAB.", "good"), ...notes, unmapped);
  show(changesTable(r.changes), ...notes, unmapped);
  setPreview(r.confirm_id, r.changes.length);
}

function showApplied(r) {
  if (!r.results) return showPreview(r); // nothing left to change, or the mapping broke since the preview
  const failed = r.results.filter((x) => x.status === "failed");
  show(
    message(`Updated and checked ${r.applied} of ${r.results.length}. A backup was saved first.`, failed.length ? "warn" : "good"),
    ...failed.map((f) => message(`${f.account}: ${f.error}`, "error"))
  );
}

async function run(working, op, params, done) {
  $("preview").disabled = $("apply").disabled = true;
  show(message(working));
  try {
    const r = await askServer(op, params);
    setPreview(null);
    done(r);
  } catch (err) {
    setPreview(null);
    show(message(err.message, "error"));
  } finally {
    $("preview").disabled = false;
  }
}

$("preview").addEventListener("click", () => {
  setPreview(null);
  run("Reading YNAB and ProjectionLab…", "ynab.preview", {}, showPreview);
});
$("apply").addEventListener("click", () => {
  const id = confirmId;
  $("apply").hidden = true;
  run("Updating ProjectionLab…", "ynab.apply", { confirmId: id }, showApplied);
});
$("mapping").addEventListener("click", () => chrome.runtime.openOptionsPage());
