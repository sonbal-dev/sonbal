// Several time series on the same dates: find the date and the value in whatever rows a provider sends, put them into
// periods, join them, and work out what a chat without a calculator cannot (design 2026-12-25-align).
import { clockOf, csvRows } from "./side-by-side.js";
import { isRecord } from "./util.js";

export const EVERY = ["minute", "hour", "day", "week", "month", "quarter", "year"] as const;
export type Every = (typeof EVERY)[number];
export type Take = "last" | "first" | "mean";
/** t: the date as the provider writes it; u: the moment in UTC, where the answer tells its time zone. */
export interface Point { t: string; v: number; u?: string }
export interface Found { points: Point[]; date: string; value: string }

const DAY_MS = 86_400_000;
const iso = (ms: number): string => new Date(ms).toISOString();

/** A date in any of the usual spellings as ISO text (a day, or a day with its time); undefined when it is none. */
export function dateOf(v: unknown): string | undefined {
  if (typeof v === "number" || (typeof v === "string" && /^\d{10}(\d{3})?$/.test(v))) {
    const n = Number(v);
    if (n >= 1e12 && n < 1e14) return iso(n);
    if (n >= 1e8 && n < 1e10 && String(v).length >= 9) return iso(n * 1000);
  }
  const s = String(v ?? "").trim();
  let m = /^(\d{4})[-./]?(\d{2})[-./]?(\d{2})(?:[T ]?(\d{2}):?(\d{2}).*)?$/.exec(s);
  if (m) return Number(m[2]) >= 1 && Number(m[2]) <= 12 && Number(m[3]) >= 1 && Number(m[3]) <= 31 ? `${m[1]}-${m[2]}-${m[3]}${m[4] !== undefined ? `T${m[4]}:${m[5]}` : ""}` : undefined;
  if ((m = /^(\d{4})[-./]?(\d{2})$/.exec(s))) return Number(m[2]) >= 1 && Number(m[2]) <= 12 ? `${m[1]}-${m[2]}-01` : undefined;
  if ((m = /^(\d{4})[- ]?Q([1-4])$/i.exec(s))) return `${m[1]}-${String(Number(m[2]) * 3 - 2).padStart(2, "0")}-01`;
  // IMF: 2024-M01
  if ((m = /^(\d{4})[- ]?M(\d{1,2})$/i.exec(s))) return Number(m[2]) >= 1 && Number(m[2]) <= 12 ? `${m[1]}-${m[2]!.padStart(2, "0")}-01` : undefined;
  if ((m = /^(1[89]|20|21)\d{2}$/.exec(s))) return `${s}-01-01`;
  return undefined;
}
/** The moment of a time with its zone: in a number, in the text (Z, +09:00) or in the column's name (candle_date_time_kst). */
function momentOf(v: unknown, column: string): string | undefined {
  const t = dateOf(v);
  if (t === undefined || t.length === 10) return undefined;
  if (typeof v === "number" || /^\d+$/.test(String(v))) return t;
  const zone = /(Z|[+-]\d{2}:?\d{2})$/i.exec(String(v).trim().slice(16))?.[1] ?? (/_utc$/i.test(column) ? "Z" : /_kst$/i.test(column) ? "+09:00" : undefined);
  const ms = zone === undefined ? NaN : Date.parse(`${t.slice(0, 16)}:00${zone.toUpperCase().replace(/^([+-]\d{2})(\d{2})$/, "$1:$2")}`);
  return Number.isFinite(ms) ? iso(ms) : undefined;
}
const numberOf = (v: unknown): number | undefined => {
  if (typeof v === "number") return Number.isFinite(v) ? v : undefined;
  if (typeof v !== "string" || v.trim() === "") return undefined;
  const n = Number(v.replace(/,/g, ""));
  return Number.isFinite(n) ? n : undefined;
};

const DATES = ["date", "time", "datetime", "stck_bsop_date", "bsop_date", "xymd", "basdt", "bas_dd", "candle_date_time_kst", "candle_date_time_utc", "time_period", "timeperiod", "prd_de", "fundingtime", "fundingratetimestamp", "opentime", "timestamp", "period", "observation_date", "dt", "ts"];
const VALUES = ["value", "data_value", "datavalue", "dt", "close", "stck_clpr", "bstp_nmix_prpr", "ovrs_nmix_prpr", "clos", "tdd_clsprc", "clsprc_idx", "clpr", "trade_price", "fundingrate", "price", "obs_value", "c"];

