// Binance code module: host routing by path prefix, signing in the core (ctx.sign; this module never holds the secret),
// server-clock offset, the testnet profile, re-signing after approval (orders and their descriptions: orders.ts)
// and the tools (market-dependent endpoints and annotations a template cannot express).
import { binanceRealtime } from "./realtime.js";
import { CLIENT_ID_MAX_PM, CLIENT_ORDER_ID, describeTrade, marketOf, ORDER_ID, ORDER_MARKET, ORDER_PATH, orderLookupHint, orderRef, placeOrder, TESTNET_HOSTS, TESTNET_OF, TESTNET_PROFILE, type OrderMarket } from "./orders.js";
import { createHmac, randomBytes } from "node:crypto";
import type { ConnectorContext, ConnectorModule, PrepareResult, UpstreamResponse } from "../../src/connectors/api.js";
import { msStamp, num, toMs, type Stamp } from "../../src/core/annotate.js";
import { splitPath } from "../../src/connectors/paths.js";
import { SonbalError } from "../../src/core/types.js";
import type { CallerRequest, Envelope, PreparedRequest, QueryPairs } from "../../src/core/types.js";
import { asObject, bad, tool } from "../../src/connectors/helpers.js";

const CHEAP = "Futures list very cheap coins by the thousand (1000PEPEUSDT, 1000SHIBUSDT, 1MBABYDOGEUSDT); a coin may also be only in market spot, or only in futures.";
const HOSTS: Array<[prefix: string, host: string]> = [
  ["/papi/", "papi"],
  ["/fapi/", "fapi"],
  ["/futures/data/", "fapi"],
  ["/dapi/", "dapi"],
  ["/sapi/", "api"],
  ["/api/", "api"],
];
// Where to ask for the server time. Portfolio Margin has no time endpoint; the futures engine shares its clock.
const TIME: Record<string, { host: string; path: string }> = {
  api: { host: "api", path: "/api/v3/time" },
  fapi: { host: "fapi", path: "/fapi/v1/time" },
  dapi: { host: "dapi", path: "/dapi/v1/time" },
  papi: { host: "fapi", path: "/fapi/v1/time" },
  testnet_api: { host: "testnet_api", path: "/api/v3/time" },
  demo_fapi: { host: "demo_fapi", path: "/fapi/v1/time" },
  demo_dapi: { host: "demo_dapi", path: "/dapi/v1/time" },
};
const OWN_HOSTS = new Set(HOSTS.map(([, host]) => host));
const OFFSET_TTL_MS = 600_000;

// Query params renewed by refresh after an approval; everything else stays as approved.
const VOLATILE = ["timestamp", "signature"];

// Public market-data endpoints (no signature). Everything else is treated as USER_DATA and signed.
const PUBLIC = new RegExp(
  "^/(?:api/v3/(?:ping|time|exchangeInfo|depth|trades|historicalTrades|aggTrades|klines|uiKlines|avgPrice|ticker(?:/.*)?)" +
    "|fapi/v\\d/(?:ping|time|exchangeInfo|depth|trades|historicalTrades|aggTrades|klines|continuousKlines|indexPriceKlines" +
    "|markPriceKlines|premiumIndexKlines|premiumIndex|fundingRate|fundingInfo|ticker(?:/.*)?|openInterest|indexInfo|assetIndex" +
    "|constituents|insuranceBalance|lvtKlines|convert/exchangeInfo)" +
    "|dapi/v\\d/(?:ping|time|exchangeInfo|depth|trades|historicalTrades|aggTrades|klines|continuousKlines|indexPriceKlines" +
    "|markPriceKlines|premiumIndexKlines|premiumIndex|fundingRate|fundingInfo|ticker(?:/.*)?|openInterest|constituents)" +
    "|futures/data/.*|papi/v1/ping)$",
);
// USER_STREAM endpoints: the API key header only, no timestamp or signature (a listenKey opens the account's event stream).
const USER_STREAM = /^\/papi\/v1\/listenKey$/;
const SKIP_SHOWN = new Set(["timestamp", "signature", "recvWindow"]);
const USAGE_HEADERS = [
  "x-mbx-used-weight", "x-mbx-used-weight-1s", "x-mbx-used-weight-1m", "x-mbx-used-weight-1h", "x-mbx-used-weight-1d",
  "x-mbx-order-count-1s", "x-mbx-order-count-10s", "x-mbx-order-count-1m", "x-mbx-order-count-1h", "x-mbx-order-count-1d",
];

