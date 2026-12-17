#!/usr/bin/env node
// Order check on a TEST host only: place one limit order far from the market, look it up, cancel it, look it up again.
//   node scripts/order-check.mjs --binance-testnet [--home <dir>]     Binance USD-M testnet (demo-fapi), profile "testnet"
//   node scripts/order-check.mjs --kis-paper [--home <dir>]           KIS paper trading (openapivts), profile "paper"
// Run by hand, or scheduled when the user asks; nothing starts it on its own. It refuses to go on if any prepared or sent request targets a host
// that is not on the test list of the chosen mode, and it only ever uses the profiles "testnet" and "paper".
// Output: per step ok or the cause, counts, and the number of key occurrences in the raw output. It never prints prices,
// amounts, balances or order ids ("order id present: yes/no" only).
import { spawn, spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// ---- the test-host guard (exported so the unit test can pin it) ---------------------------------------------------

/** Per mode: the only profile and the only hosts a request may go to. Everything else is a live host. */
export const MODES = {
  "binance-testnet": {
    connector: "binance",
    profile: "testnet",
    hosts: ["testnet.binance.vision", "demo-fapi.binance.com", "demo-dapi.binance.com"],
    fields: ["api_key", "api_secret"],
    marketHostKey: "demo_fapi",   // the market used (USD-M, "um") must map to this host of the connector definition
  },
  "kis-paper": {
    connector: "kis",
    profile: "paper",
    hosts: ["openapivts.koreainvestment.com"],
    fields: ["app_key", "app_secret", "account_no"],
  },
};

/** Thrown when a request is aimed at a host outside the test list; nothing more is sent after it. */
export class AbortCheck extends Error {}

/** The host of an envelope's `endpoint` ("POST https://host:port/path" or a bare URL); undefined when there is none. */
export function endpointHost(endpoint) {
  if (typeof endpoint !== "string") return undefined;
  const m = /(?:^|\s)(https?:\/\/\S+)/.exec(endpoint.trim());
  if (!m) return undefined;
  try {
    return new URL(m[1]).hostname.toLowerCase();
  } catch {
    return undefined;
  }
}

/** Is this endpoint on a test host of `mode`? A missing, unparsable or unlisted host is not. */
export function hostAllowed(endpoint, mode) {
  const cfg = MODES[mode];
  if (cfg === undefined) return false;
  const host = endpointHost(endpoint);
  return host !== undefined && cfg.hosts.includes(host) && /^\s*[A-Z]*\s*https:\/\//.test(endpoint);
}

/**
 * The pre-send cross-check on describe's answer (`data`): the connector is the built-in definition, not a user file or an
 * override of it, and the test profile's declared host (and, for Binance, the host the market used maps to) is a test host.
 * Returns {ok, reason}. Nothing may be sent before this passes. The price read that follows is the second, runtime proof
 * of the same mapping: its answer's endpoint host is checked before the order goes out.
 */
export function checkDescribe(data, mode) {
  const cfg = MODES[mode];
  const no = (reason) => ({ ok: false, reason });
  if (cfg === undefined) return no("unknown mode");
  if (data === null || typeof data !== "object") return no("describe returned no data");
  if (data.trust !== "builtin") return no(`the ${cfg.connector} connector is not the built-in definition (trust: ${JSON.stringify(data.trust)})`);
  if (data.overrides_builtin === true) return no(`the ${cfg.connector} connector overrides the built-in definition`);
  const hosts = data.hosts !== null && typeof data.hosts === "object" ? data.hosts : {};
  const profiles = Array.isArray(data.profiles) ? data.profiles : [];
  const profile = profiles.find((p) => p?.name === cfg.profile);
  if (profile === undefined) return no(`the profile "${cfg.profile}" is not declared by the connector`);
  if (typeof profile.host !== "string" || !hostAllowed(hosts[profile.host], mode)) {
    return no(`the profile "${cfg.profile}" does not point at a ${mode} test host`);
  }
  if (cfg.marketHostKey !== undefined && (profile.host !== cfg.marketHostKey || !hostAllowed(hosts[cfg.marketHostKey], mode))) {
    return no(`the market used does not map to the test host "${cfg.marketHostKey}"`);
  }
  return { ok: true };
}

/** The profile must be the mode's test profile. */
export function assertProfile(mode, account) {
  const cfg = MODES[mode];
  if (cfg === undefined || account !== cfg.profile) {
    throw new AbortCheck(`refusing to run: the profile must be "${cfg?.profile ?? "testnet or paper"}", not ${JSON.stringify(account)}`);
  }
}

/**
 * Checks one envelope that came back from a request tool: a request that went out (or was prepared) must name a test host,
 * and an order or cancel must have been classified as a plain write (a trade would mean a live host or an approval).
 */
export function checkEnvelope(env, mode, { write = false } = {}) {
  if (env === null || typeof env !== "object") throw new AbortCheck("the answer was not an envelope; stopping");
  const hasEndpoint = env.endpoint !== undefined;
  // A failure before anything was prepared (bad argument, no key) has no endpoint; an answer that went out always does.
  if (hasEndpoint || env.ok === true) {
    if (!hostAllowed(env.endpoint, mode)) {
      throw new AbortCheck(`stopping: a request targets a host that is not a ${mode} test host (${endpointHost(env.endpoint) ?? "no endpoint"}); nothing more is sent`);
    }
  }
  if (write && (env.effect === "trade" || env.cause === "needs_approval")) {
    throw new AbortCheck(`stopping: the request was classified as a trade (${env.cause ?? "effect trade"}), so it is not on a test host; nothing more is sent. If an approval is pending, reject it in the admin page`);
  }
  if (write && env.ok === true && env.effect !== "write") {
    throw new AbortCheck(`stopping: the request was classified ${JSON.stringify(env.effect)}, not write; nothing more is sent`);
  }
}

// ---- order planning (pure) -----------------------------------------------------------------------------------------

/** KRX tick size (won) for a KOSPI stock price. */
export function krxTick(price) {
  if (price < 2000) return 1;
  if (price < 5000) return 5;
  if (price < 20000) return 10;
  if (price < 50000) return 50;
  if (price < 200000) return 100;
  if (price < 500000) return 500;
  return 1000;
}

/**
 * A KIS paper limit buy far below the market: 75% of the price rounded UP to the tick, but not below the day's lower price
 * limit (stck_llam) when the quote has one; 1 share.
 */
export function planKis(last, lowerLimit) {
  if (!Number.isFinite(last) || last <= 0) return undefined;
  const raw = last * 0.75;
  const tick = krxTick(raw);
  const price = Math.ceil(raw / tick) * tick;
  return { price: Number.isFinite(lowerLimit) && lowerLimit > 0 ? Math.max(price, lowerLimit) : price, quantity: 1 };
}

/**
 * A Binance USD-M BTCUSDT limit buy at about 50% of the price (tick 0.1, rounded down), with the smallest quantity (step
 * 0.001) that still passes the 100 USDT minimum notional with some margin. A BUY far below the market is not held back by
 * the futures percent-price filter, which only caps a buy from above. The sizing uses lastPrice while the exchange filters use
 * the mark price; the two are close, and a difference only makes the order safer (a lower buy, a larger notional margin).
 */
export function planBinance(last) {
  if (!Number.isFinite(last) || last <= 0) return undefined;
  const price = Math.floor(last * 0.5 * 10) / 10;
  if (price <= 0) return undefined;
  const quantity = Math.ceil((150 / price) * 1000) / 1000;
  return { price: price.toFixed(1), quantity: quantity.toFixed(3) };
}

/** Text that is safe to print: client order ids (ap... or tn... with a digit) and runs of 5 or more digits are masked. */
export function scrub(s) {
  return String(s ?? "").replace(/\b(?:ap|tn)(?=[A-Za-z_-]*\d)[A-Za-z0-9_-]{5,}\b/g, "#").replace(/\d{5,}/g, "#").replace(/\s+/g, " ").slice(0, 200);
}

// ---- the check itself ----------------------------------------------------------------------------------------------

async function main() {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const SHIM = join(root, "dist", "shim.mjs");
  const CLI = join(root, "dist", "cli.mjs");
  const CALL_TIMEOUT_MS = 120_000;

  const argv = process.argv.slice(2);
  const homeAt = argv.indexOf("--home");
  const home = homeAt >= 0 ? argv[homeAt + 1] : undefined;
  if (homeAt >= 0 && !home) { console.error("error: --home needs a folder."); process.exit(2); }
  const modes = argv.filter((a) => a === "--binance-testnet" || a === "--kis-paper").map((a) => a.slice(2));
  for (const a of argv) {
    if (a !== "--binance-testnet" && a !== "--kis-paper" && a !== "--home" && a !== home) { console.error(`error: unknown argument ${a}.`); process.exit(2); }
  }
  if (modes.length !== 1) { console.error("error: give exactly one of --binance-testnet or --kis-paper."); process.exit(2); }
  const mode = modes[0];
  const cfg = MODES[mode];
  for (const f of [SHIM, CLI]) if (!existsSync(f)) { console.error(`error: ${f} is missing. Run \`npm run build\` first.`); process.exit(2); }
  try { assertProfile(mode, cfg.profile); } catch (e) { console.error(`error: ${e.message}`); process.exit(2); }

  // The CLI name and the env prefix come from package.json (the bin name), so the product name is not written here.
  const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  const cli = Object.keys(pkg.bin ?? {})[0] ?? "cli";
  const env = { ...process.env };
  if (home) env[`${cli.toUpperCase()}_HOME`] = resolve(home);

  // A minimal MCP client over the shim's stdio (one JSON message per line), as in live-check.mjs.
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
  const request = (method, params) => {
    const id = nextId++;
    return new Promise((resolveReq, reject) => {
      const timer = setTimeout(() => { waiting.delete(id); reject(new Error(`${method} timed out after ${CALL_TIMEOUT_MS / 1000} s`)); }, CALL_TIMEOUT_MS);
      waiting.set(id, (m) => { clearTimeout(timer); resolveReq(m); });
      write({ jsonrpc: "2.0", id, method, ...(params === undefined ? {} : { params }) });
    });
  };
  async function tool(name, args = {}) {
    try {
      const r = await request("tools/call", { name, arguments: args });
      if (r.error) return { ok: false, cause: "plugin_error", error: `MCP error ${r.error.code ?? ""}`, next_steps: [] };
      try { return JSON.parse(r.result?.content?.[0]?.text); } catch { return { ok: false, cause: "plugin_error", error: "the tool answer was not JSON", next_steps: [] }; }
    } catch (e) {
      return { ok: false, cause: "unreachable", error: e instanceof Error ? e.message : String(e), next_steps: [] };
    }
  }

  const steps = [];
  let aborted;
  let failedStep = false;
  const say = (line) => console.log(line);
  /** One request step: the host check runs on the answer before anything else; returns the envelope when ok. */
  async function step(label, name, args, { write: isWrite = false, notes } = {}) {
    const answer = await tool(name, { ...args, account: cfg.profile });
    checkEnvelope(answer, mode, { write: isWrite });   // throws AbortCheck on a non-test host
    const ok = answer.ok === true;
    const extra = ok ? (notes?.(answer) ?? []) : [];
    steps.push({ label, ok });
    say(`${ok ? "ok   " : "FAIL "} ${label}${ok ? "" : `  cause=${answer.cause ?? "unknown"}`}`);
    if (!ok) {
      if (answer.error) say(`        error: ${scrub(answer.error)}`);
      for (const s of answer.next_steps ?? []) say(`        next: ${scrub(s)}`);
      say("        details: audit_query returns the full record of this call (ids and values are not printed here).");
    }
    for (const n of extra) say(`        ${n}`);
    return ok ? answer : undefined;
  }

  let placed;   // what is needed to cancel and look up the order
  let cancelled = false;
  const num = (v) => (typeof v === "string" || typeof v === "number" ? Number(v) : NaN);
  const asObj = (v) => (v !== null && typeof v === "object" && !Array.isArray(v) ? v : {});
  const first = (v) => asObj(Array.isArray(v) ? v[0] : v);

  try {
    const init = await request("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "order-check", version: "0" } });
    if (init.error) throw new Error(`initialize failed: ${JSON.stringify(init.error)}`);
    write({ jsonrpc: "2.0", method: "notifications/initialized" });
    say(`order check: ${mode} (profile "${cfg.profile}", hosts ${cfg.hosts.join(", ")})`);

    // 1. the profile keys are registered
    const d = await tool("describe", { connector: cfg.connector });
    // Pre-send cross-check: nothing but describe has been called so far.
    const pre = d.ok === true ? checkDescribe(d.data, mode) : { ok: true };
    if (!pre.ok) throw new AbortCheck(`stopping before any request: ${pre.reason}`);
    const creds = Array.isArray(d.data?.credentials) ? d.data.credentials : [];
    const missing = cfg.fields.filter((f) => !(creds.find((c) => c.field === f)?.registered_profiles ?? []).includes(cfg.profile));
    if (d.ok !== true || missing.length > 0) {
      steps.push({ label: "profile keys", ok: false });
      say(`FAIL  profile keys of "${cfg.profile}" are not all registered${d.ok === true ? ` (missing: ${missing.join(", ")})` : `  cause=${d.cause ?? "unknown"}`}`);
      say(`        next: register them in the admin page (\`${cli} open ${cfg.connector} --account ${cfg.profile}\`) or with \`${cli} secret set ${cfg.connector} <field> --account ${cfg.profile}\`.`);
      throw new AbortCheck("skipped");
    }
    steps.push({ label: "profile keys", ok: true });
    say(`ok    profile keys of "${cfg.profile}" are registered (${cfg.fields.length} fields)`);

    if (mode === "binance-testnet") {
      const symbol = "BTCUSDT";
      // 2. price and the order, far from the market
      const t = await step("price read (testnet ticker)", "binance_ticker", { symbol, market: "um" });
      if (!t) throw new AbortCheck("skipped");
      const plan = planBinance(num(first(t.data).lastPrice));
      if (!plan) { steps.push({ label: "plan", ok: false }); say("FAIL  no usable price in the ticker answer"); throw new AbortCheck("skipped"); }
      const o = await step("order: BUY limit at about 50% of the price, minimum notional", "binance_order", {
        symbol, market: "um", side: "BUY", type: "LIMIT", time_in_force: "GTC", price: plan.price, quantity: plan.quantity,
      }, { write: true, notes: (a) => [`order id present: ${asObj(a.data).orderId !== undefined ? "yes" : "no"}`] });
      if (!o) throw new AbortCheck("skipped");
      const orderId = asObj(o.data).orderId;
      if (orderId === undefined) {
        steps.push({ label: "order id", ok: false });
        say("FAIL  the order answer has no order id");
        say("        next: a test order may be open; cancel it in the testnet app.");
        // The client order id the call sent (the envelope's params) names the order for a cleanup cancel.
        const cid = asObj(o.params).newClientOrderId ?? asObj(o.data).clientOrderId;
        if (typeof cid === "string" && cid !== "") placed = { symbol, market: "um", client_order_id: cid };
        throw new AbortCheck("skipped");
      }
      placed = { symbol, market: "um", order_id: orderId };
      const statusNote = (a) => [`state: ${scrub(asObj(a.data).status)}`];
      // 3. look it up
      await step("order status (open)", "binance_order_status", placed, { notes: statusNote });
      // 4. cancel
      const c = await step("cancel", "binance_cancel", placed, { write: true });
      cancelled = c !== undefined;
      // 5. look up again
      await step("order status (after cancel)", "binance_order_status", placed, {
        notes: (a) => {
          const status = asObj(a.data).status;
          return [`state: ${scrub(status)}`, `cancel confirmed: ${status === "CANCELED" ? "yes" : "no"}`];
        },
      });
    } else {
      const symbol = "005930";
      const q = await step("price read (paper quote)", "kis_quote", { symbol });
      if (!q) throw new AbortCheck("skipped");
      const quoted = asObj(asObj(q.data).output);
      const plan = planKis(num(quoted.stck_prpr), num(quoted.stck_llam));   // stck_llam: the day's lower price limit
      if (!plan) { steps.push({ label: "plan", ok: false }); say("FAIL  no usable price in the quote answer"); throw new AbortCheck("skipped"); }
      const o = await step("order: buy limit, 1 share at about 75% of the price", "kis_order", {
        symbol, side: "buy", order_type: "limit", quantity: plan.quantity, price: plan.price,
      }, { write: true, notes: (a) => [`order id present: ${typeof asObj(asObj(a.data).output).ODNO === "string" ? "yes" : "no"}`] });
      if (!o) throw new AbortCheck("skipped");
      const out = asObj(asObj(o.data).output);
      if (typeof out.ODNO !== "string" || typeof out.KRX_FWDG_ORD_ORGNO !== "string") {
        steps.push({ label: "order id", ok: false });
        say("FAIL  the order answer has no order number or organisation number");
        say("        next: a test order may be open; cancel it in the paper-trading app.");
        throw new AbortCheck("skipped");
      }
      placed = { order_no: out.ODNO, order_org_no: out.KRX_FWDG_ORD_ORGNO };
      const lookup = { symbol, order_no: out.ODNO };
      const rowOf = (a) => {
        const rows = Array.isArray(asObj(a.data).output1) ? asObj(a.data).output1 : [];
        return { rows, row: rows.map(asObj).find((r) => r.odno === out.ODNO || String(r.odno ?? "").replace(/^0+/, "") === out.ODNO.replace(/^0+/, "")) };
      };
      await step("order status (open)", "kis_order_status", lookup, {
        notes: (a) => { const { rows, row } = rowOf(a); return [`rows: ${rows.length}`, `order row found: ${row ? "yes" : "no"}`]; },
      });
      const c = await step("cancel (all that remains)", "kis_cancel", placed, { write: true });
      cancelled = c !== undefined;
      await step("order status (after cancel)", "kis_order_status", lookup, {
        notes: (a) => {
          const { rows, row } = rowOf(a);
          // Seen on paper trading (2026-11-19): the original-order row keeps cncl_yn N and shows the cancel as cncl_cfrm_qty
          // (cancelled quantity) with rmn_qty 0; the cancel itself is a separate row (cncl_yn Y, orgn_odno = this order).
          // The official samples name the field cnc_cfrm_qty, but the API answers cncl_cfrm_qty.
          const hasQty = row !== undefined && "cncl_cfrm_qty" in row;
          const sure = row !== undefined && num(row.cncl_cfrm_qty) > 0 && num(row.rmn_qty) === 0;
          return [
            `rows: ${rows.length}`, `order row found: ${row ? "yes" : "no"}`,
            `cncl_cfrm_qty present on the original-order row: ${hasQty ? "yes" : "no"}; cancel confirmed (cncl_cfrm_qty > 0, rmn_qty 0): ${sure ? "yes" : "no"}`,
          ];
        },
      });
    }
  } catch (e) {
    if (e instanceof AbortCheck && e.message !== "skipped") {
      aborted = e.message;
      say(`ABORT ${e.message}`);
    } else if (!(e instanceof AbortCheck)) {
      steps.push({ label: "unexpected error", ok: false });
      say(`FAIL  unexpected error: ${scrub(e instanceof Error ? e.message : e)}`);
    }
  }

  // An order that was placed but not cancelled (a later step failed) is cancelled now, unless the run was aborted for a host.
  if (placed && !cancelled && !aborted) {
    try {
      const toolName = mode === "binance-testnet" ? "binance_cancel" : "kis_cancel";
      const answer = await tool(toolName, { ...placed, account: cfg.profile });
      checkEnvelope(answer, mode, { write: true });
      say(`${answer.ok === true ? "ok   " : "FAIL "} cleanup cancel${answer.ok === true ? "" : `  cause=${answer.cause ?? "unknown"}`}`);
      if (answer.ok !== true) say("        next: the test order may still be open; cancel it in the testnet or paper-trading app.");
    } catch (e) {
      if (e instanceof AbortCheck) { aborted = e.message; say(`ABORT ${e.message}`); }
    }
  }

  child.stdin.end();
  await new Promise((r) => { child.once("exit", r); setTimeout(() => { child.kill(); r(); }, 5000); });

  // How many times a stored key value appears in everything the shim printed.
  const cliRun = spawnSync(process.execPath, [CLI, "redaction-check", "--json"], { env, input: raw.join("\n"), encoding: "utf8", maxBuffer: 1 << 20 });
  let keyCount = null;
  let keyCountError;
  if (cliRun.status === 0) {
    try { keyCount = JSON.parse(cliRun.stdout).count; } catch { keyCountError = "redaction-check printed something unexpected"; }
  } else {
    keyCountError = scrub((cliRun.stderr || "redaction-check failed").split("\n")[0]);
  }
  if (home) spawnSync(process.execPath, [CLI, "stop"], { env, encoding: "utf8" });

  const failed = steps.filter((s) => !s.ok).length;
  say(`steps: ${steps.length - failed} ok, ${failed} failed${aborted ? ", aborted" : ""}`);
  say(`key occurrences in the raw output (${raw.join("\n").length} chars): ${keyCount ?? `unknown (${keyCountError})`}`);
  process.exit(!aborted && failed === 0 && keyCount === 0 ? 0 : aborted ? 3 : 1);
}

// Run only when started directly; the unit test imports the functions above.
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
