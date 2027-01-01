// yahoo_ranking and yahoo_financials: two of Yahoo's addresses that answer without a sign-in. The quote address, the one
// people know, refuses with 401, and "the ten largest US companies" ended there.
import { currencyAtStart, firstDayOfBar, startOfRange } from "./weeks.js";
import { newestKoreanClose } from "../../src/connectors/korean-close.js";
import type { ConnectorModule } from "../../src/connectors/api.js";
import { validateInput } from "../../src/connectors/input.js";
import { overTime } from "../../src/core/numbers.js";
import type { InputField } from "../../src/connectors/schema.js";

const LISTS = { market_cap: "largest_market_cap", gainers: "day_gainers", losers: "day_losers", most_traded: "most_actives" } as const;
const RANK: Record<string, InputField> = {
  by: { type: "string", enum: Object.keys(LISTS), default: "market_cap", description: "market_cap: the largest companies; gainers / losers: today's biggest rises and falls in percent; most_traded: by shares traded today" },
  limit: { type: "integer", default: 10, description: "How many rows (1-100)" },
};
const FIN: Record<string, InputField> = {
  symbol: { type: "string", required: true, description: "Yahoo's symbol, never a company's name. US: AAPL. Korea: the 6-digit code with .KS (KOSPI, 005930.KS) or .KQ (KOSDAQ)" },
  period: { type: "string", enum: ["quarterly", "annual"], default: "quarterly", description: "quarterly: each quarter on its own (about the last 5); annual: whole business years (about the last 4)" },
};
// Yahoo leaves TotalRevenue and EPS empty here (2026-12-24). Its OperatingRevenue is not the total either (Coupang: goods
// only), so the total is put together from what it gives: cost of revenue + gross profit, or all expenses + operating income.
const ITEMS = { TotalRevenue: "revenue", GrossProfit: "gross_profit", OperatingIncome: "operating_income", NetIncome: "net_income", CostOfRevenue: "cost", TotalExpenses: "expenses", TotalOperatingIncomeAsReported: "reported" } as const;
const num = (v: unknown): number | undefined => (typeof v === "number" ? v : undefined);
/** Yahoo's OperatingIncome leaves one-off costs out (Intel, first quarter of 2026: 0.93 billion, reported -3.14): what the company reported goes first. */
function withRevenue({ cost, expenses, reported, ...row }: Record<string, unknown>): Record<string, unknown> {
  const sum = (a: unknown, b: unknown): number | null => (num(a) !== undefined && num(b) !== undefined ? num(a)! + num(b)! : null);
  const { period_end, revenue, gross_profit, operating_income, net_income } = row;
  return {
    period_end, revenue: num(revenue) ?? sum(cost, gross_profit) ?? sum(expenses, operating_income),
    gross_profit: gross_profit ?? null, operating_income: reported ?? operating_income ?? null,
    ...(num(reported) !== undefined && num(operating_income) !== undefined && reported !== operating_income ? { operating_income_without_one_offs: operating_income } : {}),
    net_income: net_income ?? null,
  };
}
const META = { unofficial: "Yahoo Finance has no official API; say so, and check important figures against the company's own filing" };
/** Days after a quarter's end when the next one has ended (91) and its report is due (40 in the US, 45 in Korea). */
const NEXT_REPORT_DAYS = 91 + 40;
/** Yahoo can be weeks behind (NVIDIA's October quarter, filed on 9 December, was not there on the 24th): then the newest row is not the latest quarter. */
export function overdue(symbol: string, newest: string, now: number): string {
  if ((now - Date.parse(`${newest}T00:00:00Z`) / 1000) / DAY_S < NEXT_REPORT_DAYS) return "";
  const where = /^[A-Z-]+$/.test(symbol)
    ? `the list of its reports is read_url("https://www.sec.gov/cgi-bin/browse-edgar?action=getcompany&CIK=${symbol}&type=10-"), newest first: open the first one's Documents link. A 10-Q has the quarter itself; a 10-K has the whole year only, so its last quarter is that year minus the three quarters before it, which are rows here`
    : /\.K[SQ]$/.test(symbol) ? "opendart_key_accounts has it" : "look on the company's own investor page";
  return `NOT THE LATEST QUARTER: the newest row ended on ${newest}, and the quarter after it has very likely been reported, but Yahoo does not have it yet. Read that one from the company's report (${where}), or tell the user that a newer quarter is missing here. `;
}
const CHART: Record<string, InputField> = {
  symbol: { type: "string", required: true, description: "Yahoo's symbol, never a company's name. US: AAPL. Korea: the 6-digit code with .KS (KOSPI, 005930.KS) or .KQ (KOSDAQ). Index: ^GSPC (S&P 500), ^KS11 (KOSPI). Coin: BTC-USD. Won per dollar: KRW=X" },
  range: { type: "string", description: "1d, 5d, 1mo, 3mo, 6mo, 1y, 2y, 5y, 10y, ytd, max (or give start/end)" },
  interval: { type: "string", default: "1d", description: "1m, 5m, 15m, 1h, 1d, 1wk, 1mo" },
  start: { type: "string", pattern: "^\\d{4}-?\\d{2}-?\\d{2}$", description: "First day, YYYY-MM-DD, instead of range" },
  end: { type: "string", pattern: "^\\d{4}-?\\d{2}-?\\d{2}$", description: "Last day, YYYY-MM-DD (with start; left out: today)" },
  period1: { type: "integer", description: "Start, epoch seconds" },
  period2: { type: "integer", description: "End, epoch seconds" },
  events: { type: "string", description: "div,split to include dividends and splits" },
};
const MONTHS = "FGHJKMNQUVXZ";
/** What to ask for instead of a symbol Yahoo does not have: a futures contract that has expired, a Korean stock's bare code. */
export function otherSymbol(symbol: string, now: number): string | undefined {
  if (/^\d{6}$/.test(symbol)) return `A Korean stock needs its market: call again with ${symbol}.KS (KOSPI) or ${symbol}.KQ (KOSDAQ).`;
  const m = /^([A-Z0-9]{1,4})([FGHJKMNQUVXZ])(\d{2})\.([A-Z]{3})$/.exec(symbol.toUpperCase());
  if (m === null) return undefined;
  const at = new Date(now), month = MONTHS.indexOf(m[2]!), age = (at.getUTCFullYear() - 2000 - Number(m[3])) * 12 + at.getUTCMonth() - month;
  if (age < 0) return undefined;
  // Share index and currency futures run by quarters (H, M, U, Z); others have a contract most months.
  const step = month % 3 === 2 ? 3 : 1, next = month + step * (Math.floor(age / step) + 1), year = Number(m[3]) + Math.floor(next / 12);
  return `${symbol} is a futures contract of ${["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"][month]!} 20${m[3]}: Yahoo drops a contract once it has expired. Call again with ${m[1]}=F, the contract traded most now with its history behind it, or with the next one, ${m[1]}${MONTHS[next % 12]!}${String(year).padStart(2, "0")}.${m[4]}.`;
}

