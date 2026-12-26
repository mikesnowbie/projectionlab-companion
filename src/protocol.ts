import { createHmac, randomBytes, timingSafeEqual } from "crypto";

/**
 * Wire protocol between this server and the companion extension.
 *
 * Handshake (every connection, fresh nonces each time, so nothing can be replayed):
 *   server -> { type: "challenge", protocol, nonce: sN }
 *   client -> { type: "hello", protocol, nonce: cN, mac: HMAC(token, "plc-client:" + sN + ":" + cN), allowEdits }
 *   server -> { type: "welcome", mac: HMAC(token, "plc-server:" + cN + ":" + sN), serverVersion }
 * The server proves itself too, so a process squatting the port cannot drive
 * the extension. The pairing token itself never crosses the socket.
 *
 * After the handshake:
 *   server -> { id, command, args }        client -> { id, result } | { id, error }
 *   client -> { type: "settings", allowEdits }   client -> { type: "ping" }
 *   client -> { type: "request", id, op, params }
 *                                          server -> { type: "response", id, result } | { ..., error }
 * Requests come from the extension's own popup and mapping page. The list of
 * ops is fixed, and none of them can return the YNAB token or the API key.
 *
 * Keep the lists identical to extension/allowlist.js (a test checks).
 */
export const PROTOCOL_VERSION = 1;
export const REQUIRED_API_VERSION = 2;

export const READ_METHODS = ["exportData", "getAccounts", "validateApiKey", "__introspect"] as const;
export const WRITE_METHODS = ["updateAccountValues", "restorePlans"] as const;

/** What the extension's own screens may ask the server to do. */
export const REQUEST_OPS = ["ynab.load", "ynab.save", "ynab.preview", "ynab.apply"] as const;
export type RequestOp = (typeof REQUEST_OPS)[number];

export function isRequestOp(op: unknown): op is RequestOp {
  return (REQUEST_OPS as readonly unknown[]).includes(op);
}

export type ReadMethod = (typeof READ_METHODS)[number];
export type WriteMethod = (typeof WRITE_METHODS)[number];

export function isReadMethod(m: string): m is ReadMethod {
  return (READ_METHODS as readonly string[]).includes(m);
}

export function isWriteMethod(m: string): m is WriteMethod {
  return (WRITE_METHODS as readonly string[]).includes(m);
}

export function newNonce(): string {
  return randomBytes(24).toString("base64url");
}

function mac(token: string, message: string): string {
  return createHmac("sha256", Buffer.from(token, "utf8")).update(message).digest("hex");
}

export function clientProof(token: string, serverNonce: string, clientNonce: string): string {
  return mac(token, `plc-client:${serverNonce}:${clientNonce}`);
}

export function serverProof(token: string, serverNonce: string, clientNonce: string): string {
  return mac(token, `plc-server:${clientNonce}:${serverNonce}`);
}

export function safeEqualHex(a: unknown, b: string): boolean {
  if (typeof a !== "string" || a.length !== b.length) return false;
  return timingSafeEqual(Buffer.from(a), Buffer.from(b));
}
