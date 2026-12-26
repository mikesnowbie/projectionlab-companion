import { askSample, sampleOn, stopSample } from "./sample.js";

// Small helpers shared by the popup and the mapping page. Account names come
// from outside, so they only ever reach the page as text, never as HTML.

export function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === "class") node.className = v;
    else if (k.startsWith("aria-")) node.setAttribute(k, v);
    else node[k] = v;
  }
  node.append(...children.filter((c) => c !== null && c !== undefined));
  return node;
}

/** Show a banner at the top of the page while sample mode is on. Returns whether it is. */
export async function showSampleBanner() {
  if (!(await sampleOn())) return false;
  const exit = el("button", { type: "button", class: "link", textContent: "Leave sample mode" });
  exit.addEventListener("click", async () => {
    await stopSample();
    location.reload();
  });
  document.body.prepend(el("p", { id: "sampleBanner", class: "message warn" }, "Sample data. Nothing here is real, and nothing is connected. ", exit));
  return true;
}

/** Send one request to the companion server, through the background worker. Sample mode never gets that far. */
export async function askServer(op, params = {}) {
  if (await sampleOn()) return askSample(op, params);
  const reply = await chrome.runtime.sendMessage({ type: "ask-server", op, params });
  if (!reply) throw new Error("The extension did not answer. Close this and open it again.");
  if (reply.error) throw new Error(reply.error);
  return reply.result;
}
