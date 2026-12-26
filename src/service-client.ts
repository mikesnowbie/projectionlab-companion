import { spawn } from "child_process";
import { randomUUID } from "crypto";
import { connect, type Socket } from "net";
import path from "path";
import { fileURLToPath } from "url";
import { LOCAL_PROTOCOL, localProof, readLines, sendLine, socketPath, type LinkStatus } from "./local-link.js";
import { logger } from "./logger.js";
import { loadOrCreatePairingToken } from "./pairing.js";
import { isReadMethod, isWriteMethod, newNonce, safeEqualHex } from "./protocol.js";
import type { Bridge, ConnectionStatus } from "./types.js";
import { SERVER_VERSION } from "./version.js";

const START_WAIT_MS = 10_000;
const CALL_TIMEOUT_MS = 40_000; // longer than the service's own limit, so its clearer error wins

/** True if version a is newer than b. */
export function isNewer(a: string, b: string): boolean {
  const pa = a.split(".").map(Number);
  const pb = b.split(".").map(Number);
  for (let i = 0; i < 3; i++) if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) > (pb[i] || 0);
  return false;
}

/** Start the service on its own, so it outlives the app that needed it first. */
export function spawnService(): void {
  const env = { ...process.env };
  // The service must behave the same whoever starts it: it reads its own keys
  // and port, and never inherits one app's.
  for (const name of ["PROJECTIONLAB_API_KEY", "YNAB_ACCESS_TOKEN", "PROJECTIONLAB_BRIDGE_PORT"]) delete env[name];
  const entry = path.join(path.dirname(fileURLToPath(import.meta.url)), "service-main.js");
  spawn(process.execPath, [entry], { detached: true, stdio: "ignore", windowsHide: true, env }).unref();
}

interface Pending {
  method: string;
  resolve(value: unknown): void;
  reject(err: Error): void;
  timer?: ReturnType<typeof setTimeout>;
}

export interface ClientOptions {
  pairingToken?: string;
  /** How to start the service when it isn't running. `false` never starts it. */
  start?: (() => void) | false;
}

/** The link to ProjectionLab used by the MCP server, the command line, and scripts. */
export class ServiceClient implements Bridge {
  private socket: Socket | null = null;
  private status: LinkStatus = { connected: false, allowEdits: false };
  private pending = new Map<string, Pending>();
  private linking: Promise<void> | null = null;
  private linkError: Error | null = null;
  private closed = false;
  /** Until when it is worth waiting for the extension to notice the service. */
  private graceUntil = 0;
  private token: string;
  serviceVersion: string | null = null;

  constructor(private options: ClientOptions = {}) {
    this.token = options.pairingToken ?? loadOrCreatePairingToken();
    this.link().catch(() => {});
  }

  /** Connect to the service, starting it if needed. */
  link(): Promise<void> {
    if (this.socket) return Promise.resolve();
    this.linking ??= this.establish()
      .then(
        () => void (this.linkError = null),
        (err) => {
          this.linkError = err as Error;
          throw err;
        }
      )
      .finally(() => (this.linking = null));
    return this.linking;
  }

  private async establish(): Promise<void> {
    const start = this.options.start ?? spawnService;
    const deadline = Date.now() + START_WAIT_MS;
    let started = false;
    let replaced = false;
    while (!this.closed) {
      try {
        const older = await this.open();
        if (!older || replaced || start === false) {
          // A new service waits for the extension's next retry, up to 30 seconds away.
          this.graceUntil = Date.now() + (started || replaced ? 35_000 : 3_000);
          return;
        }
        // Installed update, old service still running: let it finish and take over.
        replaced = true;
        logger.info("Replacing an older companion service", { from: this.serviceVersion });
        const old = this.socket!;
        const gone = new Promise((r) => old.once("close", r));
        await this.call("stop");
        await gone;
      } catch (err) {
        if (err instanceof LinkRefused || start === false) throw err;
        if (!started) {
          started = true;
          start();
        }
        if (Date.now() > deadline) {
          throw new Error("The companion service did not start. Run `projectionlab-companion status` to see why.");
        }
        await new Promise((r) => setTimeout(r, 100));
      }
    }
    throw new Error("Closed.");
  }

