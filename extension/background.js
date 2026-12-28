// Companion for ProjectionLab: background service worker.
//
// Owns the WebSocket to the local server, so the pairing code never enters the
// ProjectionLab page. For each allowed request it runs one Plugin API call in
// the page's MAIN world with chrome.scripting, where window.projectionlabPluginAPI
// lives. The extension never stores the ProjectionLab API key: the server sends
// it with each call, the way the Plugin API expects.

import { DEFAULT_PORT, PROTOCOL_VERSION, REQUIRED_API_VERSION, READ_METHODS, WRITE_METHODS, REQUEST_OPS } from "./allowlist.js";
import { clientProof, isGenuineServer, randomNonce } from "./handshake.js";

const PING_MS = 20_000; // WebSocket traffic keeps the service worker alive
const RETRY_MIN_MS = 2_000;
const RETRY_MAX_MS = 5_000;
const RETRY_AFTER_REPLACED_MS = 30_000;
const MAX_CALLS_PER_MINUTE = 120;
const CONNECT_WAIT_MS = 6_000;
const REQUEST_TIMEOUT_MS = 60_000;
const APPLY_TIMEOUT_MS = 180_000; // one call per account, then a full re-check
const TAB_ANSWER_MS = 3_000;
const TAB_WAKE_MS = 10_000;
const PL_URL = "https://app.projectionlab.com/*";

let ws = null;
let serverNonce = null;
let clientNonce = null;
let verified = false;
let pingTimer = null;
let retryTimer = null;
let retryDelay = RETRY_MIN_MS;
let blockedUntilConfigChange = false;
let callTimes = [];
const pendingRequests = new Map(); // id -> { op, resolve, reject, timer }
let connecting = false; // set synchronously so overlapping wake-ups open one socket

// ── status shown in the toolbar badge and the popup ──────────────────────────
async function setStatus(state, detail) {
  const badge = { connected: ["on", "#16a34a"], disconnected: ["", "#6b7280"], unpaired: ["!", "#d97706"], error: ["!", "#dc2626"] }[state];
  await chrome.action.setBadgeText({ text: badge[0] });
  await chrome.action.setBadgeBackgroundColor({ color: badge[1] });
  await chrome.storage.session.set({ status: { state, detail, at: Date.now() } });
}

// ── the function that runs inside the ProjectionLab page ─────────────────────
// Must be self-contained: chrome.scripting serializes it into the page.
function pageCall(method, args, requiredVersion) {
  return (async () => {
    const deadline = Date.now() + 10_000;
    while (!window.projectionlabPluginAPI && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 250));
    }
    const api = window.projectionlabPluginAPI;
    if (!api) {
      return { error: "The ProjectionLab Plugin API is not available in this tab. Sign in, and turn on plugins in Account Settings." };
    }
    const version = api.version ?? 1;
    if (version !== requiredVersion) {
      return { error: `ProjectionLab Plugin API version ${version} is not supported; this companion needs version ${requiredVersion} (ProjectionLab 5). Reload the tab.` };
    }
    try {
      if (method === "__introspect") {
        return {
          value: {
            apiVersion: version,
            methods: Object.keys(api).map((name) => {
              const member = api[name];
              const isFn = typeof member === "function";
              return {
                name,
                type: typeof member,
                arity: isFn ? member.length : null,
                source: isFn ? Function.prototype.toString.call(member).slice(0, 6000) : null,
                value: isFn ? null : member,
              };
            }),
          },
        };
      }
      if (!Object.prototype.hasOwnProperty.call(api, method) || typeof api[method] !== "function") {
        return { error: `Plugin API method ${method} is not available in this ProjectionLab version.` };
      }
      const value = await api[method](...args);
      return { value: value === undefined ? null : JSON.parse(JSON.stringify(value)) };
    } catch (e) {
      return { error: String((e && e.message) || e).slice(0, 500) };
    }
  })();
}

async function findProjectionLabTab() {
  const tabs = await chrome.tabs.query({ url: PL_URL });
  if (tabs.length === 0) throw new Error("No ProjectionLab tab is open. Open https://app.projectionlab.com and sign in.");
  return tabs.find((t) => t.active) ?? tabs.sort((a, b) => (b.lastAccessed ?? 0) - (a.lastAccessed ?? 0))[0];
}

/** Whether the page runs scripts right now. A sleeping tab never answers and never fails. */
function tabAnswers(tabId, ms, onError) {
  return Promise.race([
    chrome.scripting.executeScript({ target: { tabId }, world: "MAIN", func: () => true }).then(() => true, () => onError),
    new Promise((r) => setTimeout(() => r(false), ms)),
  ]);
}

/**
 * Browsers put background tabs to sleep. Bring the tab forward in its window,
 * which wakes it, before sending the real call: a call sent to a sleeping tab
 * would wait there and run whenever the tab woke, long after we gave up on it.
 */
