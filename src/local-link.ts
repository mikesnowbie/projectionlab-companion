import { createHash, createHmac } from "crypto";
import os from "os";
import path from "path";
import type { Socket } from "net";
import { configDir } from "./paths.js";

/**
 * The link between the background service and its clients (the MCP server, the
 * command line, scripts): JSON, one message per line, over a Unix socket or a
 * Windows named pipe. Browsers can open neither.
 *
 *   service -> { type: "challenge", protocol, version, nonce }
 *   client  -> { type: "hello", protocol, nonce, mac }
 *   service -> { type: "welcome", mac, status }
 *   client  -> { type: "call", id, op: "execute" | "lock" | "unlock" | "stop", method?, args? }
 *   service -> { type: "reply", id, result } | { type: "reply", id, error }
 *   service -> { type: "status", status }
 *
 * Both sides prove they hold the pairing code, because clients send the
 * ProjectionLab key over this link: another program that grabbed the socket
 * name must not receive it.
 */
export const LOCAL_PROTOCOL = 1;
const MAX_LINE = 128 * 1024 * 1024;

export interface LinkStatus {
  connected: boolean;
  allowEdits: boolean;
  /** Why the service cannot listen for the extension, if it can't. */
  listenError?: string;
  /** The extension reached the service but was turned away, and why. */
  refusal?: "pairing" | "version" | null;
}

export function socketPath(): string {
  const dir = configDir();
  const id = createHash("sha256").update(`${os.userInfo().username}:${dir}`).digest("hex").slice(0, 16);
  if (process.platform === "win32") return `\\\\.\\pipe\\projectionlab-companion-${id}`;
  const inDir = path.join(dir, "service.sock");
  // Unix socket paths are limited to about 104 bytes.
  return Buffer.byteLength(inDir) < 100 ? inDir : path.join(os.tmpdir(), `plc-${id}.sock`);
}

export function localProof(token: string, side: "client" | "service", serviceNonce: string, clientNonce: string): string {
  return createHmac("sha256", token).update(`plc-local-${side}:${serviceNonce}:${clientNonce}`).digest("hex");
}

export function sendLine(socket: Socket, message: unknown): void {
  if (!socket.destroyed && socket.writable) socket.write(JSON.stringify(message) + "\n");
}

/** Calls `onMessage` for each complete line. Anything malformed or oversized ends the connection. */
export function readLines(socket: Socket, onMessage: (msg: Record<string, unknown>) => void, limit = () => MAX_LINE): void {
  let chunks: Buffer[] = [];
  let size = 0;
  socket.on("data", (data: Buffer) => {
    let rest = data;
    for (let nl = rest.indexOf(10); nl !== -1; nl = rest.indexOf(10)) {
      const line = Buffer.concat([...chunks, rest.subarray(0, nl)]);
      chunks = [];
      size = 0;
      rest = rest.subarray(nl + 1);
      if (line.length > limit()) return void socket.destroy();
      let msg: unknown;
      try {
        msg = JSON.parse(line.toString("utf8"));
      } catch {
        return void socket.destroy();
      }
      if (msg === null || typeof msg !== "object") return void socket.destroy();
      onMessage(msg as Record<string, unknown>);
      if (socket.destroyed) return;
    }
    if (rest.length) {
      chunks.push(rest);
      size += rest.length;
      if (size > limit()) socket.destroy();
    }
  });
}
