// Dev only: writes src/web/control/engines/ab-commands.generated.ts, the pinned agent-browser's command summary that
// help("browser") shows. It reads the binary out of the tarball scripts/engines-fetch.mjs cached (test/.cache/engines/),
// checks its SHA-256 against src/web/control/engines.json, then runs `--help` and each command's `<command> --help`.
//   node scripts/agent-browser-help.mjs
//
// Engine update steps (design 5 12):
//   1. bump src/web/control/engines.json (both hashes);
//   2. run scripts/engines-fetch.mjs;
//   3. run scripts/agent-browser-help.mjs (this script);
//   4. run the e2e (Task 28);
//   5. check the -32601 counts in `browser status --cdp`.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { gunzipSync } from "fflate";

const engines = JSON.parse(readFileSync(new URL("../src/web/control/engines.json", import.meta.url), "utf8"));
const ab = engines["agent-browser"];
const cache = new URL("../test/.cache/engines/", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1");

function platformKey() {
  const { platform, arch } = process;
  if (platform === "linux") {
    const musl = (process.report?.getReport().sharedObjects ?? []).some((p) => /(?:^|\/)ld-musl-|libc\.musl-/.test(p));
    return `linux-${arch}-${musl ? "musl" : "gnu"}`;
  }
  return `${platform}-${arch}`;
}

/** The named file of an uncompressed ustar archive. */
function tarFile(buf, want) {
  for (let at = 0; at + 512 <= buf.length;) {
    const h = buf.subarray(at, at + 512);
    if (h.every((b) => b === 0)) break;
    const text = (from, len) => new TextDecoder().decode(h.subarray(from, from + len)).replace(/\0.*$/s, "");
    const size = parseInt(text(124, 12).trim() || "0", 8);
    const name = text(345, 155) && text(257, 5) === "ustar" ? `${text(345, 155)}/${text(0, 100)}` : text(0, 100);
    if (name === want) return buf.subarray(at + 512, at + 512 + size);
    at += 512 + Math.ceil(size / 512) * 512;
  }
  return undefined;
}

/**
 * The verbs the daemon always refuses (REFUSED_VERBS in ab-command.ts: close, connect, ... and the OUTSIDE_SESSION group),
 * read from that source so the list written here never advertises a command the daemon would refuse.
 */
function refusedVerbs() {
  const src = readFileSync(new URL("../src/web/control/engines/ab-command.ts", import.meta.url), "utf8");
  const group = /const OUTSIDE_SESSION: Record<string, string> = \{([\s\S]*?)\n\};/.exec(src.replace(/\r\n/g, "\n"));
  const fixed = /const REFUSED_VERBS = new Set\(\[([^\]]*)\]\)/.exec(src);
  if (!group || !fixed) throw new Error("ab-command.ts no longer has OUTSIDE_SESSION / REFUSED_VERBS in the shape this script reads");
  const outside = [...group[1].matchAll(/^ {2}([a-z][a-z0-9-]*):/gm)].map((m) => m[1]);
  const plain = [...fixed[1].matchAll(/"([a-z][a-z0-9-]*)"/g)].map((m) => m[1]);
  if (outside.length === 0 || plain.length === 0) throw new Error("ab-command.ts: the refused verbs could not be read");
  return new Set([...plain, ...outside]);
}
const refused = refusedVerbs();

const key = platformKey();
let p = ab.platforms[key];
if (!p) throw new Error(`agent-browser has no build for ${key}`);
if (p.sameAs) p = ab.platforms[p.sameAs];
const tgz = join(cache, basename(p.tarball));
let bytes;
try { bytes = readFileSync(tgz); } catch { throw new Error(`${tgz} is missing: run scripts/engines-fetch.mjs first`); }
if (`sha512-${createHash("sha512").update(bytes).digest("base64")}` !== p.integrity) throw new Error("the cached tarball does not match the pinned integrity");
const bin = tarFile(gunzipSync(bytes), p.bin);
if (!bin) throw new Error(`${p.package}: no ${p.bin}`);
if (createHash("sha256").update(bin).digest("hex") !== p.binSha256) throw new Error("the binary does not match the pinned SHA-256");

const dir = mkdtempSync(join(tmpdir(), "ab-help-"));
try {
  const exe = join(dir, basename(p.bin));
  writeFileSync(exe, bin);
  chmodSync(exe, 0o755);
  const run = (args) => {
    try { return execFileSync(exe, args, { encoding: "utf8", timeout: 20_000, stdio: ["ignore", "pipe", "pipe"], cwd: dir }); } catch { return undefined; }
  };
  const top = run(["--help"]);
  if (top === undefined) throw new Error("--help failed");
  // Every lowercase word of the overview is tried as `<word> --help`: only real commands answer with their own title.
  const names = [...new Set(top.match(/[a-z][a-z0-9]{1,}/g))];
  const commands = [];
  for (const name of names) {
    if (refused.has(name)) continue; // the daemon refuses it: not advertised
    const text = run([name, "--help"]);
    if (text === undefined) continue; // not a command (an ordinary word of the overview)
    const head = new RegExp(`^agent-browser ${name} - (.+)$`, "m").exec(text);
    const usage = /^Usage: agent-browser (.+)$/m.exec(text);
    if (!head) continue;
    commands.push({ name, usage: usage ? usage[1].trim() : name, summary: head[1].trim() });
  }
  commands.sort((a, b) => (a.name < b.name ? -1 : 1));
  if (commands.length < 20) throw new Error(`only ${commands.length} commands found: the help format may have changed`);
  const out = `// Generated by scripts/agent-browser-help.mjs from the pinned agent-browser's own help. Do not edit by hand.
// help("browser") shows it; test/mcp/help-browser.test.ts checks that the version matches engines.json.
export const AB_HELP_VERSION = ${JSON.stringify(ab.version)};

export const AB_COMMANDS: { name: string; usage: string; summary: string }[] = [
${commands.map((c) => `  ${JSON.stringify(c)},`).join("\n")}
];
`;
  writeFileSync(new URL("../src/web/control/engines/ab-commands.generated.ts", import.meta.url), out);
  console.log(`ok: ${commands.length} commands of agent-browser ${ab.version}`);
} finally {
  rmSync(dir, { recursive: true, force: true });
}
