import { askServer, el, showSampleBanner } from "./ui.js";
import { fillSuggestions, groupRows, money, optionsFor, rowTotal, startMapping, toEntries, unusedYnab } from "./mapping-model.js";

const $ = (id) => document.getElementById(id);
let data = null;
let rows = [];
let dirty = false;

function say(text, kind = "") {
  $("message").textContent = text;
  $("message").className = `message ${kind}`;
  $("message").hidden = !text;
}

function setDirty(value, note = value ? "Not saved yet." : "") {
  dirty = value;
  $("saveNote").textContent = note;
}

function picker(row, index) {
  const current = row.ynabIds[index] ?? "";
  const select = el("select", { "aria-label": `YNAB account for ${row.account.name}` }, el("option", { value: "", textContent: "Not synced" }));
  for (const o of optionsFor(rows, current, data.ynabAccounts)) {
    select.append(el("option", { value: o.value, textContent: o.label, disabled: o.disabled }));
  }
  select.value = current;
  select.addEventListener("change", () => {
    if (select.value) row.ynabIds[index] = select.value;
    else row.ynabIds.splice(index, 1);
    setDirty(true);
    render();
    focusRow(row, Math.min(index, Math.max(row.ynabIds.length - 1, 0)));
  });
  return el("div", { class: "pick-line" }, select);
}

/** Rendering replaces the dropdowns, so put keyboard focus back where it was. */
function focusRow(row, index) {
  document.querySelectorAll(`[data-row="${CSS.escape(row.account.id)}"] select`)[index]?.focus();
}

function renderRow(row) {
  const total = rowTotal(row, data.ynabAccounts);
  const picks = el("td", {}, ...(row.ynabIds.length ? row.ynabIds : [""]).map((_, i) => picker(row, i)));
  if (row.ynabIds.length && row.ynabIds.every(Boolean) && unusedYnab(rows, data.ynabAccounts).length) {
    const add = el("button", { type: "button", class: "link", textContent: "Add another", "aria-label": `Add another YNAB account to ${row.account.name}` });
    add.addEventListener("click", () => {
      row.ynabIds.push("");
      render();
      focusRow(row, row.ynabIds.length - 1);
    });
    picks.append(add);
  }
  const tr = el(
    "tr",
    {},
    el("td", {}, el("div", { class: "name", textContent: row.account.name }), el("div", { class: "muted", textContent: `Now ${money(row.account.currentValue)}` })),
    picks,
    el("td", { class: "num" }, total === null ? el("span", { class: "muted", textContent: "Unchanged" }) : money(total))
  );
  tr.dataset.row = row.account.id;
  return tr;
}

function render() {
  $("groups").replaceChildren(
    ...groupRows(rows).flatMap((g) => [
      el("h2", { textContent: g.title }),
      el(
        "table",
        { "aria-label": g.title },
        el("colgroup", {}, el("col", { class: "pl" }), el("col", { class: "pick" }), el("col", { class: "after" })),
        el("thead", {}, el("tr", {}, el("th", { textContent: "ProjectionLab" }), el("th", { textContent: "YNAB" }), el("th", { class: "num", textContent: "After a sync" }))),
        el("tbody", {}, ...g.rows.map(renderRow))
      ),
    ])
  );
  const unused = unusedYnab(rows, data.ynabAccounts);
  $("unused").textContent = unused.length ? `YNAB accounts not used: ${unused.map((a) => a.name).join(", ")}.` : "";
}

function busy(on) {
  for (const b of document.querySelectorAll("button, select")) b.disabled = on;
  if (!on && data) render(); // restores which choices are unavailable
}

async function load(budgetId) {
  say("Loading your accounts…");
  $("retry").hidden = true;
  busy(true);
  try {
    data = await askServer("ynab.load", budgetId ? { budgetId } : {});
    const start = startMapping(data);
    rows = start.rows;
    $("budget").replaceChildren(...data.budgets.map((b) => el("option", { value: b.id, textContent: b.name })));
    $("budget").value = data.budgetId;
    $("bar").hidden = false;
    $("footer").hidden = false;
    const otherBudget = data.mapping && data.mapping.budgetId !== data.budgetId;
    setDirty(start.suggested || start.dropped.length > 0);
    if (start.dropped.length) {
      const names = start.dropped.map((e) => `${e.ynabName ?? "a YNAB account"} to ${e.projectionlabName ?? "a ProjectionLab account"}`);
      say(`These saved pairs no longer work because an account was closed or removed: ${names.join("; ")}. Save to remove them.`, "warn");
    } else if (otherBudget) {
      say("Your saved mapping uses a different YNAB budget. Saving here replaces it.", "warn");
    } else if (start.suggested) {
      say("Nothing is saved yet. These pairs were matched by name, so check each one before you save.", "warn");
    } else {
      say("");
    }
  } catch (err) {
    say(err.message, "error");
    $("retry").hidden = false;
    if (data) $("budget").value = data.budgetId;
  } finally {
    busy(false);
  }
}

$("budget").addEventListener("change", () => {
  if (dirty && !confirm("Switch budgets and lose the changes you haven't saved?")) {
    $("budget").value = data.budgetId;
    return;
  }
  load($("budget").value);
});

$("retry").addEventListener("click", () => load());

$("suggest").addEventListener("click", () => {
  const filled = fillSuggestions(rows, data.suggestions);
  if (filled) setDirty(true);
  say(filled ? `Filled in ${filled} by name. Check each one before you save.` : "No more accounts match by name.", filled ? "warn" : "");
  render();
});

$("save").addEventListener("click", async () => {
  busy(true);
  $("saveNote").textContent = "Saving…";
  try {
    const entries = toEntries(rows);
    const r = await askServer("ynab.save", { budgetId: data.budgetId, entries });
    if (!r.saved) throw new Error((r.problems ?? ["The mapping could not be saved."]).join(" "));
    data.mapping = { budgetId: data.budgetId, entries };
    for (const row of rows) row.ynabIds = row.ynabIds.filter(Boolean);
    say("");
    setDirty(false, entries.length ? "Saved. Open the extension's popup to sync." : "Saved. Nothing will sync.");
  } catch (err) {
    say(err.message, "error");
    setDirty(true);
    scrollTo({ top: 0 });
  } finally {
    busy(false);
  }
});

addEventListener("beforeunload", (e) => dirty && e.preventDefault());

await showSampleBanner();
load();
