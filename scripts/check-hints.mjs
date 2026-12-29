// Reads every web address the hints of `find` give (src/connectors/topics.ts) through the running Sonbal, and lists each
// with its time, the slowest first. A site that moved a page answers 404 or an empty page here before a user meets it.
//   npm run build && node scripts/check-hints.mjs [<part of an address> ...]   (only the addresses with one of the parts)
// Exits 1 when one fails or gives under 200 characters.
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dated } from "../src/connectors/dated.ts";

const root = new URL("../", import.meta.url);
// The dates in them are filled in as `find` does it.
const source = dated(readFileSync(new URL("src/connectors/topics.ts", root), "utf8"));
const parts = process.argv.slice(2);
const pages = new Map();
for (const m of source.matchAll(/read_url\(\{url: \\"([^"\\]+)\\"((?:, \w+: (?:\\"[^"\\]*\\"|\w+))*)\}\)/g)) {
  // <symbol> is for the caller to fill in: such an address cannot be read as it stands.
  if (m[1].includes("<") || pages.has(m[1]) || (parts.length > 0 && !parts.some((p) => m[1].includes(p)))) continue;
  pages.set(m[1], Object.fromEntries([...m[2].matchAll(/(\w+): \\"([^"\\]*)\\"/g)].map((x) => [x[1], x[2]])));
}

const shim = spawn(process.execPath, [fileURLToPath(new URL("dist/shim.mjs", root))], { stdio: ["pipe", "pipe", "inherit"] });
const waiting = new Map();
let rest = "", id = 0;
shim.stdout.setEncoding("utf8");
shim.stdout.on("data", (d) => {
  const lines = (rest + d).split("\n");
  rest = lines.pop();
  for (const l of lines) { try { const m = JSON.parse(l); waiting.get(m.id)?.(m.result); } catch { /* not a message */ } }
});
const send = (m) => shim.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...m })}\n`);
const rpc = (method, params) => new Promise((done) => { waiting.set(++id, done); send({ id, method, params }); });
await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "check-hints", version: "1" } });
send({ method: "notifications/initialized" });

const left = [...pages], rows = [];
// One page of a site at a time is Sonbal's own rule; three sites at once is what a small home server renders in time.
await Promise.all(Array.from({ length: 3 }, async () => {
  for (let p = left.shift(); p; p = left.shift()) {
    const [url, args] = p, from = Date.now();
    const text = ((await rpc("tools/call", { name: "read_url", arguments: { ...args, url, fresh: true, max_chars: 2_000 } }))?.content ?? []).map((c) => c.text ?? "").join("");
    let r; try { r = JSON.parse(text); } catch { r = { ok: false, error: text.slice(0, 200) }; }
    const chars = r.ok ? String(typeof r.data === "string" ? r.data : JSON.stringify(r.data ?? "")).length : 0;
    rows.push({ url, ms: Date.now() - from, bad: !r.ok ? String(r.error).slice(0, 160) : chars < 200 ? `only ${chars} characters` : "" });
  }
}));
for (const r of rows.sort((a, b) => b.ms - a.ms)) console.log(`${(r.ms / 1000).toFixed(1).padStart(5)} s  ${r.bad ? `FAILED ${r.bad}  ` : ""}${r.url}`);
const bad = rows.filter((r) => r.bad).length;
console.log(`${rows.length} addresses, ${bad} failed`);
process.exit(bad ? 1 : 0);
