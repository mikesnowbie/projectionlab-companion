// What a question leaves on a real terminal's screen. Readline once erased it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { terminalPrompt } from "../dist/prompt.js";

/** The visible lines after applying the only cursor codes readline uses here. */
function screen(raw) {
  let line = "", col = 0;
  const lines = [];
  for (const [, code, ch] of raw.matchAll(/\x1b\[(\d*[A-Z])|([\s\S])/g)) {
    if (code?.endsWith("G")) col = Number(code.slice(0, -1) || 1) - 1;
    else if (code?.endsWith("J")) line = line.slice(0, col);
    else if (ch === "\n") lines.push(line), (line = ""), (col = 0);
    else if (ch === "\r") col = 0;
    else if (ch) (line = line.slice(0, col).padEnd(col) + ch + line.slice(col + 1)), col++;
  }
  return [...lines, line].join("\n");
}

async function run(method, question, typed) {
  const input = Object.assign(new PassThrough(), { isTTY: true, setRawMode() {} });
  const stdin = Object.getOwnPropertyDescriptor(process, "stdin");
  const write = process.stderr.write;
  let raw = "";
  Object.defineProperty(process, "stdin", { value: input, configurable: true });
  process.stderr.write = (s) => ((raw += s), true);
  try {
    const answer = terminalPrompt()[method](question);
    setImmediate(() => input.write(typed + "\r"));
    return { answer: await answer, screen: screen(raw) };
  } finally {
    process.stderr.write = write;
    Object.defineProperty(process, "stdin", stdin);
  }
}

test("a question stays visible while it is answered", async () => {
  const r = await run("ask", "Keep it? [Y/n]", "n");
  assert.equal(r.answer, "n");
  assert.match(r.screen, /Keep it\? \[Y\/n\] n/);
});

test("a key prompt stays visible, and what is typed does not appear", async () => {
  const r = await run("askHidden", "Paste your key:", "secret-value");
  assert.equal(r.answer, "secret-value");
  assert.match(r.screen, /Paste your key:/);
  assert.ok(!r.screen.includes("secret"));
});
