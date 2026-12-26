import { chmodSync, mkdirSync, rmSync } from "fs";
import { connect, createServer, type Server, type Socket } from "net";
import path from "path";
import { ExtensionBridge } from "./extension-bridge.js";
import { createRequestHandler } from "./companion-requests.js";
import { LOCAL_PROTOCOL, localProof, readLines, sendLine, socketPath, type LinkStatus } from "./local-link.js";
import { logger } from "./logger.js";
import { loadOrCreatePairingToken } from "./pairing.js";
import { configDir } from "./paths.js";
import { isWriteMethod, newNonce, safeEqualHex } from "./protocol.js";
import { requireSecret } from "./secrets.js";
import { bridgePort } from "./settings.js";
import type { Bridge } from "./types.js";
import { SERVER_VERSION } from "./version.js";
import type { YnabToolOptions } from "./ynab-tools.js";

const HELLO_TIMEOUT_MS = 5_000;
const LOCK_MAX_MS = 5 * 60_000;
const STOP_WAIT_MS = 2 * 60_000;

/** One writer at a time, first come first served. */
export class WriteLock {
  private tail: Promise<void> = Promise.resolve();
  private waiting = 0;

  get idle(): boolean {
    return this.waiting === 0;
  }

  async acquire(maxMs = LOCK_MAX_MS): Promise<() => void> {
    this.waiting++;
    const previous = this.tail;
    let open!: () => void;
    this.tail = new Promise((r) => (open = r));
    await previous;
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      clearTimeout(timer);
      this.waiting--;
      open();
    };
    // A client that hangs must not block everyone else for good.
    const timer = setTimeout(() => {
      logger.warn("A write lock was held too long and has been released");
      release();
    }, maxMs);
    timer.unref?.();
    return release;
  }
}

export interface ServiceOptions extends YnabToolOptions {
  port?: number;
  pairingToken?: string;
  /** Test hook: where the popup's ProjectionLab key comes from. */
  projectionlabKey?: () => string;
}

/** Another service already answers on the local socket. */
export class AlreadyRunning extends Error {}

function answers(file: string): Promise<boolean> {
  return new Promise((resolve) => {
    const s = connect(file);
    const done = (ok: boolean) => {
      s.destroy();
      resolve(ok);
    };
    s.once("connect", () => done(true));
    s.once("error", () => done(false));
  });
}

/**
 * The one long-lived process per user. It owns the connection to the
 * extension, passes calls through for local clients, answers the extension's
 * popup, and makes sure only one of them writes at a time. It holds no keys
 * for clients: each call carries its caller's own.
 */
export class Service {
  private bridge!: ExtensionBridge;
  private local!: Server;
  private lock = new WriteLock();
  private clients = new Set<Socket>();
  private inFlight = 0;
  private closing: Promise<void> | null = null;
  private token: string;
  private onStopped: () => void = () => {};
  readonly stopped = new Promise<void>((r) => (this.onStopped = r));

  constructor(private options: ServiceOptions = {}) {
    this.token = options.pairingToken ?? loadOrCreatePairingToken();
  }

  async start(): Promise<void> {
    const file = socketPath();
    mkdirSync(configDir(), { recursive: true, mode: 0o700 });
    if (await answers(file)) throw new AlreadyRunning("The companion service is already running.");

    // Binding the extension's port decides races between two starting services.
    this.bridge = new ExtensionBridge(this.options.port ?? bridgePort(), { pairingToken: this.token, retryListenMs: 5_000 });
    const listening = await this.bridge.ready().then(
      () => true,
      () => false
    );
    if (!listening) {
      // Either another service won the race, or an unrelated program has the port.
      for (let i = 0; i < 15; i++) {
        if (await answers(file)) {
          await this.bridge.close();
          throw new AlreadyRunning("The companion service is already running.");
        }
        await new Promise((r) => setTimeout(r, 100));
      }
      // Unrelated program: run anyway, so clients get the reason instead of silence.
    }

    this.bridge.onStatusChange(() => this.broadcastStatus());
    this.bridge.setRequestHandler(this.popupHandler());

    if (process.platform !== "win32") {
      if (path.dirname(file) !== configDir()) logger.info("Config folder path is long; using a socket in the temp folder");
      rmSync(file, { force: true }); // left behind by a crash: nothing answered on it above
    }
    this.local = createServer((s) => this.accept(s));
    await new Promise<void>((resolve, reject) => {
      this.local.once("error", reject);
      this.local.listen(file, () => resolve());
    });
    if (process.platform !== "win32") chmodSync(file, 0o600);
    logger.info("Companion service started", { version: SERVER_VERSION });
  }

  private status(): LinkStatus {
    const { connected, allowEdits } = this.bridge.getStatus();
    return { connected, allowEdits, listenError: this.bridge.getListenError()?.message, refusal: this.bridge.getRefusal() };
  }