type Chart = { meta?: { exchangeTimezoneName?: string; chartPreviousClose?: number; dataGranularity?: string; regularMarketPrice?: number; regularMarketTime?: number; currentTradingPeriod?: { regular?: { end?: number } } }; timestamp?: number[]; indicators?: { quote?: Array<{ close?: unknown[]; high?: unknown[]; low?: unknown[] }>; adjclose?: Array<{ adjclose?: unknown[] }> } };
/** The most bars whose closes the summary lists by date. */
const CLOSES_SHOWN = 31;
/**
 * What a chart is mostly asked for, with its dates: the answer has the times and the prices in lists side by side, and a
 * model that counts along them to find a day is off by one sooner or later. The answer itself stays as Yahoo sends it.
 */
function summary(data: unknown): Record<string, unknown> | undefined {
  const c = (data as { chart?: { result?: Chart[] } } | undefined)?.chart?.result?.[0];
  const times = c?.timestamp, q = c?.indicators?.quote?.[0];
  if (!Array.isArray(times) || !Array.isArray(q?.close)) return undefined;
  const byDay = /^\d+(?:d|wk|mo)$/.test(c?.meta?.dataGranularity ?? "");
  // One formatter for all bars: making one for each took most of the time of a long chart.
  let local: Intl.DateTimeFormat | undefined;
  try { local = new Intl.DateTimeFormat("sv-SE", { timeZone: c?.meta?.exchangeTimezoneName ?? "UTC", dateStyle: "short", timeStyle: "medium" }); } catch { /* a zone this computer does not know: UTC */ }
  const stamp = (t: number): string => (local !== undefined ? local.format(new Date(t * 1000)) : new Date(t * 1000).toISOString().slice(0, 19).replace("T", " "));
  const at = (i: number): string => stamp(times[i]!).slice(0, byDay ? 10 : 16);
  const points = (v: unknown[] | undefined): Array<[number, number]> => (v ?? []).flatMap((x, i) => (num(x) !== undefined && times[i] !== undefined ? [[num(x)!, i] as [number, number]] : []));
  const best = (v: unknown[] | undefined, up: boolean): Record<string, unknown> | undefined => {
    const p = points(v);
    if (p.length === 0) return undefined;
    const [value, i] = p.reduce((a, b) => ((up ? b[0] > a[0] : b[0] < a[0]) ? b : a));
    return { value, at: at(i) };
  };
  // For some hours after the close the day's bar has no close yet, and the price of the close stands in meta: without it
  // the return of 2026, asked on New Year's Day, ended on 30 December.
  const closing = [...q!.close], adjusted = c?.indicators?.adjclose?.[0]?.adjclose, adjusting = Array.isArray(adjusted) ? [...adjusted] : undefined;
  const end = times.length - 1, price = num(c?.meta?.regularMarketPrice), priced = num(c?.meta?.regularMarketTime), over_at = num(c?.meta?.currentTradingPeriod?.regular?.end);
  const filled = c?.meta?.dataGranularity === "1d" && closing[end] == null && price !== undefined && priced !== undefined && over_at !== undefined && priced >= over_at && stamp(priced).slice(0, 10) === at(end);
  if (filled) { closing[end] = price; if (adjusting !== undefined && adjusting[end] == null) adjusting[end] = price; }
  const closes = points(closing);
  if (closes.length < 2) return undefined;
  const [first, last] = [closes[0]!, closes.at(-1)!];
  // chartPreviousClose of the answer is the close before the first bar: over a year it was told as yesterday's.
  const before = c?.meta?.dataGranularity === "1d" ? closes.findLast(([, i]) => at(i) !== at(last[1])) : undefined;
  // The day still trading may have two bars: its last one counts.
  const over = byDay ? overTime([...new Map(closes.map(([v, i]) => [at(i), { v, row: { at: at(i) } }])).values()], "at") : undefined;
  // Two funds on one index were ranked by price alone: the one that pays more out falls behind, and it was the better one.
  const paid = adjusting, [from, to] = [num(paid?.[first[1]]), num(paid?.[last[1]])];
  const change = Number(((last[0] / first[0] - 1) * 100).toFixed(2)), whole = from && to !== undefined ? Number(((to / from - 1) * 100).toFixed(2)) : undefined;
  return {
    bars: closes.length, first_close: { value: first[0], at: at(first[1]) }, last_close: { value: last[0], at: at(last[1]) },
    change_pct: change, ...(whole !== undefined && Math.abs(whole - change) > 0.015 ? { with_dividends_pct: whole } : {}),
    ...(before !== undefined ? { last_day: { change_pct: Number(((last[0] / before[0] - 1) * 100).toFixed(2)), from: { value: before[0], at: at(before[1]) } } } : {}),
    // A year's return is told from the last close of the year before, which is not among the bars.
    // Where a day begins at 00:00 UTC (Tokyo, coins) Yahoo gives the first bar's own close here.
    ...(byDay && num(c?.meta?.chartPreviousClose) && Math.abs(num(c!.meta!.chartPreviousClose)! / first[0] - 1) > 1e-6 ? { close_before_first_bar: num(c!.meta!.chartPreviousClose), change_from_it_pct: Number(((last[0] / num(c!.meta!.chartPreviousClose)! - 1) * 100).toFixed(2)) } : {}),
    ...(over?.yearly_pct !== undefined ? { yearly_growth_pct: over.yearly_pct } : {}),
    ...(over?.yearly_volatility_pct !== undefined ? { yearly_volatility_pct: over.yearly_volatility_pct } : {}),
    ...(over?.note !== undefined ? { max_drawdown: over.note } : over !== undefined ? { max_drawdown: { pct: over.max_drawdown_pct, ...(over.drawdown_from ? { from: over.drawdown_from, to: over.drawdown_to } : {}) } } : {}),
    highest_close: best(closing, true), lowest_close: best(closing, false), highest_in_a_bar: best(q!.high, true), lowest_in_a_bar: best(q!.low, false),
    // A day just over may lack its bar while the price is known.
    ...(num(c?.meta?.regularMarketPrice) !== undefined && num(c?.meta?.regularMarketTime) !== undefined
      ? { latest_price: { value: c!.meta!.regularMarketPrice, at: stamp(c!.meta!.regularMarketTime!).slice(0, 16) } } : {}),
    ...(c?.meta?.dataGranularity === "1d" && last[1] < end ? { no_close_yet: `Yahoo has no close for ${times.slice(last[1] + 1).map((_, i) => at(last[1] + 1 + i)).slice(0, 5).join(", ")}: last_close and every change end at ${at(last[1])}` } : {}),
    dates: `in ${c?.meta?.exchangeTimezoneName ?? "UTC"}${/^\d+(?:wk|mo)$/.test(c?.meta?.dataGranularity ?? "") ? "; a week's or month's bar carries its first day, its close is the last one of that week or month" : ""}`,
    // A short chart (a month of days, a year of months) is mostly asked for one by one.
    ...(closes.length <= CLOSES_SHOWN ? { closes: Object.fromEntries(closes.map(([v, i]) => [at(i), Number(v.toFixed(4))])) } : {}),
  };
}
const DAY_S = 86_400;

