// equity_ohlcv: one OHLCV shape over Yahoo (unofficial chart endpoint), Tiingo, Twelve Data, Massive and KIS, with
// coverage notes for bars missing before the listing date. provider=auto reads from the first source that answers and
// names every source passed over in `tried`; a 6-digit Korean code goes to KIS first.
import { newestKoreanClose } from "../../src/connectors/korean-close.js";
import { stockCodeOf } from "../../src/connectors/stock-name.js";
import { barDay } from "../massive.js";
import { officialClose } from "../../src/connectors/krx-day.js";
import { payoutsSaid, volumeNotAdjusted } from "../kis/common.js";
import type { ConnectorContext, ConnectorModule } from "../../src/connectors/api.js";
import { currencyAtStart, firstDayOfBar } from "../yahoo/weeks.js";
import { firstOk } from "../../src/connectors/bundle.js";
import { validateInput } from "../../src/connectors/input.js";
import type { InputField } from "../../src/connectors/schema.js";
import { coverage, num, parseDay } from "../../src/core/annotate.js";
import { localDate, stamp } from "../../src/core/time.js";
import { SonbalError } from "../../src/core/types.js";
import type { Envelope } from "../../src/core/types.js";
import { asObject } from "../../src/connectors/helpers.js";

type Source = "yahoo" | "tiingo" | "twelvedata" | "massive" | "kis";
type Bar = { date: string; open: number | null; high: number | null; low: number | null; close: number | null; volume: number | null } & Record<string, unknown>;
interface Req { symbol: string; interval: string; start?: string; end?: string; adjusted: boolean; exchange: string }

const SOURCES: Source[] = ["yahoo", "tiingo", "twelvedata", "massive", "kis"];
const KR_ORDER: Source[] = ["kis", "yahoo"];
const DEFAULT_ORDER: Source[] = ["yahoo", "tiingo", "twelvedata", "massive"];
const KOREAN = /^(\d{6})(?:\.(KS|KQ))?$/i;
/** KRX market indexes by the names people use: the KIS index code and Yahoo's symbol. */
const KR_INDEX: Record<string, { kis: string; yahoo: string }> = {
  KOSPI: { kis: "0001", yahoo: "^KS11" }, "^KS11": { kis: "0001", yahoo: "^KS11" },
  KOSDAQ: { kis: "1001", yahoo: "^KQ11" }, "^KQ11": { kis: "1001", yahoo: "^KQ11" },
  KOSPI200: { kis: "2001", yahoo: "^KS200" }, "KOSPI 200": { kis: "2001", yahoo: "^KS200" }, "^KS200": { kis: "2001", yahoo: "^KS200" },
};
const krIndex = (symbol: string) => KR_INDEX[symbol.trim().toUpperCase()];
const DAY_MS = 86_400_000;
const DEFAULT_DAYS = 365;                          // the window when start is not given (the old gateway's one year)
const DAILY_LIKE = new Set(["1d", "5d", "1wk", "1mo", "3mo"]);
const FREQUENCY: Record<string, string> = { "1d": "daily", "1wk": "weekly", "1mo": "monthly", "1h": "hourly" };
const META_TTL_S = 3600;                           // the listing-date lookup
const KR_SUFFIX_TTL_S = 86_400;                    // which board (.KS or .KQ) a Korean code is listed on
const KIS_PAGE = 100;                              // kis_daily returns at most 100 bars per call
const KIS_INDEX_PAGE = 50;                         // and of a KRX index 50 (seen 2026-12-25)
const KIS_MAX_PAGES = 20;
const NEW_YORK = "America/New_York";
const KST = "Asia/Seoul";
// Unsupported intervals per source; yahoo passes the interval through, twelvedata maps the usual names.
const TIINGO_RESAMPLE: Record<string, string | undefined> = { "1d": undefined, "1wk": "weekly", "1mo": "monthly" };
const TWELVEDATA_INTERVAL: Record<string, string> = { "1d": "1day", "1wk": "1week", "1mo": "1month", "1h": "1h", "1m": "1min", "5m": "5min", "15m": "15min", "30m": "30min" };
const MASSIVE_SPAN: Record<string, string> = { "1d": "day", "1wk": "week", "1mo": "month", "1h": "hour" };
const KIS_PERIOD: Record<string, string> = { "1d": "D", "1wk": "W", "1mo": "M" };
const KIS_EXCHANGE_ZONE: Record<string, string> = {
  NAS: NEW_YORK, NYS: NEW_YORK, AMS: NEW_YORK, HKS: "Asia/Hong_Kong", TSE: "Asia/Tokyo",
  SHS: "Asia/Shanghai", SZS: "Asia/Shanghai", HSX: "Asia/Ho_Chi_Minh", HNX: "Asia/Ho_Chi_Minh",
};

const INPUT: Record<string, InputField> = {
  symbol: { type: "string", required: true, description: "Ticker as the source writes it: AAPL, ^GSPC (yahoo), BTC-USD (yahoo), EUR/USD (twelvedata); a Korean 6-digit code (005930, or 005930.KS / 035720.KQ); a KRX index: KOSPI, KOSDAQ, KOSPI200 (or ^KS11, ^KQ11, ^KS200), read from KIS first." },
  provider: {
    type: "string", enum: ["auto", ...SOURCES], default: "auto",
    description: "auto: a 6-digit Korean code tries kis then yahoo, anything else yahoo, tiingo, twelvedata, massive (config sources.equity replaces the order). A named source is used alone.",
  },
  interval: { type: "string", default: "1d", description: "1d, 1wk, 1mo (all sources); 1h (yahoo, twelvedata, massive); 1m, 5m, 15m, 30m (yahoo, twelvedata); 90m, 5d, 3mo (yahoo)." },
  start: { type: ["string", "number"], description: "First day, YYYY-MM-DD (also YYYYMMDD, YYYY-MM, YYYY). Default: one year before end." },
  end: { type: ["string", "number"], description: "Last day, inclusive, same forms. Default: today." },
  period: { type: "string", description: "Instead of start, back from end or today: 5d, 2wk, 3mo, 1y, ytd" },
  adjusted: { type: "boolean", default: true, description: "true: split- and dividend-adjusted where the source has it (Twelve Data: per plan; Massive: splits)." },
  exchange: { type: "string", default: "NAS", description: "kis with a non-Korean symbol only: NAS, NYS, AMS, HKS, TSE, SHS, SZS, HSX or HNX." },
};

