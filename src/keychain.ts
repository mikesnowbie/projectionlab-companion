import { execFileSync, spawnSync } from "child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "fs";
import path from "path";
import { configDir, instanceName } from "./paths.js";

/**
 * The system credential store: macOS Keychain, the Linux Secret Service, or
 * Windows DPAPI (a file only this Windows user can decrypt).
 *
 * Values travel over stdin and stdout only. They never appear in a process's
 * arguments, where other programs could read them.
 */
export function readKeychain(account: string): string | undefined {
  try {
    if (process.platform === "darwin") return read("security", ["find-generic-password", "-s", instanceName(), "-a", account, "-w"]);
    if (process.platform === "linux") return read("secret-tool", ["lookup", "service", instanceName(), "account", account]);
    if (process.platform === "win32") {
      const file = dpapiFile(account);
      return existsSync(file) ? dpapi("Unprotect", readFileSync(file, "utf8").trim()) || undefined : undefined;
    }
  } catch {
    // Not found, or the credential tool is not installed.
  }
  return undefined;
}

function read(cmd: string, args: string[]): string | undefined {
  return execFileSync(cmd, args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim() || undefined;
}

/** Store a value, replacing any earlier one. Returns false if this system has no usable store. */
export function writeKeychain(account: string, value: string, label: string): boolean {
  // Keys are printable ASCII. Anything else is a paste accident, and refusing
  // it here keeps every store's input format unambiguous.
  if (!/^[\x21-\x7e]{1,4096}$/.test(value)) throw new Error("That doesn't look like a key: it contains spaces or unusual characters.");
  if (process.platform === "darwin") {
    // `security -i` reads its command from stdin; -X takes the value as hex.
    const command = `add-generic-password -U -s "${instanceName()}" -a "${account}" -l "${instanceName()}: ${label}" -X ${Buffer.from(value).toString("hex")}\n`;
    spawnSync("security", ["-i"], { input: command, stdio: ["pipe", "ignore", "ignore"] });
  } else if (process.platform === "linux") {
    spawnSync("secret-tool", ["store", `--label=${instanceName()}: ${label}`, "service", instanceName(), "account", account], {
      input: value,
      stdio: ["pipe", "ignore", "ignore"],
    });
  } else if (process.platform === "win32") {
    const sealed = dpapi("Protect", value);
    if (!sealed) return false;
    mkdirSync(path.dirname(dpapiFile(account)), { recursive: true });
    writeFileSync(dpapiFile(account), sealed + "\n", { mode: 0o600 });
  }
  return readKeychain(account) === value;
}

export function deleteKeychain(account: string): void {
  if (process.platform === "darwin") spawnSync("security", ["delete-generic-password", "-s", instanceName(), "-a", account], { stdio: "ignore" });
  else if (process.platform === "linux") spawnSync("secret-tool", ["clear", "service", instanceName(), "account", account], { stdio: "ignore" });
  else if (process.platform === "win32") rmSync(dpapiFile(account), { force: true });
}

const dpapiFile = (account: string) => path.join(configDir(), "keys", `${account}.dpapi`);

function dpapi(op: "Protect" | "Unprotect", input: string): string | undefined {
  const lines = [
    "$ErrorActionPreference = 'Stop'",
    "Add-Type -AssemblyName System.Security",
    "$in = [Console]::In.ReadToEnd().Trim()",
    "$scope = [Security.Cryptography.DataProtectionScope]::CurrentUser",
    op === "Protect"
      ? "[Console]::Out.Write([Convert]::ToBase64String([Security.Cryptography.ProtectedData]::Protect([Text.Encoding]::UTF8.GetBytes($in), $null, $scope)))"
      : "[Console]::Out.Write([Text.Encoding]::UTF8.GetString([Security.Cryptography.ProtectedData]::Unprotect([Convert]::FromBase64String($in), $null, $scope)))",
  ];
  const script = Buffer.from(lines.join("\n"), "utf16le").toString("base64");
  const r = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-EncodedCommand", script], { input, encoding: "utf8", windowsHide: true, stdio: ["pipe", "pipe", "ignore"] });
  return r.status === 0 ? r.stdout.trim() : undefined;
}
