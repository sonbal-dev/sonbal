// crypto_funding_compare: the current perpetual funding rate of one coin at Binance (USD-M), Bybit, OKX, Gate.io and Hyperliquid
// in one call, each with its funding interval and two computed comparisons. The five venues are asked in parallel;
// one that cannot be used or fails is a row of its own with its cause, never dropped and never replaced by another.
import { OHLCV_INPUT, ohlcv } from "./ohlcv.js";
import type { ConnectorContext, ConnectorModule } from "../../src/connectors/api.js";
import { validateInput } from "../../src/connectors/input.js";
import type { InputField } from "../../src/connectors/schema.js";
import { msStamp, num } from "../../src/core/annotate.js";
import { stamp } from "../../src/core/time.js";
import type { Envelope } from "../../src/core/types.js";
import { asObject } from "../../src/connectors/helpers.js";

type Venue = "binance" | "bybit" | "okx" | "gateio" | "hyperliquid";
/** What a venue gives: its row without the computed part, or a failure. */
type Found = { ok: true; row: Record<string, unknown> & { funding_rate: number; interval_hours: number } } | { ok: false; fail: Record<string, unknown> };

const VENUES: Venue[] = ["binance", "bybit", "okx", "gateio", "hyperliquid"];
const INTERVAL_TTL_S = 3600;                       // a symbol's funding interval seldom changes
const DEFAULT_INTERVAL_H = 8;
const HOUR_MS = 3_600_000;

const INPUT: Record<string, InputField> = {
  base: { type: "string", default: "BTC", description: "Base coin, e.g. BTC or ETH. Compared as <base>USDT perpetuals (Binance, Bybit, OKX, Gate.io) and the <base> perp at Hyperliquid (USDC)." },
};

const asArray = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const round = (x: number, digits: number): number => Math.round(x * 10 ** digits) / 10 ** digits;
const positive = (v: number | null): v is number => v !== null && v > 0;

const failure = (cause: string, error: string, more: Record<string, unknown> = {}): Found => ({ ok: false, fail: { cause, error, ...more } });

/** A failed call as a venue's failure: its cause, error and the hints the pipeline gave. */
function failedCall(env: Envelope): Found {
  const keep = ["next_steps", "retry_in_s", "http_status", "alternatives", "audit_id"] as const;
  return failure(
    typeof env.cause === "string" ? env.cause : "upstream_error",
    typeof env.error === "string" ? env.error : "the request failed",
    Object.fromEntries(keep.filter((k) => env[k] !== undefined).map((k) => [k, env[k]])),
  );
}

const unexpected = (venue: Venue, what: string): Found => failure("upstream_error", `${venue} answered without ${what}`);

/**
 * A venue's own name of a coin it lists by the thousand, as it is worth too little by one: 1000PEPEUSDT and 1MBABYDOGEUSDT
 * at Binance, SHIB1000USDT at Bybit, kPEPE at Hyperliquid. Only asked when the plain name is not there; without it the
 * answer read as if Binance, Bybit and Hyperliquid had no PEPE (2027-01-01).
 */
function byTheThousand(names: unknown[], base: string, quote: string): { name: string; coins: number } | undefined {
  const esc = (x: string): string => x.replace(/[^A-Za-z0-9]/g, "\\$&");
  const before = new RegExp(`^(10{3,}|1M|k)${esc(base)}${esc(quote)}$`), after = new RegExp(`^${esc(base)}(10{3,})${esc(quote)}$`);
  const found = names.flatMap((n) => {
    const m = typeof n === "string" ? before.exec(n) ?? after.exec(n) : null;
    return m ? [{ name: n as string, coins: m[1] === "k" ? 1000 : m[1] === "1M" ? 1_000_000 : Number(m[1]) }] : [];
  });
  return found.length === 1 ? found[0] : undefined;
}
/** The row of such a contract with its price and open interest for one coin, so it compares with the other venues. */
function perCoin(found: Found, coins: number): Found {
  if (!found.ok || coins === 1) return found;
  const exact = (x: number): number => Number(x.toPrecision(12)), { mark_price: m, open_interest: oi } = found.row, price = num(m), open = num(oi);
  return { ok: true, row: { ...found.row, ...(price !== null ? { mark_price: exact(price / coins) } : {}), ...(open !== null ? { open_interest: String(exact(open * coins)) } : {}), contract_note: `this venue lists ${coins.toLocaleString("en-US")} coins as one unit; mark_price${open !== null ? " and open_interest" : ""} here are for one coin` } };
}
const THOUSAND_TRIES = 1;

