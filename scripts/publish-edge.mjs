// Uploads a zip to Microsoft Edge Add-ons, waits for validation, and submits it for review.
// API: https://learn.microsoft.com/microsoft-edge/extensions/update/api/using-addons-api
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const API = "https://api.addons.microsoftedge.microsoft.com/v1/products";

export async function publish({ zip, productId, clientId, apiKey, notes, fetchImpl = fetch, waitMs = 10_000, tries = 30 }) {
  const headers = { Authorization: `ApiKey ${apiKey}`, "X-ClientID": clientId };
  const base = `${API}/${encodeURIComponent(productId)}/submissions`;
  const start = async (url, init) => {
    const r = await fetchImpl(url, { method: "POST", ...init, headers: { ...headers, ...init.headers } });
    if (r.status !== 202) throw new Error(`Microsoft answered ${r.status}: ${(await r.text()).slice(0, 500)}`);
    return r.headers.get("location").split("/").pop();
  };
  const finish = async (url, what) => {
    for (let i = 0; i < tries; i++) {
      await new Promise((r) => setTimeout(r, waitMs));
      const r = await fetchImpl(url, { headers });
      const body = await r.json();
      if (body.status === "Succeeded") return;
      if (body.status === "Failed") throw new Error(`${what} failed: ${JSON.stringify(body).slice(0, 1000)}`);
    }
    throw new Error(`${what} was still not finished. Check Partner Center.`);
  };
  const upload = await start(`${base}/draft/package`, { body: zip, headers: { "Content-Type": "application/zip" } });
  await finish(`${base}/draft/package/operations/${upload}`, "Checking the package");
  const submission = await start(base, { body: JSON.stringify({ notes }), headers: { "Content-Type": "application/json" } });
  await finish(`${base}/operations/${submission}`, "Submitting for review");
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { EDGE_API_KEY: apiKey, EDGE_CLIENT_ID: clientId, EDGE_PRODUCT_ID: productId, TAG } = process.env;
  if (!apiKey || !clientId || !productId) throw new Error("EDGE_API_KEY, EDGE_CLIENT_ID, and EDGE_PRODUCT_ID are required.");
  const notes = `Version ${TAG}. "Try it with sample data" in the popup shows the sync and mapping screens with no account or companion program.`;
  await publish({ zip: readFileSync(process.argv[2]), productId, clientId, apiKey, notes });
  console.log("Submitted for review.");
}
