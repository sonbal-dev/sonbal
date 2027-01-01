// The sum, mean, lowest and highest of a list's number columns, reckoned here: a model that adds up a thousand rows itself
// gets it wrong or gives up. Told in the summary of a saved answer and beside a long list.
type Row = Readonly<Record<string, unknown>>;
export interface ColumnNumbers { count: number; sum: number; mean: number; median: number; min: number; min_at?: unknown; max: number; max_at?: unknown; over_time?: OverTime }
/** A price over its days: from the first close to the last, a year's average growth, and the deepest fall from a high before it. */
export interface OverTime { from: string; to: string; first: number; last: number; change_pct: number; yearly_pct?: number; yearly_volatility_pct?: number; max_drawdown_pct?: number; drawdown_from?: string; drawdown_to?: string; note?: string }
/** Weekly and monthly closes miss the deepest fall, and a month's first close is already its last day: -26.7% was told for -35.5%. */
export const DAILY_ONLY = "maximum drawdown and yearly growth are given for daily bars only (weekly or monthly closes miss the deepest fall): call again with a daily interval (1d)";

const GIVEN = /^[+-]?(?:\d{1,3}(?:,\d{3})+|\d+|\d*\.\d+)(?:\.\d*)?(?:e[+-]?\d+)?$/i;
/** Columns whose sum says nothing: times, dates and codes. */
const TIME = /time|date|timestamp|_at$|(?:^|_)(?:year|month|day|period|dt)$|(?:Year|Month|Day)$|^PRD_DE$|^TIME_PERIOD$|^basDt$/;
const CODE = /(?:^|_)(?:id|no|code|cd|seq|index)$|(?:Id|No|Code|Cd)$/;
const near = (n: number): number => Number(n.toPrecision(12));
const blank = (v: unknown): boolean => v === null || v === undefined || v === "" || v === "-" || v === ".";

const middle = (v: number[]): number => { const s = v.sort((a, b) => a - b), h = s.length >> 1; return s.length % 2 === 1 ? s[h]! : (s[h - 1]! + s[h]!) / 2; };

/** Closing prices by the names providers give them. A rate or a volume has no drawdown. */
const CLOSE = /^(?:adj_?close|close|closing_price|(?:stck_)?clpr|stck_prpr_close|TDD_CLSPRC|CLSPRC_IDX|trade_price|nav)$/i;
const DAY_MS = 864e5;
/** The fewest daily changes a volatility is told from: a month of trading. */
const VOLATILITY_FROM = 20;
/** The start of the day a date cell names (2026-12-24, 20261224, 2026-12-24T09:00:00, 2026-12); undefined for anything else. */
function dayOf(v: unknown): number | undefined {
  const m = /^(\d{4})[-./]?(\d{2})(?:[-./]?(\d{2}))?(?=$|[T ])/.exec(String(v ?? ""));
  const t = m ? Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3] ?? 1)) : NaN;
  return Number.isFinite(t) && Number(m![2]) >= 1 && Number(m![2]) <= 12 ? t : undefined;
}

/** Undefined unless every cell is a price above zero on a day of its own, the days in order (either way). */
export function overTime(cells: ReadonlyArray<{ v: number; row: Row }>, label: string): OverTime | undefined {
  const days = cells.map(({ v, row }) => ({ v, t: dayOf(row[label]), at: String(row[label]) }));
  if (days.some((d) => d.t === undefined || d.v <= 0)) return undefined;
  if (days[0]!.t! > days.at(-1)!.t!) days.reverse();
  if (days.some((d, i) => i > 0 && d.t! <= days[i - 1]!.t!)) return undefined;
  const pct = (x: number): number => Math.round(x * 1e4) / 100;
  let peak = days[0]!, fall = 0, from = peak, to = peak;
  for (const d of days) {
    if (d.v > peak.v) peak = d;
    if (d.v / peak.v - 1 < fall) { fall = d.v / peak.v - 1; from = peak; to = d; }
  }
  const gaps = days.slice(1).map((d, i) => d.t! - days[i]!.t!).sort((x, y) => x - y), daily = gaps[gaps.length >> 1]! < 4 * DAY_MS;
  const a = days[0]!, b = days.at(-1)!, years = (b.t! - a.t!) / DAY_MS / 365.25;
  // The spread of the daily changes, over a year: 365 of them where weekends trade too (coins), else the 252 of an exchange.
  const steps = days.slice(1).map((d, i) => Math.log(d.v / days[i]!.v)), mean = steps.reduce((n, x) => n + x, 0) / steps.length;
  const spread = daily && steps.length >= VOLATILITY_FROM ? Math.sqrt(steps.reduce((n, x) => n + (x - mean) ** 2, 0) / (steps.length - 1) * (steps.length / years > 300 ? 365 : 252)) : undefined;
  return {
    from: a.at, to: b.at, first: a.v, last: b.v, change_pct: pct(b.v / a.v - 1),
    ...(!daily ? { note: DAILY_ONLY } : {}), ...(daily && years >= 1 ? { yearly_pct: pct((b.v / a.v) ** (1 / years) - 1) } : {}),
    ...(spread !== undefined ? { yearly_volatility_pct: pct(spread) } : {}),
    ...(daily ? { max_drawdown_pct: pct(fall), ...(fall < 0 ? { drawdown_from: from.at, drawdown_to: to.at } : {}) } : {}),
  };
}

