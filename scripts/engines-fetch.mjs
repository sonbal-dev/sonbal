// Dev only: downloads the pinned engine tarballs listed in src/web/control/engines.json into test/.cache/engines/
// (git-ignored) and checks both hashes: the tarball's sha512 integrity and the extracted binary's SHA-256.
//   node scripts/engines-fetch.mjs            this platform's agent-browser package, the main package, playwright-core
//   node scripts/engines-fetch.mjs --all      every platform's package
//   node scripts/engines-fetch.mjs --out <dir>   also lays this platform's pinned engine and playwright-core out under
//                                             <dir>/engines and <dir>/modules, as the home folder would hold them after
//                                             an install (the :browser image's SONBAL_ENGINES_DIR and SONBAL_MODULES_DIR)
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { gunzipSync } from "fflate";

const engines = JSON.parse(readFileSync(new URL("../src/web/control/engines.json", import.meta.url), "utf8"));
const out = new URL("../test/.cache/engines/", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1");
mkdirSync(out, { recursive: true });

function platformKey() {
  const { platform, arch } = process;
  if (platform === "linux") {
    const musl = (process.report?.getReport().sharedObjects ?? []).some((p) => /(?:^|\/)ld-musl-|libc\.musl-/.test(p));
    return `linux-${arch}-${musl ? "musl" : "gnu"}`;
  }
  return `${platform}-${arch}`;
}

/** Files of an uncompressed ustar archive (regular files only), enough to find one binary. */
function tarFiles(buf) {
  const files = new Map();
  for (let at = 0; at + 512 <= buf.length;) {
    const h = buf.subarray(at, at + 512);
    if (h.every((b) => b === 0)) break;
    const text = (from, len) => new TextDecoder().decode(h.subarray(from, from + len)).replace(/\0.*$/s, "");
    const size = parseInt(text(124, 12).trim() || "0", 8);
    const name = text(345, 155) && text(257, 5) === "ustar" ? `${text(345, 155)}/${text(0, 100)}` : text(0, 100);
    if (h[156] === 0x30 || h[156] === 0) files.set(name, buf.subarray(at + 512, at + 512 + size));
    at += 512 + Math.ceil(size / 512) * 512;
  }
  return files;
}

async function get(url, integrity, file) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  const bytes = new Uint8Array(await res.arrayBuffer());
  const digest = `sha512-${createHash("sha512").update(bytes).digest("base64")}`;
  if (digest !== integrity) throw new Error(`${url}: integrity mismatch`);
  writeFileSync(join(out, file), bytes);
  return tarFiles(gunzipSync(bytes));
}

const ab = engines["agent-browser"];
const keys = process.argv.includes("--all") ? Object.keys(ab.platforms) : [platformKey()];
for (const key of keys) {
  let p = ab.platforms[key];
  if (!p) throw new Error(`agent-browser has no build for ${key}`);
  if (p.sameAs) p = ab.platforms[p.sameAs];
  const files = await get(p.tarball, p.integrity, basename(p.tarball));
  const bin = files.get(p.bin);
  if (!bin) throw new Error(`${p.package}: no ${p.bin}`);
  const sha = createHash("sha256").update(bin).digest("hex");
  if (sha !== p.binSha256) throw new Error(`${p.package}: the binary does not match the pinned SHA-256`);
  console.log(`ok ${key}: ${basename(p.tarball)}`);
}
const lic = ab.licenseFile;
const main = await get(lic.tarball, lic.integrity, basename(lic.tarball));
const licenseSha = createHash("sha256").update(main.get(lic.path) ?? new Uint8Array()).digest("hex");
if (licenseSha !== lic.sha256) throw new Error("the LICENSE does not match its pinned SHA-256");
console.log(`ok license: ${basename(lic.tarball)}`);
const pw = engines["playwright-core"];
await get(pw.tarball, pw.integrity, basename(pw.tarball));
console.log(`ok playwright-core: ${basename(pw.tarball)}`);

// ---- --out: the layout the daemon reads (src/web/control/engines/fetch.ts prefetchedBin, src/core/modules.ts ensureModule) ----
const outAt = process.argv.indexOf("--out");
if (outAt >= 0) {
  const root = process.argv[outAt + 1];
  if (!root) throw new Error("--out needs a folder");
  const put = (file, bytes, mode) => { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, bytes); if (mode) chmodSync(file, mode); };
  const key = platformKey();
  let p = ab.platforms[key];
  if (p.sameAs) p = ab.platforms[p.sameAs];
  const files = await get(p.tarball, p.integrity, basename(p.tarball));
  const engineDir = join(root, "engines", "agent-browser", ab.version);
  put(join(engineDir, ...p.bin.split("/")), files.get(p.bin), 0o755);
  put(join(engineDir, "LICENSE"), main.get(lic.path));
  put(join(engineDir, ".ok"), `${p.integrity}
${p.binSha256}`);
  const modDir = join(root, "modules", `playwright-core@${pw.version}`);
  for (const [name, bytes] of await get(pw.tarball, pw.integrity, basename(pw.tarball))) put(join(modDir, ...name.split("/")), bytes);
  put(join(modDir, ".ok"), pw.integrity);
  console.log(`ok layout: ${engineDir} and ${modDir}`);
}
