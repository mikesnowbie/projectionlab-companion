import { test } from "node:test";
import assert from "node:assert/strict";
import { publish } from "../scripts/publish-edge.mjs";

const run = (answers) => {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    calls.push(`${init.method ?? "GET"} ${url.split("/products/")[1]}`);
    return answers.shift();
  };
  return { calls, done: publish({ zip: Buffer.from("zip"), productId: "p", clientId: "c", apiKey: "k", notes: "n", fetchImpl, waitMs: 1, tries: 3 }) };
};
const accepted = (id) => new Response(null, { status: 202, headers: { Location: `/x/operations/${id}` } });
const status = (s) => new Response(JSON.stringify({ status: s }));

test("uploads, waits for validation, then submits and waits", async () => {
  const { calls, done } = run([accepted("a"), status("InProgress"), status("Succeeded"), accepted("b"), status("Succeeded")]);
  await done;
  assert.deepEqual(calls, ["POST p/submissions/draft/package", "GET p/submissions/draft/package/operations/a", "GET p/submissions/draft/package/operations/a", "POST p/submissions", "GET p/submissions/operations/b"]);
});

test("stops at a rejected upload, a failed check, or a timeout", async () => {
  await assert.rejects(run([new Response("no", { status: 401 })]).done, /401/);
  await assert.rejects(run([accepted("a"), status("Failed")]).done, /package failed/);
  await assert.rejects(run([accepted("a"), status("InProgress"), status("InProgress"), status("InProgress")]).done, /Partner Center/);
});