export function binanceSign(secret: string, query: string): string {
  return createHmac("sha256", secret).update(query).digest("hex");
}

// Clock offsets by time host, kept for the life of the process.
const offsets = new Map<string, { at: number; offset: number }>();

/** Test only: forget the cached clock offsets. */
export function resetBinanceClock(): void { offsets.clear(); }

function hostFor(path: string): string {
  for (const [prefix, host] of HOSTS) if (path.startsWith(prefix)) return host;
  throw new SonbalError("bad_request", "binance: path must start with /api/, /sapi/, /fapi/, /futures/data/, /dapi/ or /papi/");
}

/** Server time minus local time, refreshed every 10 minutes (or on demand). Falls back to the last value, or 0. */
async function clockOffset(ctx: ConnectorContext, hostKey: string, refresh = false): Promise<number> {
  const t = TIME[hostKey] ?? TIME.api!;
  const cached = offsets.get(t.host);
  const age = cached ? ctx.now() - cached.at : -1;
  if (cached && !refresh && age >= 0 && age < OFFSET_TTL_MS) return cached.offset;
  const before = ctx.now();
  const env = await ctx.fetch({ method: "GET", host: t.host, path: t.path, cacheTtl: 0 });
  const after = ctx.now();
  const server = Number((env.data as { serverTime?: unknown } | null | undefined)?.serverTime);
  if (!env.ok || !Number.isFinite(server)) return cached?.offset ?? 0;
  const offset = server - Math.floor((before + after) / 2);
  offsets.set(t.host, { at: ctx.now(), offset });
  return offset;
}

const enc = (pairs: QueryPairs): string => pairs.map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join("&");

/** ap + the approval id, cut to the characters and the length every market accepts (Portfolio Margin: 32). */
function clientIdFor(approvalId: string): string {
  return `ap${approvalId.replace(/[^A-Za-z0-9_-]/g, "")}`.slice(0, CLIENT_ID_MAX_PM);
}

/** A testnet order has no approval id: a random id of the same form. */
function randomClientId(): string {
  return `tn${randomBytes(11).toString("hex")}`;
}

