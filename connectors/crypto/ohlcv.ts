// crypto_ohlcv: candles of one coin over any span as plain rows. The exchanges give 1,000 (Binance) or 200 (Upbit) at a
// time as bare arrays, newest or oldest first: years of daily prices took ten calls and came out as six files.
import type { ConnectorContext } from "../../src/connectors/api.js";
import { validateInput } from "../../src/connectors/input.js";
import type { InputField } from "../../src/connectors/schema.js";
import type { Envelope } from "../../src/core/types.js";

export const OHLCV_INPUT: Record<string, InputField> = {
  base: { type: "string", default: "BTC", description: "The coin, e.g. BTC, ETH, SOL" },
  exchange: { type: "string", enum: ["binance", "upbit"], default: "binance", description: "binance: prices in USDT; upbit: prices in won (KRW)" },
  interval: { type: "string", enum: ["1m", "5m", "15m", "1h", "4h", "1d", "1w"], default: "1d", description: "Length of one candle" },
  start: { type: "string", description: "First day, YYYY-MM-DD (UTC); default: the last 100 candles" },
  end: { type: "string", description: "Last day, YYYY-MM-DD (UTC); default: now" },
};
const MS: Record<string, number> = { "1m": 6e4, "5m": 3e5, "15m": 9e5, "1h": 36e5, "4h": 144e5, "1d": 864e5, "1w": 6048e5 };
const UPBIT: Record<string, string> = { "1m": "minutes/1", "5m": "minutes/5", "15m": "minutes/15", "1h": "minutes/60", "4h": "minutes/240", "1d": "days", "1w": "weeks" };
const MAX_CALLS = 60;
type Row = { time: string; open: number; high: number; low: number; close: number; volume: number; quote_volume: number };
const day = (v: unknown): number | undefined => (typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v.trim()) && Number.isFinite(Date.parse(v.trim())) ? Date.parse(v.trim()) : undefined);

export async function ohlcv(args: Record<string, unknown>, ctx: ConnectorContext): Promise<Envelope> {
  const v = validateInput(OHLCV_INPUT, args);
  const bad = (error: string): Envelope => ({ ok: false, cause: "bad_request", error });
  if (!v.ok) return bad(v.errors.join("; "));
  const a = v.value, step = MS[String(a.interval)]!, base = String(a.base).trim().toUpperCase().replace(a.exchange === "upbit" ? /^KRW-(?=.)/ : /(?<=.)[-/_]?USDT$/, "");
  if (!/^[A-Z0-9]{1,15}$/.test(base)) return bad(`base is one coin such as BTC, not "${base}"`);
  for (const k of ["start", "end"]) if (a[k] !== undefined && day(a[k]) === undefined) return bad(`${k} must be a date as YYYY-MM-DD`);
  const to = a.end !== undefined ? day(a.end)! + MS["1d"]! - 1 : ctx.now(), from = day(a.start) ?? to - 100 * step;
  if (from > to) return bad("start is after end");
  const upbit = a.exchange === "upbit", size = upbit ? 200 : 1000, wanted = Math.ceil((to - from) / step);
  if (wanted > size * MAX_CALLS) return bad(`that is about ${wanted} candles; at most ${size * MAX_CALLS} in one call: take a longer interval or a shorter span`);
  const rows = new Map<number, Row>();
  let last: Envelope | undefined, at = upbit ? to : from;
  for (let n = 0; n < MAX_CALLS && (upbit ? at >= from : at <= to); n++) {
    const env = upbit
      ? await ctx.get("upbit", `/v1/candles/${UPBIT[String(a.interval)]!}`, { params: { market: `KRW-${base}`, count: "200", to: new Date(at + 1).toISOString().slice(0, 19) + "Z" } })
      : await ctx.get("binance", "/api/v3/klines", { params: { symbol: `${base}USDT`, interval: String(a.interval), startTime: String(at), endTime: String(to), limit: "1000" } });
    if (!env.ok || !Array.isArray(env.data)) return { ...env, ok: false, ...(rows.size > 0 ? { error: `${String(env.error ?? "the exchange gave no list")} (after ${rows.size} candles; none are given, since the span would have a hole)` } : {}) };
    last = env;
    if (env.data.length === 0) break;
    const times: number[] = [];
    for (const x of env.data as unknown[]) {
      const o = x as Record<string, unknown> & unknown[];
      const t = upbit ? Date.parse(`${String(o.candle_date_time_utc)}Z`) : Number(o[0]);
      times.push(t);
      if (t < from || t > to) continue;
      const [open, high, low, close, volume, quote] = (upbit ? [o.opening_price, o.high_price, o.low_price, o.trade_price, o.candle_acc_trade_volume, o.candle_acc_trade_price] : [o[1], o[2], o[3], o[4], o[5], o[7]]).map(Number) as [number, number, number, number, number, number];
      const iso = new Date(t).toISOString();
      rows.set(t, { time: step >= MS["1d"]! ? iso.slice(0, 10) : iso.slice(0, 16) + "Z", open, high, low, close, volume, quote_volume: quote });
    }
    const next = upbit ? Math.min(...times) - 1 : Math.max(...times) + 1;
    if (env.data.length < size || (upbit ? next >= at : next <= at)) break;
    at = next;
  }
  const keys = [...rows.keys()].sort((x, y) => x - y), quote = upbit ? "KRW" : "USDT";
  const firstDay = keys.length > 0 ? rows.get(keys[0]!)!.time : undefined;
  return {
    ...(last ?? { ok: true }), ok: true, data: keys.map((k) => rows.get(k)!), unit: `prices and quote_volume in ${quote}, volume in ${base}; time is the start of the candle in UTC`,
    note: [
      `${keys.length} candles`, ...(keys.length > 0 && keys[keys.length - 1]! + step > ctx.now() ? ["the last one is still running"] : []),
      ...(a.start !== undefined && firstDay !== undefined && keys[0]! > from + 2 * step ? [`${upbit ? "Upbit" : "Binance"} has none before ${firstDay}`] : []),
      ...(keys.length > 200 ? ['to keep them as a file call again with save: "<name>.csv"'] : []),
    ].join("; "),
  };
}
