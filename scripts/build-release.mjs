#!/usr/bin/env node
// Builds the release bundle the install scripts download: dist/release/sonbal.tar.gz (top folder `sonbal/`: the built
// bundles in dist/ (with connectors and the extension), the bundled plugins in plugins/, package.json, LICENSE,
// THIRD_PARTY_NOTICES.md: the same layout as a checkout, so code that finds files next to dist/ works) and dist/release/sonbal.tar.gz.sha256.
//   npm run build && node scripts/build-release.mjs
// tar runs with relative paths from dist/release (GNU tar reads "C:" in a path as a remote host).
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const dist = join(root, "dist");
const out = join(dist, "release");
const stage = join(out, "stage", "sonbal");
for (const f of ["cli.mjs", "daemon.mjs", "shim.mjs", "connectors"]) {
  if (!existsSync(join(dist, f))) { console.error(`error: dist/${f} is missing. Run \`npm run build\` first.`); process.exit(1); }
}
rmSync(out, { recursive: true, force: true });
mkdirSync(join(stage, "dist"), { recursive: true });
const skip = (name) => name.endsWith(".meta.json") || name.endsWith(".mcpb") || name === "mcpb-stage" || name === "release";
for (const name of readdirSync(dist)) if (!skip(name)) cpSync(join(dist, name), join(stage, "dist", name), { recursive: true });
if (existsSync(join(root, "plugins"))) cpSync(join(root, "plugins"), join(stage, "plugins"), { recursive: true });
for (const f of ["package.json", "LICENSE", "THIRD_PARTY_NOTICES.md"]) cpSync(join(root, f), join(stage, f));
const r = spawnSync("tar", ["-czf", "sonbal.tar.gz", "-C", "stage", "sonbal"], { cwd: out, stdio: "inherit" });
if (r.status !== 0) { console.error("error: tar failed."); process.exit(1); }
rmSync(join(out, "stage"), { recursive: true, force: true });
const sum = createHash("sha256").update(readFileSync(join(out, "sonbal.tar.gz"))).digest("hex");
writeFileSync(join(out, "sonbal.tar.gz.sha256"), `${sum}  sonbal.tar.gz\n`);
console.log(`built ${join(out, "sonbal.tar.gz")} (sha256 ${sum})`);