async function wakeTab(tab) {
  // On an error, go ahead: the real call will report it.
  if (!tab.discarded && (await tabAnswers(tab.id, TAB_ANSWER_MS, true))) return;
  await chrome.tabs.update(tab.id, { active: true });
  const deadline = Date.now() + TAB_WAKE_MS;
  while (Date.now() < deadline) {
    if (await tabAnswers(tab.id, deadline - Date.now(), false)) return;
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error("The ProjectionLab tab isn't responding. Click the tab, reload the page, then try again.");
}

async function runCommand(method, args) {
  const now = Date.now();
  callTimes = callTimes.filter((t) => now - t < 60_000);
  if (callTimes.length >= MAX_CALLS_PER_MINUTE) throw new Error("Too many requests; try again in a minute.");
  callTimes.push(now);

  const isRead = READ_METHODS.includes(method);
  const isWrite = WRITE_METHODS.includes(method);
  if (!isRead && !isWrite) throw new Error(`"${method}" is not on the companion's allowlist.`);
  if (isWrite) {
    const { allowEdits } = await chrome.storage.local.get("allowEdits");
    if (allowEdits !== true) throw new Error('Edits are turned off in the companion extension. Turn on "Allow edits" in its popup.');
  }
  if (!Array.isArray(args)) throw new Error("Bad request.");

  const tab = await findProjectionLabTab();
  await wakeTab(tab);
  const [injection] = await chrome.scripting.executeScript({
    target: { tabId: tab.id },
    world: "MAIN",
    func: pageCall,
    args: [method, args, REQUIRED_API_VERSION],
  });
  const out = injection?.result;
  if (!out) throw new Error("The ProjectionLab tab did not answer. Reload it and try again.");
  if (out.error) throw new Error(out.error);
  return out.value;
}

// ── requests from the popup and the mapping page ─────────────────────────────
function interrupted(op, reason) {
  return new Error(op === "ynab.apply" ? `${reason} Some balances may already be updated. Preview again to see what is left.` : reason);
}

function settleRequest(msg) {
  const pending = pendingRequests.get(msg.id);
  if (!pending) return;
  pendingRequests.delete(msg.id);
  clearTimeout(pending.timer);
  if (msg.error !== undefined) pending.reject(new Error(String(msg.error).slice(0, 1000)));
  else pending.resolve(msg.result);
}

function dropRequests() {
  for (const { op, reject, timer } of pendingRequests.values()) {
    clearTimeout(timer);
    reject(interrupted(op, "The companion server disconnected."));
  }
  pendingRequests.clear();
}

async function waitForServer() {
  connect();
  const deadline = Date.now() + CONNECT_WAIT_MS;
  while (!verified && Date.now() < deadline) await new Promise((r) => setTimeout(r, 100));
  if (verified) return;
  const { pairingToken } = await chrome.storage.local.get("pairingToken");
  const { status } = await chrome.storage.session.get("status");
  if (pairingToken && status?.state === "error") throw new Error(status.detail);
  throw new Error(
    pairingToken
      ? "The companion server isn't connected. Run projectionlab-companion status in a terminal to see why."
      : "Not paired yet. Paste the pairing code into the extension's popup first."
  );
}

async function askServer(op, params) {
  if (!REQUEST_OPS.includes(op)) throw new Error("Unknown request.");
  await waitForServer();
  const id = crypto.randomUUID();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pendingRequests.delete(id);
      reject(interrupted(op, "The companion server took too long to answer."));
    }, op === "ynab.apply" ? APPLY_TIMEOUT_MS : REQUEST_TIMEOUT_MS);
    pendingRequests.set(id, { op, resolve, reject, timer });
    ws.send(JSON.stringify({ type: "request", id, op, params: params ?? {} }));
  });
}

function noteSync(text) {
  return chrome.storage.session.set({ lastSync: { at: Date.now(), text } });
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  // Only this extension's own pages. No content scripts exist, and web pages cannot reach this listener.
  if (sender.id !== chrome.runtime.id || !sender.url?.startsWith(chrome.runtime.getURL(""))) return false;
  if (msg?.type !== "ask-server") return false;
  askServer(msg.op, msg.params)
    .then(async (result) => {
      // The popup closes on any outside click, so keep the outcome for its next opening. Counts only, no balances.
      if (msg.op === "ynab.apply" && result?.results) await noteSync(`${result.applied} of ${result.results.length} updated.`);
      return { result };
    })
    .catch(async (err) => {
      const error = String(err.message || err);
      if (msg.op === "ynab.apply") await noteSync(`stopped. ${error}`);
      return { error };
    })
    .then(sendResponse);
  return true; // the answer comes later
});

// ── connection ───────────────────────────────────────────────────────────────
function scheduleReconnect(delay) {
  clearTimeout(retryTimer);
  retryTimer = setTimeout(connect, delay ?? retryDelay);
  retryDelay = Math.min(retryDelay * 1.5, RETRY_MAX_MS);
}

