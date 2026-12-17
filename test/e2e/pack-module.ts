// Test helper: `npm pack` of a devDependency into a folder, so an e2e test can serve it from a loopback registry and
// let the daemon download its optional module the way it does for users (through the test-only MODULE_REGISTRY_ENV).
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { ModuleSpec } from "../../src/core/modules.js";

/** The npm CLI's script, to run with this Node (spawning npm.cmd on Windows needs a shell). */
function npmCli(): string | undefined {
  const given = process.env.npm_execpath;
  if (given && /\.c?js$/.test(given) && existsSync(given)) return given;
  return [join(dirname(process.execPath), "node_modules", "npm", "bin", "npm-cli.js"), join(dirname(process.execPath), "..", "lib", "node_modules", "npm", "bin", "npm-cli.js")]
    .find((p) => existsSync(p));
}

/** npm pack of the dev dependency `spec` names into `dir`: the tarball's bytes and its integrity string. */
export function packModule(spec: ModuleSpec, dir: string): { tgz: Buffer; integrity: string } {
  const args = ["pack", resolve("node_modules", ...spec.name.split("/")), "--pack-destination", dir, "--ignore-scripts", "--silent"];
  const cli = npmCli();
  const r = cli
    ? spawnSync(process.execPath, [cli, ...args], { encoding: "utf8", windowsHide: true })
    : spawnSync("npm", args.map((a) => JSON.stringify(a)), { encoding: "utf8", shell: true, windowsHide: true });
  const file = join(dir, `${spec.name.replace(/^@/, "").replace("/", "-")}-${spec.version}.tgz`);
  if (r.status !== 0 || !existsSync(file)) throw new Error(`npm pack failed (${r.status}): ${r.stderr || r.error}`);
  const tgz = readFileSync(file);
  return { tgz, integrity: `sha512-${createHash("sha512").update(tgz).digest("base64")}` };
}