const asArray = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const bad = (error: string, connector?: Source): Envelope => ({ ok: false, cause: "bad_request", error, ...(connector ? { connector } : {}) });
const shift = (d: string, days: number): string => new Date(Date.parse(`${d}T00:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10);
/** The first day of a span told as 5d, 2wk, 3mo, 1y or ytd that ends on `end`; undefined for anything else. */
function startOf(period: string, end: string): string | undefined {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(end)) return undefined;
  if (/^ytd$/i.test(period.trim())) return `${end.slice(0, 4)}-01-01`;
  const m = /^(\d{1,4}) ?(d|wk|w|mo|m|y)$/i.exec(period.trim());
  if (!m) return undefined;
  const n = Number(m[1]), unit = m[2]!.toLowerCase();
  if (unit === "d") return shift(end, -n);
  if (unit === "w" || unit === "wk") return shift(end, -7 * n);
  // The same day of an earlier month, or that month's last day (31 March less a month: 28 February).
  const months = Number(end.slice(0, 4)) * 12 + Number(end.slice(5, 7)) - 1 - n * (unit === "y" ? 12 : 1), y = Math.floor(months / 12), mo = months % 12;
  if (y < 1900) return undefined;
  const day = Math.min(Number(end.slice(8)), new Date(Date.UTC(y, mo + 1, 0)).getUTCDate());
  return `${y}-${String(mo + 1).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}
const epochS = (d: string): string => String(Date.parse(`${d}T00:00:00Z`) / 1000);
const todayUtc = (ctx: ConnectorContext): string => new Date(ctx.now()).toISOString().slice(0, 10);
const frequencyOf = (interval: string): string => FREQUENCY[interval] ?? interval;
const unsupported = (source: Source, interval: string, supported: string[]): Envelope =>
  bad(`${source} has no interval ${interval}; it supports ${supported.join(", ")}`, source);
/**
 * The calendar days a bar stands for. A weekly bar is dated by a day of its week (Yahoo: the Monday, KIS: the first
 * or last business day) and a monthly bar by a day of its month, so the whole calendar week or month is its period.
 * Yahoo's 5d and 3mo bars start at their date.
 */
function periodOf(date: string, interval: string): [from: string, to: string] {
  const d = date.slice(0, 10);
  const ymd = (y: number, m: number, day: number): string => new Date(Date.UTC(y, m, day)).toISOString().slice(0, 10);
  const [y, m, day] = [+d.slice(0, 4), +d.slice(5, 7) - 1, +d.slice(8, 10)];
  if (interval === "1wk") {
    const monday = shift(d, -((new Date(Date.UTC(y, m, day)).getUTCDay() + 6) % 7));
    return [monday, shift(monday, 6)];
  }
  if (interval === "1mo") return [ymd(y, m, 1), ymd(y, m + 1, 0)];
  if (interval === "3mo") return [d, ymd(y, m + 3, day - 1)];
  if (interval === "5d") return [d, shift(d, 6)];
  return [d, d];
}

/** Whether a bar's period overlaps the requested days: a week that started before start still holds days after it. */
const overlaps = (date: string, interval: string, start?: string, end?: string): boolean => {
  const [from, to] = periodOf(date, interval);
  return (start === undefined || to >= start) && (end === undefined || from <= end);
};

/**
 * Yahoo writes the day being traded as a row of its own after the week's or month's bar: one period, two rows. They
 * become one bar (a second row of the same day replaces the first).
 */
function joinLiveRow(data: Bar[], interval: string): void {
  const live = data.at(-1), bar = data.at(-2);
  if (live === undefined || bar === undefined || !["1d", "1wk", "1mo", "3mo"].includes(interval) || live.date > periodOf(bar.date, interval)[1]) return;
  data.splice(-2, 2, interval === "1d" ? live : joined(bar, live));
}

function joined(bar: Bar, live: Bar): Bar {
  const pick = (f: (...n: number[]) => number, a: number | null, b: number | null): number | null => (a === null ? b : b === null ? a : f(a, b));
  const high = pick(Math.max, bar.high, live.high), low = pick(Math.min, bar.low, live.low);
  // The period's bar may hold that day already: then its volume does too.
  const held = bar.close === live.close && high === bar.high && low === bar.low;
  return { ...bar, open: bar.open ?? live.open, high, low, close: live.close ?? bar.close, volume: held ? bar.volume : pick((a, b) => a + b, bar.volume, live.volume) };
}

/** What to say of a last bar whose day, week or month is not over: its close is only the latest price. */
function stillForming(data: Bar[], interval: string, today: string, dayOver: boolean): string | undefined {
  const last = data.at(-1)?.date;
  if (last === undefined || !DAILY_LIKE.has(interval)) return undefined;
  const to = periodOf(last, interval)[1];
  if (to < today || (to === today && dayOver)) return undefined;
  return `the ${last} bar is not finished (${interval === "1d" ? "that day's trading is not over" : `its period runs to ${to}`}): its close is the latest price so far, and high, low and volume can still change`;
}

/**
 * A failure reported as an empty ok answer (no bars in the range): every trace of the failure goes, the upstream
 * message is kept only inside coverage by the caller.
 */
function withoutFailure(env: Envelope): Envelope {
  const { error: _e, cause: _c, next_steps: _n, alternatives: _a, rate_limited: _r, retry_in_s: _t, http_status: _h, ...rest } = env;
  return { ...rest, ok: true };
}

/** The normalised answer of a source: data plus the annotations every source gives. */
function shaped(env: Envelope, data: Bar[], o: {
  req: Req; start?: string; firstTradeDate?: string; adjusted: boolean | string; adjustment: string; frequency: string; timezone?: string; extra?: Record<string, unknown>; unfinished?: string | undefined;
}): Envelope {
  const cov = coverage({
    ...(o.firstTradeDate ? { firstTradeDate: o.firstTradeDate } : {}),
    ...(o.start ? { requestedStart: o.start } : {}),
    ...(o.req.end ? { requestedEnd: o.req.end } : {}),
    ...(data.length ? { firstBar: data[0]!.date } : {}),
  });
  return {
    ...env, ...(o.extra ?? {}), data, adjusted: o.adjusted, adjustment: o.adjustment, frequency: o.frequency,
    ...(o.timezone ? { timezone: o.timezone } : {}),
    as_of: { latest_bar: data.length ? data[data.length - 1]!.date : null, ...(o.unfinished ? { unfinished: o.unfinished } : {}) },
    ...(cov ? { coverage: cov } : {}),
  };
}

// ---- yahoo ----------------------------------------------------------------------------------------------------------

const chartPath = (symbol: string): string => `/v8/finance/chart/${encodeURIComponent(symbol)}`;
const chartResult = (env: Envelope): Record<string, unknown> => asObject(asArray(asObject(asObject(env.data).chart).result)[0]);
const unofficial = (env: Envelope): Envelope => ({ ...env, unofficial: true });

/** Without a start Yahoo is asked for a range its interval allows: 1m data goes back days, other minute data weeks. */
function defaultRange(interval: string): string {
  if (interval === "1m") return "5d";
  if (/^\d+m$/.test(interval)) return "1mo";
  return "1y";
}

/** The listing date (exchange zone) from a chart answer's meta.firstTradeDate (epoch seconds). */
function firstTradeOf(meta: Record<string, unknown>): string | undefined {
  const s = meta.firstTradeDate;
  if (typeof s !== "number" || !Number.isFinite(s)) return undefined;
  const tz = typeof meta.exchangeTimezoneName === "string" ? meta.exchangeTimezoneName : "UTC";
  return localDate(s * 1000, tz);
}

/**
 * Which Yahoo symbol a 6-digit Korean code has: .KS (KOSPI) or .KQ (KOSDAQ). Yahoo answers the wrong board with a
 * stale placeholder (instrumentType MUTUALFUND) rather than an error, so the board is read from the meta.
 */
async function koreanYahooSymbol(code: string, ctx: ConnectorContext): Promise<string | Envelope> {
  let last: Envelope | undefined;
  for (const [suffix, board] of [[".KS", "KSC"], [".KQ", "KOE"]] as const) {
    const env = await ctx.get("yahoo", chartPath(code + suffix), { params: { range: "5d", interval: "1d" }, cacheTtl: KR_SUFFIX_TTL_S });
    if (!env.ok) {
      if (env.http_status !== 404) return unofficial(env);
      last = env;
      continue;
    }
    const meta = asObject(chartResult(env).meta);
    if (meta.exchangeName === board && meta.instrumentType !== "MUTUALFUND") return code + suffix;
    last = env;
  }
  // A clean failure: the last lookup may be a placeholder answer whose data and retrieved_at must not travel on.
  return unofficial({
    ok: false, cause: "upstream_error", connector: "yahoo",
    ...(typeof last?.source === "string" ? { source: last.source } : {}),
    ...(typeof last?.audit_id === "string" ? { audit_id: last.audit_id } : {}),
    error: `Yahoo has no current listing for ${code} as ${code}.KS (KOSPI) or ${code}.KQ (KOSDAQ).`,
    next_steps: ["Check the code; give the Yahoo symbol with its suffix (e.g. 005930.KS) to skip this lookup, or use provider kis."],
  });
}

async function yahoo(req: Req, ctx: ConnectorContext): Promise<Envelope> {
  const kr = KOREAN.exec(req.symbol);
  let symbol = krIndex(req.symbol)?.yahoo ?? req.symbol.toUpperCase();
  if (kr && kr[2] === undefined) {
    const found = await koreanYahooSymbol(kr[1]!, ctx);
    if (typeof found !== "string") return found;
    symbol = found;
  }
  const path = chartPath(symbol);
  const { interval, end } = req;
  const start = req.start ?? (end ? shift(end, -DEFAULT_DAYS) : undefined);
  // period2 is exclusive at Yahoo: the day after end, or now.
  const ask = (from = interval === "1wk" ? shift(todayUtc(ctx), -DEFAULT_DAYS) : undefined): Promise<Envelope> => ctx.get("yahoo", path, {
    params: from
      ? { interval, period1: epochS(firstDayOfBar(from, interval)), period2: end ? epochS(shift(end, 1)) : String(Math.floor(ctx.now() / 1000)) }
      : { interval, range: defaultRange(interval) },
  });
  const extra: Record<string, unknown> = { unofficial: true, ...(symbol !== req.symbol.toUpperCase() ? { symbol_used: symbol } : {}) };

  let env = await ask(start);
  let listed: string | undefined;
  if (!env.ok) {
    // Yahoo answers a range it has no bars for (e.g. before listing) with an error; the listing date tells which.
    if (env.cause !== "upstream_error" || start === undefined) return { ...env, ...extra };
    const metaEnv = await ctx.get("yahoo", path, { params: { interval: "1d", range: "5d" }, cacheTtl: META_TTL_S });
    const listingMeta = metaEnv.ok ? asObject(chartResult(metaEnv).meta) : {};
    listed = firstTradeOf(listingMeta);
    if (listed === undefined) return { ...env, ...extra };
    if (end !== undefined && end < listed) {
      const out = shaped(withoutFailure(env), [], {
        req, start, firstTradeDate: listed, adjusted: req.adjusted, adjustment: "none (no bars)", frequency: frequencyOf(interval), extra,
        ...(typeof listingMeta.exchangeTimezoneName === "string" ? { timezone: listingMeta.exchangeTimezoneName } : {}),
      });
      return { ...out, coverage: { ...asObject(out.coverage), upstream_message: env.error } };
    }
    if (start >= listed) return { ...env, ...extra, first_trade_date: listed };
    env = await ask(listed);                      // the start lies before listing: read from the first trade date
    if (!env.ok) return { ...env, ...extra, first_trade_date: listed };
  }

  const r = chartResult(env);
  const meta = asObject(r.meta);
  const tz = typeof meta.exchangeTimezoneName === "string" ? meta.exchangeTimezoneName : "UTC";
  listed ??= firstTradeOf(meta);
  const ts = asArray(r.timestamp), lastAt = num(ts.at(-1));
  const early = interval === "1d" && lastAt !== null ? newestKoreanClose(symbol, meta, new Date(lastAt * 1000 + 9 * 36e5).toISOString().slice(0, 10)) : undefined;
  if (early !== undefined) extra.newest_close = early;
  const ind = asObject(r.indicators);
  const quote = asObject(asArray(ind.quote)[0]);
  const adjRaw = asObject(asArray(ind.adjclose)[0]).adjclose;
  const adjclose = Array.isArray(adjRaw) ? adjRaw : undefined;
  const useAdj = req.adjusted && adjclose !== undefined;
  const col = (k: string, i: number): number | null => num(asArray(quote[k])[i]);
  const data: Bar[] = [];
  let unadjusted = 0;
  const emptyDays: string[] = [], noClose: string[] = [];
  for (let i = 0; i < ts.length; i++) {
    const t = num(ts[i]);
    if (t === null) continue;
    let [open, high, low, close] = [col("open", i), col("high", i), col("low", i), col("close", i)];
    const ms = t * 1000;
    const date = DAILY_LIKE.has(interval) ? localDate(ms, tz) : stamp(ms, tz).local;
    if (start !== undefined && !overlaps(date, interval, start, end)) continue;  // start is set whenever a range was asked
    if (open === null && high === null && low === null && close === null) {      // a row Yahoo leaves empty
      if (DAILY_LIKE.has(interval)) emptyDays.push(date);
      continue;
    }
    if (close === null) noClose.push(date);
    if (useAdj) {
      // As yfinance's auto_adjust: the adjusted close, and open/high/low scaled by the same ratio. A row without an
      // adjusted close stays raw as a whole, so no bar mixes adjusted and raw prices.
      const adj = num(adjclose![i]);
      if (adj !== null && close !== null && close !== 0) {
        const ratio = adj / close;
        [open, high, low] = [open, high, low].map((v) => (v === null ? null : v * ratio)) as [number | null, number | null, number | null];
        close = adj;
      } else if (close !== null) unadjusted++;
    }
    data.push({ date, open, high, low, close, volume: col("volume", i) });
  }
  joinLiveRow(data, interval);
  // Yahoo repeats an index's level as its adjusted close: "with dividends" would be said of a figure without them.
  const index = meta.instrumentType === "INDEX";
  const adjusted: boolean = useAdj && !index;
  // The day's own quote stands beside a missing close, never in its place.
  const quoteS = num(meta.regularMarketTime), quoted = num(meta.regularMarketPrice);
  const quoteDay = quoteS === null ? undefined : localDate(quoteS * 1000, tz);
  const few = (l: string[]): string => l.slice(0, 10).join(", ") + (l.length > 10 ? ` and ${l.length - 10} more` : "");
  // A coin trades every day: Yahoo's gap in one is never a day off.
  const coin = meta.instrumentType === "CRYPTOCURRENCY" ? `crypto_ohlcv({base: "${symbol.replace(/-.*$/, "")}"}) has every day of a coin, from an exchange in USDT` : undefined;
  const gaps = [
    ...(emptyDays.length ? [`Yahoo has a row without prices for ${few(emptyDays)}: left out here. ${coin !== undefined ? `It is a gap in Yahoo's data: ${coin}.` : "It is a gap in Yahoo's data or a day without trading; another provider may have it."}`] : []),
    ...(noClose.length ? [`Yahoo gives no close for ${few(noClose)}: close is null`
      + (quoteDay !== undefined && quoted !== null && noClose.includes(quoteDay) ? `; its quote for ${quoteDay} is ${quoted}, unadjusted` : "") + `. ${coin ?? "Another provider may have it"}.`] : []),
  ];
  const session = asObject(asObject(meta.currentTradingPeriod).regular), began = currencyAtStart(symbol, interval);
  const closes = num(session.end);
  const rawRows = unadjusted ? `; ${unadjusted} of ${data.length} rows have no adjusted close and are left raw (open, high, low and close as quoted)` : "";
  return shaped(env, data, {
    req, ...(start ? { start } : {}), ...(listed ? { firstTradeDate: listed } : {}), adjusted,
    adjustment: index ? "none: these are the index's own levels. A price index (S&P 500, Nasdaq, KOSPI) leaves dividends out, so do not compare it as a total return with a stock whose close is adjusted for dividends; the S&P 500 with dividends is ^SP500TR"
      : useAdj ? `splits and dividends (adjclose; open, high and low scaled by the same ratio)${rawRows}`
      : req.adjusted ? "splits only (Yahoo gives no adjusted close for this interval)" : "splits only (Yahoo quote prices)",
    frequency: frequencyOf(interval), timezone: tz,
    unfinished: stillForming(data, interval, localDate(ctx.now(), tz), closes !== null && ctx.now() >= closes * 1000),
    extra: { ...extra, ...(began !== undefined ? { note: began } : {}), ...(unadjusted ? { unadjusted_rows: unadjusted } : {}), ...(gaps.length ? { gaps } : {}) },
  });
}

// ---- tiingo, twelvedata, massive ---------------------------------------------------------------------------------

/** The start used when none is given: one year before end (or today, UTC). */
const defaultStart = (req: Req, ctx: ConnectorContext): string => req.start ?? shift(req.end ?? todayUtc(ctx), -DEFAULT_DAYS);

async function tiingo(req: Req, ctx: ConnectorContext): Promise<Envelope> {
  if (!Object.hasOwn(TIINGO_RESAMPLE, req.interval)) return unsupported("tiingo", req.interval, Object.keys(TIINGO_RESAMPLE));
  const start = defaultStart(req, ctx);
  const env = await ctx.get("tiingo", `/tiingo/daily/${encodeURIComponent(req.symbol.toLowerCase())}/prices`, {
    params: { startDate: start, endDate: req.end, resampleFreq: TIINGO_RESAMPLE[req.interval] },
  });
  if (!env.ok || !Array.isArray(env.data)) return env;
  const k = (n: string): string => (req.adjusted ? `adj${n[0]!.toUpperCase()}${n.slice(1)}` : n);
  const data: Bar[] = env.data.map(asObject).map((r) => ({
    date: String(r.date ?? "").slice(0, 10), open: num(r[k("open")]), high: num(r[k("high")]), low: num(r[k("low")]),
    close: num(r[k("close")]), volume: num(r[k("volume")]),
  }));
  return shaped(env, data, {
    req, start, adjusted: req.adjusted, adjustment: req.adjusted ? "splits and dividends (adjOpen..adjVolume)" : "none (raw prices)",
    frequency: frequencyOf(req.interval), timezone: "exchange local date",
  });
}

async function twelvedata(req: Req, ctx: ConnectorContext): Promise<Envelope> {
  const iv = TWELVEDATA_INTERVAL[req.interval] ?? req.interval;
  // Without a start, daily and longer bars default to one year like the other sources; intraday takes the latest bars.
  const start = req.start ?? (DAILY_LIKE.has(req.interval) ? defaultStart(req, ctx) : undefined);
  const env = await ctx.get("twelvedata", "/time_series", {
    params: {
      symbol: req.symbol.toUpperCase(), interval: iv, start_date: start,
      end_date: req.end ? shift(req.end, 1) : undefined,        // end_date is exclusive at Twelve Data
      outputsize: "5000", order: "ASC",
      // Its times carry no zone: a stock's are the exchange's, a currency's neither that nor UTC (the hour named 00:00 was another one).
      ...(DAILY_LIKE.has(req.interval) ? {} : { timezone: "UTC" }),
    },
  });
  const note = {
    adjusted: "per Twelve Data plan (splits)", frequency: frequencyOf(req.interval),
    adjustment: req.adjusted ? "splits, as the plan allows"
      : "splits, as the plan allows: adjusted:false is not available at Twelve Data, which applies its plan's split adjustment regardless",
  };
  if (!env.ok && String(env.error ?? "").toLowerCase().includes("no data is available")) {
    // Twelve Data answers a range with no bars (e.g. before listing) with an error: an empty answer, with the reason.
    return {
      ...withoutFailure(env), data: [], ...note, as_of: { latest_bar: null },
      coverage: { no_data_reason: "provider reports no data in the requested range (e.g. before listing)", upstream_message: env.error },
    };
  }
  const d = asObject(env.data);
  if (!env.ok || !Array.isArray(d.values)) return env;
  const meta = asObject(d.meta), named = typeof meta.exchange_timezone === "string" ? meta.exchange_timezone : undefined, zone = named ?? NEW_YORK;
  const at = (v: unknown): string => {
    const ms = DAILY_LIKE.has(req.interval) ? NaN : Date.parse(`${String(v).replace(" ", "T")}Z`);
    return Number.isFinite(ms) ? stamp(ms, named ?? "UTC").local : String(v ?? "");
  };
  const data: Bar[] = d.values.map(asObject).map((v) => ({
    date: at(v.datetime), open: num(v.open), high: num(v.high), low: num(v.low), close: num(v.close), volume: num(v.volume),
  }));
  const out = shaped(env, data, {
    req, ...(start ? { start } : {}), ...note,
    ...(named !== undefined ? { timezone: named } : DAILY_LIKE.has(req.interval) ? {} : { timezone: "UTC" }),
    extra: { meta: d.meta ?? null },
  });
  if (DAILY_LIKE.has(req.interval) && zone === NEW_YORK && data.at(-1)?.date.slice(0, 10) === localDate(ctx.now(), NEW_YORK)) {
    out.note = [out.note, "the newest bar is of today: Twelve Data counts one exchange only until the next day, so its close can be some cents off the official one and its volume another"].filter(Boolean).join("; ");
  }
  return out;
}

async function massive(req: Req, ctx: ConnectorContext): Promise<Envelope> {
  const span = MASSIVE_SPAN[req.interval];
  if (span === undefined) return unsupported("massive", req.interval, Object.keys(MASSIVE_SPAN));
  const end = req.end ?? todayUtc(ctx);
  const start = req.start ?? shift(end, -DEFAULT_DAYS);
  const env = await ctx.get("massive", `/v2/aggs/ticker/${encodeURIComponent(req.symbol.toUpperCase())}/range/1/${span}/${start}/${end}`, {
    params: { adjusted: req.adjusted ? "true" : "false", sort: "asc", limit: "50000" },
  });
  if (!env.ok) return env;
  const daily = span !== "hour";
  const data: Bar[] = asArray(asObject(env.data).results).map(asObject).map((r) => {
    const t = num(r.t) ?? 0;
    return {
      date: daily ? barDay(t, span) : stamp(t, NEW_YORK).local,
      open: num(r.o), high: num(r.h), low: num(r.l), close: num(r.c), volume: num(r.v), vwap: num(r.vw),
    };
  });
  return shaped(env, data, {
    req, start, adjusted: req.adjusted, adjustment: req.adjusted ? "splits" : "none (raw prices)",
    frequency: frequencyOf(req.interval), timezone: NEW_YORK,
  });
}

// ---- kis ----------------------------------------------------------------------------------------------------------

const todayKst = (ctx: ConnectorContext): string => localDate(ctx.now(), KST);
const kisDay = (v: unknown): string | undefined => (typeof v === "string" && /^\d{8}$/.test(v) ? `${v.slice(0, 4)}-${v.slice(4, 6)}-${v.slice(6)}` : undefined);

/**
 * A KIS read cut short, in the shape of a paged answer's pages (complete, stopped, next) so an agent that checks
 * pages.complete sees it too; complete, kis_calls and resume_end stay at the top level as before.
 */
const cutShort = (stopped: "call_cap" | "failed", fetched: number, items: number, end: string) =>
  ({ complete: false, stopped, fetched, items, next: { end } });

/** kis_daily answers at most 100 bars (an index 50) ending at `end`, newest first: earlier pages are read until start is covered. */
async function kis(req: Req, ctx: ConnectorContext): Promise<Envelope> {
  const period = KIS_PERIOD[req.interval];
  if (period === undefined) return unsupported("kis", req.interval, Object.keys(KIS_PERIOD));
  const kr = KOREAN.exec(req.symbol);
  const index = krIndex(req.symbol);
  const domestic = kr !== null || index !== undefined;
  const exchange = req.exchange.toUpperCase();
  const end = req.end ?? todayKst(ctx);
  const start = req.start ?? shift(end, -DEFAULT_DAYS);
  const keys = index
    ? { date: "stck_bsop_date", open: "bstp_nmix_oprc", high: "bstp_nmix_hgpr", low: "bstp_nmix_lwpr", close: "bstp_nmix_prpr", volume: "acml_vol" }
    : domestic
    ? { date: "stck_bsop_date", open: "stck_oprc", high: "stck_hgpr", low: "stck_lwpr", close: "stck_clpr", volume: "acml_vol" }
    : { date: "xymd", open: "open", high: "high", low: "low", close: "clos", volume: "tvol" };
  const page = index ? KIS_INDEX_PAGE : KIS_PAGE, most = KIS_MAX_PAGES * (KIS_PAGE / page);
  const bars = new Map<string, Bar>();
  let first: Envelope | undefined;
  const payouts: unknown[] = [], every: unknown[] = [];
  let cursor = end;
  let calls = 0;
  let complete = false;
  while (calls < most) {
    const env = await ctx.use("kis_daily", {
      symbol: index ? index.kis : domestic ? kr![1]! : req.symbol, market: index ? "domestic_index" : domestic ? "domestic_stock" : "overseas_stock", period, adjusted: req.adjusted,
      end: cursor, ...(domestic ? { start } : { exchange }),
    });
    if (!env.ok) {
      if (calls === 0) return env;
      // A later page failed: the bars read so far are not returned as if complete; the answer says where to go on.
      return {
        ...env, complete: false, kis_calls: calls, bars_read: bars.size, resume_end: cursor,
        pages: cutShort("failed", calls, bars.size, cursor),
        next_steps: [
          ...(Array.isArray(env.next_steps) ? env.next_steps as unknown[] : []),
          `kis_daily failed on call ${calls + 1} after ${calls} answered (${bars.size} bars from ${[...bars.keys()].sort()[0] ?? cursor} to ${end}); call again with end ${cursor} (and the same start) for the rest`,
        ],
      };
    }
    // kis_daily says of its own part that older bars are missing; here they are read.
    if (first === undefined) { const { note: _part, ...rest } = env; first = rest as Envelope; }
    calls++;
    const rows = asArray(asObject(env.data).output2).map(asObject);
    payouts.push(...rows.filter((r) => { const d = kisDay(r[keys.date]); return d !== undefined && !bars.has(d) && overlaps(d, req.interval, start, end); }));
    every.push(...rows);
    let oldest: string | undefined;
    let added = 0;
    for (const r of rows) {
      const date = kisDay(r[keys.date]);
      if (date === undefined) continue;                               // KIS pads empty rows
      if (oldest === undefined || date < oldest) oldest = date;
      if (!overlaps(date, req.interval, start, end) || bars.has(date)) continue;   // pages may overlap at their edges
      bars.set(date, { date, open: num(r[keys.open]), high: num(r[keys.high]), low: num(r[keys.low]), close: num(r[keys.close]), volume: num(r[keys.volume]) });
      added++;
    }
    if (oldest === undefined || oldest <= start || rows.length < page || (added === 0 && calls > 1)) { complete = true; break; }
    cursor = shift(oldest, -1);
  }
  // The prices as traded say by how much each bar was divided, and the volume is multiplied by the same.
  let volumes = "";
  if (!domestic && req.adjusted && volumeNotAdjusted(every)) {
    const raw = await kis({ ...req, adjusted: false }, ctx), was = new Map((raw.ok && Array.isArray(raw.data) ? raw.data as Bar[] : []).map((b) => [b.date, b.close]));
    let left = 0, changed = 0;
    for (const b of bars.values()) {
      const close = was.get(b.date);
      if (typeof close !== "number" || typeof b.close !== "number" || b.close <= 0) left++;
      else if (b.volume !== null && Math.abs(close / b.close - 1) > 0.01) { b.volume = Math.round(b.volume * (close / b.close)); changed++; }
    }
    volumes = left > 0 ? "the volume before a split is NOT adjusted, the prices as traded did not come" : changed === 0 ? "" : "the volume before a split, which KIS leaves as traded, is multiplied by the same ratio here";
  }
  const data = [...bars.values()].sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
  let closing = "";
  const newest = data.at(-1);
  if (domestic && !index && newest !== undefined) {
    const official = await officialClose(ctx, kr![1]!);
    if (official !== undefined && newest.date <= official.date && end >= official.date && (req.interval !== "1d" || newest.date === official.date)) {
      if (official.price === undefined) closing = `the close of the newest bar can be the last price of KRX's after-market (16:00 to 20:00), not the official close of ${official.date}`;
      else if (newest.close !== official.price) {
        closing = `the newest bar's close is the official one of ${official.date}, 15:30 (${official.price}); KIS gives ${newest.close}, the last price of the after-market, until the next session`;
        newest.close = official.price;
      }
    }
  }
  const out = shaped(first!, data, {
    req, start, adjusted: index ? false : req.adjusted,
    adjustment: index ? "none (index levels; KRX publishes them as computed)" : req.adjusted ? `KIS adjusted prices (수정주가: splits, rights issues and other capital changes; ${payoutsSaid(payouts) ?? "cash dividends are not adjusted; with no such change in the period they equal raw prices"}${volumes === "" ? "" : `; ${volumes}`})` : "none (raw prices)",
    frequency: frequencyOf(req.interval), timezone: domestic ? KST : KIS_EXCHANGE_ZONE[exchange] ?? "exchange local date",
    // KRX closes at 15:30; other exchanges' hours are not known here.
    ...(domestic ? { unfinished: stillForming(data, req.interval, todayKst(ctx), stamp(ctx.now(), KST).local.slice(11, 16) >= "15:30") } : {}),
    extra: { complete, kis_calls: calls, ...(domestic ? {} : { exchange }) },
  });
  if (closing !== "") out.note = [out.note, closing].filter(Boolean).join("; ");
  if (!complete) {
    // The call cap, not the listing date or the history depth, is why older bars are missing.
    const firstBar = data[0]?.date;
    out.resume_end = cursor;
    out.pages = cutShort("call_cap", calls, data.length, cursor);
    out.coverage = {
      ...asObject(out.coverage), requested_start: start, ...(firstBar ? { first_bar: firstBar } : {}),
      note: `no data before first_bar: stopped at the cap of ${most} kis_daily calls (${page} bars each); older bars were not read`,
    };
    out.next_steps = [`Call again with end ${cursor} (and the same start) for the older bars.`];
  }
  return out;
}

const RUN: Record<Source, (req: Req, ctx: ConnectorContext) => Promise<Envelope>> = { yahoo, tiingo, twelvedata, massive, kis };

/** One source; a refusal raised on the way (a bad date, a bad path) is a bad_request answer of that source. */
async function runSource(source: Source, req: Req, ctx: ConnectorContext): Promise<Envelope> {
  try {
    return await RUN[source](req, ctx);
  } catch (e) {
    if (e instanceof SonbalError && e.cause === "bad_request") return bad(e.message, source);
    throw e;
  }
}

const NOT_LISTED = /\b404\b|not found|no data found|missing or invalid|invalid symbol/i;
/**
 * A symbol the sources before refused as unknown, and the last one answered with no bars: Massive answers a made-up ticker
 * like a real one without trades, so a wrong symbol read as "ok, no prices" (ZZZQX, 2027-01-01).
 */
function knownToNone(env: Envelope, symbol: string): Envelope {
  const unknown = asArray(env.tried).map(asObject).filter((t) => NOT_LISTED.test(String(t.error ?? "")));
  if (!env.ok || !Array.isArray(env.data) || env.data.length > 0 || unknown.length < 2) return env;
  const names = [...unknown.map((t) => String(t.connector)), String(env.connector)];
  return {
    ok: false, cause: "bad_request", error: `no source has prices for the symbol ${symbol}: ${names.slice(0, -1).join(", ")} do not know it, and ${names.at(-1)!} has no bars of it`, tried: env.tried,
    ...(env.audit_id !== undefined ? { audit_id: env.audit_id } : {}),
    next_steps: [`Find the right symbol: get({connector: "yahoo", path: "/v1/finance/search", params: {q: "<company name>"}, fields: ["quotes.symbol", "quotes.longname", "quotes.exchDisp"]}). A company taken off the market or renamed may be kept under its old symbol by none of them.`],
  };
}

/** Why a named source cannot be used (disabled, keys not registered, vault locked), in the pipeline's own words. */
function unusable(p: Source, ctx: ConnectorContext): Envelope {
  const why = ctx.unusableReason(p);
  if (why === undefined) {
    return { ok: false, cause: "not_configured", connector: p, error: `equity_ohlcv was asked for ${p}, which cannot be used now.`, next_steps: [`describe("${p}")`] };
  }
  return {
    ok: false, cause: why.cause, connector: p, error: `equity_ohlcv was asked for ${p}: ${why.error}`,
    ...(why.next_steps ? { next_steps: why.next_steps } : {}),
  };
}

function parseRequest(a: Record<string, unknown>): Req | Envelope {
  const symbol = String(a.symbol ?? "").trim();
  if (symbol === "") return bad("symbol is empty");
  try {
    const start = a.start === undefined || a.start === "" ? undefined : parseDay(String(a.start));
    const end = a.end === undefined || a.end === "" ? undefined : parseDay(String(a.end));
    if (start !== undefined && end !== undefined && start > end) return bad(`start ${start} is after end ${end}`);
    return {
      symbol, interval: String(a.interval ?? "1d").trim(), adjusted: a.adjusted !== false, exchange: String(a.exchange ?? "NAS"),
      ...(start !== undefined ? { start } : {}), ...(end !== undefined ? { end } : {}),
    };
  } catch (e) {
    if (e instanceof SonbalError && e.cause === "bad_request") return bad(e.message);
    throw e;
  }
}

export const equity: ConnectorModule = {
  sourceUse: {
    ordered: true,
    how: "equity_ohlcv with provider auto: the default order is kis, yahoo for a 6-digit Korean code or a KRX index (KOSPI, KOSDAQ, KOSPI200) and yahoo, tiingo, twelvedata, massive for anything else; a named provider is used alone.",
  },
  tools: {
    ohlcv: {
      description: "Price bars of one stock, ETF, index, currency or coin as data: [{date, open, high, low, close, volume}] (numbers; dates YYYY-MM-DD for daily and longer bars, else ISO with the exchange's offset), oldest first, with adjusted, frequency, timezone, as_of.latest_bar and coverage (why bars are missing before the listing date or the source's history depth). Return, yearly growth (CAGR) and maximum drawdown (MDD, 최대 낙폭) of the whole period are computed: page.numbers.close.over_time; do not read the bars for them. connector names the source; tried lists the sources passed over. Yahoo answers carry unofficial: true.",
      input: INPUT,
      async handler(args, ctx) {
        const v = validateInput(INPUT, args);
        if (!v.ok) return bad(v.errors.join("; "));
        const { period, ...asked } = v.value;
        if (typeof period === "string") {
          if (asked.start !== undefined) return bad("give start or period, not both");
          const from = startOf(period, asked.end !== undefined ? String(asked.end).replace(/^(\d{4})(\d{2})(\d{2})$/, "$1-$2-$3") : localDate(ctx.now(), "UTC"));
          if (from === undefined) return bad(`period "${period}" is not a number with d, wk, mo or y (5d, 2wk, 3mo, 1y) or ytd, before an end written YYYY-MM-DD; start takes any date`);
          asked.start = from;
        }
        // 네이버 went to the American sources and came back as an empty list. Letters (LG, SK) may be a ticker there.
        const said = String(asked.symbol ?? "").trim();
        if (/[가-힣]/.test(said) && krIndex(said) === undefined) {
          const at = await stockCodeOf(ctx, said);
          if ("error" in at) return { ok: false, cause: "bad_request", ...at };
          const env = await equity.tools!.ohlcv!.handler({ ...asked, symbol: at.code }, ctx);
          return at.note === undefined || !env.ok ? env : { ...env, note: [at.note, env.note].filter(Boolean).join("; ") };
        }
        const req = parseRequest(asked);
        if ("ok" in req) return req;
        const korean = KOREAN.test(req.symbol) || krIndex(req.symbol) !== undefined;
        const fallback = korean ? KR_ORDER : DEFAULT_ORDER;

        if (v.value.provider !== "auto") {
          const p = v.value.provider as Source;
          if (!ctx.usable(p)) return unusable(p, ctx);
          const env = await runSource(p, req, ctx);
          if (env.ok !== false || env.cause === "bad_request") return env;
          // Only sources that take this symbol's shape: a 6-digit code is read by kis and yahoo alone.
          const others = fallback.filter((s) => s !== p && ctx.usable(s));
          const steps = [
            ...(Array.isArray(env.next_steps) ? env.next_steps as unknown[] : []),
            `equity_ohlcv did not try another source because provider was given; provider: "auto" tries ${fallback.join(", ")} in turn`,
          ];
          return {
            ...env, next_steps: steps,
            // The pipeline's alternatives stay; when it gave none (not a rate limit), the other usable sources are named.
            ...(Array.isArray(env.alternatives) ? {} : others.length ? { alternatives: others } : {}),
          };
        }

        const order = ctx.sources("equity", fallback);
        const env = knownToNone(await firstOk(ctx, order, (c) => runSource(c as Source, req, ctx)), req.symbol);
        if (env.ok !== false) return env;
        const why = korean
          ? `The source order (${order.join(", ")}) was chosen because symbol is a 6-digit Korean code; provider: "<x>" reads from one source`
          : `The source order (${order.join(", ")}) is the default for non-Korean symbols; provider: "<x>" reads from one source`;
        return { ...env, next_steps: [...(Array.isArray(env.next_steps) ? env.next_steps as unknown[] : []), `${why}; config sources.equity changes the order`] };
      },
    },
  },
};