/** A note for a row whose interval could not be read and fell back to the usual 8 hours. */
const assumed = (why: string): Record<string, unknown> => ({ interval_note: `${why}; ${DEFAULT_INTERVAL_H} h assumed` });

async function binance(base: string, ctx: ConnectorContext, symbol = `${base}USDT`, tries = THOUSAND_TRIES): Promise<Found> {
  const [env, info] = await Promise.all([
    ctx.get("binance", "/fapi/v1/premiumIndex", { params: { symbol } }),
    ctx.get("binance", "/fapi/v1/fundingInfo", { cacheTtl: INTERVAL_TTL_S }),
  ]);
  if (!env.ok) {
    const all = tries > 0 && env.http_status === 400 ? await ctx.get("binance", "/fapi/v1/premiumIndex") : undefined;
    const theirs = all?.ok ? byTheThousand(asArray(all.data).map((x) => asObject(x).symbol), base, "USDT") : undefined;
    return theirs ? perCoin(await binance(base, ctx, theirs.name, tries - 1), theirs.coins) : failedCall(env);
  }
  const d = asObject(env.data);
  const rate = num(d.lastFundingRate);
  if (rate === null) return unexpected("binance", "lastFundingRate");
  // fundingInfo lists only the symbols whose interval differs from the default 8 hours.
  const listed = info.ok ? asArray(info.data).map(asObject).find((x) => x.symbol === symbol) : undefined;
  const fromInfo = num(listed?.fundingIntervalHours);
  return {
    ok: true,
    row: {
      exchange: "binance", symbol: d.symbol ?? symbol, funding_rate: rate, interval_hours: positive(fromInfo) ? fromInfo : DEFAULT_INTERVAL_H,
      next_funding_time: msStamp(num(d.nextFundingTime) ?? undefined, ctx.timeZone()) ?? null, mark_price: num(d.markPrice),
      semantics: "lastFundingRate = estimate for the current period",
      ...(info.ok ? {} : assumed("fundingInfo could not be read")),
    },
  };
}

async function bybit(base: string, ctx: ConnectorContext, symbol = `${base}USDT`, tries = THOUSAND_TRIES): Promise<Found> {
  const [env, info] = await Promise.all([
    ctx.get("bybit", "/v5/market/tickers", { params: { category: "linear", symbol } }),
    ctx.get("bybit", "/v5/market/instruments-info", { params: { category: "linear", symbol }, cacheTtl: INTERVAL_TTL_S }),
  ]);
  if (!env.ok) {
    const all = tries > 0 && /symbol/i.test(String(env.error)) ? await ctx.get("bybit", "/v5/market/tickers", { params: { category: "linear" } }) : undefined;
    const theirs = all?.ok ? byTheThousand(asArray(asObject(asObject(all.data).result).list).map((x) => asObject(x).symbol), base, "USDT") : undefined;
    return theirs ? perCoin(await bybit(base, ctx, theirs.name, tries - 1), theirs.coins) : failedCall(env);
  }
  const t = asObject(asArray(asObject(asObject(env.data).result).list)[0]);
  if (Object.keys(t).length === 0) return failure("bad_request", `${symbol} not found at bybit (linear)`);
  const rate = num(t.fundingRate);
  if (rate === null) return unexpected("bybit", "fundingRate");
  const minutes = info.ok ? num(asObject(asArray(asObject(asObject(info.data).result).list)[0]).fundingInterval) : null;   // minutes
  return {
    ok: true,
    row: {
      exchange: "bybit", symbol: t.symbol ?? symbol, funding_rate: rate, interval_hours: positive(minutes) ? minutes / 60 : DEFAULT_INTERVAL_H,
      next_funding_time: msStamp(num(t.nextFundingTime) ?? undefined, ctx.timeZone()) ?? null, mark_price: num(t.markPrice),
      // Bybit's openInterest adds longs and shorts, twice what the other venues call open interest.
      open_interest: t.singleOpenInterest ?? (num(t.openInterest) === null ? null : String(num(t.openInterest)! / 2)), semantics: "fundingRate = estimate for the current period",
      ...(positive(minutes) ? {} : assumed(info.ok ? "instruments-info has no fundingInterval" : "instruments-info could not be read")),
    },
  };
}

