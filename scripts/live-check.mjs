#!/usr/bin/env node
// Live check: read-only calls to real APIs through the built shim, then a count of key occurrences in all raw output.
//   node scripts/live-check.mjs [--json] [--home <dir>]
// Uses the real home (<NAME>_HOME or ~/.<name>, from the bin name in package.json) unless --home is given. Sends reads only, never a write or a trade.
// The summary has tool, ok, cause and next_steps; data values are never printed. Key values are never printed.
import { spawn, spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SHIM = join(root, "dist", "shim.mjs");
const CLI = join(root, "dist", "cli.mjs");
const CALL_TIMEOUT_MS = 120_000;

const argv = process.argv.slice(2);
const json = argv.includes("--json");
const homeAt = argv.indexOf("--home");
const home = homeAt >= 0 ? argv[homeAt + 1] : undefined;
if (homeAt >= 0 && !home) { console.error("error: --home needs a folder."); process.exit(2); }
for (const a of argv) if (a !== "--json" && a !== "--home" && a !== home) { console.error(`error: unknown argument ${a}.`); process.exit(2); }
for (const f of [SHIM, CLI]) if (!existsSync(f)) { console.error(`error: ${f} is missing. Run \`npm run build\` first.`); process.exit(2); }

const env = { ...process.env };
const cliName = Object.keys(JSON.parse(readFileSync(join(root, "package.json"), "utf8")).bin ?? {})[0] ?? "cli";
if (home) env[`${cliName.toUpperCase()}_HOME`] = resolve(home);

// ---- a minimal MCP client over the shim's stdio (one JSON message per line) --------------------------------------
const child = spawn(process.execPath, [SHIM], { env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
const raw = [];
const waiting = new Map();
let buf = "";
child.stdout.setEncoding("utf8");
child.stdout.on("data", (chunk) => {
  buf += chunk;
  const lines = buf.split("\n");
  buf = lines.pop();
  for (const line of lines) {
    if (!line.trim()) continue;
    raw.push(line);
    let m;
    try { m = JSON.parse(line); } catch { continue; }
    if (m.id !== undefined && m.method === undefined) { waiting.get(m.id)?.(m); waiting.delete(m.id); }
  }
});
child.stderr.resume();
let nextId = 1;
const write = (m) => child.stdin.write(`${JSON.stringify(m)}\n`);
function request(method, params) {
  const id = nextId++;
  return new Promise((resolveReq, reject) => {
    const timer = setTimeout(() => { waiting.delete(id); reject(new Error(`${method} timed out after ${CALL_TIMEOUT_MS / 1000} s`)); }, CALL_TIMEOUT_MS);
    waiting.set(id, (m) => { clearTimeout(timer); resolveReq(m); });
    write({ jsonrpc: "2.0", id, method, ...(params === undefined ? {} : { params }) });
  });
}

/** One tool call; returns the parsed envelope, or a failure-shaped object when the call itself failed. */
async function tool(name, args = {}) {
  try {
    const r = await request("tools/call", { name, arguments: args });
    if (r.error) return { ok: false, cause: "plugin_error", error: `MCP error ${r.error.code ?? ""}: ${String(r.error.message ?? "").slice(0, 300)}`, next_steps: [] };
    const text = r.result?.content?.[0]?.text;
    try { return JSON.parse(text); } catch { return { ok: false, cause: "plugin_error", error: "the tool answer was not JSON", next_steps: [] }; }
  } catch (e) {
    return { ok: false, cause: "unreachable", error: e instanceof Error ? e.message : String(e), next_steps: [] };
  }
}

const DAY = 86_400_000;
const ymd = (t) => new Date(t).toISOString().slice(0, 10);
const results = [];
/** `verify` may turn an ok answer into a failure (it returns the reason), e.g. a batch whose items failed. */
async function check(label, name, args, verify) {
  const env_ = await tool(name, args);
  const problem = env_.ok === true && verify ? verify(env_) : undefined;
  const ok = env_.ok === true && !problem;
  results.push({ label, tool: name, ok, cause: ok ? undefined : (env_.cause ?? "plugin_error"), error: ok ? undefined : String(problem ?? env_.error ?? "").slice(0, 200), next_steps: ok ? undefined : env_.next_steps });
}

/** A check of a connector that needs keys: skipped (not failed) when its keys are not registered. */
async function keyed(connector, label, name, args) {
  const d = await tool("describe", { connector });
  if (d.ok !== true) {
    results.push({ label, tool: "describe", ok: false, cause: d.cause, error: String(d.error ?? "").slice(0, 200), next_steps: d.next_steps });
    return;
  }
  if (d.data?.usable !== true) {
    results.push({ label, tool: name, skipped: `not_configured (no key registered; secret_request("${connector}"))` });
    return;
  }
  await check(label, name, args);
}

try {
  const init = await request("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "live-check", version: "0" } });
  if (init.error) throw new Error(`initialize failed: ${JSON.stringify(init.error)}`);
  write({ jsonrpc: "2.0", method: "notifications/initialized" });

  const now = Date.now();
  await check("fred_series DGS10 (30 days)", "fred_series", { series_id: "DGS10", start: ymd(now - 30 * DAY), end: ymd(now) });
  await check("binance_premium_index BTCUSDT (no key)", "binance_premium_index", { symbol: "BTCUSDT" });
  await check("binance_account_commission BTCUSDT (signed)", "binance_account_commission", { symbol: "BTCUSDT" });
  await check("kis_quote 005930", "kis_quote", { symbol: "005930" });

  // The balance inquiry is a read, but only when an account profile with an account number is registered.
  const d = await tool("describe", { connector: "kis" });
  const acct = d.data?.credentials?.find((c) => c.field === "account_no")?.registered_profiles ?? [];
  // Every account profile is tried: a profile may hold a kind of account this inquiry does not cover (e.g. a CMA).
  const profiles = acct.filter((p) => p !== "paper");
  for (const profile of profiles) {
    await check(`get kis inquire-balance (account profile "${profile}")`, "get", {
      connector: "kis", path: "/uapi/domestic-stock/v1/trading/inquire-balance", account: profile, headers: { tr_id: "TTTC8434R" },
      params: { AFHR_FLPR_YN: "N", OFL_YN: "", INQR_DVSN: "02", UNPR_DVSN: "01", FUND_STTL_ICLD_YN: "N", FNCG_AMT_AUTO_RDPT_YN: "N", PRCS_DVSN: "00", CTX_AREA_FK100: "", CTX_AREA_NK100: "" },
    });
  }
  if (profiles.length === 0) {
    results.push({ label: "get kis inquire-balance", tool: "get", skipped: "no kis account profile with account_no is registered" });
  }

  // ---- gateway tools: bundles, Binance, KIS, core tools; one cheap read each ------------------------------------
  const week = ymd(now - 7 * DAY);
  await keyed("fred", "macro_series DGS10 (30 days, auto)", "macro_series", { series_id: "DGS10", start: ymd(now - 30 * DAY), end: ymd(now) });
  await check("equity_ohlcv AAPL (5 days, auto)", "equity_ohlcv", { symbol: "AAPL", start: week, end: ymd(now) });
  await check("equity_ohlcv 005930 (5 days, auto: kis then yahoo)", "equity_ohlcv", { symbol: "005930", start: week, end: ymd(now) });
  await check("crypto_funding_compare BTC (4 venues)", "crypto_funding_compare", { base: "BTC" }, (e) => {
    const rows = Array.isArray(e.data) ? e.data : [];
    const failed = rows.filter((r) => r.ok !== true).map((r) => `${r.exchange ?? "?"} (${r.cause ?? "unknown"})`);
    return failed.length ? `venues failed: ${failed.join(", ")}` : undefined;
  });
  await check("binance_depth BTCUSDT (5 levels, no key)", "binance_depth", { symbol: "BTCUSDT", limit: 5 });
  await keyed("kis", "kis_daily 005930 (5 days)", "kis_daily", { symbol: "005930", start: week, end: ymd(now) });
  await check("batch (2 reads)", "batch", { calls: [{ tool: "binance_premium_index", args: { symbol: "BTCUSDT" } }, { tool: "upbit_ticker", args: { markets: "KRW-BTC" } }] },
    (e) => (Array.isArray(e.data) && e.data.length === 2 && e.data.every((i) => i.ok === true) ? undefined : "a batch item failed or the list does not hold 2 items"));
  await check("status all (health of every usable connector)", "status", { connector: "all" }, (e) => {
    if (e.data?.ok === true) return undefined;
    const failed = Object.entries(e.data?.results ?? {}).filter(([, r]) => r.ok !== true).map(([id, r]) => `${id} (${r.cause ?? "unknown"})`);
    return `health check failed: ${failed.join(", ") || "unknown"}`;
  });

  // ---- catalog connectors: one cheap read each -----------------------------------------------------------------
  const year = new Date(now).getUTCFullYear();
  // Keyless public APIs.
  await check("worldbank_indicator GDP KR (latest)", "worldbank_indicator", { indicator: "NY.GDP.MKTP.CD", country: "KR", mrv: 1 });
  await check("get oecd dataflow DF_CLI (structure)", "get", { connector: "oecd", path: "/public/rest/dataflow/OECD.SDD.STES/DSD_STES%40DF_CLI/latest" });
  await check("ecb_series EXR USD/EUR (last 1)", "ecb_series", { flow: "EXR", key: "D.USD.EUR.SP00.A", last: 1 });
  await check("get imf dataflow list", "get", { connector: "imf", path: "/external/sdmx/2.1/dataflow" });
  await check("status dbnomics (health)", "status", { connector: "dbnomics" });
  await check("upbit_ticker KRW-BTC", "upbit_ticker", { markets: "KRW-BTC" });
  await check("bithumb_ticker KRW-BTC", "bithumb_ticker", { markets: "KRW-BTC" });
  await check("bybit_tickers BTCUSDT", "bybit_tickers", { category: "linear", symbol: "BTCUSDT" });
  await check("okx_funding_rate BTC-USDT-SWAP", "okx_funding_rate", { instId: "BTC-USDT-SWAP" });
  await check("deribit_index_price btc_usd", "deribit_index_price", { index_name: "btc_usd" });
  await check("cftc_cot 067651 (1 week)", "cftc_cot", { market: "067651", weeks: 1 });
  await check("treasury_dataset debt_to_penny (1 row)", "treasury_dataset", { endpoint: "v2/accounting/od/debt_to_penny", sort: "-record_date", page_size: 1 });
  await check("defillama_chains", "defillama_chains", {});
  await check("hyperliquid_info allMids (POST read)", "hyperliquid_info", { type: "allMids" });
  await check("yahoo_chart AAPL 5d (unofficial)", "yahoo_chart", { symbol: "AAPL", range: "5d" });
  await check("coingecko_price bitcoin (key optional)", "coingecko_price", { ids: "bitcoin", vs_currencies: "usd" });
  // Keyed: skipped when the key is not registered.
  await keyed("alphavantage", "alphavantage_quote IBM (1 of 25/day)", "alphavantage_quote", { symbol: "IBM" });
  await keyed("bea", "status bea (dataset list)", "status", { connector: "bea" });
  await keyed("bls", `bls_series CUUR0000SA0 ${year - 1}-${year}`, "bls_series", { series_id: "CUUR0000SA0", start_year: year - 1, end_year: year });
  await keyed("cmc", "status cmc (key info)", "status", { connector: "cmc" });
  await keyed("datagokr", "datagokr_stock_price 005930 (1 row)", "datagokr_stock_price", { code: "005930", rows: 1 });
  await keyed("ecos", "ecos_items 722Y001", "ecos_items", { stat_code: "722Y001" });
  await keyed("finnhub", "finnhub_quote AAPL", "finnhub_quote", { symbol: "AAPL" });
  await keyed("krx", "krx_index_daily kospi 20261113", "krx_index_daily", { date: "20261113", family: "kospi" });
  await keyed("massive", "massive_previous_close AAPL", "massive_previous_close", { symbol: "AAPL" });
  await keyed("nasdaq", "nasdaq_datatable WIKI/PRICES AAPL (1 row)", "nasdaq_datatable", { table: "WIKI/PRICES", ticker: "AAPL", per_page: 1 });
  await keyed("opendart", "opendart_company 00126380", "opendart_company", { corp_code: "00126380" });
  await keyed("tiingo", "tiingo_meta aapl", "tiingo_meta", { symbol: "aapl" });
  await keyed("twelvedata", "twelvedata_quote AAPL (1 credit)", "twelvedata_quote", { symbol: "AAPL" });
} finally {
  child.stdin.end();
  await new Promise((r) => { child.once("exit", r); setTimeout(() => { child.kill(); r(); }, 5000); });
}

// ---- how many times a stored key value appears in everything the shim printed -------------------------------------
const cliRun = spawnSync(process.execPath, [CLI, "redaction-check", "--json"], { env, input: raw.join("\n"), encoding: "utf8", maxBuffer: 1 << 20 });
let keyCount = null;
let keyCountError;
if (cliRun.status === 0) {
  try { keyCount = JSON.parse(cliRun.stdout).count; } catch { keyCountError = "redaction-check printed something unexpected"; }
} else {
  keyCountError = (cliRun.stderr || "redaction-check failed").split("\n")[0].slice(0, 300);
}
if (home) spawnSync(process.execPath, [CLI, "stop"], { env, encoding: "utf8" });   // a temporary home's daemon is not left running

const failed = results.filter((r) => r.ok === false).length;
const summary = { checks: results, raw_output_chars: raw.join("\n").length, key_occurrences: keyCount, ...(keyCountError ? { key_occurrences_error: keyCountError } : {}) };
if (json) {
  console.log(JSON.stringify(summary, null, 2));
} else {
  for (const r of results) {
    if (r.skipped) { console.log(`skip  ${r.label}: ${r.skipped}`); continue; }
    console.log(`${r.ok ? "ok   " : "FAIL "} ${r.label}${r.ok ? "" : `  cause=${r.cause ?? "unknown"}`}`);
    if (r.error) console.log(`        error: ${r.error}`);
    for (const s of r.next_steps ?? []) console.log(`        next: ${s}`);
  }
  console.log(`key occurrences in the raw output (${summary.raw_output_chars} chars): ${keyCount ?? `unknown (${keyCountError})`}`);
}
process.exit(keyCount === 0 && failed === 0 ? 0 : 1);
