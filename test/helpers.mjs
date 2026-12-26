import { createHmac } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import WebSocket from "ws";

export const API_KEY = "fake-plugin-key-for-tests";
export const PAIRING = "test-pairing-code-0123456789abcdefghijklmnop";

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export async function until(cond, ms = 10_000, what = "condition") {
  const end = Date.now() + ms;
  while (!(await cond())) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(20);
  }
}

export function freePort() {
  return new Promise((resolve) => {
    const s = createServer().listen(0, "127.0.0.1", () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
}

/** A config folder of its own, with a pairing code and port, so tests never meet a real service. */
export async function makeHome() {
  const home = mkdtempSync(join(tmpdir(), "plc-"));
  const port = await freePort();
  writeFileSync(join(home, "pairing-token"), PAIRING + "\n", { mode: 0o600 });
  writeFileSync(join(home, "settings.json"), JSON.stringify({ port }));
  const env = { ...process.env, PROJECTIONLAB_COMPANION_HOME: home, PROJECTIONLAB_COMPANION_QUIET: "1", PROJECTIONLAB_API_KEY: API_KEY };
  delete env.YNAB_ACCESS_TOKEN;
  return { home, port, env };
}

const hmac = (msg) => createHmac("sha256", PAIRING).update(msg).digest("hex");

/** Plays the browser extension: keeps reconnecting, and answers calls from `page`. */
export function fakeBrowser(port, page, { allowEdits = true } = {}) {
  let stopped = false;
  let ws;
  const calls = [];
  const connect = () => {
    if (stopped) return;
    ws = new WebSocket(`ws://127.0.0.1:${port}`, { origin: "chrome-extension://abcdefghijklmnop" });
    const nonce = "client-nonce-0123456789";
    ws.on("message", async (raw) => {
      const msg = JSON.parse(raw.toString());
      if (msg.type === "challenge") ws.send(JSON.stringify({ type: "hello", protocol: msg.protocol, nonce, mac: hmac(`plc-client:${msg.nonce}:${nonce}`), allowEdits }));
      if (!msg.command) return;
      calls.push(msg.command);
      const reply = await page.execute(msg.command, msg.args).then((result) => ({ result: result ?? null }), (e) => ({ error: e.message }));
      ws.send(JSON.stringify({ id: msg.id, ...reply }));
    });
    ws.on("error", () => {});
    ws.on("close", () => setTimeout(connect, 50));
  };
  connect();
  return { calls, stop: () => { stopped = true; ws.terminate(); } };
}
