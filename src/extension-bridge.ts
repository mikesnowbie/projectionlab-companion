import { createServer, type IncomingMessage } from "http";
import { WebSocketServer, WebSocket } from "ws";
import { randomUUID } from "crypto";
import type { BridgeCommand, BridgeMessage, PendingRequest, ConnectionStatus } from "./types.js";
import { logger } from "./logger.js";
import { loadOrCreatePairingToken } from "./pairing.js";
import {
  PROTOCOL_VERSION,
  clientProof,
  isReadMethod,
  isRequestOp,
  isWriteMethod,
  newNonce,
  safeEqualHex,
  serverProof,
  type RequestOp,
} from "./protocol.js";
import { SERVER_VERSION } from "./version.js";

const COMMAND_TIMEOUT_MS = 30_000;
const HANDSHAKE_TIMEOUT_MS = 5_000;
const PREAUTH_MAX_BYTES = 4_096;
const MAX_PAYLOAD_BYTES = 128 * 1024 * 1024; // full exports can be several MB
const AUTH_FAILURE_LIMIT = 5;
const AUTH_FAILURE_WINDOW_MS = 60_000;
const AUTH_LOCKOUT_MS = 60_000;

const MAX_REQUEST_BYTES = 64 * 1024;
const MAX_REQUESTS_PER_MINUTE = 60;

/** Answers requests from the extension's own popup and mapping page. */
export type RequestHandler = (op: RequestOp, params: Record<string, unknown>) => Promise<unknown>;

export const CLOSE = {
  POLICY: 1008,
  AUTH_FAILED: 4001,
  PROTOCOL_MISMATCH: 4002,
  REPLACED: 4003,
  LOCKED_OUT: 4029,
} as const;

export interface BridgeOptions {
  /**
   * When the port is already taken, retry binding every N ms, so the service
   * recovers by itself once the other program lets go.
   */
  retryListenMs?: number;
  /** Override the pairing code (tests). Defaults to the code in the config dir. */
  pairingToken?: string;
  /** Accept only this extension id in the Origin header (optional hardening). */
  extensionId?: string;
}

/** Origins allowed to connect: browser extensions only, never web pages. */
export function isAllowedOrigin(origin: string | undefined, extensionId?: string): boolean {
  if (origin === undefined) return true; // native clients (tests, scripts) still need the pairing code
  const m = /^(chrome-extension|moz-extension|extension):\/\/([a-z0-9-]+)$/i.exec(origin);
  if (!m) return false;
  return extensionId ? m[2] === extensionId : true;
}

function isLoopback(remote: string): boolean {
  return remote === "127.0.0.1" || remote === "::1" || remote === "::ffff:127.0.0.1";
}

/**
 * The service's end of the connection to the browser extension. Exactly one of
 * these runs per user, inside the background service (service.ts). Everything
 * else reaches the extension through ServiceClient.
 */
export class ExtensionBridge {
  private wss: WebSocketServer;
  private httpServer: ReturnType<typeof createServer>;
  private listenError: Error | null = null;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private port: number;
  private client: WebSocket | null = null;
  private pending = new Map<string, PendingRequest>();
  private status: ConnectionStatus = { connected: false };
  private token: string;
  private extensionId?: string;
  private authFailures: number[] = [];
  private lockedUntil = 0;
  private remoteAllowEdits = false;
  /** Why the extension was last turned away, until it connects. */
  private refusal: "pairing" | "version" | null = null;
  private requestHandler: RequestHandler | null = null;
  private requestTimes: number[] = [];
  private statusListener: () => void = () => {};

  constructor(port: number, options: BridgeOptions = {}) {
    this.port = port;
    this.token = options.pairingToken ?? loadOrCreatePairingToken();
    this.extensionId = options.extensionId ?? process.env.PROJECTIONLAB_EXTENSION_ID ?? undefined;

    // No HTTP endpoints: a web page probing localhost learns nothing.
    const httpServer = createServer((_req, res) => {
      res.writeHead(404);
      res.end();
    });

    this.httpServer = httpServer;
    this.wss = new WebSocketServer({
      server: httpServer,
      maxPayload: MAX_PAYLOAD_BYTES,
      verifyClient: (info: { origin?: string; req: IncomingMessage }, done: (ok: boolean, code?: number) => void) => {
        const remote = info.req.socket.remoteAddress ?? "";
        const origin = info.req.headers.origin;
        if (!isLoopback(remote)) return done(false, 403);
        if (!isAllowedOrigin(origin, this.extensionId)) {
          logger.warn("Rejected bridge connection from a disallowed origin");
          return done(false, 403);
        }
        done(true);
      },
    });
    this.wss.on("connection", this.handleConnection.bind(this));
    // ws repeats the HTTP server's errors here and would crash the process
    // without a listener. They are handled on httpServer below.
    this.wss.on("error", () => {});

    // Without an 'error' listener a taken port is an unhandled EADDRINUSE that
    // kills the whole process. Record it instead, so every tool call can say
    // exactly what is wrong. Callers match on the "EADDRINUSE" token.
    httpServer.on("error", (err: NodeJS.ErrnoException) => {
      if (err.code === "EADDRINUSE") {
        this.listenError = new Error(
          `EADDRINUSE: bridge port 127.0.0.1:${port} is already held by another process ` +
            "on this computer. Stop that program, or choose another port with " +
            "`projectionlab-companion setup --port <number>` and in the extension's popup."
        );
      } else {
        this.listenError = err;
      }
      logger.error("Bridge server failed to listen", { port, error: this.listenError.message });
      if (options.retryListenMs && err.code === "EADDRINUSE") {
        this.retryTimer = setTimeout(() => this.tryListen(), options.retryListenMs);
        this.retryTimer.unref?.();
      }
    });

    this.tryListen();
  }

