// crypto_ohlcv: candles of one coin over any span as plain rows. The exchanges give 200 to 1,000 at a time as bare arrays, newest
// or oldest first and each in an order of its own: years of daily prices took ten calls and came out as six files.
import type { ConnectorContext } from "../../src/connectors/api.js";
import { validateInput } from "../../src/connectors/input.js";
import type { InputField } from "../../src/connectors/schema.js";
import type { Envelope } from "../../src/core/types.js";

export const OHLCV_INPUT: Record<string, InputField> = {
  base: { type: "string", default: "BTC", description: "The coin, e.g. BTC, ETH, SOL" },
  exchange: { type: "string", enum: ["binance", "upbit", "bithumb", "okx", "bybit", "gateio"], words: { 바이낸스: "binance", 업비트: "upbit", 빗썸: "bithumb", 바이비트: "bybit", "gate.io": "gateio", gate: "gateio", 게이트: "gateio", 게이트아이오: "gateio" }, default: "binance", description: "binance, okx, bybit, gateio: spot prices in USDT; upbit, bithumb: prices in won (KRW)" },
  interval: { type: "string", enum: ["1m", "5m", "15m", "1h", "4h", "1d", "1w"], default: "1d", description: "Length of one candle" },
  start: { type: "string", description: "First day, YYYY-MM-DD (UTC; Korean days for bithumb's 1d and 1w); default: the last 100 candles" },
  end: { type: "string", description: "Last day, YYYY-MM-DD; default: now" },
};
const MS: Record<string, number> = { "1m": 6e4, "5m": 3e5, "15m": 9e5, "1h": 36e5, "4h": 144e5, "1d": 864e5, "1w": 6048e5 };
const KRW: Record<string, string> = { "1m": "minutes/1", "5m": "minutes/5", "15m": "minutes/15", "1h": "minutes/60", "4h": "minutes/240", "1d": "days", "1w": "weeks" };
const MAX_CALLS = 60, KST = 9 * 36e5;
type Row = { time: string; open: number; high: number; low: number; close: number; volume: number; quote_volume: number };
/** One candle: its start in ms, then open, high, low, close, volume in the coin and in the quote currency. */
type Bar = [number, unknown, unknown, unknown, unknown, unknown, unknown];
interface Ask { base: string; interval: string; at: number; from: number; to: number; now: number; step: number }
interface Venue {
  name: string; quote: "USDT" | "KRW"; size: number;
  /** back: pages go from the newest candle to the older ones; on: from the oldest; window: each page is a span of `size` candles, which may be empty. */
  pages: "back" | "on" | "window";
  /** The exchange gives no candle further back than this many. */
  reach?: number;
  /** Its days and weeks begin at midnight in Korea. */
  koreanDays?: boolean;
  ask(ctx: ConnectorContext, q: Ask): Promise<Envelope>;
  rows(data: unknown): unknown;
  bar(x: Record<string, unknown> & unknown[]): Bar;
}
const won = (x: Record<string, unknown>): Bar => [Date.parse(`${String(x.candle_date_time_utc)}Z`), x.opening_price, x.high_price, x.low_price, x.trade_price, x.candle_acc_trade_volume, x.candle_acc_trade_price];
const same = (d: unknown): unknown => d;
const field = (d: unknown, k: string): unknown => (typeof d === "object" && d !== null ? (d as Record<string, unknown>)[k] : undefined);
const VENUES: Record<string, Venue> = {
  binance: {
    name: "Binance", quote: "USDT", size: 1000, pages: "on", rows: same, bar: (x) => [Number(x[0]), x[1], x[2], x[3], x[4], x[5], x[7]],
    ask: (ctx, q) => ctx.get("binance", "/api/v3/klines", { params: { symbol: `${q.base}USDT`, interval: q.interval, startTime: String(q.at), endTime: String(q.to), limit: "1000" } }),
  },
  upbit: {
    name: "Upbit", quote: "KRW", size: 200, pages: "back", rows: same, bar: won,
    ask: (ctx, q) => ctx.get("upbit", `/v1/candles/${KRW[q.interval]!}`, { params: { market: `KRW-${q.base}`, count: "200", to: new Date(q.at + 1).toISOString().slice(0, 19) + "Z" } }),
  },
  bithumb: {
    name: "Bithumb", quote: "KRW", size: 200, pages: "back", koreanDays: true, rows: same, bar: won,
    // Its "to" is Korean time without an offset.
    ask: (ctx, q) => ctx.get("bithumb", `/v1/candles/${KRW[q.interval]!}`, { params: { market: `KRW-${q.base}`, count: "200", to: new Date(q.at + 1 + KST).toISOString().slice(0, 19).replace("T", " ") } }),
  },
  okx: {
    name: "OKX", quote: "USDT", size: 300, pages: "back", rows: (d) => field(d, "data"), bar: (x) => [Number(x[0]), x[1], x[2], x[3], x[4], x[5], x[7]],
    // history-candles leaves the running one out; candles has the newest 1,440.
    ask: (ctx, q) => ctx.get("okx", q.at > q.now - 1000 * q.step ? "/api/v5/market/candles" : "/api/v5/market/history-candles", {
      params: { instId: `${q.base}-USDT`, bar: ({ "1h": "1H", "4h": "4H", "1d": "1Dutc", "1w": "1Wutc" } as Record<string, string>)[q.interval] ?? q.interval, after: String(q.at + 1), limit: "300" } }),
  },
  bybit: {
    name: "Bybit", quote: "USDT", size: 1000, pages: "back", rows: (d) => field(field(d, "result"), "list"), bar: (x) => [Number(x[0]), x[1], x[2], x[3], x[4], x[5], x[6]],
    ask: (ctx, q) => ctx.get("bybit", "/v5/market/kline", { params: { category: "spot", symbol: `${q.base}USDT`, interval: ({ "1m": "1", "5m": "5", "15m": "15", "1h": "60", "4h": "240", "1d": "D", "1w": "W" } as Record<string, string>)[q.interval]!, start: String(q.from), end: String(q.at), limit: "1000" } }),
  },
  gateio: {
    name: "Gate.io", quote: "USDT", size: 999, pages: "window", reach: 9990, rows: same, bar: (x) => [Number(x[0]) * 1000, x[5], x[3], x[4], x[2], x[6], x[1]],
    ask: (ctx, q) => ctx.get("gateio", "/api/v4/spot/candlesticks", { params: { currency_pair: `${q.base}_USDT`, interval: q.interval === "1w" ? "7d" : q.interval, from: String(Math.ceil(q.at / 1000)), to: String(Math.floor(Math.min(q.to, q.at + 998 * q.step) / 1000)) } }),
  },
};
const day = (v: unknown): number | undefined => (typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v.trim()) && Number.isFinite(Date.parse(v.trim())) ? Date.parse(v.trim()) : undefined);

