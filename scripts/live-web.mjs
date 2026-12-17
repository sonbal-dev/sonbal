#!/usr/bin/env node
// Live web check (not run in CI): read_url on real public pages through the built shim, in a temporary home, and a table
// of what came back against what this version is expected to do.
//   npm run live:web [-- --json] [-- --only <regex>] [-- --via <route>] [-- --own-home]
// --via passes read_url's `via` (e.g. plugin:cloudflare-browser-run: the same list through that renderer only; a "render"
// site then counts when the text comes through it). --own-home uses this user's own home and daemon instead of a
// temporary one, so an attached PC reads through its hub (whose plugins and keys are there); nothing is stopped or removed.
// Run it on the user's own PC (its IP is the point). Needs `npm run build` first. The home is created for the run and
// removed afterwards; nothing is read from or written to the real home. Only public pages are listed here.
//
// The sites are the 19 comparison categories of Markdown MCP (tools/compare.mjs and compare-par.mjs), the Korea Power
// Exchange attachment case, and real content pages (a Naver blog post, news and documentation articles) whose
// `expect` is text from the article body and whose `badNote` catches article mode (or a site rule) falling back to the
// whole page. `want` says what this version should do with each:
//   ok      the expected text is in the answer (and no note matches badNote);
//   render  the page needs a browser (JavaScript, a bot check, or a rule saying render: always): the expected text must
//           come through the dedicated browser on this PC (route "local");
//   none    the site refuses every automated reader; no route is expected to read it.
// Each row also says the route that gave the answer (direct, local), and the last lines count the routes.
// The first browser read downloads the browser module (playwright-core, 3 MB) into the temporary home, the first HWP 5
// read the HWP converter module (@ohah/hwpjs, 4 MB).
// News and blog posts can be taken down: when one is gone (404), pick another public post of the same kind.
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** A fallback from the article (or the site rule's main text) to the whole page. */
const FALLBACK = /article extraction (?:kept|found nothing)|whole page shown|converted without it/;

export const SITES = [
  { id: "naver-news", url: "https://news.naver.com/section/101", expect: /경제|증권|금융/, want: "ok" },
  { id: "naver-finance-euckr", url: "https://finance.naver.com/item/main.naver?code=005930", expect: /현재가[0-9,]{5}|시가[0-9,]{5}/, want: "render" },
  { id: "daum-news", url: "https://news.daum.net/", expect: /뉴스/, want: "ok" },
  { id: "tistory", url: "https://www.tistory.com/", expect: /티스토리|블로그/, want: "ok" },
  { id: "dart", url: "https://dart.fss.or.kr/", expect: /공시/, want: "ok" },
  { id: "hankyung", url: "https://www.hankyung.com/", expect: /한국경제|경제/, want: "ok" },
  { id: "wikipedia", url: "https://en.wikipedia.org/wiki/Transformer_(deep_learning_architecture)", expect: /self-attention|attention/i, want: "ok" },
  { id: "github", url: "https://github.com/browserbase/stagehand", expect: /Stagehand/, want: "ok" },
  { id: "mdn", url: "https://developer.mozilla.org/en-US/docs/Web/API/Fetch_API", expect: /provides an interface for fetching resources/, badNote: FALLBACK, want: "ok" },
  { id: "stackoverflow", url: "https://stackoverflow.com/questions/11227809/why-is-processing-a-sorted-array-faster-than-processing-an-unsorted-array", expect: /branch predict/i, want: "render" },
  { id: "bbc", url: "https://www.bbc.com/news", expect: /BBC/, want: "ok" },
  { id: "arxiv-abs", url: "https://arxiv.org/abs/1706.03762", expect: /Attention Is All You Need/, want: "ok" },
  { id: "investing", url: "https://www.investing.com/indices/us-spx-500", expect: /S&P 500/, want: "render" },
  { id: "fred", url: "https://fred.stlouisfed.org/series/DGS10", expect: /10-Year/, want: "ok" },
  { id: "x-status", url: "https://x.com/vllm_project/status/2121008091538092393", expect: /Vera Rubin/, want: "render" },
  { id: "reddit", url: "https://www.reddit.com/r/LocalLLaMA/", expect: /LocalLLaMA/, want: "render" },
  { id: "arkham", url: "https://intel.arkm.com/explorer/entity/binance", expect: /Binance/, want: "render" },
  { id: "krx-spa", url: "https://data.krx.co.kr/contents/MDC/MAIN/main/index.cmd", expect: /KOSPI\s*\*?[\d,]+\.\d+/, want: "render" },
  { id: "bitinfocharts", url: "https://bitinfocharts.com/", expect: /Bitcoin/i, want: "none" },
  // Korea Power Exchange (전력거래소) board attachments: application/octet-stream with Content-Disposition: attachment.
  { id: "kpx-attachment-pdf", url: "https://www.kpx.or.kr/boardDownload.es?bid=0045&list_no=77794&seq=3", expect: /에너지/, want: "ok", format: "pdf" },
  { id: "kpx-attachment-hwp", url: "https://www.kpx.or.kr/boardDownload.es?bid=0035&list_no=48643&seq=925", expect: /법률고문/, want: "ok", format: "hwp" },
  // Real content pages: the article (or the blog rule's main container) must be what comes back.
  { id: "naver-blog-post", url: "https://blog.naver.com/blogpeople/224457860897", expect: /최애 블로그/, badNote: FALLBACK, want: "ok" },
  { id: "hankyung-article", url: "https://www.hankyung.com/article/2026111574901", expect: /참다랑어 신자원화 방안/, badNote: FALLBACK, want: "ok" },
  { id: "bbc-article", url: "https://www.bbc.com/news/articles/c39w9l4v1p9ro", expect: /BepiColombo[\s\S]*hollows/, badNote: FALLBACK, want: "ok" },
];

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SHIM = join(root, "dist", "shim.mjs");
const CLI = join(root, "dist", "cli.mjs");
const CALL_TIMEOUT_MS = 150_000;
const GAP_MS = 500;

/** The options from the command line; throws an Error whose message is the refusal. */
export function parseArgs(argv) {
  let json = false, ownHome = false;
  let only, via;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--json") { json = true; continue; }
    if (a === "--own-home") { ownHome = true; continue; }
    if (a === "--via") {
      via = argv[++i];
      if (via === undefined || via.startsWith("--")) throw new Error("--via needs a route, e.g. --via plugin:cloudflare-browser-run");
      continue;
    }
    if (a === "--only") {
      const v = argv[++i];
      if (v === undefined || v.startsWith("--")) throw new Error("--only needs a regular expression of site ids, e.g. --only \"naver|kpx\"");
      try { only = new RegExp(v); } catch { throw new Error(`--only "${v}" is not a valid regular expression`); }
      continue;
    }
    throw new Error(`unknown argument ${a} (use --json, --only <regex>, --via <route> and --own-home)`);
  }
  return { json, only, ...(via !== undefined ? { via } : {}), ...(ownHome ? { ownHome } : {}) };
}

