// Handshake math shared by background.js and the tests. Pure WebCrypto, no chrome.* APIs.

export async function hmacHex(token, message) {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(token), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(message));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export function equalStrings(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export function randomNonce() {
  const bytes = crypto.getRandomValues(new Uint8Array(24));
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** What the extension sends to prove it holds the pairing code. */
export function clientProof(token, serverNonce, clientNonce) {
  return hmacHex(token, `plc-client:${serverNonce}:${clientNonce}`);
}

/** True only if the server's welcome proves it holds the same pairing code. */
export async function isGenuineServer(token, serverNonce, clientNonce, mac) {
  return equalStrings(mac, await hmacHex(token, `plc-server:${clientNonce}:${serverNonce}`));
}