/**
 * The chart without the bars after the last day asked for. Yahoo also gives a bar that begins at period2 itself, and a day
 * of Seoul or Tokyo begins at 00:00 UTC, one of Sydney before it: a year of Samsung ended a day late, without a word.
 */
function upTo(data: unknown, end: string): unknown {
  const d = data as { chart?: { result?: Chart[] } } | undefined, c = d?.chart?.result?.[0], times = c?.timestamp;
  if (!Array.isArray(times)) return data;
  let day: Intl.DateTimeFormat;
  try { day = new Intl.DateTimeFormat("sv-SE", { timeZone: c?.meta?.exchangeTimezoneName ?? "UTC", dateStyle: "short" }); } catch { return data; }
  let n = times.length;
  while (n > 0 && day.format(new Date(times[n - 1]! * 1000)) > end) n--;
  if (n === times.length) return data;
  const cut = (v: unknown): unknown => (Array.isArray(v) ? v.map((x: Record<string, unknown>) => Object.fromEntries(Object.entries(x).map(([k, l]) => [k, Array.isArray(l) ? l.slice(0, n) : l]))) : v);
  const indicators = Object.fromEntries(Object.entries(c!.indicators ?? {}).map(([k, v]) => [k, cut(v)]));
  return { ...d, chart: { ...d!.chart, result: [{ ...c, timestamp: times.slice(0, n), indicators }, ...d!.chart!.result!.slice(1)] } };
}