/** The numbers of up to `most` columns; undefined when the rows have none or are fewer than two. */
export function numbersOf(rows: readonly Row[], most = 12): Record<string, ColumnNumbers> | undefined {
  if (rows.length < 2) return undefined;
  const columns = [...new Set(rows.flatMap((r) => Object.keys(r)))];
  // Where the lowest and highest stand is told by the row's time, else by its first text (a name) that is another in each row, else
  // in some: of 54 indices of one day both stood at "KOSPI", the family they are all of.
  const differ = (c: string): number => new Set(rows.map((r) => r[c])).size;
  const texts = columns.filter((c) => rows.every((r) => typeof r[c] === "string" && r[c] !== "" && !GIVEN.test(r[c])));
  const label = columns.find((c) => TIME.test(c) && differ(c) > 1 && rows.every((r) => typeof r[c] === "string" || typeof r[c] === "number"))
    ?? texts.find((c) => differ(c) === rows.length) ?? texts.find((c) => differ(c) > 1);
  const out: Array<[string, ColumnNumbers]> = [];
  for (const c of columns) {
    if (out.length === most) break;
    if (TIME.test(c) || CODE.test(c)) continue;
    const cells: Array<{ v: number; row: Row }> = [];
    let other = false;
    for (const row of rows) {
      const raw = row[c];
      if (blank(raw)) continue;
      const text = typeof raw === "string" ? raw.trim() : undefined;
      // A leading zero (005930) is a code.
      if (typeof raw === "number" ? !Number.isFinite(raw) : text === undefined || !GIVEN.test(text) || /^0\d/.test(text)) { other = true; break; }
      cells.push({ v: typeof raw === "number" ? raw : Number(text!.replaceAll(",", "")), row });
    }
    if (other || cells.length < 2) continue;
    // A day (20261224) or an epoch in milliseconds under another name.
    if (cells.every(({ v }) => Number.isInteger(v) && ((v >= 19000101 && v <= 21001231) || (v >= 1e12 && v < 1e13)))) continue;
    let low = cells[0]!, high = cells[0]!, sum = 0;
    for (const x of cells) { if (x.v < low.v) low = x; if (x.v > high.v) high = x; sum += x.v; }
    // What is left of terms that cancel out is rounding, not a sum.
    if (Math.abs(sum) < 1e-12 * Math.max(Math.abs(low.v), Math.abs(high.v))) sum = 0;
    const at = (row: Row): unknown => (label !== undefined ? row[label] : undefined);
    const price = CLOSE.test(c) && label !== undefined ? overTime(cells, label) : undefined;
    out.push([c, {
      count: cells.length, sum: near(sum), mean: near(sum / cells.length), median: near(middle(cells.map((x) => x.v))),
      min: low.v, ...(label !== undefined ? { min_at: at(low.row) } : {}), max: high.v, ...(label !== undefined ? { max_at: at(high.row) } : {}), ...(price ? { over_time: price } : {}),
    }]);
  }
  return out.length > 0 ? Object.fromEntries(out) : undefined;
}