export async function ohlcv(args: Record<string, unknown>, ctx: ConnectorContext): Promise<Envelope> {
  const v = validateInput(OHLCV_INPUT, args);
  const bad = (error: string): Envelope => ({ ok: false, cause: "bad_request", error });
  if (!v.ok) return bad(v.errors.join("; "));
  const a = v.value, interval = String(a.interval), step = MS[interval]!, x = VENUES[String(a.exchange)]!, now = ctx.now();
  const base = String(a.base).trim().toUpperCase().replace(x.quote === "KRW" ? /^KRW-(?=.)/ : /(?<=.)[-/_]?USDT$/, "");
  if (!/^[A-Z0-9]{1,15}$/.test(base)) return bad(`base is one coin such as BTC, not "${base}"`);
  for (const k of ["start", "end"]) if (a[k] !== undefined && day(a[k]) === undefined) return bad(`${k} must be a date as YYYY-MM-DD`);
  // A Korean day begins nine hours before the same day in UTC.
  const ahead = x.koreanDays === true && step >= MS["1d"]! ? KST : 0, startDay = day(a.start);
  const to = a.end !== undefined ? day(a.end)! + MS["1d"]! - 1 - ahead : now, from = startDay !== undefined ? startDay - ahead : to - 100 * step;
  if (from > to) return bad("start is after end");
  const wanted = Math.ceil((to - from) / step);
  if (wanted > x.size * MAX_CALLS) return bad(`that is about ${wanted} candles; at most ${x.size * MAX_CALLS} in one call: take a longer interval or a shorter span`);
  if (x.reach !== undefined && from < now - x.reach * step) return bad(`${x.name} gives the last ${x.reach} candles of an interval only: of ${interval} from ${new Date(now - x.reach * step + MS["1d"]!).toISOString().slice(0, 10)} on. Take a later start, a longer interval or another exchange`);
  const rows = new Map<number, Row>(), back = x.pages === "back";
  let last: Envelope | undefined, at = back ? to : from;
  for (let n = 0; n < MAX_CALLS && (back ? at >= from : at <= to); n++) {
    let env = await x.ask(ctx, { base, interval, at, from, to, now, step });
    // A limit that is free again in a moment is waited for: a year of hours was lost at its eleventh page.
    for (let again = 0; again < 3 && !env.ok && env.cause === "rate_limited" && Number(env.retry_in_s) <= 15; again++) {
      await ctx.sleep(Number(env.retry_in_s) * 1000 + 200);
      env = await x.ask(ctx, { base, interval, at, from, to, now, step });
    }
    const list = env.ok ? x.rows(env.data) : undefined;
    if (!Array.isArray(list)) return { ...env, ok: false, ...(env.ok ? { cause: "upstream_error", error: "the exchange gave no list" } : {}), ...(rows.size > 0 ? { error: `${String(env.error ?? "the exchange gave no list")} (after ${rows.size} candles; none are given, since the span would have a hole)` } : {}) };
    last = env;
    if (list.length === 0 && x.pages !== "window") break;
    const times: number[] = [];
    for (const one of list as Array<Record<string, unknown> & unknown[]>) {
      const [t, ...rest] = x.bar(one);
      times.push(t);
      if (t < from || t > to) continue;
      const [open, high, low, close, volume, quote] = rest.map(Number) as [number, number, number, number, number, number], iso = new Date(t + ahead).toISOString();
      rows.set(t, { time: step >= MS["1d"]! ? iso.slice(0, 10) : iso.slice(0, 16) + "Z", open, high, low, close, volume, quote_volume: quote });
    }
    if (x.pages === "window") { at += 999 * step; continue; }
    const next = back ? Math.min(...times) - 1 : Math.max(...times) + 1;
    if (list.length < x.size || (back ? next >= at : next <= at)) break;
    at = next;
  }
  const keys = [...rows.keys()].sort((p, q) => p - q);
  const firstDay = keys.length > 0 ? rows.get(keys[0]!)!.time : undefined;
  return {
    ...(last ?? { ok: true }), ok: true, data: keys.map((k) => rows.get(k)!), unit: `prices and quote_volume in ${x.quote}, volume in ${base}; time is ${ahead > 0 ? `the ${interval === "1w" ? "first day of the week" : "day"} in Korea (00:00 to 24:00 KST)` : "the start of the candle in UTC"}`,
    note: [
      `${keys.length} candles`, ...(keys.length > 0 && keys[keys.length - 1]! + step > now ? ["the last one is still running"] : []),
      ...(a.start !== undefined && firstDay !== undefined && keys[0]! > from + 2 * step ? [`${x.name} has none before ${firstDay}`] : []),
      // 03:00, 07:00 … in UTC, where every other exchange has 00:00, 04:00 …: side by side not one row was shared.
      ...(x.koreanDays === true && interval === "4h" ? ["Bithumb's 4-hour candles begin at 00:00, 04:00, ... Korean time, an hour before those of the other exchanges; to compare them use 1h"] : []),
      ...(keys.length > 200 ? ['to keep them as a file call again with save: "<name>.csv"'] : []),
    ].join("; "),
  };
}
