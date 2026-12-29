// Setup end to end with scripted answers. The credential store entry is real
// but belongs to this test's own config folder, and is deleted at the end.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { FakeBridge, demoExport } from "../demo/fakes.mjs";
import { API_KEY, PAIRING, fakeBrowser, freePort, makeHome, until } from "./helpers.mjs";

const { home, port, env } = await makeHome();
process.env.PROJECTIONLAB_COMPANION_HOME = home;
process.env.PROJECTIONLAB_COMPANION_QUIET = "1";
delete process.env.PROJECTIONLAB_API_KEY;
delete process.env.YNAB_ACCESS_TOKEN;
const { askForKey, runSetup, forgetKey } = await import("../dist/setup.js");
const { resolveSecret } = await import("../dist/secrets.js");
const { writeKeychain } = await import("../dist/keychain.js");
const { installLoginItem, launchAgent, loginItemInstalled, removeLoginItem, retry, systemdUnit, windowsRunValue, stableNode } = await import("../dist/login-item.js");
const { ServiceClient } = await import("../dist/service-client.js");
const { bridgePort } = await import("../dist/settings.js");
const main = (args, extra = {}) =>
  promisify(execFile)(process.execPath, [fileURLToPath(new URL("../dist/main.js", import.meta.url)), ...args], { env: { ...env, PROJECTIONLAB_API_KEY: "", ...extra }, timeout: 60_000 });

/** Answers each question by the first matching pattern, and records everything shown. */
function scripted(answers) {
  const shown = [];
  const reply = (q) => {
    shown.push(q);
    const hit = answers.find(([re]) => re.test(q));
    assert.ok(hit, `unexpected question: ${q}`);
    return typeof hit[1] === "function" ? hit[1]() : hit[1];
  };
  return { shown, say: (t) => shown.push(t), ask: async (q) => reply(q), askHidden: async (q) => reply(q), text: () => shown.join("\n") };
}
const deps = { loginItemInstalled: () => false, installLoginItem: () => true, pairWaitMs: 100 };
let browser;

after(async () => {
  forgetKey("projectionlab");
  forgetKey("ynab");
  const c = new ServiceClient({ start: false });
  await c.stopService().catch(() => {});
  c.close();
  browser?.stop();
});

