/**
 * Builds the server once, before any test file runs. Tests that start `dist/src/cli.js` as a
 * process used to rebuild it in their own `beforeAll`; files run in parallel, so one file's
 * build could rewrite `dist/` while another started a server from it, and a server that loads a
 * half-written module exits at once ("Connection closed").
 */
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { ROOT } from "./helpers.js";

export default function setup() {
  execFileSync("npx", ["tsc", "-p", "tsconfig.build.json"], { cwd: join(ROOT, "server"), stdio: "inherit" });
}