async function okx(base: string, ctx: ConnectorContext): Promise<Found> {
  const instId = `${base}-USDT-SWAP`;
  const env = await ctx.get("okx", "/api/v5/public/funding-rate", { params: { instId } });
  if (!env.ok) return failedCall(env);
  const d = asObject(asArray(asObject(env.data).data)[0]);
  if (Object.keys(d).length === 0) return failure("bad_request", `${instId} not found at okx`);
  const rate = num(d.fundingRate);
  if (rate === null) return unexpected("okx", "fundingRate");
  const [at, next] = [num(d.fundingTime), num(d.nextFundingTime)];
  const hours = at !== null && next !== null ? (next - at) / HOUR_MS : null;
  return {
    ok: true,
    row: {
      exchange: "okx", symbol: d.instId ?? instId, funding_rate: rate, interval_hours: positive(hours) ? hours : DEFAULT_INTERVAL_H,
      next_funding_time: msStamp(at ?? undefined, ctx.timeZone()) ?? null,
      semantics: "fundingRate = rate for the upcoming settlement at next_funding_time",
      ...(positive(hours) ? {} : assumed("nextFundingTime is missing")),
    },
  };
}

async function gateio(base: string, ctx: ConnectorContext): Promise<Found> {
  const contract = `${base}_USDT`;
  const env = await ctx.get("gateio", `/api/v4/futures/usdt/contracts/${encodeURIComponent(contract)}`);
  if (!env.ok) return failedCall(env);
  const d = asObject(env.data), rate = num(d.funding_rate), seconds = num(d.funding_interval), next = num(d.funding_next_apply);
  if (rate === null) return unexpected("gateio", "funding_rate");
  return {
    ok: true,
    row: {
      exchange: "gateio", symbol: d.name ?? contract, funding_rate: rate, interval_hours: positive(seconds) ? seconds / 3600 : DEFAULT_INTERVAL_H,
      next_funding_time: msStamp(next !== null ? next * 1000 : undefined, ctx.timeZone()) ?? null, mark_price: num(d.mark_price),
      semantics: "funding_rate = rate for the current period",
      ...(positive(seconds) ? {} : assumed("the contract has no funding_interval")),
    },
  };
}

async function hyperliquid(base: string, ctx: ConnectorContext): Promise<Found> {
  // POST /info is classified as a read at this connector, so get takes it.
  const env = await ctx.get("hyperliquid", "/info", { method: "POST", body: { type: "metaAndAssetCtxs" } });
  if (!env.ok) return failedCall(env);
  const [meta, ctxs] = asArray(env.data);
  const names = asArray(asObject(meta).universe).map((u) => asObject(u).name);
  const theirs = names.includes(base) ? undefined : byTheThousand(names, base, "");
  const i = names.indexOf(theirs?.name ?? base);
  if (i < 0) return failure("bad_request", `${base} not listed`);
  const c = asObject(asArray(ctxs)[i]);
  const rate = num(c.funding);
  if (rate === null) return unexpected("hyperliquid", "funding");
  return perCoin({
    ok: true,
    row: {
      exchange: "hyperliquid", symbol: `${theirs?.name ?? base}-PERP (USDC)`, funding_rate: rate, interval_hours: 1, mark_price: num(c.markPx),
      open_interest: c.openInterest ?? null, semantics: "funding = current hourly rate",
    },
  }, theirs?.coins ?? 1);
}

