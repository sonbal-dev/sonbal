// Bundles each entry point into one self-contained ESM file (no node_modules needed at run time).
import { shipsConnectorFile } from "./scripts/connector-files.mjs";
import { build } from "esbuild";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
// These .ts files have no relative imports, so plain Node (which strips the types) loads them as they are.
import { buildManifest } from "./extension/manifest.ts";
import { BRAND } from "./src/brand.ts";
import { EXTENSION_PUBLIC_KEY } from "./src/web/extension/key.ts";

// src/version.ts's VERSION is package.json's version; that file imports "./brand.js", which plain Node cannot map to .ts.
const VERSION = JSON.parse(readFileSync("package.json", "utf8")).version;

/** The build id (src/version.ts BUILD): <PREFIX>_BUILD when given (a Docker build has no .git), else the commit. */
function buildId() {
  const given = process.env[`${BRAND.envPrefix}_BUILD`];
  if (given) return given;
  try {
    const git = (args) => execFileSync("git", args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    return `${git(["rev-parse", "--short=7", "HEAD"])}${git(["status", "--porcelain", "--untracked-files=no"]) !== "" ? "-dirty" : ""}`;
  } catch {
    return "unknown";
  }
}
const BUILD = buildId();

// The converters (run.ts and the DOM, PDF and DOCX libraries) belong in convert-worker.mjs only. convert/index.ts loads
// them in its own thread only when running from source (tests), so in the bundles that import stays a plain import of a
// file that is not there, and the daemon and CLI bundles do not carry the libraries.
const converterInWorkerOnly = {
  name: "converter-in-worker-only",
  setup(b) {
    b.onResolve({ filter: /^\.\/run\.js$/ }, (a) => (/[\\/]web[\\/]convert[\\/]index\.ts$/.test(a.importer) ? { path: "./run.js", external: true } : undefined));
  },
};

rmSync("dist", { recursive: true, force: true });
const mainBuild = build({
  plugins: [converterInWorkerOnly],
  entryPoints: { daemon: "src/daemon/main.ts", shim: "src/shim/main.ts", cli: "src/cli/main.ts", "convert-worker": "src/web/convert/worker.ts", "plugin-host": "src/plugins/host.ts" },
  outdir: "dist",
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node22",
  outExtension: { ".js": ".mjs" },
  logLevel: "warning",
  metafile: true,
  define: { __SONBAL_BUILD__: JSON.stringify(BUILD) },
  banner: { js: "import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);" },
});

// browser_run's Playwright child (design 7.2): the daemon forks it from next to itself (RUN_CHILD_FILE in
// src/web/control/engines/run-protocol.ts). playwright-core stays out of it: the child loads it at run time from the
// module folder its init message names (the pinned module in the Sonbal home).
const childBuild = build({
  entryPoints: { "browser-run-child": "src/web/control/engines/run-child.ts" },
  outdir: "dist",
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node22",
  outExtension: { ".js": ".mjs" },
  external: ["playwright-core"],
  logLevel: "warning",
});
// The two builds share nothing: run them together.
const [{ metafile }] = await Promise.all([mainBuild, childBuild]);

// Copy bundled connector definitions and the API lists beside them (<id>/apis.json, <id>.apis.json; the registry
// reads them at run time, src/connectors/registry.ts catalogFileOf).
// The API map (src/connectors/map.ts reads dist/map).
if (existsSync("map")) cpSync("map", "dist/map", { recursive: true });
// Research procedures (src/mcp/procedures.ts reads dist/skills).
if (existsSync("skills")) cpSync("skills", "dist/skills", { recursive: true });
if (existsSync("connectors")) {
  mkdirSync("dist/connectors", { recursive: true });
  for (const f of readdirSync("connectors", { recursive: true, encoding: "utf8" })) {
    if (shipsConnectorFile(f)) {
      const to = join("dist/connectors", f);
      mkdirSync(join(to, ".."), { recursive: true });
      cpSync(join("connectors", f), to);
    }
  }
}
// The shim's own inputs, so the e2e test can check it bundles only the shim import set.
const shim = metafile.outputs["dist/shim.mjs"];
writeFileSync("dist/shim.meta.json", JSON.stringify({ inputs: shim.inputs, bytes: shim.bytes }, null, 2));
// The daemon's input file names, so the e2e test can check the converter libraries stay in the worker bundle.
const daemon = metafile.outputs["dist/daemon.mjs"];
writeFileSync("dist/daemon.meta.json", JSON.stringify({ inputs: Object.keys(daemon.inputs), bytes: daemon.bytes }, null, 2));

// The browser extension (design 4, 5.1): its service worker and popup, bundled for the browser, its manifest from the
// template, and build.json with the id of exactly these files (the daemon reloads an extension whose build differs).
// The id is also written into background.js itself: the daemon replaces the files on disk under a running extension,
// so the code that runs must say which build it is, not read build.json (that would already be the new one). The hash
// is taken with a placeholder in its place, then the placeholder is replaced.
const EXT = "dist/extension";
const BUILD_PLACEHOLDER = "@@SONBAL_EXTENSION_BUILD@@";
await build({
  entryPoints: { background: "extension/src/background.ts", popup: "extension/src/popup.ts", work: "extension/src/work.ts", offscreen: "extension/src/offscreen.ts" },
  outdir: EXT,
  bundle: true,
  platform: "browser",
  format: "esm",
  target: "chrome125",
  logLevel: "warning",
  define: { __EXTENSION_BUILD__: JSON.stringify(BUILD_PLACEHOLDER) },
});
// The dialogs content script runs in the page's own world: an IIFE, so none of its names become the page's globals.
// The page hook (hook.js, MAIN world) and its bridge (hook-bridge.js, ISOLATED) are registered for control sessions'
// sites only (extension/src/control.ts hookSites); the same kind of bundle.
await build({
  entryPoints: { dialogs: "extension/src/dialogs.ts", hook: "extension/src/hook-entry.ts", "hook-bridge": "extension/src/hook-bridge-entry.ts" },
  outdir: EXT,
  bundle: true,
  platform: "browser",
  format: "iife",
  target: "chrome125",
  logLevel: "warning",
});
cpSync("extension/src/popup.html", join(EXT, "popup.html"));
for (const n of [16, 32, 48, 128]) cpSync(`extension/icons/icon-${n}.png`, join(EXT, `icon-${n}.png`));
cpSync("extension/src/offscreen.html", join(EXT, "offscreen.html"));
writeFileSync(join(EXT, "work.html"), readFileSync("extension/src/work.html", "utf8").replaceAll("__PRODUCT__", BRAND.product)
  // Chrome keeps a page's icon by its address: a new picture needs a new one.
  .replace("icon-32.png", `icon-32.png?v=${createHash("sha256").update(readFileSync("extension/icons/icon-32.png")).digest("hex").slice(0, 8)}`));
const template = JSON.parse(readFileSync("extension/manifest.template.json", "utf8"));
writeFileSync(join(EXT, "manifest.json"), JSON.stringify(buildManifest(template, { product: BRAND.product, version: VERSION, key: EXTENSION_PUBLIC_KEY }), null, 2) + "\n");
const hash = createHash("sha256");
for (const f of readdirSync(EXT).sort()) hash.update(f).update("\0").update(readFileSync(join(EXT, f))).update("\0");
const extBuild = `${VERSION}+${hash.digest("hex").slice(0, 12)}`;
// "build.json" is BUILD_FILE in src/web/extension/wire.ts (that file imports brand.js, which plain Node cannot load).
writeFileSync(join(EXT, "build.json"), JSON.stringify({ build: extBuild }) + "\n");
// The daemon fills each install's dialog token into these two when it copies them (src/web/extension/install.ts).
// The slots are DIALOG_TOKEN_SLOT and DIALOG_KEY_SLOT in src/web/extension/wire.ts (that file imports brand.js, which plain Node cannot load).
const DIALOG_TOKEN_SLOT = "@@DIALOG_TOKEN@@";
const DIALOG_KEY_SLOT = "@@DIALOG_KEY@@";
for (const f of ["background.js", "dialogs.js"]) {
  const text = readFileSync(join(EXT, f), "utf8");
  if (!text.includes(DIALOG_TOKEN_SLOT)) throw new Error(`${f} does not carry the dialog token slot`);
  if (!text.includes(DIALOG_KEY_SLOT)) throw new Error(`${f} does not carry the dialog key slot`);
}
const bg = join(EXT, "background.js");
const bgText = readFileSync(bg, "utf8");
if (!bgText.includes(BUILD_PLACEHOLDER)) throw new Error("background.js does not carry the build placeholder");
writeFileSync(bg, bgText.split(BUILD_PLACEHOLDER).join(extBuild));

console.log(`built dist/daemon.mjs, dist/shim.mjs (${statSync("dist/shim.mjs").size} bytes), dist/cli.mjs, dist/browser-run-child.mjs, ${EXT}/ (build ${extBuild})`);
