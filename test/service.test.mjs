// The shared service with real processes and a real socket. Only the browser is a stand-in.
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { readFileSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { FakeBridge, demoExport } from "../demo/fakes.mjs";
import { API_KEY, PAIRING, fakeBrowser, freePort, makeHome, sleep, until } from "./helpers.mjs";

const { home, port, env } = await makeHome();
process.env.PROJECTIONLAB_COMPANION_HOME = home;
process.env.PROJECTIONLAB_COMPANION_QUIET = "1";
const dist = (f) => fileURLToPath(new URL(`../dist/${f}`, import.meta.url));
const { ServiceClient, isNewer } = await import("../dist/service-client.js");
const { Service, WriteLock, AlreadyRunning } = await import("../dist/service.js");
const { socketPath, localProof, readLines, sendLine } = await import("../dist/local-link.js");
const { BridgeServer } = await import("../dist/bridge.js");
const run = promisify(execFile);
const cli = (...args) => run(process.execPath, [dist("cli.js"), ...args], { env, timeout: 60_000 });

let page, browser;
const open = [];
const client = (options) => {
  const c = new ServiceClient(options);
  open.push(c);
  return c;
};

before(() => {
  browser = fakeBrowser(port, { execute: (m, a) => page.execute(m, a) });
});
beforeEach(() => {
  page = new FakeBridge(demoExport(), API_KEY);
});
after(async () => {
  for (const c of open) c.close();
  await stopService();
  browser.stop();
});

async function stopService() {
  const c = new ServiceClient({ start: false });
  try {
    await c.stopService();
  } catch {
    // not running
  }
  c.close();
}
const balance = (id) => page.raw.documents.currentFinances.accounts[id].balance;

// ── what existing scripts rely on ────────────────────────────────────────────

test("the CLI starts the service, answers, and leaves the old port alone", async () => {
  const oldPort = await freePort();
  const busy = createServer().listen(oldPort, "127.0.0.1"); // whatever is on the old port no longer matters
  const { stdout } = await run(process.execPath, [dist("cli.js"), "list_accounts"], { env: { ...env, PROJECTIONLAB_BRIDGE_PORT: String(oldPort) }, timeout: 60_000 });
  assert.equal(JSON.parse(stdout).accounts.length, 7);
  busy.close();
  const { stdout: again } = await run(process.execPath, [dist("cli.js"), "list_accounts"], { env: { ...env, PROJECTIONLAB_BRIDGE_PORT: String(oldPort) }, timeout: 60_000 });
  assert.equal(JSON.parse(again).accounts.length, 7);
  const probe = createServer();
  await new Promise((resolve, reject) => probe.once("error", reject).listen(oldPort, "127.0.0.1", resolve));
  probe.close();
});

test("the CLI's balance update keeps its before/after output and applies directly", async () => {
  const { stdout } = await cli("update_account_balance", JSON.stringify({ account_name: "Rainy Day Fund", new_balance: 15500 }));
  const out = JSON.parse(stdout);
  assert.equal(out.before, 15000);
  assert.equal(out.after, 15500);
  assert.equal(balance("rainy"), 15500);
});

test("the CLI reports a tool error on stderr with a failing exit code", async () => {
  await assert.rejects(cli("update_account_balance", JSON.stringify({ account_name: "No Such", new_balance: 1 })), (e) => e.code === 1 && /No Such/.test(e.stderr));
});

test("older code using new BridgeServer(port, key) still gets the raw export", async () => {
  const bridge = new BridgeServer(3741, API_KEY);
  open.push(bridge);
  await until(() => bridge.isConnected());
  const raw = await bridge.execute("exportData", [{ key: API_KEY }]);
  assert.equal(Object.keys(raw.documents.currentFinances.accounts).length, 7);
});

// ── several apps at once ─────────────────────────────────────────────────────

test("two AI apps and a script share one connection at the same time", async () => {
  const apps = await Promise.all(
    ["one", "two"].map(async (name) => {
      const c = new Client({ name, version: "1" });
      const transport = new StdioClientTransport({ command: process.execPath, args: [dist("index.js")], env, stderr: "ignore" });
      await c.connect(transport);
      return { c, transport };
    })
  );
  const [a, b, script] = await Promise.all([
    apps[0].c.callTool({ name: "list_accounts", arguments: {} }),
    apps[1].c.callTool({ name: "validate_connection", arguments: {} }),
    cli("list_accounts"),
  ]);
  assert.equal(a.structuredContent.accounts.length, 7);
  assert.equal(b.structuredContent.connected, true);
  assert.equal(JSON.parse(script.stdout).accounts.length, 7);

  const { pid } = apps[0].transport;
  await Promise.all(apps.map(({ c }) => c.close()));
  await until(() => { try { process.kill(pid, 0); return false; } catch { return true; } }, 5_000, "the MCP server to exit with its app");
  const still = client({ start: false });
  await still.link(); // the service outlives the apps
});

test("many clients starting at once end up with one service", async () => {
  await stopService();
  const started = [];
  const start = () => started.push(spawn(process.execPath, [dist("service-main.js")], { env, stdio: "ignore", detached: true }));
  const clients = Array.from({ length: 5 }, () => client({ start }));
  await Promise.all(clients.map((c) => c.link()));
  await Promise.all(clients.map((c) => until(() => c.isConnected())));
  await assert.rejects(new Service().start(), AlreadyRunning);
  // The others leave by themselves. One still deciding would take over when a later test stops the winner.
  await until(() => started.filter((p) => p.exitCode === null).length === 1, 15_000, "the extra services to exit");
  started.forEach((p) => p.unref());
});

test("writes take turns, and one app's change is never interleaved with another's", async () => {
  const [a, b] = [client(), client()];
  await Promise.all([a, b].map((c) => until(() => c.isConnected())));
  const log = [];
  const set = (c, v) => c.execute("updateAccountValues", [{ accountId: "rainy", values: { balance: v }, key: API_KEY }]).then(() => log.push(v));
  const first = a.exclusive(async () => {
    await set(a, 1);
    await sleep(150);
    await set(a, 2);
  });
  await sleep(50);
  await Promise.all([first, set(b, 3), b.execute("exportData", [{ key: API_KEY }]).then(() => log.push("read"))]);
  assert.deepEqual(log, [1, "read", 2, 3]); // reads never wait, writes do
});

test("an app that dies while holding the lock doesn't block the others", async () => {
  const [a, b] = [client(), client()];
  await Promise.all([a, b].map((c) => c.link()));
  a.exclusive(() => new Promise(() => {})).catch(() => {});
  await sleep(50);
  a.close();
  assert.equal(await b.exclusive(async () => "ok"), "ok");
});

test("a lock held too long is released", async () => {
  const lock = new WriteLock();
  await lock.acquire(30);
  const release = await lock.acquire();
  release();
  assert.equal(lock.idle, true);
});

// ── failure and recovery ─────────────────────────────────────────────────────

/** A process that says so once it is the service, so killing it is the crash under test. */
async function startCrashable() {
  const code = `import { Service } from ${JSON.stringify(new URL("../dist/service.js", import.meta.url).href)}; await new Service().start(); process.send("up");`;
  for (let i = 0; i < 20; i++) {
    const proc = spawn(process.execPath, ["--input-type=module", "-e", code], { env, stdio: ["ignore", "ignore", "ignore", "ipc"] });
    const up = await new Promise((r) => {
      proc.once("message", () => r(true));
      proc.once("exit", () => r(false)); // an earlier service was still leaving
    });
    if (up) return proc;
    await sleep(200);
  }
  throw new Error("the service did not start");
}

test("a crash mid-write is reported honestly, and the next call recovers", async () => {
  await stopService();
  const proc = await startCrashable();
  const c = client({ start: () => spawn(process.execPath, [dist("service-main.js")], { env, stdio: "ignore", detached: true }).unref() });
  await until(() => c.isConnected());
  const normal = page.execute.bind(page);
  page.execute = () => new Promise(() => {});
  const write = c.execute("updateAccountValues", [{ accountId: "rainy", values: { balance: 1 }, key: API_KEY }]);
  await sleep(100);
  proc.kill("SIGKILL"); // leaves the socket file behind
  await assert.rejects(write, /may or may not have been saved/);
  page.execute = normal;
  await c.settle();
  assert.ok(await c.execute("exportData", [{ key: API_KEY }]));
});

test("stopping waits for a change in progress", async () => {
  const c = client();
  await until(() => c.isConnected());
  let finished = false;
  const work = c.exclusive(async () => {
    await sleep(300);
    await c.execute("updateAccountValues", [{ accountId: "rainy", values: { balance: 77 }, key: API_KEY }]);
    finished = true;
  });
  await sleep(50);
  await stopService();
  assert.equal(finished, true);
  await work;
  assert.equal(balance("rainy"), 77);
});

test("a port taken by another program is explained, not hidden", async () => {
  await stopService();
  const other = await makeHome();
  const squatter = createServer().listen(other.port, "127.0.0.1");
  await assert.rejects(run(process.execPath, [dist("cli.js"), "list_accounts"], { env: other.env, timeout: 60_000 }), (e) => /already held by another process/.test(e.stderr) && /setup --port/.test(e.stderr));
  squatter.close();
  process.env.PROJECTIONLAB_COMPANION_HOME = other.home;
  await stopService();
  process.env.PROJECTIONLAB_COMPANION_HOME = home;
});

// ── trust ────────────────────────────────────────────────────────────────────

test("the stop command says it stopped", async () => {
  await client().link();
  const { stdout } = await run(process.execPath, [dist("main.js"), "service", "stop"], { env });
  assert.match(stdout, /^Stopped/);
  await sleep(600); // other clients are still open, and must not bring it back
  await assert.rejects(client({ start: false }).link());
});

test("a client with the wrong pairing code is refused", async () => {
  await client().link();
  await assert.rejects(client({ pairingToken: "wrong-code-wrong-code-wrong-code-wrong", start: false }).link(), /closed the connection/);
});

test("the socket is private to the user", { skip: process.platform === "win32" }, async () => {
  await client().link();
  assert.equal(statSync(socketPath()).mode & 0o077, 0);
});

test("a program posing as the service never receives the key", { skip: process.platform === "win32" }, async () => {
  await stopService();
  const got = [];
  const impostor = createServer((s) => {
    sendLine(s, { type: "challenge", protocol: 1, version: "1.0.0", nonce: "n".repeat(24) });
    readLines(s, (m) => {
      got.push(m);
      sendLine(s, { type: "welcome", mac: "0".repeat(64), status: { connected: true, allowEdits: true } });
    });
  });
  await new Promise((r) => impostor.listen(socketPath(), r));
  const c = client();
  await assert.rejects(c.execute("exportData", [{ key: API_KEY }]), /failed the pairing check/);
  assert.equal(JSON.stringify(got).includes(API_KEY), false);
  await new Promise((r) => impostor.close(r));
});

test("an older running service is asked to stop and is replaced", { skip: process.platform === "win32" }, async () => {
  await stopService();
  const ops = [];
  const old = createServer((s) => {
    sendLine(s, { type: "challenge", protocol: 1, version: "0.9.0", nonce: "n".repeat(24) });
    readLines(s, (m) => {
      if (m.type === "hello") return sendLine(s, { type: "welcome", mac: localProof(PAIRING, "service", "n".repeat(24), m.nonce), status: { connected: false, allowEdits: false } });
      ops.push(m.op);
      sendLine(s, { type: "reply", id: m.id, result: true });
      s.end();
      old.close();
    });
  });
  await new Promise((r) => old.listen(socketPath(), r));
  const c = client();
  await until(() => c.isConnected());
  assert.deepEqual(ops, ["stop"]);
  assert.equal(c.serviceVersion, JSON.parse(readFileSync(new URL("../package.json", import.meta.url))).version);
  assert.equal(isNewer("1.10.0", "1.9.9"), true);
  assert.equal(isNewer("1.0.0", "1.0.0"), false);
});
