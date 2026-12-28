import { test, after } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import WebSocket from "ws";

process.env.PROJECTIONLAB_COMPANION_HOME = mkdtempSync(join(tmpdir(), "plc-bridge-"));
process.env.PROJECTIONLAB_COMPANION_QUIET = "1";
const { ExtensionBridge, isAllowedOrigin, CLOSE } = await import("../dist/extension-bridge.js");
const protocol = await import("../dist/protocol.js");
const extAllow = await import("../extension/allowlist.js");
const extHandshake = await import("../extension/handshake.js");

const TOKEN = "test-pairing-code-0123456789abcdefghijklmnop";
let nextPort = 39_100 + Math.floor(Math.random() * 500);
const servers = [];
after(async () => { for (const s of servers) await s.close(); });

async function startServer(opts = {}) {
  const port = nextPort++;
  const s = new ExtensionBridge(port, { pairingToken: TOKEN, ...opts });
  servers.push(s);
  await s.ready();
  return { s, port };
}

const hmac = (token, msg) => createHmac("sha256", Buffer.from(token)).update(msg).digest("hex");

/** A fake extension. Resolves with the socket once the handshake finishes, or the close code. */
function fakeExtension(port, { token = TOKEN, origin = "chrome-extension://abcdefghijklmnop", allowEdits = false, tamperHello } = {}) {
  return new Promise((resolve) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}`, origin ? { origin } : {});
    const cN = "client-nonce-" + Math.random().toString(36).slice(2, 12);
    let sN;
    const record = { ws, hello: null, serverVerified: false, commands: [] };
    ws.on("message", (raw) => {
      const msg = JSON.parse(raw.toString());
      if (msg.type === "challenge") {
        sN = msg.nonce;
        let hello = { type: "hello", protocol: msg.protocol, nonce: cN, mac: hmac(token, `plc-client:${sN}:${cN}`), allowEdits };
        if (tamperHello) hello = tamperHello(hello);
        record.hello = hello;
        ws.send(JSON.stringify(hello));
      } else if (msg.type === "welcome") {
        record.serverVerified = msg.mac === hmac(token, `plc-server:${cN}:${sN}`);
        resolve(record);
      } else if (msg.command) {
        record.commands.push(msg);
        ws.send(JSON.stringify({ id: msg.id, result: { echoed: msg.command } }));
      }
    });
    ws.on("close", (code) => resolve({ closed: code }));
    ws.on("unexpected-response", (_req, res) => resolve({ rejected: res.statusCode }));
    ws.on("error", () => {});
  });
}

const until = async (cond) => { for (let i = 0; i < 100 && !cond(); i++) await new Promise((r) => setTimeout(r, 10)); };

test("method lists match between server and extension", () => {
  assert.deepEqual([...protocol.READ_METHODS], extAllow.READ_METHODS);
  assert.deepEqual([...protocol.WRITE_METHODS], extAllow.WRITE_METHODS);
  assert.deepEqual([...protocol.REQUEST_OPS], extAllow.REQUEST_OPS);
  assert.equal(protocol.PROTOCOL_VERSION, extAllow.PROTOCOL_VERSION);
  assert.equal(protocol.REQUIRED_API_VERSION, extAllow.REQUIRED_API_VERSION);
});

test("server and extension use the same default port, and never the one older scripts check", async () => {
  const { DEFAULT_PORT } = await import("../dist/settings.js");
  assert.equal(DEFAULT_PORT, extAllow.DEFAULT_PORT);
  assert.notEqual(DEFAULT_PORT, 3741);
});

test("server and extension versions are in sync", () => {
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url)));
  const manifest = JSON.parse(readFileSync(new URL("../extension/manifest.json", import.meta.url)));
  assert.equal(manifest.version, pkg.version);
});

test("the extension's name and description fit the limits Edge Add-ons enforces on upload", () => {
  const manifest = JSON.parse(readFileSync(new URL("../extension/manifest.json", import.meta.url)));
  assert.ok(manifest.name.length <= 45, `name is ${manifest.name.length} characters, limit 45`);
  assert.ok(manifest.description.length <= 132, `description is ${manifest.description.length} characters, limit 132`);
});

test("origin check: extensions only, never web pages", () => {
  assert.equal(isAllowedOrigin("chrome-extension://abcdefghijklmnop"), true);
  assert.equal(isAllowedOrigin("https://app.projectionlab.com"), false);
  assert.equal(isAllowedOrigin("https://evil.example"), false);
  assert.equal(isAllowedOrigin("null"), false);
  assert.equal(isAllowedOrigin("chrome-extension://other", "abcdefghijklmnop"), false);
});

test("paired extension connects, both sides verify, commands round-trip", async () => {
  const { s, port } = await startServer();
  const ext = await fakeExtension(port);
  assert.equal(ext.serverVerified, true);
  await until(() => s.isConnected());
  assert.deepEqual(await s.execute("exportData", [{ key: "k" }]), { echoed: "exportData" });
  ext.ws.close();
});

test("wrong pairing code is refused", async () => {
  const { s, port } = await startServer();
  const ext = await fakeExtension(port, { token: "wrong-code-wrong-code-wrong-code-wrong" });
  assert.equal(ext.closed, CLOSE.AUTH_FAILED);
  assert.equal(s.isConnected(), false);
});

test("a recorded hello cannot be replayed on a new connection", async () => {
  const { port } = await startServer();
  const first = await fakeExtension(port);
  const recorded = first.hello;
  first.ws.close();
  const replay = await fakeExtension(port, { tamperHello: () => recorded });
  assert.equal(replay.closed, CLOSE.AUTH_FAILED);
});

test("web page origins are rejected before the handshake", async () => {
  const { port } = await startServer();
  const page = await fakeExtension(port, { origin: "https://evil.example" });
  assert.equal(page.rejected, 403);
});

test("repeated failures lock the bridge for a while", async () => {
  const { port } = await startServer();
  for (let i = 0; i < 5; i++) await fakeExtension(port, { token: "wrong-code-wrong-code-wrong-code-wrong" });
  const good = await fakeExtension(port);
  assert.equal(good.closed, CLOSE.LOCKED_OUT);
});

test("methods outside the allowlist never reach the extension", async () => {
  const { s, port } = await startServer();
  const ext = await fakeExtension(port, { allowEdits: true });
  await until(() => s.isConnected());
  await assert.rejects(s.execute("restoreSettings", [{}]), /not an allowed/);
  await assert.rejects(s.execute("constructor", []), /not an allowed/);
  assert.equal(ext.commands.length, 0);
  ext.ws.close();
});

test("writes are refused while the extension's edit switch is off, and flow once it is on", async () => {
  const { s, port } = await startServer();
  const ext = await fakeExtension(port, { allowEdits: false });
  await until(() => s.isConnected());
  await assert.rejects(s.execute("updateAccountValues", [{}]), /Allow edits/);
  ext.ws.send(JSON.stringify({ type: "settings", allowEdits: true }));
  await until(() => s.editsAllowed());
  assert.deepEqual(await s.execute("updateAccountValues", [{}]), { echoed: "updateAccountValues" });
  ext.ws.close();
});

test("extension handshake code agrees with the server and rejects an impostor", async () => {
  const sN = protocol.newNonce();
  const cN = extHandshake.randomNonce();
  assert.equal(await extHandshake.clientProof(TOKEN, sN, cN), protocol.clientProof(TOKEN, sN, cN));
  assert.equal(await extHandshake.isGenuineServer(TOKEN, sN, cN, protocol.serverProof(TOKEN, sN, cN)), true);
  // A process on the port without the code can only guess, or replay an old welcome.
  assert.equal(await extHandshake.isGenuineServer(TOKEN, sN, cN, protocol.serverProof("some-other-code-some-other-code-x", sN, cN)), false);
  assert.equal(await extHandshake.isGenuineServer(TOKEN, sN, cN, protocol.serverProof(TOKEN, protocol.newNonce(), cN)), false);
  assert.equal(await extHandshake.isGenuineServer(TOKEN, sN, cN, undefined), false);
});

test("extension requests: only listed ops with sane input reach the handler", async () => {
  const { s, port } = await startServer();
  const ext = await fakeExtension(port);
  await until(() => s.isConnected());
  const ask = (msg) => new Promise((resolve) => {
    const id = Math.random().toString(36);
    const listen = (raw) => { const m = JSON.parse(raw.toString()); if (m.id === id) { ext.ws.off("message", listen); resolve(m); } };
    ext.ws.on("message", listen);
    ext.ws.send(JSON.stringify({ type: "request", id, params: {}, ...msg }));
  });
  assert.match((await ask({ op: "ynab.load" })).error, /not ready/); // nothing answers requests yet
  const seen = [];
  s.setRequestHandler(async (op) => { seen.push(op); return "ok"; });
  assert.match((await ask({ op: "exportData" })).error, /does not know/);
  assert.match((await ask({ op: "constructor" })).error, /does not know/);
  assert.match((await ask({ op: "ynab.load", params: [] })).error, /Bad request/);
  assert.match((await ask({ op: "ynab.load", params: { pad: "x".repeat(70_000) } })).error, /too large/);
  assert.equal((await ask({ op: "ynab.load" })).result, "ok");
  assert.deepEqual(seen, ["ynab.load"]);
  let last;
  for (let i = 0; i < 60; i++) last = await ask({ op: "ynab.load" });
  assert.match(last.error, /Too many/);
  ext.ws.close();
});
