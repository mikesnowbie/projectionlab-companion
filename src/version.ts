import { readFileSync } from "fs";
import path from "path";
import { repoRoot } from "./paths.js";

/** The release version, from package.json (kept in sync with extension/manifest.json by a test). */
export const SERVER_VERSION: string = JSON.parse(readFileSync(path.join(repoRoot(), "package.json"), "utf8")).version;