  /** One connection attempt. Resolves true if the service is an older version than this client. */
  private open(): Promise<boolean> {
    return new Promise((resolve, reject) => {
      const socket = connect(socketPath());
      const nonce = newNonce();
      let serviceNonce = "";
      let ready = false;
      const fail = (err: Error) => {
        socket.destroy();
        reject(err);
      };
      const timer = setTimeout(() => fail(new Error("The companion service did not answer.")), 5_000);
      socket.on("error", (err) => !ready && fail(err));
      socket.on("close", () => {
        clearTimeout(timer);
        if (!ready) return reject(new Error("The companion service closed the connection."));
        if (this.socket === socket) this.lost();
      });
      readLines(socket, (msg) => {
        if (msg.type === "challenge" && !serviceNonce) {
          if (msg.protocol !== LOCAL_PROTOCOL) {
            return fail(new LinkRefused("The running companion service is a different version. Run `projectionlab-companion service stop`, then try again."));
          }
          serviceNonce = String(msg.nonce);
          this.serviceVersion = String(msg.version);
          sendLine(socket, { type: "hello", protocol: LOCAL_PROTOCOL, nonce, mac: localProof(this.token, "client", serviceNonce, nonce) });
        } else if (msg.type === "welcome" && serviceNonce && !ready) {
          if (!safeEqualHex(msg.mac, localProof(this.token, "service", serviceNonce, nonce))) {
            return fail(new LinkRefused("The program answering as the companion service failed the pairing check. Nothing was sent to it."));
          }
          ready = true;
          clearTimeout(timer);
          this.socket = socket;
          this.status = msg.status as LinkStatus;
          resolve(isNewer(SERVER_VERSION, this.serviceVersion ?? "0"));
        } else if (ready && msg.type === "status") {
          this.status = msg.status as LinkStatus;
        } else if (ready && msg.type === "reply") {
          const p = this.pending.get(String(msg.id));
          if (!p) return;
          this.pending.delete(String(msg.id));
          clearTimeout(p.timer);
          if (msg.error !== undefined) p.reject(new Error(String(msg.error)));
          else p.resolve(msg.result);
        }
      });
    });
  }

  private lost() {
    this.socket = null;
    this.status = { connected: false, allowEdits: false };
    for (const p of this.pending.values()) {
      clearTimeout(p.timer);
      p.reject(
        new Error(
          isWriteMethod(p.method)
            ? "The companion service stopped during a change. It may or may not have been saved; check ProjectionLab before trying again."
            : "The companion service stopped. Try again."
        )
      );
    }
    this.pending.clear();
    // Reconnect only when next used. Doing it now would restart a service the
    // user has just stopped, for as long as any AI app stays open.
  }

  private call(op: string, extra: Record<string, unknown> = {}, timeoutMs?: number): Promise<unknown> {
    const socket = this.socket;
    if (!socket) return Promise.reject(this.linkError ?? new Error("Not connected to the companion service."));
    const id = randomUUID();
    const method = String(extra.method ?? op);
    return new Promise((resolve, reject) => {
      const timer = timeoutMs
        ? setTimeout(() => {
            this.pending.delete(id);
            reject(new Error(`"${method}" took too long.`));
          }, timeoutMs)
        : undefined;
      this.pending.set(id, { method, resolve, reject, timer });
      sendLine(socket, { type: "call", id, op, ...extra });
    });
  }

  /** Whether the service has a live connection to the extension. */
  isConnected(): boolean {
    return this.socket !== null && this.status.connected;
  }

  getListenError(): Error | null {
    if (this.status.listenError) return new Error(this.status.listenError);
    return this.socket ? null : this.linkError;
  }

  editsAllowed(): boolean {
    return this.isConnected() && this.status.allowEdits;
  }

  getStatus(): ConnectionStatus & { allowEdits: boolean } {
    return { connected: this.isConnected(), allowEdits: this.editsAllowed() };
  }

  /** Set when the extension reached the service but was turned away. */
  getRefusal(): LinkStatus["refusal"] {
    return this.socket ? this.status.refusal : null;
  }

  async settle(): Promise<void> {
    await this.link().catch(() => {});
    while (this.socket && !this.status.connected && !this.status.listenError && !this.status.refusal && Date.now() < this.graceUntil) {
      await new Promise((r) => setTimeout(r, 100));
    }
  }

  async execute(method: string, args: unknown[] = []): Promise<unknown> {
    if (!isReadMethod(method) && !isWriteMethod(method)) throw new Error(`"${method}" is not an allowed Plugin API method for this server.`);
    await this.link();
    // A write may first wait its turn behind another app's change.
    return this.call("execute", { method, args }, isWriteMethod(method) ? undefined : CALL_TIMEOUT_MS);
  }

  async exclusive<T>(work: () => Promise<T>): Promise<T> {
    await this.link();
    await this.call("lock");
    try {
      return await work();
    } finally {
      await this.call("unlock").catch(() => {});
    }
  }

  /** Ask the service to finish its work and exit. */
  async stopService(): Promise<void> {
    await this.link();
    this.closed = true;
    const socket = this.socket!;
    const gone = new Promise((r) => socket.once("close", r));
    await this.call("stop");
    await gone;
  }

  close(): void {
    this.closed = true;
    this.socket?.destroy();
  }
}

/** The service answered but must not be used. Retrying would not help. */
class LinkRefused extends Error {}
