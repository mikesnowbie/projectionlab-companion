import { spawnSync } from "child_process";
import { existsSync, mkdirSync, realpathSync, rmSync, writeFileSync } from "fs";
import os from "os";
import path from "path";
import { fileURLToPath } from "url";
import { instanceName } from "./paths.js";

/** Start the background service when the user logs in, with each system's own mechanism. No admin rights needed. */

/**
 * The `node` to write into settings that outlive this process. Package
 * managers run Node from a versioned folder that disappears on upgrade, so
 * prefer the stable name on PATH when it is the same program.
 */
export function stableNode(pathVar = process.env.PATH ?? "", exec = process.execPath): string {
  const name = process.platform === "win32" ? "node.exe" : "node";
  for (const dir of pathVar.split(path.delimiter)) {
    if (!path.isAbsolute(dir)) continue;
    const candidate = path.join(dir, name);
    try {
      if (realpathSync(candidate) === realpathSync(exec)) return candidate;
    } catch {
      // not here
    }
  }
  return exec;
}

export function distFile(name: string): string {
  return path.join(path.dirname(fileURLToPath(import.meta.url)), name);
}

const xml = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

export function launchAgent(label: string, command: string[]): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${xml(label)}</string>
  <key>ProgramArguments</key>
  <array>${command.map((c) => `<string>${xml(c)}</string>`).join("")}</array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>
  <key>ThrottleInterval</key><integer>30</integer>
  <key>ProcessType</key><string>Background</string>
</dict>
</plist>
`;
}

export function systemdUnit(command: string[]): string {
  const quoted = command.map((c) => `"${c.replace(/[\\"]/g, "\\$&").replace(/%/g, "%%").replace(/\$/g, "$$$$")}"`).join(" ");
  return `[Unit]
Description=Companion for ProjectionLab

[Service]
ExecStart=${quoted}
Restart=on-failure
RestartSec=30

[Install]
WantedBy=default.target
`;
}

/** Runs hidden: a console program in the Run key would otherwise open a window. */
export function windowsRunValue(command: string[]): string {
  const q = (s: string) => `'${s.replace(/'/g, "''")}'`;
  const [exe, ...args] = command;
  const list = args.map((a) => q(`"${a}"`)).join(",");
  return `powershell.exe -NoProfile -WindowStyle Hidden -Command "Start-Process -WindowStyle Hidden -FilePath ${q(exe)} -ArgumentList ${list.replace(/"/g, '\\"')}"`;
}

const RUN_KEY = "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run";
const plistPath = () => path.join(os.homedir(), "Library", "LaunchAgents", `${instanceName()}.plist`);
const unitPath = () => path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config"), "systemd", "user", `${instanceName()}.service`);
const run = (cmd: string, args: string[]) => spawnSync(cmd, args, { stdio: "ignore", windowsHide: true }).status === 0;
const domain = () => `gui/${process.getuid?.()}`;

export function loginItemInstalled(): boolean {
  if (process.platform === "darwin") return existsSync(plistPath());
  if (process.platform === "linux") return existsSync(unitPath());
  if (process.platform === "win32") return run("reg", ["query", RUN_KEY, "/v", instanceName()]);
  return false;
}

/** Longer than the 10 seconds the service gives its work to finish. */
const REPLACE_WAIT_MS = 15_000;

/** launchd refuses the new copy until the old one has exited, and `bootout` doesn't wait for that. */
export function retry(attempt: () => boolean, waitMs: number): boolean {
  const deadline = Date.now() + waitMs;
  while (!attempt()) {
    if (Date.now() >= deadline) return false;
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200);
  }
  return true;
}

/** Returns false if this system can't do it. The service still starts whenever an app needs it. */
export function installLoginItem(command = [stableNode(), distFile("service-main.js")]): boolean {
  if (process.platform === "darwin") {
    mkdirSync(path.dirname(plistPath()), { recursive: true });
    writeFileSync(plistPath(), launchAgent(instanceName(), command));
    const replacing = run("launchctl", ["bootout", `${domain()}/${instanceName()}`]);
    return retry(() => run("launchctl", ["bootstrap", domain(), plistPath()]), replacing ? REPLACE_WAIT_MS : 0);
  }
  if (process.platform === "linux") {
    mkdirSync(path.dirname(unitPath()), { recursive: true });
    writeFileSync(unitPath(), systemdUnit(command));
    if (run("systemctl", ["--user", "daemon-reload"]) && run("systemctl", ["--user", "enable", "--now", `${instanceName()}.service`])) return true;
    rmSync(unitPath(), { force: true });
    return false;
  }
  if (process.platform === "win32") return run("reg", ["add", RUN_KEY, "/v", instanceName(), "/t", "REG_SZ", "/d", windowsRunValue(command), "/f"]);
  return false;
}

export function removeLoginItem(): void {
  if (process.platform === "darwin") {
    run("launchctl", ["bootout", `${domain()}/${instanceName()}`]);
    rmSync(plistPath(), { force: true });
  } else if (process.platform === "linux") {
    run("systemctl", ["--user", "disable", "--now", `${instanceName()}.service`]);
    rmSync(unitPath(), { force: true });
  } else if (process.platform === "win32") {
    run("reg", ["delete", RUN_KEY, "/v", instanceName(), "/f"]);
  }
}
