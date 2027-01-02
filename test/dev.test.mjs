import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("../scripts/dev.mjs", import.meta.url));

function dev(...args) {
  const base = mkdtempSync(join(tmpdir(), "plc-dev-"));
  const installed = join(base, "projectionlab-companion");
  mkdirSync(installed);
  writeFileSync(join(installed, "pairing-token"), "installed-copy-code-0123456789abcdefghij\n");
  const env = { ...process.env, XDG_CONFIG_HOME: base, PROJECTIONLAB_COMPANION_HOME: installed, PROJECTIONLAB_PAIRING_TOKEN: "x".repeat(40) };
  return { installed, home: `${installed}-dev`, run: spawnSync(process.execPath, [script, ...args], { env, encoding: "utf8" }) };
}

test("the development copy keeps its own port and pairing code, whatever the environment says", () => {
  const { installed, home, run } = dev("pairing-code");
  assert.equal(run.status, 0, run.stderr);
  assert.equal(JSON.parse(readFileSync(join(home, "settings.json"), "utf8")).port, 31742);
  assert.equal(run.stdout.trim(), readFileSync(join(home, "pairing-token"), "utf8").trim());
  assert.notEqual(run.stdout.trim(), "x".repeat(40));
  assert.deepEqual(readdirSync(installed), ["pairing-token"]);
  assert.match(readFileSync(join(installed, "pairing-token"), "utf8"), /^installed-copy/);
});

test("the development copy refuses commands that would pass it off as the installed one", () => {
  for (const args of [["setup"], ["apps"], ["service", "install"]]) {
    const { home, run } = dev(...args);
    assert.equal(run.status, 1, args.join(" "));
    assert.equal(existsSync(home), false);
  }
});