// ---- matching: Markdown keeps entities, backslash escapes and **emphasis**, and tables split "현재가 55,000" ----------
const NAMED = { amp: "&", lt: "<", gt: ">", quot: "\"", apos: "'", nbsp: " " };
const unescape = (s) => s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e) => {
  if (e[0] === "#") { const n = e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10); return n > 0 && n < 0x110000 ? String.fromCodePoint(n) : m; }
  return NAMED[e.toLowerCase()] ?? m;
});
const normalize = (s) => unescape(s).replace(/\\([\\`*_{}[\]()#+\-.!|&])/g, "$1").replace(/\*\*|__/g, "").replace(/\s+/g, " ");
const matches = (re, text) => { const n = normalize(text); return re.test(text) || re.test(n) || re.test(n.replace(/ /g, "")); };

/** The route that gave the answer: direct, local (the dedicated browser), or "-" when nothing was read. */
export function routeOf(e) {
  return e.ok === true && typeof e.via === "string" ? e.via : "-";
}

/** What came back, in the table's words; `route` is the route that gave the answer. */
export function verdict(site, e) {
  const renderFailed = (e.steps ?? []).find((s) => s.step === "render" && s.ok === false);
  const route = routeOf(e);
  if (e.ok === true) {
    if (site.format && e.format !== site.format) return { result: `read as ${e.format}, not ${site.format}`, hit: false, route };
    const fallback = site.badNote ? (e.notes ?? []).find((n) => site.badNote.test(n)) : undefined;
    if (fallback) return { result: "fell back to the whole page", hit: false, route };
    const hit = matches(site.expect, e.data ?? "");
    // A render step that failed while the answer is the server HTML: the browser did not give the page.
    const served = renderFailed && route === "direct" ? `; render failed (${renderFailed.cause ?? "failed"})` : "";
    return { result: `${hit ? "OK" : "read, expected text missing"}${served}`, hit, route };
  }
  const blocked = e.cause === "upstream_error" && [401, 403, 429, 503].includes(e.http_status);
  return { result: blocked || e.cause === "rate_limited" ? `refused (${e.http_status ?? e.cause})` : `failed: ${e.cause}`, hit: false, route };
}

/** Whether the outcome is what this version is expected to do. */
export function asExpected(site, v) {
  switch (site.want) {
    case "ok": return v.hit;
    case "render": return v.hit;   // the route column says whether the browser gave it
    case "none": return !v.hit;
    default: return false;
  }
}

async function run({ json, only, via, ownHome = false }) {
  // The env names come from the bin name in package.json, so a renamed product needs no change here.
  const cliName = Object.keys(JSON.parse(readFileSync(join(root, "package.json"), "utf8")).bin ?? {})[0] ?? "cli";
  const PREFIX = cliName.toUpperCase();
  const home = ownHome ? undefined : mkdtempSync(join(tmpdir(), `${cliName}-live-web-`));
  const env = home === undefined ? { ...process.env } : { ...process.env, [`${PREFIX}_HOME`]: home, [`${PREFIX}_MASTER_KEY`]: randomBytes(32).toString("base64") };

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
  const tool = async (name, args) => {
    const r = await request("tools/call", { name, arguments: args });
    if (r.error) return { ok: false, cause: "mcp_error", error: String(r.error.message ?? "").slice(0, 300) };
    return JSON.parse(r.result?.content?.[0]?.text ?? "{}");
  };
  const readUrl = async (args) => {
    try {
      // A client with a short answer budget gets still_running: the result is collected with call_result.
      let e = await tool("read_url", args);
      const until = Date.now() + CALL_TIMEOUT_MS;
      while (e.cause === "still_running" && typeof e.call_id === "string" && Date.now() < until) {
        await new Promise((ok) => setTimeout(ok, 2000));
        e = await tool("call_result", { call_id: e.call_id });
      }
      return e;
    } catch (e) {
      return { ok: false, cause: "timeout", error: e instanceof Error ? e.message : String(e) };
    }
  };

  const rows = [];
  try {
    const init = await request("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "live-web", version: "0" } });
    if (init.error) throw new Error(`initialize: ${JSON.stringify(init.error)}`);
    write({ jsonrpc: "2.0", method: "notifications/initialized" });
    for (const site of SITES.filter((s) => !only || only.test(s.id))) {
      const t = Date.now();
      const e = await readUrl({ url: site.url, images: "none", max_chars: 140_000, fresh: true, ...(via !== undefined ? { via } : {}) });
      const ms = Date.now() - t;
      const v = verdict(site, e);
      const steps = e.steps?.length ? ` [${e.steps.map((s) => `${s.step}:${s.via}:${s.ok ? "ok" : s.cause ?? "failed"}`).join(" ")}]` : "";
      const detail = e.ok === true
        ? `${[e.format, e.title, ...(e.notes ?? [])].filter(Boolean).join("; ")}${steps}`
        : `${e.error ?? ""}${steps}`;
      rows.push({
        id: site.id, url: site.url, want: site.want, route: v.route, result: v.result, hit: v.hit, as_expected: asExpected(site, v), ms,
        chars: e.page?.total_chars ?? 0, detail: detail.replace(/\s+/g, " ").slice(0, 240),
      });
      if (!json) {
        const r = rows[rows.length - 1];
        console.log(`${r.as_expected ? "  " : "!!"} ${r.id.padEnd(20)} ${r.want.padEnd(6)} ${r.route.padEnd(6)} ${r.result.padEnd(38)} ${String(r.ms).padStart(6)}ms ${String(r.chars).padStart(8)}ch  ${r.detail}`);
      }
      await new Promise((ok) => setTimeout(ok, GAP_MS));
    }
  } finally {
    child.stdin.end();
    await new Promise((r) => { child.once("exit", r); setTimeout(() => { child.kill(); r(); }, 5000); });
    // The temporary home's daemon is not left running; it closes its browser as it stops, so wait for it to be gone.
    // The user's own home (--own-home) is left as it was.
    if (home !== undefined) {
      let pid;
      try { pid = JSON.parse(readFileSync(join(home, "state", "daemon.json"), "utf8")).pid; } catch { /* not running */ }
      spawnSync(process.execPath, [CLI, "stop"], { env, encoding: "utf8" });
      for (let i = 0; pid !== undefined && i < 100 && alive(pid); i++) await new Promise((r) => setTimeout(r, 200));
      rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
    }
  }

  const unexpected = rows.filter((r) => !r.as_expected);
  const totals = summary(rows);
  if (json) console.log(JSON.stringify({ rows, totals, unexpected: unexpected.map((r) => r.id) }, null, 2));
  else {
    console.log(`\n${totals.as_expected}/${totals.sites} as expected for this version${unexpected.length ? `; not as expected (!!): ${unexpected.map((r) => r.id).join(", ")}` : ""}`);
    console.log(`routes: ${Object.entries(totals.routes).map(([k, n]) => `${k} ${n}`).join(", ")}; expected text found: ${totals.hits}/${totals.sites}`);
  }
  return unexpected.length ? 1 : 0;
}

const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };

/** The totals under the table: sites, as expected, rows by route ("-": nothing read), and rows whose text was found. */
export function summary(rows) {
  const routes = {};
  for (const r of rows) routes[r.route] = (routes[r.route] ?? 0) + 1;
  return { sites: rows.length, as_expected: rows.filter((r) => r.as_expected).length, routes, hits: rows.filter((r) => r.hit).length };
}

// Runs only when started as a script: the test imports parseArgs and verdict without reading anything.
if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  let opts;
  try { opts = parseArgs(process.argv.slice(2)); } catch (e) { console.error(`error: ${e.message}.`); process.exit(2); }
  for (const f of [SHIM, CLI]) if (!existsSync(f)) { console.error(`error: ${f} is missing. Run \`npm run build\` first.`); process.exit(2); }
  process.exit(await run(opts));
}
