#!/usr/bin/env node
// Builds dist/sonbal.mcpb from the built bundles: server/shim.mjs, server/daemon.mjs, server/convert-worker.mjs,
// server/browser-run-child.mjs and server/connectors/.
//   npm run build && node scripts/build-mcpb.mjs
// Packing runs from the repo root with fixed relative paths (the shell sees no user path). Uses `npx @anthropic-ai/mcpb pack`; the staging folder is dist/mcpb-stage/.
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const dist = join(root, "dist");
const stage = join(dist, "mcpb-stage");
const out = join(dist, "sonbal.mcpb");

for (const f of ["shim.mjs", "daemon.mjs", "convert-worker.mjs", "browser-run-child.mjs", "connectors"]) {
  if (!existsSync(join(dist, f))) { console.error(`error: dist/${f} is missing. Run \`npm run build\` first.`); process.exit(1); }
}

// The manifest version follows package.json.
const manifest = JSON.parse(readFileSync(join(root, "mcpb", "manifest.json"), "utf8"));
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
if (manifest.version !== pkg.version) { console.error(`error: mcpb/manifest.json is version ${manifest.version} but package.json is ${pkg.version}.`); process.exit(1); }

rmSync(stage, { recursive: true, force: true });
mkdirSync(join(stage, "server"), { recursive: true });
cpSync(join(root, "mcpb", "manifest.json"), join(stage, "manifest.json"));
cpSync(join(root, "assets", "brand", "icon-512.png"), join(stage, "icon.png"));
cpSync(join(dist, "shim.mjs"), join(stage, "server", "shim.mjs"));
cpSync(join(dist, "daemon.mjs"), join(stage, "server", "daemon.mjs"));
cpSync(join(dist, "convert-worker.mjs"), join(stage, "server", "convert-worker.mjs")); // document conversion runs in this worker next to the daemon
if (existsSync(join(dist, "map"))) cpSync(join(dist, "map"), join(stage, "server", "map"), { recursive: true }); // the API map (find, connector_add from_openapi)
if (existsSync(join(dist, "skills"))) cpSync(join(dist, "skills"), join(stage, "server", "skills"), { recursive: true }); // research procedures (help "procedure")
cpSync(join(dist, "browser-run-child.mjs"), join(stage, "server", "browser-run-child.mjs")); // browser_run's Playwright child, forked by the daemon from next to it
cpSync(join(dist, "connectors"), join(stage, "server", "connectors"), { recursive: true });
rmSync(out, { force: true });

const r = spawnSync("npx", ["--yes", "@anthropic-ai/mcpb", "pack", "dist/mcpb-stage", "dist/sonbal.mcpb"], { stdio: "inherit", shell: true, cwd: root });
if (r.status !== 0 || !existsSync(out)) {
  console.error("error: `npx @anthropic-ai/mcpb pack` failed (is the package reachable?). The staging folder dist/mcpb-stage/ is ready to pack by hand.");
  process.exit(1);
}
console.log(`built ${out}`);
