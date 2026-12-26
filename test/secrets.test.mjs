import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveSecret, requireSecret, SecretError } from "../dist/secrets.js";

const dir = mkdtempSync(join(tmpdir(), "plc-secrets-"));
const envFile = join(dir, ".env");
writeFileSync(envFile, "PROJECTIONLAB_API_KEY=from-file\nYNAB_ACCESS_TOKEN=ynab-from-file\n");
const none = () => undefined;

test("environment wins over keychain and file", () => {
  const hit = resolveSecret("projectionlab", { env: { PROJECTIONLAB_API_KEY: "from-env" }, keychain: () => "from-keychain", envFiles: [envFile] });
  assert.deepEqual(hit, { value: "from-env", source: "environment" });
});

test("keychain wins over file", () => {
  const hit = resolveSecret("projectionlab", { env: {}, keychain: (acct) => (acct === "projectionlab-api-key" ? "from-keychain" : undefined), envFiles: [envFile] });
  assert.equal(hit.source, "keychain");
});

test(".env file is the last resort and does not touch process.env", () => {
  const hit = resolveSecret("ynab", { env: {}, keychain: none, envFiles: [join(dir, "missing.env"), envFile] });
  assert.deepEqual(hit, { value: "ynab-from-file", source: "env-file" });
  assert.equal(process.env.YNAB_ACCESS_TOKEN, undefined);
});

test("an unresolved op:// reference is refused, not used as a key", () => {
  assert.throws(
    () => resolveSecret("projectionlab", { env: { PROJECTIONLAB_API_KEY: "op://Private/ProjectionLab/credential" }, keychain: none, envFiles: [] }),
    (e) => e instanceof SecretError && /op run/.test(e.message)
  );
});

test("missing secret names every way to provide it", () => {
  assert.throws(() => requireSecret("ynab", { env: {}, keychain: none, envFiles: [] }), /key set ynab.*YNAB_ACCESS_TOKEN/s);
});