async function prepare(req: CallerRequest, ctx: ConnectorContext): Promise<PrepareResult> {
  // A profile whose declared host is a testnet host: "testnet", its family (testnet_<x>, testnet-<x>) or any profile a
  // definition maps to one.
  const testnet = ctx.profileHost !== undefined && TESTNET_HOSTS.has(ctx.profileHost);
  if (req.account !== undefined && !testnet) {
    throw new SonbalError("bad_request", `binance has one set of live keys (the default profile) and testnet profiles ("${TESTNET_PROFILE}", or testnet_<x> / testnet-<x> for another testnet account); account must be one of those or left out.`);
  }
  if (req.body !== undefined && req.body !== null) {
    throw new SonbalError("bad_request", "binance takes its parameters in the query (params), not in a body.");
  }
  const split = splitPath(req.path, req.params);
  let host = hostFor(split.path);
  // /futures/data/ exists on both futures hosts and routes to fapi; a tool that means COIN-M passes hostKey "dapi".
  if (req.hostKey !== undefined) {
    if (!OWN_HOSTS.has(req.hostKey)) throw new SonbalError("bad_request", `binance has no host "${req.hostKey}" (hosts: ${[...OWN_HOSTS].join(", ")}).`);
    host = req.hostKey;
  }
  if (testnet) {
    const t = TESTNET_OF[host];
    if (t === undefined) throw new SonbalError("bad_request", `binance: Portfolio Margin has no testnet, so ${split.path} cannot be sent with account "${ctx.profile}"; nothing was sent.`);
    host = t;
  }
  const method = req.method.toUpperCase();
  const pairs = split.params.filter(([k]) => !SKIP_SHOWN.has(k));
  // Every new order carries a client order id, so an order whose outcome is unclear can be looked up by it.
  if (method === "POST" && marketOf(split.path) !== undefined && !pairs.some(([k]) => k === "newClientOrderId")) {
    const approvalId = ctx.approvalId();
    pairs.push(["newClientOrderId", approvalId !== undefined ? clientIdFor(approvalId) : randomClientId()]);
  }
  const shown: Record<string, string> = {};
  for (const [k, v] of pairs) shown[k] = Object.hasOwn(shown, k) ? `${shown[k]},${v}` : v;

  const headers: Record<string, string> = {};
  if (ctx.secretId("api_key") !== undefined) headers["X-MBX-APIKEY"] = ctx.secret("api_key");
  if (USER_STREAM.test(split.path)) {
    return { method, host, path: split.path, query: pairs, headers, shown, meta: { signed: false, host, profile: ctx.profile }, cacheTtl: 0 };
  }
  const signed = !PUBLIC.test(split.path);
  if (!signed) {
    // The definition's cache.ttl applies unless the tool asked for its own.
    return { method, host, path: split.path, query: pairs, headers, shown, meta: { signed, host, profile: ctx.profile }, ...(req.cacheTtl !== undefined ? { cacheTtl: req.cacheTtl } : {}) };
  }

  if (ctx.secretId("api_key") === undefined || ctx.secretId("api_secret") === undefined) {
    throw new SonbalError("not_configured", `binance ${split.path} needs the API key and secret${testnet ? ` of the ${ctx.profile} profile (testnet keys; the live keys are never used there)` : ""}, which are not both registered.`, {
      next_steps: [testnet ? `secret_request("binance", account="${ctx.profile}")` : `secret_request("binance")`],
    });
  }
  const offset = await clockOffset(ctx, host);
  const base = enc(pairs);
  const extra = enc([["recvWindow", "5000"], ["timestamp", String(ctx.now() + offset)]]);
  // The order of the signed text is the order on the wire, so it travels as one raw string.
  const query = signedQuery(ctx, base ? `${base}&${extra}` : extra);
  // timestamp and signature are renewed by refresh when a trade is sent after its approval; the rest is approved as is.
  return { method, host, path: split.path, query: [], rawQuery: query, headers, shown, meta: { signed, host, profile: ctx.profile }, cacheTtl: 0, volatileParams: [...VOLATILE] };
}

const signedQuery = (ctx: ConnectorContext, unsigned: string): string =>
  `${unsigned}&signature=${ctx.sign({ algorithm: "hmac-sha256", key: ctx.secret("api_secret"), payload: unsigned, encoding: "hex" })}`;

/**
 * An approved trade, right before it is sent: a new timestamp (server-clock offset applied) and a new signature over
 * the same text in the same order. Nothing else changes; the core checks that against the approval hash.
 */
async function refresh(p: PreparedRequest, ctx: ConnectorContext): Promise<PreparedRequest> {
  if (p.meta.signed !== true || p.rawQuery === undefined) return { ...p };
  const offset = await clockOffset(ctx, String(p.meta.host ?? "api"));
  const kept = p.rawQuery.split("&").filter((piece) => !VOLATILE.includes(piece.split("=")[0] ?? ""));
  const unsigned = [...kept, `timestamp=${ctx.now() + offset}`].join("&");
  return { ...p, rawQuery: signedQuery(ctx, unsigned) };
}

const codeOf = (data: unknown): unknown => (data !== null && typeof data === "object" ? (data as { code?: unknown }).code : undefined);

function usageOf(res: UpstreamResponse): Record<string, string> {
  const out: Record<string, string> = {};
  const h = res.headers as UpstreamResponse["headers"] & { entries?: () => Iterable<[string, string]> };
  const all = typeof h.entries === "function" ? [...h.entries()].map(([k]) => k.toLowerCase()) : USAGE_HEADERS;
  for (const name of all) {
    if (!name.startsWith("x-mbx-used-weight") && !name.startsWith("x-mbx-order-count")) continue;
    const v = res.headers.get(name);
    if (v !== null) out[name] = v;
  }
  return out;
}

// ---- tools -------------------------------------------------------------------------------------------------------
// Each tool is a read: it calls ctx.get (so the core signs, limits, caches and classifies) and then adds as_of, unit and
// frequency to a successful answer. A failed answer passes through unchanged.

type Market = "spot" | "um" | "cm";
type AsOf = Stamp | { note: string } | undefined;