/** The longest list of rows (objects, or arrays as candles come) anywhere in an answer. */
function rowsIn(data: unknown, depth = 0): unknown[] | undefined {
  if (Array.isArray(data)) {
    if (data.length > 0 && data.every((x) => isRecord(x) || (Array.isArray(x) && x.length > 1))) return data;
    return undefined;
  }
  if (!isRecord(data) || depth > 4) return undefined;
  let best: unknown[] | undefined;
  for (const v of Object.values(data)) { const r = rowsIn(v, depth + 1); if (r && (best === undefined || r.length > best.length)) best = r; }
  return best;
}

/** Yahoo keeps its dates and prices in lists beside each other. */
function yahoo(data: unknown): Found | undefined {
  const r = isRecord(data) && isRecord(data.chart) && Array.isArray(data.chart.result) ? data.chart.result[0] : undefined;
  if (!isRecord(r) || !Array.isArray(r.timestamp) || !isRecord(r.indicators)) return undefined;
  const list = (k: string, f: string): unknown[] | undefined => { const x = (r.indicators as Record<string, unknown>)[k]; const y = Array.isArray(x) && isRecord(x[0]) ? x[0][f] : undefined; return Array.isArray(y) ? y : undefined; };
  const adjusted = list("adjclose", "adjclose"), closes = adjusted ?? list("quote", "close");
  if (!closes) return undefined;
  // By the zone's name: the offset Yahoo gives is today's, and in winter it put every month from April on a month early.
  const clock = clockOf(r);
  const points = r.timestamp.flatMap((t, i): Point[] => { const v = numberOf(closes[i]); return typeof t === "number" && v !== undefined ? [{ t: clock(t).replace(" ", "T"), v, u: iso(t * 1000) }] : []; });
  return { points, date: "timestamp", value: adjusted ? "adjclose" : "close" };
}

/** The Bureau of Labor Statistics gives a date in two columns, year 2026 and period M11 (M13 is the year's average, left out): one column of both. */
function yearAndPeriod(rows: unknown[]): unknown[] {
  const first = rows[0];
  if (!isRecord(first) || !/^\d{4}$/.test(String(first.year)) || !/^[MQSA]\d{2}$/.test(String(first.period))) return rows;
  return rows.flatMap((r) => {
    if (!isRecord(r)) return [];
    const m = /^([MQSA])(\d{2})$/.exec(String(r.period)), n = Number(m?.[2]), months = { M: 1, Q: 3, S: 6, A: 12 }[m?.[1] ?? ""];
    if (months === undefined || n < 1 || n * months > 12) return [];
    const { year, period: _, ...rest } = r;
    return [{ date: `${String(year)}-${String((n - 1) * months + 1).padStart(2, "0")}-01`, ...rest }];
  });
}

/** KOSIS writes the third quarter as 202603 and the second half as 202602, beside a period code (Q, H): a month to every other reader. */
function kosisPeriods(rows: unknown[]): unknown[] {
  const months: Record<string, number> = { Q: 3, H: 6, S: 6 };
  return rows.map((r) => {
    const n = isRecord(r) ? months[String(r.PRD_SE)] : undefined, m = n === undefined ? null : /^(\d{4})0([1-4])$/.exec(String((r as Record<string, unknown>).PRD_DE));
    return m ? { ...(r as Record<string, unknown>), PRD_DE: `${m[1]}-${String((Number(m[2]) - 1) * n! + 1).padStart(2, "0")}-01` } : r;
  });
}