type Quote = Record<string, unknown> & { symbol?: string; shortName?: string; longName?: string };
type Point = { asOfDate?: string; currencyCode?: string; reportedValue?: { raw?: number } } | null;
type Series = { meta?: { type?: string[] } } & Record<string, unknown>;
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);

/** Five years were asked for and Yahoo gave four: where a US company's earlier ones are, in calls that work as written. */
function older(symbol: string, period: string, n: number): string {
  if (!/^[A-Z]{1,5}$/.test(symbol)) return "";
  const one = period === "annual" ? 'where: {form: "10-K", fp: "FY"}' : 'where: {form: "10-Q"}';
  return `These ${n} ${period === "annual" ? "years" : "quarters"} are all Yahoo keeps. Earlier ones of a US company are in its filings (SEC): read_url({url: "https://www.sec.gov/files/company_tickers.json", search: "\\"${symbol}\\""}) gives its cik_str, then read_url({url: "https://data.sec.gov/api/xbrl/companyconcept/CIK<cik_str with zeros before it, 10 digits>/us-gaap/NetIncomeLoss.json", ${one}, fields: ["start", "end", "val"]}), and for the revenue the same with Revenues or RevenueFromContractWithCustomerExcludingAssessedTax (a year stands once for each report that names it; take the spans of a ${period === "annual" ? "year" : "quarter"}). `;
}