  private tryListen() {
    this.retryTimer = null;
    this.httpServer.listen(this.port, "127.0.0.1", () => {
      this.listenError = null;
      this.statusListener();
      logger.info(`Bridge server listening on 127.0.0.1:${this.port}`);
    });
  }

  /** Resolves once the server is listening. Rejects if the port is taken. */
  ready(): Promise<void> {
    if (this.httpServer.listening) return Promise.resolve();
    if (this.listenError) return Promise.reject(this.listenError);
    return new Promise((resolve, reject) => {
      this.httpServer.once("listening", () => resolve());
      this.httpServer.once("error", reject);
    });
  }

  getRefusal() {
    return this.refusal;
  }

  /** Called whenever the connection state or the edit switch may have changed. */
  onStatusChange(listener: () => void) {
    this.statusListener = listener;
  }

  /** Non-null while the bridge cannot listen (e.g. port already in use). */
  getListenError(): Error | null {
    return this.listenError;
  }

  private recordAuthFailure() {
    const now = Date.now();
    this.authFailures = this.authFailures.filter((t) => now - t < AUTH_FAILURE_WINDOW_MS);
    this.authFailures.push(now);
    if (this.authFailures.length >= AUTH_FAILURE_LIMIT) {
      this.lockedUntil = now + AUTH_LOCKOUT_MS;
      this.authFailures = [];
      logger.warn("Too many failed pairing attempts; refusing new connections for 60s");
    }
  }

  private handleConnection(ws: WebSocket, req: IncomingMessage) {
    const remote = req.socket.remoteAddress ?? "";
    if (Date.now() < this.lockedUntil) {
      ws.close(CLOSE.LOCKED_OUT, "Try again later");
      return;
    }

    const serverNonce = newNonce();
    let done = false;
    const fail = (code: number, reason: string, countAsAuthFailure: boolean) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (countAsAuthFailure) this.recordAuthFailure();
      ws.close(code, reason);
    };
    const timer = setTimeout(() => fail(CLOSE.AUTH_FAILED, "Handshake timeout", true), HANDSHAKE_TIMEOUT_MS);

    ws.send(JSON.stringify({ type: "challenge", protocol: PROTOCOL_VERSION, nonce: serverNonce }));