/** The points of an answer, or why they could not be told, naming its columns. */
export function pointsOf(data: unknown, want: { date?: string; value?: string } = {}): Found | { problem: string } {
  const y = want.value === undefined ? yahoo(data) : undefined;
  if (y) return y;
  // The ECB and the OECD answer in CSV.
  const list = typeof data === "string" ? csvRows(data) : rowsIn(data), rows = list && kosisPeriods(yearAndPeriod(list));
  if (!rows?.length) return { problem: "its answer has no list of rows" };
  const first = rows[0]!, names = Array.isArray(first) ? first.map((_, i) => String(i)) : Object.keys(first as object);
  const at = (row: unknown, k: string): unknown => (Array.isArray(row) ? row[Number(k)] : isRecord(row) ? row[k] : undefined);
  const columns = `its columns are ${names.slice(0, 30).join(", ")}`;
  for (const k of [want.date, want.value]) if (k !== undefined && !names.includes(k)) return { problem: `it has no column "${k}"; ${columns}` };
  const like = (list: readonly string[], ok: (v: unknown) => boolean): string | undefined => {
    for (const w of list) { const k = names.find((n) => n.toLowerCase() === w && rows.some((r) => ok(at(r, n)))); if (k !== undefined) return k; }
    return undefined;
  };
  const isDate = (v: unknown): boolean => dateOf(v) !== undefined;
  const isNumber = (v: unknown): boolean => numberOf(v) !== undefined;
  const date = want.date ?? (Array.isArray(first) ? (isDate(first[0]) ? "0" : undefined) : like(DATES, isDate));
  if (date === undefined) return { problem: `which column is the date cannot be told; ${columns}. Name it with date` };
  // Candles without names: time, open, high, low, close, volume.
  const others = names.filter((n) => n !== date && rows.some((r) => isNumber(at(r, n))));
  const value = want.value ?? (Array.isArray(first) ? (first.length >= 6 ? "4" : first.length === 2 ? "1" : undefined) : like(VALUES, isNumber) ?? (others.length === 1 ? others[0] : undefined));
  if (value === undefined) return { problem: `which column is the value cannot be told; ${columns}. Name it with value` };
  const points: Point[] = [], seen = new Map<string, number>();
  for (const r of rows) {
    const t = dateOf(at(r, date)), v = numberOf(at(r, value));
    if (t === undefined || v === undefined) continue;
    if (seen.has(t) && seen.get(t) !== v) return { problem: `it has several rows for ${t.slice(0, 10)}, so it is not one series; keep one with where in its args, e.g. {"where": {"<column>": "<value>"}}; ${columns}` };
    const u = momentOf(at(r, date), date);
    if (!seen.has(t)) points.push({ t, v, ...(u !== undefined ? { u } : {}) });
    seen.set(t, v);
  }
  return points.length === 0 ? { problem: `no row has both a date in "${date}" and a number in "${value}"` } : { points, date, value };
}

/** How many values a series has on a day that has any. */
export const aDay = (points: readonly Point[]): number => points.length / Math.max(1, new Set(points.map((p) => p.t.slice(0, 10))).size);
/** More than a daily series whose last row is the moment of the call. */
export const several = (points: readonly Point[]): boolean => aDay(points) >= 1.5;
/** The step that loses nothing of series which all have several values a day: the hour when all stand on whole hours. */
export const finest = (all: ReadonlyArray<readonly Point[]>): Every => (all.length === 0 || !all.every((p) => several(p)) ? "day" : all.every((p) => p.every((x) => (x.u ?? x.t).slice(14, 16) === "00")) ? "hour" : "minute");

export function periodOf(t: string, every: Every): string {
  const day = t.slice(0, 10);
  if (every === "hour" || every === "minute") return `${day}T${every === "hour" ? `${t.slice(11, 13) || "00"}:00` : t.slice(11, 16) || "00:00"}Z`;
  if (every === "day") return day;
  if (every === "month") return day.slice(0, 7);
  if (every === "year") return day.slice(0, 4);
  if (every === "quarter") return `${day.slice(0, 4)}-Q${Math.ceil(Number(day.slice(5, 7)) / 3)}`;
  const ms = Date.parse(`${day}T00:00:00Z`);
  return iso(ms - ((new Date(ms).getUTCDay() + 6) % 7) * DAY_MS).slice(0, 10);
}