export const yahoo: ConnectorModule = {
  tools: {
    chart: {
      description: "Price history of one symbol from Yahoo's UNOFFICIAL chart endpoint: summary has the first, last, highest and lowest close with their dates, the change in percent of the price (change_pct) and with dividends or distributions put back in (with_dividends_pct, there when it differs: compare funds and dividend payers by it), the last day's change from the day before it (last_day; chartPreviousClose in data is the close before the first bar, not yesterday's), the average yearly growth (CAGR), the maximum drawdown (MDD, 최대 낙폭) with its dates (these two with interval 1d only), all of the split-adjusted closes, and up to 31 bars every close by its date (closes); chart.result[0] has timestamp[], indicators.quote[0] (open, high, low, close, volume; split-adjusted) and indicators.adjclose[0].adjclose (split- and dividend-adjusted). For prices as plain date rows, or to save them as a file, equity_ohlcv is easier (a coin: crypto_ohlcv). Why a price moved is in the news, not here: read_url({url: \"https://search.naver.com/search.naver?ssc=tab.news.all&query=<name, day and 마감 or 급등>\", links: \"none\"}).",
      input: CHART,
      async handler(args, ctx) {
        const v = validateInput(CHART, args);
        if (!v.ok) return { ok: false, cause: "bad_request", error: v.errors.join("; ") };
        const { symbol, start, end, ...rest } = v.value;
        const midnight = (d: unknown): number => Date.parse(`${String(d).replace(/^(\d{4})-?(\d{2})-?(\d{2})$/, "$1-$2-$3")}T00:00:00Z`) / 1000;
        if (start !== undefined || end !== undefined) {
          const from = start === undefined ? rest.period1 : midnight(start), to = end === undefined ? rest.period2 ?? Math.floor(Date.now() / 1000) : midnight(end) + DAY_S;
          if (from === undefined || !(Number(from) < Number(to))) return { ok: false, cause: "bad_request", error: "end needs a start before it, both days of the calendar (YYYY-MM-DD)." };
          delete rest.range;
          Object.assign(rest, { period1: from, period2: to });
        }
        if (rest.interval === "1wk" || rest.interval === "3mo") {
          const asked = rest.period1 !== undefined ? new Date(Number(rest.period1) * 1000).toISOString().slice(0, 10) : rest.range !== undefined ? startOfRange(String(rest.range), ctx.now()) : undefined, first = asked && firstDayOfBar(asked, String(rest.interval));
          if (first !== undefined && first !== "" && (rest.period1 !== undefined || first.slice(0, 4) !== asked!.slice(0, 4))) { rest.period2 ??= Math.floor(ctx.now() / 1000); rest.period1 = midnight(first); delete rest.range; }
        }
        const params = Object.fromEntries(Object.entries(rest).filter(([, x]) => x !== undefined && x !== "").map(([k, x]) => [k, String(x)]));
        const got_all = await ctx.get("yahoo", `/v8/finance/chart/${encodeURIComponent(String(symbol))}`, { params });
        const env = got_all.ok && end !== undefined ? { ...got_all, data: upTo(got_all.data, new Date(midnight(end) * 1000).toISOString().slice(0, 10)) } : got_all;
        if (!env.ok) { const other = otherSymbol(String(symbol), Date.now()); return other === undefined || env.http_status !== 404 ? env : { ...env, next_steps: [other, ...(Array.isArray(env.next_steps) ? env.next_steps.slice(1) : [])] }; }
        const s = summary(env.data), got = (env.data as { chart?: { result?: Array<{ meta?: Record<string, unknown>; timestamp?: number[] }> } } | undefined)?.chart?.result?.[0], end_at = got?.timestamp?.at(-1);
        const began = currencyAtStart(String(symbol), String(rest.interval));
        const early = end_at === undefined ? undefined : newestKoreanClose(String(symbol), got?.meta ?? {}, new Date(end_at * 1000 + 9 * 36e5).toISOString().slice(0, 10));
        return { ...env, ...(early !== undefined ? { newest_close: early } : {}), unofficial: "Yahoo Finance has no official API; values may differ from exchange data", ...(s !== undefined ? { summary: s } : {}),
          // Yahoo starts a year to date by months at February: the bar of January begins before the first trading day.
          // Until a year's first session Yahoo's "year to date" is the whole year before, without a word.
          ...(params.range === "ytd" && end_at !== undefined && new Date(end_at * 1000).getUTCFullYear() < new Date(ctx.now()).getUTCFullYear() ? { note: `no trading day of ${new Date(ctx.now()).getUTCFullYear()} is here yet: these are the bars of ${new Date(end_at * 1000).getUTCFullYear()}, the whole year, not this year so far` }
            : params.range === "ytd" && params.interval === "1mo" ? { note: "Yahoo leaves January out of range ytd with monthly bars: call again with range 1y to have it." }
            : String(symbol).startsWith("^") && !/TR$/i.test(String(symbol)) ? { note: "an index's level: a price index (S&P 500, Nasdaq, KOSPI) leaves dividends out; the S&P 500 with dividends is ^SP500TR" }
            : began !== undefined ? { note: began } : {}) };
      },
    },
    ranking: {
      description: "US-listed stocks ranked by market value (largest companies), by today's rise or fall in percent, or by shares traded: symbol, name, price, change_pct, market_cap, volume. No key needed. Use it for \"top 10 by market cap\", \"biggest gainers\". US listings only, today only: for a week, a month or a year read_url({url: \"https://finviz.com/screener.ashx?v=141&f=idx_sp500&o=perf1w\"}) has the S&P 500, biggest falls first (-perf1w: rises; perf4w, perf13w, perfytd, perf52w; idx_ndx: Nasdaq 100). UNOFFICIAL Yahoo data.",
      input: RANK,
      async handler(args, ctx) {
        const v = validateInput(RANK, args);
        if (!v.ok) return { ok: false, cause: "bad_request", error: v.errors.join("; ") };
        const limit = Math.max(1, Math.min(Number(v.value.limit), 100));
        // A few more than asked: a company with two kinds of shares (GOOGL, GOOG) comes twice and is kept once.
        const r = await ctx.get("yahoo", "/v1/finance/screener/predefined/saved", { params: { scrIds: LISTS[v.value.by as keyof typeof LISTS], count: String(limit + 10) } });
        if (!r.ok) return r;
        const quotes = list((r.data as { finance?: { result?: Array<{ quotes?: unknown }> } } | null)?.finance?.result?.[0]?.quotes) as Quote[];
        const rows: Array<Record<string, unknown>> = [];
        const at = new Map<string, Record<string, unknown>>();
        for (const q of quotes) {
          const name = q.longName ?? q.shortName ?? q.symbol ?? "";
          const had = v.value.by === "market_cap" ? at.get(name) : undefined;
          if (had !== undefined) { had.other_symbols = [...list(had.other_symbols), q.symbol]; continue; }
          const row = { symbol: q.symbol, name, price: q.regularMarketPrice, change_pct: q.regularMarketChangePercent, market_cap: q.marketCap, volume: q.regularMarketVolume, currency: q.currency };
          at.set(name, row);
          rows.push(row);
        }
        return { ...r, data: rows.slice(0, limit), meta: META, note: `US listings only, ${v.value.by === "market_cap" ? "largest first, one row per company; market_cap in currency" : "the last session only, not the week"}. Name the source as Yahoo Finance (unofficial)` };
      },
    },
    financials: {
      description: "A listed company's revenue, gross_profit, operating_income and net_income by quarter or by year, as rows {period_end, ...}, in the currency the company reports in; net_income is the part of the company's own shareholders (지배주주순이익). No key needed. Use it for a company's results or earnings. UNOFFICIAL Yahoo data.",
      input: FIN,
      async handler(args, ctx) {
        const v = validateInput(FIN, args);
        if (!v.ok) return { ok: false, cause: "bad_request", error: v.errors.join("; ") };
        const symbol = String(v.value.symbol).trim().toUpperCase(), period = String(v.value.period);
        const now = Math.floor(ctx.now() / 1000);
        const r = await ctx.get("yahoo", `/ws/fundamentals-timeseries/v1/finance/timeseries/${encodeURIComponent(symbol)}`, {
          params: { type: Object.keys(ITEMS).map((k) => period + k).join(","), period1: String(now - 6 * 366 * DAY_S), period2: String(now) },
        });
        if (!r.ok) return r;
        const rows = new Map<string, Record<string, unknown>>();
        const currencies = new Set<string>();
        for (const s of list((r.data as { timeseries?: { result?: unknown } } | null)?.timeseries?.result) as Series[]) {
          const type = s.meta?.type?.[0] ?? "";
          const key = ITEMS[type.slice(period.length) as keyof typeof ITEMS];
          if (key === undefined) continue;
          for (const p of list(s[type]) as Point[]) {
            if (!p?.asOfDate) continue;
            const row = rows.get(p.asOfDate) ?? { period_end: p.asOfDate };
            row[key] = p.reportedValue?.raw ?? null;
            if (p.currencyCode) currencies.add(p.currencyCode);
            rows.set(p.asOfDate, row);
          }
        }
        const own = [...rows.values()].filter((r) => r.reported === undefined && r.operating_income !== undefined).map((r) => String(r.period_end)).sort();
        const data = [...rows.values()].map(withRevenue).sort((a, b) => String(a.period_end).localeCompare(String(b.period_end)));
        if (data.length === 0) return { ...r, data, meta: META, note: `Yahoo has no ${period} results for ${symbol}: check the symbol (an index, a fund or a coin has none)` };
        return { ...r, data, unit: [...currencies].join(", "), meta: META, note: `${older(symbol, period, data.length)}${period === "quarterly" ? overdue(symbol, String(data.at(-1)!.period_end), now) : ""}each row is one ${period === "annual" ? "business year" : "quarter"} that ended on period_end; values in ${[...currencies].join(", ")}, not in thousands or millions; null: Yahoo has no such value. revenue is cost of revenue + gross profit where Yahoo leaves the total out. operating_income is as the company reported it; operating_income_without_one_offs, where it stands, is Yahoo's own without restructuring and the like${own.length > 0 ? ` (for ${own.join(", ")} Yahoo has only its own, which stands as operating_income: check it in the company's report)` : ""}. net_income is the shareholders' part, without minority interests. No EPS here. Name the source as Yahoo Finance (unofficial)` };
      },
    },
  },
};