    ws.once("message", (raw, isBinary) => {
      if (done) return;
      const size = Array.isArray(raw) ? raw.reduce((n, b) => n + b.length, 0) : (raw as Buffer).byteLength;
      if (isBinary || size > PREAUTH_MAX_BYTES) return fail(CLOSE.POLICY, "Bad handshake", true);

      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(raw.toString());
      } catch {
        return fail(CLOSE.POLICY, "Bad handshake", true);
      }
      if (msg.type !== "hello") return fail(CLOSE.POLICY, "Bad handshake", true);
      if (msg.protocol !== PROTOCOL_VERSION) {
        logger.warn("Companion extension speaks a different protocol version; update the extension or server");
        this.refusal = "version";
        this.statusListener();
        return fail(CLOSE.PROTOCOL_MISMATCH, "Protocol version mismatch", false);
      }
      const clientNonce = typeof msg.nonce === "string" && msg.nonce.length >= 16 && msg.nonce.length <= 128 ? msg.nonce : null;
      if (!clientNonce || !safeEqualHex(msg.mac, clientProof(this.token, serverNonce, clientNonce))) {
        logger.warn("Companion extension failed the pairing check");
        this.refusal = "pairing";
        this.statusListener();
        return fail(CLOSE.AUTH_FAILED, "Pairing check failed", true);
      }

      done = true;
      clearTimeout(timer);
      ws.send(JSON.stringify({ type: "welcome", mac: serverProof(this.token, serverNonce, clientNonce), serverVersion: SERVER_VERSION }));

      if (this.client && this.client.readyState === WebSocket.OPEN) {
        logger.info("Replacing existing companion connection");
        this.client.close(CLOSE.REPLACED, "Replaced by new connection");
      }

      this.client = ws;
      this.refusal = null;
      this.remoteAllowEdits = msg.allowEdits === true;
      this.status = { connected: true, connectedAt: new Date(), remoteAddress: remote };
      logger.info("Companion extension connected", { allowEdits: this.remoteAllowEdits });
      this.statusListener();

      ws.on("message", (data) => this.handleMessage(ws, data.toString()));
      ws.on("close", () => {
        if (this.client === ws) {
          this.client = null;
          this.remoteAllowEdits = false;
          this.status = { connected: false };
          logger.info("Companion extension disconnected");
          this.rejectAllPending("Companion extension disconnected");
          this.statusListener();
        }
      });
    });

    ws.on("error", (err) => logger.error("WebSocket error", { error: err.message }));
  }

  private handleMessage(ws: WebSocket, raw: string) {
    if (ws !== this.client) return;
    let msg: BridgeMessage & { type?: string; allowEdits?: unknown };
    try {
      msg = JSON.parse(raw);
    } catch {
      logger.error("Received malformed message from companion extension");
      return;
    }

    if (msg.type === "settings") {
      this.remoteAllowEdits = msg.allowEdits === true;
      logger.info("Companion extension settings changed", { allowEdits: this.remoteAllowEdits });
      this.statusListener();
      return;
    }
    if (msg.type === "request") {
      void this.handleRequest(ws, msg as unknown as Record<string, unknown>, raw.length);
      return;
    }
    if (msg.type === "ping" || typeof msg.id !== "string") return;

    const pending = this.pending.get(msg.id);
    if (!pending) return;

    clearTimeout(pending.timeout);
    this.pending.delete(msg.id);

    if (msg.error !== undefined) {
      pending.reject(new Error(String(msg.error).slice(0, 1000)));
    } else {
      pending.resolve(msg.result);
    }
  }

  /** Until a handler is set, every request is declined. */
  setRequestHandler(handler: RequestHandler) {
    this.requestHandler = handler;
  }

  private async handleRequest(ws: WebSocket, msg: Record<string, unknown>, size: number) {
    const { id, op, params } = msg;
    if (typeof id !== "string" || id.length === 0 || id.length > 64) return;
    const reply = (body: { result: unknown } | { error: string }) => {
      if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: "response", id, ...body }));
    };

    if (size > MAX_REQUEST_BYTES) return reply({ error: "That request is too large." });
    if (!isRequestOp(op)) return reply({ error: "The server does not know that request." });
    if (params === null || typeof params !== "object" || Array.isArray(params)) return reply({ error: "Bad request." });
    const now = Date.now();
    this.requestTimes = this.requestTimes.filter((t) => now - t < 60_000);
    if (this.requestTimes.length >= MAX_REQUESTS_PER_MINUTE) return reply({ error: "Too many requests; try again in a minute." });
    this.requestTimes.push(now);
    if (!this.requestHandler) {
      return reply({ error: "The companion service is not ready for that yet. Try again in a moment." });
    }

    try {
      reply({ result: (await this.requestHandler(op, params as Record<string, unknown>)) ?? null });
    } catch (err) {
      reply({ error: String((err as Error).message || err).slice(0, 1000) });
    }
  }

  private rejectAllPending(reason: string) {
    for (const [id, pending] of this.pending) {
      clearTimeout(pending.timeout);
      pending.reject(new Error(reason));
      this.pending.delete(id);
    }
  }

  getStatus(): ConnectionStatus & { allowEdits: boolean } {
    return { ...this.status, allowEdits: this.remoteAllowEdits };
  }

  isConnected(): boolean {
    return this.client !== null && this.client.readyState === WebSocket.OPEN;
  }

  /** Whether the connected extension currently allows edits. */
  editsAllowed(): boolean {
    return this.isConnected() && this.remoteAllowEdits;
  }

  async execute(command: string, args: unknown[] = []): Promise<unknown> {
    if (!isReadMethod(command) && !isWriteMethod(command)) {
      throw new Error(`"${command}" is not an allowed Plugin API method for this server.`);
    }
    if (this.listenError && !this.isConnected()) {
      throw this.listenError;
    }
    if (!this.isConnected()) {
      throw new Error(
        "The ProjectionLab companion extension is not connected. " +
          "Make sure it is installed and paired, and that ProjectionLab is open in a tab."
      );
    }
    if (isWriteMethod(command) && !this.remoteAllowEdits) {
      throw new Error(
        'Edits are turned off in the companion extension. Turn on "Allow edits" in its popup to let this write through.'
      );
    }

    const id = randomUUID();
    const payload: BridgeCommand = { id, command, args };

    return new Promise<unknown>((resolve, reject) => {
      const timeout = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Command "${command}" timed out after ${COMMAND_TIMEOUT_MS / 1000}s`));
      }, COMMAND_TIMEOUT_MS);

      this.pending.set(id, { resolve, reject, timeout });

      logger.debug("Sending command to companion extension", { command, id });
      this.client!.send(JSON.stringify(payload));
    });
  }

  /** Stop listening and drop the connection (tests and clean shutdown). */
  async close(): Promise<void> {
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.rejectAllPending("Bridge closed");
    for (const c of this.wss.clients) c.terminate();
    await new Promise<void>((resolve) => this.wss.close(() => resolve()));
    await new Promise<void>((resolve) => this.httpServer.close(() => resolve()));
  }
}