/** One value a period. */
export function perPeriod(points: readonly Point[], every: Every, take: Take): Map<string, number> {
  const groups = new Map<string, number[]>();
  for (const p of [...points].sort((a, b) => (a.t < b.t ? -1 : a.t > b.t ? 1 : 0))) {
    const k = periodOf(p.t, every), g = groups.get(k);
    if (g) g.push(p.v); else groups.set(k, [p.v]);
  }
  return new Map([...groups].map(([k, g]) => [k, take === "first" ? g[0]! : take === "mean" ? g.reduce((a, b) => a + b, 0) / g.length : g.at(-1)!]));
}

/** The table: one row a period any series has, oldest first; a gap is null, or with `fill` the value before it. */
export function joined(series: ReadonlyArray<{ name: string; by: Map<string, number> }>, fill: boolean): Array<Record<string, string | number | null>> {
  const keys = [...new Set(series.flatMap((s) => [...s.by.keys()]))].sort();
  const last: Record<string, number | null> = {};
  return keys.map((k) => {
    const row: Record<string, string | number | null> = { date: k };
    for (const s of series) { const v = s.by.get(k) ?? (fill ? last[s.name] ?? null : null); last[s.name] = v; row[s.name] = v; }
    return row;
  });
}

export function pearson(xs: readonly number[], ys: readonly number[]): number | undefined {
  const n = xs.length;
  if (n < 3) return undefined;
  const mx = xs.reduce((a, b) => a + b, 0) / n, my = ys.reduce((a, b) => a + b, 0) / n;
  let xy = 0, xx = 0, yy = 0;
  for (let i = 0; i < n; i++) { const dx = xs[i]! - mx, dy = ys[i]! - my; xy += dx * dy; xx += dx * dx; yy += dy * dy; }
  return xx === 0 || yy === 0 ? undefined : xy / Math.sqrt(xx * yy);
}
const round = (v: number | undefined, d = 4): number | null => (v === undefined ? null : Number(v.toFixed(d)));

/** Every pair: the correlation of the changes from one row to the next, and of the values themselves, over the rows both have. */
export function correlations(rows: ReadonlyArray<Record<string, string | number | null>>, names: readonly string[], by?: Every): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = [];
  // A percent change means nothing from zero or below (rates, spreads): the plain change is taken there.
  const plain = new Set(names.filter((n) => rows.some((r) => typeof r[n] === "number" && (r[n] as number) <= 0)));
  const change = (n: string, a: number, b: number): number => (plain.has(n) ? b - a : b / a - 1);
  for (let i = 0; i < names.length; i++) for (let j = i + 1; j < names.length; j++) {
    const a = names[i]!, b = names[j]!;
    const both = rows.filter((r) => r[a] !== null && r[b] !== null).map((r) => [r[a] as number, r[b] as number, String(r.date)] as const);
    const da: number[] = [], db: number[] = [];
    for (let k = 1; k < both.length; k++) { da.push(change(a, both[k - 1]![0], both[k]![0])); db.push(change(b, both[k - 1]![1], both[k]![1])); }
    // A change belongs to the period of its later row: that of the first day of a month is counted from the month before.
    const parts = new Map<string, [number[], number[]]>();
    if (by !== undefined) da.forEach((x, k) => { const p = periodOf(both[k + 1]![2], by), g = parts.get(p) ?? [[], []]; g[0].push(x); g[1].push(db[k]!); parts.set(p, g); });
    out.push({ pair: `${a} / ${b}`, changes: round(pearson(da, db)), values: round(pearson(both.map((x) => x[0]), both.map((x) => x[1]))), rows_both_have: both.length, ...(by !== undefined ? { by: [...parts].map(([period, [x, y]]) => ({ period, changes: round(pearson(x, y)), n: x.length })) } : {}) });
  }
  return out;
}

/** Where the first series stands farthest above and below the second, with every row of the same distance. */
export function farthest(rows: ReadonlyArray<Record<string, string | number | null>>, column: string): Record<string, unknown> | undefined {
  const have = rows.filter((r) => typeof r[column] === "number");
  if (have.length === 0) return undefined;
  const vals = have.map((r) => r[column] as number), top = vals.reduce((a, b) => Math.max(a, b)), low = vals.reduce((a, b) => Math.min(a, b));
  const at = (v: number): string[] => have.filter((r) => r[column] === v).map((r) => String(r.date));
  return { highest: { value: top, dates: at(top) }, lowest: { value: low, dates: at(low) } };
}