const RUN: Record<Venue, (base: string, ctx: ConnectorContext) => Promise<Found>> = { binance, bybit, okx, gateio, hyperliquid };

/** One venue's row: usable check, the request, and a failure of any kind as the venue's own failed row. */
async function venueRow(venue: Venue, base: string, ctx: ConnectorContext): Promise<Record<string, unknown>> {
  const why = ctx.unusableReason(venue);
  if (why !== undefined) return { exchange: venue, ok: false, cause: why.cause, error: why.error, ...(why.next_steps ? { next_steps: why.next_steps } : {}) };
  let found: Found;
  try {
    found = await RUN[venue](base, ctx);
  } catch (e) {
    found = failure("plugin_error", `${venue}: ${e instanceof Error ? e.message : String(e)}`);
  }
  if (!found.ok) return { exchange: venue, ok: false, ...found.fail };
  const { funding_rate: r, interval_hours: iv } = found.row;
  const { exchange, ...rest } = found.row;
  return {
    exchange, ok: true, ...rest,
    computed: { rate_8h_equiv: round((r * 8) / iv, 8), annualized_pct: round(r * (24 / iv) * 365 * 100, 4) },
  };
}

export const crypto: ConnectorModule = {
  sourceUse: {
    ordered: false,
    how: "crypto_funding_compare asks every member (binance, bybit, okx, gateio, hyperliquid) in parallel and returns one row per venue; a venue that fails or is not usable is a row with ok:false and cause.",
  },
  tools: {
    ohlcv: {
      description: "Price history (candles) of one coin over any span as plain rows {time, open, high, low, close, volume, quote_volume}, oldest first: Binance, OKX, Bybit or Gate.io in USDT, Upbit or Bithumb in won (exchange). All pages are fetched. With save: \"<name>.csv\" the whole history goes to one file.",
      input: OHLCV_INPUT,
      handler: ohlcv,
    },
    funding_compare: {
      description: "Current perpetual funding rates of <base>/USDT across Binance (USD-M), Bybit, OKX, Gate.io and Hyperliquid in one call: one row per venue with funding_rate per interval as the venue reports it, interval_hours, next_funding_time, mark_price, open_interest where given and semantics (what the venue's rate means). computed (by Sonbal, simple, no compounding): rate_8h_equiv and annualized_pct. A venue that fails or is not usable is a row with ok:false, cause and error; the others still answer.",
      input: INPUT,
      async handler(args, ctx) {
        const v = validateInput(INPUT, args);
        if (!v.ok) return { ok: false, cause: "bad_request", error: v.errors.join("; ") };
        const base = String(v.value.base ?? "BTC").trim().replace(/^(?:10{3,}|1M|k)(?=[A-Z]{2})/, "").toUpperCase();   // 1000PEPE, kPEPE: PEPE
        if (base === "") return { ok: false, cause: "bad_request", error: "base is empty", next_steps: ['Give a coin such as "BTC" or "ETH".'] };
        const data = await Promise.all(VENUES.map((venue) => venueRow(venue, base, ctx)));
        const none = !data.some((r) => r.ok === true);
        return {
          ok: !none, ...(none ? { cause: data[0]!.cause ?? "upstream_error", error: `none of the ${data.length} venues has a perpetual of ${base}, or none could be read: each one's reason is in data`, next_steps: ["Check the coin's ticker (BTC, ETH, SOL): coingecko_price or get(\"coingecko\", \"/api/v3/search\", {query: \"<name>\"}) finds it."] } : {}),
          source: "Binance, Bybit, OKX, Gate.io, Hyperliquid", retrieved_at: stamp(ctx.now(), ctx.timeZone()),
          base, frequency: "snapshot",
          unit: "funding_rate = fraction per interval (0.0001 = 0.01%); computed fields are calculations by this gateway",
          data,
        };
      },
    },
  },
};