test("first run without the extension: stores the key, shows the code, says what's missing", async () => {
  const pasted = ["op://Vault/Item/field", "has a space", API_KEY];
  const p = scripted([
    [/Paste your ProjectionLab/, () => pasted.shift()],
    [/Paste your YNAB/, ""],
    [/no credential store/, "y"], // Linux without a Secret Service
    [/Start it when you log in/, "n"],
  ]);
  assert.equal(await runSetup(p, {}, deps), false);
  const saved = resolveSecret("projectionlab", { env: {} });
  assert.equal(saved.value, API_KEY);
  if (process.platform !== "linux") assert.equal(saved.source, "keychain");
  if (process.platform === "win32") {
    const sealed = readFileSync(join(home, "keys", "projectionlab-api-key.dpapi"), "utf8");
    assert.ok(!Buffer.from(sealed, "base64").includes(API_KEY), "the key must be encrypted on disk");
  }
  assert.match(p.text(), /microsoftedge\.microsoft\.com\/addons\/detail\//);
  assert.match(p.text(), /1Password reference/);
  assert.match(p.text(), /doesn't look like a key/);
  assert.ok(p.text().includes(PAIRING));
  assert.match(p.text(), /PROBLEM {2}The extension isn't connected/);
  assert.ok(!p.text().includes(API_KEY), "setup must never print a key");
});

test("second run with the extension paired: everything is OK, on a new port", async () => {
  const next = await freePort();
  const page = new FakeBridge(demoExport(), API_KEY);
  browser = fakeBrowser(next, page);
  let installs = 0;
  const p = scripted([[/already saved. Keep it/, ""], [/Paste your YNAB/, ""], [/Start it when you log in/, ""]]);
  const ok = await runSetup(p, { port: next }, { ...deps, installLoginItem: () => ++installs > 0, pairWaitMs: 10_000 });
  assert.equal(ok, true, p.text());
  assert.equal(installs, 1);
  assert.equal(bridgePort(), next);
  assert.notEqual(next, port);
  assert.match(p.text(), /accepts the key/);
  assert.match(p.text(), /\[mcp_servers\.projectionlab\]/);
  assert.match(p.text(), /ChatGPT desktop:[^]*Argument 2: mcp/);
});

test("a key pasted more than once is saved once", async () => {
  for (const times of [2, 3]) {
    const p = scripted([[/Paste your ProjectionLab/, API_KEY.repeat(times)], [/no credential store/, "y"]]);
    await askForKey(p, "projectionlab");
    assert.equal(resolveSecret("projectionlab", { env: {} }).value, API_KEY);
    assert.match(p.text(), /pasted more than once/);
    assert.ok(!p.text().includes(API_KEY));
  }
});

test("status exits 0 when all is well, and 1 with the reason when the key is wrong", async () => {
  const good = await main(["status"]);
  assert.match(good.stdout, /OK\s+ProjectionLab is open and accepts the key/);
  await assert.rejects(main(["status"], { PROJECTIONLAB_API_KEY: "wrong-key-for-tests" }), (e) => e.code === 1 && /PROBLEM\s+ProjectionLab:/.test(e.stdout) && !e.stdout.includes("wrong-key-for-tests"));
});

test("status recognises a wrong pairing code", async () => {
  const other = await makeHome();
  writeFileSync(join(other.home, "pairing-token"), "another-code-another-code-another-code-xyz\n");
  const b = fakeBrowser(other.port, new FakeBridge(demoExport(), API_KEY));
  const e = await main(["status"], { PROJECTIONLAB_COMPANION_HOME: other.home }).catch((err) => err);
  assert.match(e.stdout, /different pairing code/);
  b.stop();
  await main(["service", "stop"], { PROJECTIONLAB_COMPANION_HOME: other.home });
});

test("the command line explains mistakes", async () => {
  await assert.rejects(main(["nonsense"]), (e) => e.code === 1 && /Unknown command/.test(e.stderr));
  await assert.rejects(main(["setup"]), (e) => /in a terminal/.test(e.stderr));
  await assert.rejects(main(["setup", "--port", "80"]), (e) => /1024/.test(e.stderr));
  await assert.rejects(main(["key", "remove", "other"]), (e) => /Say which key/.test(e.stderr));
  for (const help of ["help", "--help", "-help", "-h"]) assert.match((await main([help])).stdout, /setup/);
});

test("a value that could break out of a credential tool's input is refused", () => {
  for (const bad of ["a b", 'x"\nadd', "", "caf\u00e9"]) assert.throws(() => writeKeychain("t", bad, "t"), /doesn't look like a key/);
});

test("login items quote awkward paths", async () => {
  const cmd = ["/opt/a & b/node", "/x/<dist>/service-main.js"];
  const plist = launchAgent("t", cmd);
  assert.match(plist, /a &amp; b.*&lt;dist&gt;/s);
  if (process.platform === "darwin") {
    const file = join(home, "t.plist");
    writeFileSync(file, plist);
    await promisify(execFile)("plutil", ["-lint", file]);
  }
  assert.match(systemdUnit(["/a b/node", "/50%/$x.js"]), /ExecStart="\/a b\/node" "\/50%%\/\$\$x\.js"/);
  assert.match(windowsRunValue(["C:\\Program Files\\node.exe", "C:\\Users\\O'Neil\\m.js"]), /-FilePath 'C:\\Program Files\\node\.exe'.*O''Neil/);
});

test("settings use a Node path that survives upgrades", { skip: process.platform === "win32" }, () => {
  const bin = join(home, "bin");
  mkdirSync(bin);
  symlinkSync(process.execPath, join(bin, "node"));
  assert.equal(stableNode(["relative", "/nowhere", bin].join(delimiter)), join(bin, "node"));
  assert.equal(stableNode("/nowhere"), process.execPath);
});

test("starting the new login item is retried until the old one is gone, but not forever", () => {
  let tries = 0;
  assert.equal(retry(() => ++tries === 3, 5_000), true);
  assert.equal(tries, 3);
  assert.equal(retry(() => false, 300), false);
  tries = 0;
  assert.equal(retry(() => ++tries > 1, 0), false, "with nothing to replace, one try is enough");
});

test("macOS: setting up again replaces a login item that is slow to exit", { skip: process.platform !== "darwin" }, async () => {
  // A stand-in program: launchd doesn't pass on this test's config folder, so the
  // real service would use the real one. The label is this test's own.
  const started = join(home, "started");
  const script = join(home, "slow-exit.cjs");
  writeFileSync(
    script,
    `process.on("SIGTERM", () => setTimeout(() => process.exit(0), 700));
     setInterval(() => {}, 1000);
     require("fs").appendFileSync(${JSON.stringify(started)}, "x");`
  );
  const starts = () => (existsSync(started) ? readFileSync(started, "utf8").length : 0);
  assert.equal(loginItemInstalled(), false);
  try {
    assert.equal(installLoginItem([process.execPath, script]), true);
    await until(() => starts() === 1, 10_000, "the first copy to run");
    assert.equal(installLoginItem([process.execPath, script]), true);
    await until(() => starts() === 2, 10_000, "the second copy to run");
  } finally {
    removeLoginItem();
  }
  assert.equal(loginItemInstalled(), false);
});

test("Windows: the login command runs, even with spaces and quotes in the path", { skip: process.platform !== "win32" }, async () => {
  const dir = join(home, "it's a folder");
  mkdirSync(dir);
  const script = join(dir, "mark.cjs");
  writeFileSync(script, 'require("fs").writeFileSync(__dirname + "/ran", "yes")');
  // The way Windows starts a Run entry: the text as it is, with no shell.
  const [exe, rest] = windowsRunValue([process.execPath, script]).split(/ (.*)/s);
  spawn(exe, [rest], { windowsVerbatimArguments: true, stdio: "ignore" });
  await until(() => existsSync(join(dir, "ran")), 20_000, "the login command");
});

test("Windows: the login entry is stored unchanged, and removed", { skip: process.platform !== "win32" }, async () => {
  assert.equal(loginItemInstalled(), false);
  try {
    assert.equal(installLoginItem(), true);
    const { stdout } = await promisify(execFile)("reg", ["query", "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run"]);
    const main = fileURLToPath(new URL("../dist/service-main.js", import.meta.url));
    assert.ok(stdout.includes(windowsRunValue([stableNode(), main])), stdout);
  } finally {
    removeLoginItem();
  }
  assert.equal(loginItemInstalled(), false);
});