  private broadcastStatus() {
    for (const c of this.clients) sendLine(c, { type: "status", status: this.status() });
  }

  /** The popup's requests run inside the service, under the same write lock as everyone else. */
  private popupHandler() {
    const bridge = this.bridge;
    let holding = false;
    const link: Bridge = {
      isConnected: () => bridge.isConnected(),
      getListenError: () => bridge.getListenError(),
      editsAllowed: () => bridge.editsAllowed(),
      getStatus: () => bridge.getStatus(),
      execute: (method, args) => (isWriteMethod(method) && !holding ? this.withLock(() => bridge.execute(method, args)) : bridge.execute(method, args)),
      exclusive: (work) =>
        this.withLock(async () => {
          holding = true;
          try {
            return await work();
          } finally {
            holding = false;
          }
        }),
    };
    const key = this.options.projectionlabKey ?? (() => requireSecret("projectionlab"));
    let current: { key: string; handle: ReturnType<typeof createRequestHandler> } | null = null;
    return (async (op, params) => {
      const now = key(); // read each time, so a key changed by setup takes effect at once
      if (current?.key !== now) current = { key: now, handle: createRequestHandler(link, now, this.options) };
      this.inFlight++;
      try {
        return await current.handle(op, params);
      } finally {
        this.inFlight--;
      }
    }) as ReturnType<typeof createRequestHandler>;
  }

  private async withLock<T>(work: () => Promise<T>): Promise<T> {
    const release = await this.lock.acquire();
    try {
      return await work();
    } finally {
      release();
    }
  }

  private accept(socket: Socket) {
    const nonce = newNonce();
    let authed = false;
    let release: (() => void) | null = null;
    const timer = setTimeout(() => !authed && socket.destroy(), HELLO_TIMEOUT_MS);
    socket.on("error", () => {});
    socket.on("close", () => {
      clearTimeout(timer);
      this.clients.delete(socket);
      release?.();
    });

    sendLine(socket, { type: "challenge", protocol: LOCAL_PROTOCOL, version: SERVER_VERSION, nonce });
    readLines(
      socket,
      (msg) => {
        if (!authed) {
          const clientNonce = msg.nonce;
          if (msg.type !== "hello" || typeof clientNonce !== "string" || !safeEqualHex(msg.mac, localProof(this.token, "client", nonce, clientNonce))) {
            logger.warn("A local client failed the pairing check");
            return void socket.destroy();
          }
          authed = true;
          clearTimeout(timer);
          this.clients.add(socket);
          return sendLine(socket, { type: "welcome", mac: localProof(this.token, "service", nonce, clientNonce), status: this.status() });
        }
        if (msg.type !== "call" || typeof msg.id !== "string") return;
        const id = msg.id;
        this.handle(msg, socket, {
          held: () => release !== null,
          take: (r) => (release = r),
          drop: () => {
            release?.();
            release = null;
          },
        }).then(
          (result) => sendLine(socket, { type: "reply", id, result: result ?? null }),
          (err) => sendLine(socket, { type: "reply", id, error: String((err as Error).message ?? err).slice(0, 1000) })
        );
      },
      () => (authed ? 128 * 1024 * 1024 : 4_096)
    );
  }

  private async handle(msg: Record<string, unknown>, socket: Socket, hold: { held(): boolean; take(r: () => void): void; drop(): void }): Promise<unknown> {
    if (this.closing && msg.op !== "unlock" && !hold.held()) throw new Error("The companion service is restarting. Try again in a moment.");
    switch (msg.op) {
      case "lock": {
        const release = await this.lock.acquire();
        if (socket.destroyed) release();
        else hold.take(release);
        return true;
      }
      case "unlock":
        hold.drop();
        return true;
      case "stop":
        setImmediate(() => void this.stop()); // after the reply has gone out
        return true;
      case "execute": {
        const method = String(msg.method);
        const args = Array.isArray(msg.args) ? msg.args : [];
        this.inFlight++;
        try {
          const run = () => this.bridge.execute(method, args);
          return await (isWriteMethod(method) && !hold.held() ? this.withLock(run) : run());
        } finally {
          this.inFlight--;
        }
      }
      default:
        throw new Error("Unknown request.");
    }
  }

  /** Finish what is running, then close everything. */
  stop(maxWaitMs = STOP_WAIT_MS): Promise<void> {
    this.closing ??= (async () => {
      const deadline = Date.now() + maxWaitMs;
      while ((this.inFlight > 0 || !this.lock.idle) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
      const gone = new Promise<void>((r) => this.local.close(() => r()));
      for (const c of this.clients) c.end();
      setTimeout(() => this.clients.forEach((c) => c.destroy()), 500).unref();
      await gone;
      await this.bridge.close();
      logger.info("Companion service stopped");
      this.onStopped();
    })();
    return this.closing;
  }
}