async function connect() {
  if (connecting || blockedUntilConfigChange) return;
  if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) return;
  connecting = true;
  try {
    await openSocket();
  } finally {
    connecting = false;
  }
}

async function openSocket() {
  const { pairingToken, bridgePort } = await chrome.storage.local.get(["pairingToken", "bridgePort"]);
  if (!pairingToken) {
    await setStatus("unpaired", "Paste the pairing code from projectionlab-companion setup under Connection.");
    return;
  }

  verified = false;
  serverNonce = null;
  clientNonce = randomNonce();
  const socket = new WebSocket(`ws://127.0.0.1:${bridgePort || DEFAULT_PORT}`);
  ws = socket;

  socket.addEventListener("message", async (event) => {
    if (socket !== ws) return;
    let msg;
    try {
      msg = JSON.parse(event.data);
    } catch {
      return;
    }

    if (msg.type === "challenge" && serverNonce === null) {
      if (msg.protocol !== PROTOCOL_VERSION) {
        blockedUntilConfigChange = true;
        await setStatus("error", "The server and extension versions do not match. Update both to the same release.");
        socket.close();
        return;
      }
      serverNonce = String(msg.nonce);
      const { allowEdits } = await chrome.storage.local.get("allowEdits");
      socket.send(JSON.stringify({
        type: "hello",
        protocol: PROTOCOL_VERSION,
        nonce: clientNonce,
        mac: await clientProof(pairingToken, serverNonce, clientNonce),
        allowEdits: allowEdits === true,
        extensionVersion: chrome.runtime.getManifest().version,
      }));
      return;
    }

    if (msg.type === "welcome" && serverNonce !== null && !verified) {
      if (!(await isGenuineServer(pairingToken, serverNonce, clientNonce, msg.mac))) {
        // Whatever is on this port does not hold our pairing code: never take orders from it.
        blockedUntilConfigChange = true;
        await setStatus("error", "The program on the bridge port failed the pairing check. Nothing was sent to it.");
        socket.close();
        return;
      }
      verified = true;
      retryDelay = RETRY_MIN_MS;
      clearInterval(pingTimer);
      pingTimer = setInterval(() => socket.readyState === WebSocket.OPEN && socket.send(JSON.stringify({ type: "ping" })), PING_MS);
      await setStatus("connected", `Connected to the companion server${msg.serverVersion ? ` ${msg.serverVersion}` : ""}.`);
      return;
    }

    if (verified && msg.type === "response" && typeof msg.id === "string") return settleRequest(msg);

    if (!verified || typeof msg.id !== "string" || typeof msg.command !== "string") return;
    try {
      const result = await runCommand(msg.command, msg.args ?? []);
      socket.send(JSON.stringify({ id: msg.id, result: result ?? null }));
    } catch (err) {
      socket.send(JSON.stringify({ id: msg.id, error: String(err.message || err).slice(0, 500) }));
    }
  });

  socket.addEventListener("close", async (event) => {
    if (socket !== ws) return;
    clearInterval(pingTimer);
    ws = null;
    verified = false;
    dropRequests();
    if (event.code === 4001) {
      blockedUntilConfigChange = true;
      await setStatus("error", "The server rejected the pairing code. Run projectionlab-companion pairing-code and paste the current code.");
      return;
    }
    if (!blockedUntilConfigChange) await setStatus("disconnected", "Waiting for the companion server on this computer.");
    scheduleReconnect(event.code === 4003 || event.code === 4029 ? RETRY_AFTER_REPLACED_MS : undefined);
  });

  socket.addEventListener("error", () => {
    // A close event follows; nothing else to do.
  });
}

// ── wake-ups ─────────────────────────────────────────────────────────────────
// Recreated on every service-worker start, so it survives browser restarts.
chrome.alarms.create("reconnect", { periodInMinutes: 0.5 });
chrome.runtime.onInstalled.addListener(connect);
chrome.runtime.onStartup.addListener(connect);
chrome.alarms.onAlarm.addListener((alarm) => alarm.name === "reconnect" && connect());
chrome.tabs.onUpdated.addListener((_id, info, tab) => {
  if (info.status === "complete" && tab.url?.startsWith("https://app.projectionlab.com/")) connect();
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== "local") return;
  if (changes.pairingToken || changes.bridgePort) {
    blockedUntilConfigChange = false;
    retryDelay = RETRY_MIN_MS;
    clearInterval(pingTimer);
    if (ws) ws.close();
    ws = null;
    verified = false;
    dropRequests();
    connect();
  }
  if (changes.allowEdits && ws && verified) {
    ws.send(JSON.stringify({ type: "settings", allowEdits: changes.allowEdits.newValue === true }));
  }
});

connect();
