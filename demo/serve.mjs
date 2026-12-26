// Shows the extension's two screens in an ordinary browser tab, on invented
// data. The real request handler answers them; ProjectionLab, YNAB, and the
// chrome.* APIs are stand-ins. Nothing here touches a real account.
//
//   npm run demo   then open the address it prints
import { createServer } from "node:http";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FakeBridge, demoExport, demoYnabAccounts, fakeYnab } from "./fakes.mjs";

process.env.PROJECTIONLAB_COMPANION_HOME = mkdtempSync(join(tmpdir(), "plc-demo-"));
const { createRequestHandler } = await import("../dist/companion-requests.js");

const bridge = new FakeBridge(demoExport(), "demo-key");
const ask = createRequestHandler(bridge, "demo-key", {
  ynabToken: () => "demo-token",
  ynabFetch: fakeYnab({
    token: "demo-token",
    budgets: [
      { id: "demo-budget", name: "Example Household", last_modified_on: "2100-01-01" },
      { id: "demo-budget-2", name: "Side Project", last_modified_on: "2099-01-01" },
    ],
    accounts: demoYnabAccounts,
  }),
});

const FILES = { "shot.html": "text/html", "popup.html": "text/html", "mapping.html": "text/html", "popup.js": "text/javascript", "mapping.js": "text/javascript", "mapping-model.js": "text/javascript", "allowlist.js": "text/javascript", "sample.js": "text/javascript", "ui.js": "text/javascript", "ui.css": "text/css" };

const chromeStandIn = `<script>{
  const listeners = [];
  const area = (name, initial) => {
    const read = () => ({ ...initial, ...JSON.parse(sessionStorage.getItem(name) ?? "{}") });
    return {
      get: async () => read(),
      set: async (v) => {
        sessionStorage.setItem(name, JSON.stringify({ ...read(), ...v }));
        if ("allowEdits" in v) await fetch("/edits", { method: "POST", body: JSON.stringify(v.allowEdits) });
        listeners.forEach((l) => l(v, name));
      },
      remove: async (key) => {
        const v = read();
        delete v[key];
        sessionStorage.setItem(name, JSON.stringify(v));
      },
    };
  };
  const session = area("session", { status: { state: "connected", detail: "Connected to the companion server." } });
  globalThis.chrome = {
    storage: { local: area("local", { pairingToken: location.search === "?new" ? "" : "demo", allowEdits: false }), session, onChanged: { addListener: (l) => listeners.push(l) } },
    runtime: {
      openOptionsPage: () => (location.href = "/mapping.html"),
      sendMessage: async (m) => {
        const reply = await (await fetch("/ask", { method: "POST", body: JSON.stringify(m) })).json();
        if (m.op === "ynab.apply" && reply.result?.results) await session.set({ lastSync: { at: Date.now(), text: reply.result.applied + " of " + reply.result.results.length + " updated." } });
        return reply;
      },
    },
  };
}</script>`;

const server = createServer(async (req, res) => {
  const send = (status, type, body) => res.writeHead(status, { "Content-Type": type, "Cache-Control": "no-store" }).end(body);
  if (req.method === "POST") {
    let body = "";
    for await (const chunk of req) body += chunk;
    const msg = JSON.parse(body);
    if (req.url === "/edits") {
      bridge.allowEdits = msg === true;
      return send(200, "application/json", "{}");
    }
    const reply = await ask(msg.op, msg.params ?? {}).then((result) => ({ result }), (err) => ({ error: err.message }));
    return send(200, "application/json", JSON.stringify(reply));
  }
  const { pathname } = new URL(req.url, "http://localhost");
  const name = pathname === "/" ? "popup.html" : pathname.slice(1);
  if (!FILES[name]) return send(404, "text/plain", "Not found");
  const text = readFileSync(new URL(name === "shot.html" ? name : `../extension/${name}`, import.meta.url), "utf8");
  send(200, FILES[name], name.endsWith(".html") ? text.replace("<head>", `<head>${chromeStandIn}`) : text);
});
server.listen(Number(process.env.DEMO_PORT ?? 4173), "127.0.0.1", () => console.log(`Demo: http://127.0.0.1:${server.address().port}/popup.html and /mapping.html`));