const MARKET_ALL = { type: "string", enum: ["spot", "um", "cm"], default: "um", description: "spot, um (USDS-M futures) or cm (COIN-M futures, e.g. BTCUSD_PERP)" } as const;
const MARKET_FUT = { type: "string", enum: ["um", "cm"], default: "um", description: "um (USDS-M futures) or cm (COIN-M futures)" } as const;
const SYMBOL = { type: "string", required: true, description: "e.g. BTCUSDT (cm: BTCUSD_PERP)" } as const;
const SYMBOL_OPT = { type: "string", description: "e.g. BTCUSDT; all symbols when omitted" } as const;

const upper = (v: unknown): string => String(v).toUpperCase();
const firstOf = (data: unknown): Record<string, unknown> => asObject(Array.isArray(data) ? data[0] : data);
const lastOf = (data: unknown): Record<string, unknown> => asObject(Array.isArray(data) ? data[data.length - 1] : data);

function annotate(env: Envelope, ctx: ConnectorContext, o: { asOfMs?: unknown; asOf?: AsOf; unit?: string; frequency?: string }): Envelope {
  if (!env.ok) return env;
  const ms = o.asOfMs === undefined ? undefined : num(o.asOfMs);
  const asOf = o.asOf ?? (ms === null || ms === undefined ? undefined : msStamp(ms, ctx.timeZone()));
  return {
    ...env,
    ...(asOf !== undefined ? { as_of: asOf } : {}),
    ...(o.unit !== undefined ? { unit: o.unit } : {}),
    ...(o.frequency !== undefined ? { frequency: o.frequency } : {}),
  };
}

const PATH: Record<string, Record<Market, string>> = {
  ticker: { spot: "/api/v3/ticker/24hr", um: "/fapi/v1/ticker/24hr", cm: "/dapi/v1/ticker/24hr" },
  depth: { spot: "/api/v3/depth", um: "/fapi/v1/depth", cm: "/dapi/v1/depth" },
  commission: { spot: "/api/v3/account/commission", um: "/papi/v1/um/commissionRate", cm: "/papi/v1/cm/commissionRate" },
};
const FUT: Record<string, string> = { um: "/fapi/v1", cm: "/dapi/v1" };
const PM_SECTIONS: Record<string, string> = {
  account: "/papi/v1/account", balance: "/papi/v1/balance", um_positions: "/papi/v1/um/positionRisk",
  cm_positions: "/papi/v1/cm/positionRisk", um_account: "/papi/v2/um/account", cm_account: "/papi/v1/cm/account",
  um_open_orders: "/papi/v1/um/openOrders", um_conditional_orders: "/papi/v1/um/algo/openAlgoOrders",
  cm_open_orders: "/papi/v1/cm/openOrders", cm_conditional_orders: "/papi/v1/cm/algo/openAlgoOrders",
};
/** Requests of one funding_history call: some nine years of 8-hour rates. */
const FUNDING_PAGES = 10;
const STATE_NOTE = { note: "current account setting at retrieved_at" };

