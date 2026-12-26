// Builds release/: the extension zip for Edge Add-ons and the npm package.
//   node scripts/package.mjs [tag]
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const json = (f) => JSON.parse(readFileSync(new URL(`../${f}`, import.meta.url), "utf8"));
const { version } = json("package.json");
if (json("extension/manifest.json").version !== version) throw new Error("package.json and extension/manifest.json have different versions.");
const tag = process.argv[2];
if (tag && tag !== `v${version}`) throw new Error(`Tag ${tag} does not match version ${version}.`);

rmSync(`${root}release`, { recursive: true, force: true });
mkdirSync(`${root}release`);
execFileSync("zip", ["-qrX", `../release/companion-for-projectionlab-${version}.zip`, ".", "-x", ".*"], { cwd: `${root}extension`, stdio: "inherit" });
execFileSync("npm", ["pack", "--pack-destination", "release"], { cwd: root, stdio: ["ignore", "ignore", "inherit"] });
console.log(`Built version ${version} in release/`);
