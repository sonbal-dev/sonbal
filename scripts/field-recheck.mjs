#!/usr/bin/env node
// Field re-check of web reading (not run in CI): reads a list of addresses with read_url through the built shim and writes
// what came back, as counts and per-address rows, to a folder. The list is JSON lines, one object per line:
//   { "url": "https://...", "group": "false_fail" | "false_success" | "warning" | "random", "baseline_ok": true }
// (baseline_ok is optional: whether the address read fine before the change, for the "random" group).
//   node scripts/field-recheck.mjs --list <file> --out <dir> [--home <dir>]
// Both paths must be OUTSIDE this repository (exit 2 otherwise): the list holds real addresses and the results hold what
// those pages said. The default home is the user's real one, so the everyday browser's Sonbal extension takes part in
// the reads; --home picks another. At most 4 reads run at once and never two for the same host. Needs `npm run build`.
// The script knows no site names; it prints counts only, never an address.
//
// Writes to --out:
//   results.jsonl  one row per address: url, group, ok, cause, error, via, chars, notes, elapsed_ms, steps (compact),
//                  baseline_ok
//   summary.json   per group: false_fail (success rate, failures with their cause), false_success (share with content, or
//                  with a failure or note that names a cause), warning (how many read, how many carry a note), random
//                  (ok count against baseline_ok); and the reads that took longer than 90 s.
import { spawn } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SHIM = join(root, "dist", "shim.mjs");
const CALL_TIMEOUT_MS = 150_000;
const CONCURRENCY = 4;
/** A whole read stays within this (design criterion 4); a longer one is listed in the summary. */
export const SLOW_MS = 90_000;
export const GROUPS = ["false_fail", "false_success", "warning", "random"];

/** The options from the command line; throws an Error whose message is the refusal. */
export function parseArgs(argv) {
  const o = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a !== "--list" && a !== "--out" && a !== "--home") throw new Error(`unknown argument ${a} (use --list <file> --out <dir> [--home <dir>])`);
    const v = argv[++i];
    if (v === undefined || v.startsWith("--")) throw new Error(`${a} needs a path`);
    o[a.slice(2)] = v;
  }
  if (o.list === undefined) throw new Error("--list <file> is required");
  if (o.out === undefined) throw new Error("--out <dir> is required");
  return o;
}