const tools: NonNullable<ConnectorModule["tools"]> = {
  ticker: tool(
    { symbol: SYMBOL, market: MARKET_ALL }, "24-hour ticker of a symbol. For the most traded or the biggest movers of all markets: binance_ranking.",
    async (a, ctx) => {
      const env = await ctx.get("binance", PATH.ticker![a.market as Market]!, { params: { symbol: upper(a.symbol) } });
      return annotate(env, ctx, {
        asOfMs: firstOf(env.data).closeTime, frequency: "rolling 24h window",
        unit: "prices in quote asset; volume in base asset, quoteVolume in quote asset",
      });
    },
  ),
  ranking: tool(
    {
      by: { type: "string", enum: ["value", "gainers", "losers", "funding_high", "funding_low"], default: "value", description: "value: most traded in the last 24 hours; gainers, losers: price change in 24 hours; funding_high, funding_low: the highest and the lowest funding rate (futures)" },
      market: { type: "string", enum: ["spot", "um"], default: "spot", description: "spot, or um (USDS-M futures); funding is always um" },
      quote: { type: "string", default: "USDT", description: "Quote asset: USDT, USDC, BTC, ..." },
      limit: { type: "integer", default: 20, description: "How many (1-300)" },
    },
    "Binance: every market of one quote asset ranked by 24 h traded value (거래대금 상위), by price change up or down, or by funding rate (펀딩비 높은 코인). Use it for any \"top N on Binance\"; no list has to be read or sorted.",
    async (a, ctx) => {
      const by = String(a.by), quote = upper(a.quote).trim(), limit = Math.max(1, Math.min(Number(a.limit), 300));
      const ours = (r: Record<string, unknown>): boolean => String(r.symbol).endsWith(quote);
      const round = (v: number): number => Number(v.toFixed(4));
      if (by.startsWith("funding")) {
        const [env, info] = await Promise.all([ctx.get("binance", "/fapi/v1/premiumIndex"), ctx.get("binance", "/fapi/v1/fundingInfo", { cacheTtl: 3600 })]);
        if (!env.ok) return env;
        if (!info.ok) return info;   // without the intervals the order would be wrong
        const hours = new Map((Array.isArray(info.data) ? info.data : []).map((r) => [String(asObject(r).symbol), Number(asObject(r).fundingIntervalHours)]));
        // A contract with an end date and one no longer traded have no next funding.
        const rows = (Array.isArray(env.data) ? env.data : []).map(asObject).filter((r) => ours(r) && Number(r.nextFundingTime) > Number(r.time)).map((r) => {
          const pct = Number(r.lastFundingRate) * 100, h = hours.get(String(r.symbol)) || 8;
          return { symbol: r.symbol, funding_pct: round(pct), interval_hours: h, funding_8h_pct: round(pct * 8 / h), year_pct: Number((pct * 24 / h * 365).toFixed(1)), price: Number(r.markPrice) };
        }).sort((x, y) => (by === "funding_high" ? y.funding_8h_pct - x.funding_8h_pct : x.funding_8h_pct - y.funding_8h_pct));
        return annotate({ ...env, data: rows.slice(0, limit), note: `${Math.min(limit, rows.length)} of all ${rows.length} ${quote} perpetuals, ordered by funding_8h_pct, as the intervals differ; year_pct repeats this rate for a year without compounding; above 0 longs pay shorts` },
          ctx, { asOfMs: firstOf(env.data).time, frequency: "snapshot", unit: "percent; price in quote asset" });
      }
      const env = await ctx.get("binance", PATH.ticker![a.market as Market]!, { cacheTtl: 10 });
      if (!env.ok) return env;
      const all = (Array.isArray(env.data) ? env.data : []).map(asObject).filter((r) => ours(r) && Number(r.count) > 0);
      if (all.length === 0) return bad(`Binance ${String(a.market)} has no market in ${quote}; try USDT, USDC or BTC`);
      const rows = all.map((r) => ({ symbol: r.symbol, price: Number(r.lastPrice), change_pct: Number(r.priceChangePercent), value_24h: Math.round(Number(r.quoteVolume)) }))
        .sort((x, y) => (by === "gainers" ? y.change_pct - x.change_pct : by === "losers" ? x.change_pct - y.change_pct : y.value_24h - x.value_24h));
      return annotate({ ...env, data: rows.slice(0, limit), note: `${Math.min(limit, rows.length)} of all ${rows.length} ${quote} markets (${String(a.market)}), by ${by === "value" ? "24 h traded value" : by}` },
        ctx, { asOfMs: all[0]!.closeTime, frequency: "rolling 24h window", unit: `price and value_24h in ${quote}; change_pct in percent` });
    },
  ),
  depth: tool(
    { symbol: SYMBOL, market: MARKET_ALL, limit: { type: "integer", default: 20, description: "5, 10, 20, 50, 100, 500 or 1000" } },
    "Order book snapshot (bids and asks as [price, quantity]).",
    async (a, ctx) => {
      const env = await ctx.get("binance", PATH.depth![a.market as Market]!, { params: { symbol: upper(a.symbol), limit: a.limit }, cacheTtl: 1 });
      const d = asObject(env.data);
      const t = d.T ?? d.E;
      return annotate(env, ctx, {
        ...(t !== undefined ? { asOfMs: t } : { asOf: { note: "this answer has no timestamp; see retrieved_at" } }),
        unit: "[price in quote asset, quantity in base asset (cm: contracts)]", frequency: "snapshot",
      });
    },
  ),
  funding_history: tool(
    {
      symbol: SYMBOL, market: MARKET_FUT, limit: { type: "integer", description: "At most this many (up to 1000), from the start of the period. Left out: the whole period when start is given, else the latest 100" },
      start: { type: ["string", "number"], description: "YYYY-MM-DD (UTC), ISO date-time or epoch ms" },
      end: { type: ["string", "number"], description: "YYYY-MM-DD (UTC, that day included), ISO date-time or epoch ms" },
    },
    "Funding rate history of a perpetual, oldest first; with start, the whole period to end or now (a year is about 1,095 rows).",
    async (a, ctx) => {
      const whole = a.limit === undefined && a.start !== undefined;
      const limit = whole ? 1000 : Number(a.limit ?? 100);
      const params: Record<string, unknown> = { symbol: upper(a.symbol), limit };
      if (a.start !== undefined) params.startTime = toMs(a.start as string | number);
      // A day alone as the end is all of that day: 2026-03-20 to 2026-03-20 answered with nothing.
      if (a.end !== undefined) params.endTime = toMs(a.end as string | number) + (/^\d{4}(-?)\d{2}\1\d{2}$/.test(String(a.end)) ? 86_400_000 - 1 : 0);
      const path = `${FUT[a.market as string]}/fundingRate`;
      let env = await ctx.get("binance", path, { params, cacheTtl: 30 });
      let note: string | undefined;
      if (env.ok && a.start === undefined && Array.isArray(env.data) && env.data.length < limit && env.data.length >= 200) note = `${limit} rows were asked for and the newest ${env.data.length} came, all that Binance gives without a start: give start for a longer period`;
      const full = (rows: unknown): boolean => Array.isArray(rows) && rows.length === limit;
      if (env.ok && a.start !== undefined && !whole && full(env.data)) note = `only the first ${limit} of the period: leave limit out for all of it`;
      for (let page = env.data, n = 1; whole && env.ok && full(page); n++) {
        const next = await ctx.get("binance", path, { params: { ...params, startTime: Number(lastOf(page).fundingTime) + 1 }, cacheTtl: 30 });
        if (!next.ok || n === FUNDING_PAGES) {
          note = `the period is not complete: it ends at the last row (${next.ok ? `${n * limit} rows are the most of one call` : String(next.error)}); go on with start = its fundingTime + 1`;
          break;
        }
        page = next.data;
        env = { ...env, data: [...(env.data as unknown[]), ...(page as unknown[])] };
      }
      if (env.ok && Array.isArray(env.data) && env.data.length === 0) note = `no rows: nothing was settled in this period, or there is no ${String(params.symbol)} here (Binance answers both the same way). ${CHEAP}`;
      if (note !== undefined) env = { ...env, note };
      return annotate(env, ctx, {
        asOfMs: lastOf(env.data).fundingTime,
        unit: "fundingRate = decimal fraction per funding interval (0.0001 = 0.01%); markPrice in quote asset",
        frequency: "per funding event (interval per symbol: see /fapi/v1/fundingInfo)",
      });
    },
  ),
  premium_index: tool(
    { symbol: SYMBOL_OPT, market: MARKET_FUT },
    "Mark price, index price, last funding rate and next funding time (all symbols when symbol is omitted; for the highest or lowest funding rates: binance_ranking).",
    async (a, ctx) => {
      const params = a.symbol !== undefined ? { symbol: upper(a.symbol) } : {};
      const env = await ctx.get("binance", `${FUT[a.market as string]}/premiumIndex`, { params });
      return annotate(env, ctx, {
        asOfMs: firstOf(env.data).time, frequency: "snapshot",
        unit: "prices in quote asset; lastFundingRate decimal fraction per interval; times epoch ms UTC",
      });
    },
  ),
  open_interest: tool(
    {
      symbol: { ...SYMBOL, description: "e.g. BTCUSDT; for cm history pass the pair (BTCUSD)" }, market: MARKET_FUT,
      period: { type: "string", description: "5m, 15m, 30m, 1h, 2h, 4h, 6h, 12h or 1d; omit for the current value (history covers the last 30 days)" },
      limit: { type: "integer", default: 30, description: "history rows (cm: at most 500)" },
    },
    "Open interest: the current value, or its history when period is given.",
    async (a, ctx) => {
      const market = a.market as string;
      if (a.period === undefined) {
        const env = await ctx.get("binance", `${FUT[market]}/openInterest`, { params: { symbol: upper(a.symbol) } });
        return annotate(env, ctx, { asOfMs: asObject(env.data).time, frequency: "snapshot", unit: "openInterest in base asset (um) or contracts (cm)" });
      }
      const params: Record<string, unknown> = market === "um"
        ? { symbol: upper(a.symbol), period: a.period, limit: a.limit }
        : { pair: upper(a.symbol), contractType: "PERPETUAL", period: a.period, limit: a.limit };
      const env = await ctx.get("binance", "/futures/data/openInterestHist", { params, cacheTtl: 60, ...(market === "cm" ? { hostKey: "dapi" } : {}) });
      return annotate(env, ctx, {
        asOfMs: lastOf(env.data).timestamp, frequency: String(a.period),
        unit: "sumOpenInterest in base asset; sumOpenInterestValue in quote asset (USDT)",
      });
    },
  ),
  index_constituents: tool(
    { symbol: SYMBOL, market: MARKET_FUT }, "Price index constituents (exchanges and weights) of a futures symbol.",
    async (a, ctx) => {
      const env = await ctx.get("binance", `${FUT[a.market as string]}/constituents`, { params: { symbol: upper(a.symbol) }, cacheTtl: 60 });
      return annotate(env, ctx, { asOfMs: asObject(env.data).time, frequency: "snapshot", unit: "weight = fraction of index" });
    },
  ),
  account_commission: tool(
    { symbol: SYMBOL, market: MARKET_ALL },
    "Own commission rates (maker and taker) for a symbol. um and cm use the Portfolio Margin account (/papi); spot uses /api/v3/account/commission.",
    async (a, ctx) => {
      const env = await ctx.get("binance", PATH.commission![a.market as Market]!, { params: { symbol: upper(a.symbol) } });
      return annotate(env, ctx, { asOf: STATE_NOTE, unit: "decimal fraction of notional (0.0002 = 0.02%)", frequency: "snapshot" });
    },
  ),
  leverage_bracket: tool(
    { symbol: SYMBOL_OPT, market: MARKET_FUT },
    "Own leverage and notional brackets (maintenance margin ratios) from the Portfolio Margin account.",
    async (a, ctx) => {
      const params = a.symbol !== undefined ? { symbol: upper(a.symbol) } : {};
      const env = await ctx.get("binance", `/papi/v1/${a.market}/leverageBracket`, { params });
      return annotate(env, ctx, {
        asOf: STATE_NOTE, frequency: "snapshot",
        unit: "notionalCap/notionalFloor in quote asset (cm: qtyCap in contracts); maintMarginRatio decimal fraction",
      });
    },
  ),
  pm_account: tool(
    {
      section: { type: "string", enum: Object.keys(PM_SECTIONS), default: "account", description: "account (uniMMR, equity), balance, um_positions, cm_positions, um_account, cm_account, um_open_orders and cm_open_orders (waiting limit orders), um_conditional_orders and cm_conditional_orders (waiting stop-loss, take-profit and trailing stop orders; open_orders does not show them)" },
      asset: { type: "string", description: "balance only, e.g. USDT" },
      symbol: { type: "string", description: "positions and orders only, e.g. BTCUSDT" },
    },
    "Portfolio Margin account state: account, balance, um/cm positions, um/cm account detail, open orders, waiting stop-loss and take-profit orders.",
    async (a, ctx) => {
      const section = String(a.section);
      const params: Record<string, unknown> = {};
      if (a.asset !== undefined && section === "balance") params.asset = upper(a.asset);
      if (a.symbol !== undefined && /(?:positions|orders)$/.test(section)) params.symbol = upper(a.symbol);
      let env = await ctx.get("binance", PM_SECTIONS[section]!, { params });
      // Announced for 2026-12-16 and not open yet: until then the orders are at the old address.
      if (section === "cm_conditional_orders" && !env.ok && /-4084\b/.test(String(env.error))) env = await ctx.get("binance", "/papi/v1/cm/conditional/openOrders", { params });
      return annotate(env, ctx, {
        asOf: { note: "account state at retrieved_at (updateTime fields where present)" }, frequency: "snapshot",
        unit: "amounts in each asset; uniMMR ratio; USD-valued fields in USD",
      });
    },
  ),
  order: tool(
    {
      symbol: SYMBOL,
      side: { type: "string", required: true, enum: ["BUY", "SELL"] },
      type: { type: "string", required: true, enum: ["MARKET", "LIMIT"], description: "LIMIT: only at the given price or better. MARKET: at once, at whatever the price is." },
      quantity: { type: ["string", "number"], required: true, description: "order quantity in the base asset (cm, pm_cm: contracts), e.g. \"0.010\"; numbers are rounded to 15 significant digits; pass a string to send it exactly" },
      price: { type: ["string", "number"], description: "limit price in the quote asset; required for LIMIT, not allowed for MARKET; numbers are rounded to 15 significant digits; pass a string to send it exactly" },
      time_in_force: { type: "string", enum: ["GTC", "IOC", "FOK", "GTX"], description: "LIMIT only: GTC (default), IOC, FOK, or GTX (post only, futures)" },
      market: ORDER_MARKET,
      reduce_only: { type: "boolean", description: "futures only: the order may only reduce a position" },
      client_order_id: { type: "string", description: "your own client order id (newClientOrderId; up to 36 characters, Portfolio Margin 32); default ap<approval id>" },
      test: { type: "boolean", description: "spot and um only: validate the order without placing it (/order/test)" },
    },
    "Place a MARKET or LIMIT order. On the live hosts it is a "
      + "trade: it waits for the user's approval and is then sent once, never retried. account=testnet sends it to the Binance testnet "
      + "with the testnet profile's own keys and no approval (Portfolio Margin has no testnet). "
      + "An unclear outcome is looked up with binance_order_status.",
    placeOrder, "trade",
  ),
  cancel: tool(
    { symbol: SYMBOL, market: ORDER_MARKET, order_id: ORDER_ID, client_order_id: CLIENT_ORDER_ID },
    "Cancel one open order, named by order_id or client_order_id. On the live hosts it is a trade: it waits for the user's approval "
      + "and is sent once. account=testnet cancels on the Binance testnet with no approval.",
    async (a, ctx) => {
      const market = a.market as OrderMarket;
      return ctx.send("binance", ORDER_PATH[market], "DELETE", { params: { symbol: upper(a.symbol), ...orderRef(a, market) } });
    },
    "trade",
  ),
  order_status: tool(
    { symbol: SYMBOL, market: ORDER_MARKET, order_id: ORDER_ID, client_order_id: CLIENT_ORDER_ID },
    "Look up one order by order_id or client_order_id: status, filled quantity, prices. Use it to check an order whose outcome was "
      + "unclear before sending anything again.",
    async (a, ctx) => {
      const market = a.market as OrderMarket;
      const env = await ctx.get("binance", ORDER_PATH[market], { params: { symbol: upper(a.symbol), ...orderRef(a, market) } });
      const d = asObject(env.data);
      return annotate(env, ctx, {
        asOfMs: d.updateTime ?? d.time, frequency: "snapshot",
        unit: "price, avgPrice and stopPrice in the quote asset; origQty and executedQty in the base asset (cm, pm_cm: contracts)",
      });
    },
  ),
};

export const binance: ConnectorModule = {
  realtime: binanceRealtime,
  prepare,
  softError(data) {
    const d = data as { code?: unknown; msg?: unknown } | null;
    if (d && typeof d === "object" && typeof d.code === "number" && d.code < 0 && "msg" in d) return `Binance error ${d.code}: ${String(d.msg)}${d.code === -1121 ? ` ${CHEAP}` : ""}`;
    return undefined;
  },
  // -1021: the timestamp was outside recvWindow. Fetch the server clock again and let the pipeline rebuild the request.
  async retryHint(prepared: PreparedRequest, _res, data, ctx) {
    if (codeOf(data) !== -1021) return false;
    await clockOffset(ctx, String(prepared.meta.host ?? "api"), true);
    return true;
  },
  rejectedForSure: (_res, data) => codeOf(data) === -1021 || codeOf(data) === -1022,
  upstreamMeta(res) {
    const used = usageOf(res);
    return Object.keys(used).length ? { used_weight: used } : {};
  },
  refresh,
  describeTrade,
  orderLookupHint,
  tools,
};