/** Whether `path` is the repository root or inside it (symbolic links resolved as far as the path exists). */
export function insideRepo(path, repo = root) {
  const real = (p) => {
    let rest = "";
    let cur = resolve(p);
    while (!existsSync(cur)) {
      const up = dirname(cur);
      if (up === cur) break;
      rest = join(cur.slice(up.length + 1), rest);
      cur = up;
    }
    return join(existsSync(cur) ? realpathSync(cur) : cur, rest);
  };
  const rel = relative(real(repo), real(path));
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

/** The rows of a JSON-lines list; throws an Error naming the line when one is not valid. Blank lines are skipped. */
export function parseList(text) {
  const rows = [];
  text.split(/\r?\n/).forEach((line, i) => {
    if (!line.trim()) return;
    let v;
    try { v = JSON.parse(line); } catch { throw new Error(`list line ${i + 1} is not JSON`); }
    if (v === null || typeof v !== "object" || Array.isArray(v)) throw new Error(`list line ${i + 1} is not an object`);
    if (typeof v.url !== "string" || !/^https?:\/\//i.test(v.url)) throw new Error(`list line ${i + 1}: "url" must be an http(s) address`);
    if (!GROUPS.includes(v.group)) throw new Error(`list line ${i + 1}: "group" must be one of ${GROUPS.join(", ")}`);
    if (v.baseline_ok !== undefined && typeof v.baseline_ok !== "boolean") throw new Error(`list line ${i + 1}: "baseline_ok" must be true or false`);
    rows.push({ url: v.url, group: v.group, ...(v.baseline_ok === undefined ? {} : { baseline_ok: v.baseline_ok }) });
  });
  return rows;
}

/** One result row from a read_url answer `e` (or a stand-in failure) for list row `item`. */
export function resultRow(item, e, elapsedMs) {
  const steps = (e.steps ?? []).map((s) => `${s.step}:${s.via}:${s.ok ? "ok" : s.cause ?? "failed"}${s.code ? `(${s.code})` : ""}`);
  return {
    url: item.url, group: item.group, ok: e.ok === true,
    ...(e.cause === undefined ? {} : { cause: e.cause }),
    ...(typeof e.error === "string" ? { error: e.error.replace(/\s+/g, " ").slice(0, 300) } : {}),
    ...(e.ok === true && typeof e.via === "string" ? { via: e.via } : {}),
    chars: e.page?.total_chars ?? 0,
    notes: e.notes ?? [],
    elapsed_ms: elapsedMs,
    steps,
    ...(item.baseline_ok === undefined ? {} : { baseline_ok: item.baseline_ok }),
  };
}

const rate = (n, of) => (of === 0 ? null : Math.round((1000 * n) / of) / 1000);

/** Counts per group, from the result rows (see the header for what each group reports). */
export function summarize(rows) {
  const of = (g) => rows.filter((r) => r.group === g);
  const ff = of("false_fail");
  const fs = of("false_success");
  const wn = of("warning");
  const rd = of("random");
  const withContent = (r) => r.ok && r.chars > 0;
  // a failure with a cause and a message, or a success with a note, names what it is
  const named = (r) => (!r.ok && r.cause !== undefined && r.error !== undefined && r.error !== "") || (r.ok && r.notes.length > 0);
  const fsResolved = fs.filter((r) => withContent(r) || named(r));
  const base = rd.filter((r) => r.baseline_ok === true);
  return {
    total: rows.length,
    false_fail: {
      n: ff.length, ok: ff.filter((r) => r.ok).length, success_rate: rate(ff.filter((r) => r.ok).length, ff.length),
      failures: ff.filter((r) => !r.ok).map((r) => ({ url: r.url, cause: r.cause ?? null, error: r.error ?? null })),
    },
    false_success: {
      n: fs.length, with_content: fs.filter(withContent).length, named_cause: fs.filter((r) => !withContent(r) && named(r)).length,
      resolved: fsResolved.length, resolved_rate: rate(fsResolved.length, fs.length),
      unresolved: fs.filter((r) => !withContent(r) && !named(r)).map((r) => r.url),
    },
    warning: { n: wn.length, ok: wn.filter((r) => r.ok).length, with_note: wn.filter((r) => r.ok && r.notes.length > 0).length },
    random: {
      n: rd.length, ok: rd.filter((r) => r.ok).length, baseline_ok: base.length, baseline_ok_now_ok: base.filter((r) => r.ok).length,
      regressions: base.filter((r) => !r.ok).map((r) => r.url),
    },
    over_90s: rows.filter((r) => r.elapsed_ms > SLOW_MS).map((r) => ({ url: r.url, group: r.group, elapsed_ms: r.elapsed_ms })),
  };
}

const hostOf = (url) => { try { return new URL(url).host.toLowerCase(); } catch { return url; } };

/**
 * Runs `task(item)` for every item, at most `limit` at once and never two items of the same host together. Items go in
 * the given order; one that has to wait for its host lets the next ones that can run go first.
 */
export async function runLimited(items, limit, task) {
  const pending = items.map((item, index) => ({ item, index, host: hostOf(item.url) }));
  const busy = new Set();
  let running = 0;
  const out = new Array(items.length);
  await new Promise((done) => {
    const next = () => {
      for (let i = 0; i < pending.length && running < limit;) {
        if (busy.has(pending[i].host)) { i++; continue; }
        const p = pending.splice(i, 1)[0];
        busy.add(p.host);
        running++;
        void task(p.item).then((r) => { out[p.index] = r; }, (e) => { out[p.index] = e; }).finally(() => { busy.delete(p.host); running--; next(); });
      }
      if (pending.length === 0 && running === 0) done();
    };
    next();
  });
  return out;
}

async function run({ list, out, home }) {
  const items = parseList(readFileSync(list, "utf8"));
  mkdirSync(out, { recursive: true });
  const resultsFile = join(out, "results.jsonl");
  writeFileSync(resultsFile, "");
  // The env names come from the bin name in package.json, so a renamed product needs no change here.
  const cliName = Object.keys(JSON.parse(readFileSync(join(root, "package.json"), "utf8")).bin ?? {})[0] ?? "cli";
  const env = { ...process.env, ...(home === undefined ? {} : { [`${cliName.toUpperCase()}_HOME`]: resolve(home) }) };

  // ---- a minimal MCP client over the shim's stdio (one JSON message per line) ------------------------------------
  const child = spawn(process.execPath, [SHIM], { env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
  const waiting = new Map();
  let buf = "";
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    buf += chunk;
    const lines = buf.split("\n");
    buf = lines.pop();
    for (const line of lines) {
      if (!line.trim()) continue;
      let m;
      try { m = JSON.parse(line); } catch { continue; }
      if (m.id !== undefined && m.method === undefined) { waiting.get(m.id)?.(m); waiting.delete(m.id); }
    }
  });
  child.stderr.resume();
  let nextId = 1;
  const write = (m) => child.stdin.write(`${JSON.stringify(m)}\n`);
  const request = (method, params) => {
    const id = nextId++;
    return new Promise((done, reject) => {
      const timer = setTimeout(() => { waiting.delete(id); reject(new Error(`${method} timed out after ${CALL_TIMEOUT_MS / 1000} s`)); }, CALL_TIMEOUT_MS);
      waiting.set(id, (m) => { clearTimeout(timer); done(m); });
      write({ jsonrpc: "2.0", id, method, ...(params === undefined ? {} : { params }) });
    });
  };

  const rows = [];
  try {
    const init = await request("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "field-recheck", version: "0" } });
    if (init.error) throw new Error(`initialize: ${JSON.stringify(init.error)}`);
    write({ jsonrpc: "2.0", method: "notifications/initialized" });
    let done = 0;
    await runLimited(items, CONCURRENCY, async (item) => {
      const t = Date.now();
      let e;
      try {
        const r = await request("tools/call", { name: "read_url", arguments: { url: item.url, images: "none", max_chars: 2000, fresh: true } });
        e = r.error ? { ok: false, cause: "mcp_error", error: String(r.error.message ?? "").slice(0, 300) } : JSON.parse(r.result?.content?.[0]?.text ?? "{}");
      } catch (x) {
        e = { ok: false, cause: "timeout", error: x instanceof Error ? x.message : String(x) };
      }
      const row = resultRow(item, e, Date.now() - t);
      rows.push(row);
      appendFileSync(resultsFile, `${JSON.stringify(row)}\n`);
      console.log(`${String(++done).padStart(4)}/${items.length} ${item.group.padEnd(13)} ${row.ok ? "ok" : `failed (${row.cause ?? "?"})`}`);
    });
  } finally {
    child.stdin.end();
    await new Promise((r) => { child.once("exit", r); setTimeout(() => { child.kill(); r(); }, 5000); });
  }
  const summary = summarize(rows);
  writeFileSync(join(out, "summary.json"), `${JSON.stringify(summary, null, 2)}\n`);
  const s = summary;
  console.log(`\nfalse_fail ${s.false_fail.ok}/${s.false_fail.n} ok; false_success ${s.false_success.resolved}/${s.false_success.n} resolved; `
    + `warning ${s.warning.ok}/${s.warning.n} ok; random ${s.random.ok}/${s.random.n} ok (baseline ${s.random.baseline_ok_now_ok}/${s.random.baseline_ok}); `
    + `reads over 90 s: ${s.over_90s.length}`);
  console.log(`results and summary written to the output folder`);
  return 0;
}

// Runs only when started as a script: the test imports the functions without reading anything.
if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  let opts;
  try { opts = parseArgs(process.argv.slice(2)); } catch (e) { console.error(`error: ${e.message}.`); process.exit(2); }
  for (const [flag, p] of [["--list", opts.list], ["--out", opts.out], ...(opts.home === undefined ? [] : [["--home", opts.home]])]) {
    if (insideRepo(p)) { console.error(`error: ${flag} is inside the repository. Keep the address list and the results outside it (they hold real addresses and page contents; the home holds a vault and cache).`); process.exit(2); }
  }
  if (!existsSync(opts.list)) { console.error(`error: the list ${opts.list} does not exist.`); process.exit(2); }
  if (!existsSync(SHIM)) { console.error(`error: ${SHIM} is missing. Run \`npm run build\` first.`); process.exit(2); }
  try { process.exit(await run(opts)); } catch (e) { console.error(`error: ${e.message}.`); process.exit(2); }
}
