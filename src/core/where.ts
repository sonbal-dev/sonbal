// The conditions of a where filter and its order_by (design 2026-12-25-where-compare-order), on the text of a cell.
// {field: value | [values] | "~substring" | ">=100" | ">=2026-01-01 <2026-07-01"}, plus {order_by: "field desc 10"} and
// {group_by: "name sum amount"} (design 2026-12-25-where-group) or {changes: "rate"} (design 2026-12-26-where-changes).
type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => v !== null && typeof v === "object" && !Array.isArray(v);
export const ORDER_KEY = "order_by", GROUP_KEY = "group_by", CHANGES_KEY = "changes";
/** Whether a key of a where filter is a condition on a field, not how the rows are put. */
export const isCondition = (key: string): boolean => key !== ORDER_KEY && key !== GROUP_KEY && key !== CHANGES_KEY;

type Op = ">" | ">=" | "<" | "<=";
interface Bound { op: Op; num?: number; day?: string }
/** The operators as other query languages name them. */
const NAMED: Readonly<Record<string, Op>> = { gt: ">", gte: ">=", ge: ">=", lt: "<", lte: "<=", le: "<=", min: ">=", max: "<=", from: ">=", start: ">=", since: ">=", to: "<=", end: "<=", until: "<=", ">": ">", ">=": ">=", "<": "<", "<=": "<=" };
/** The operator a word stands for: gte, >=, from. */
export const opOf = (k: string): Op | undefined => NAMED[k.replace(/^\$/, "").toLowerCase()];

export function cellText(v: unknown): string {
  if (v === undefined || v === null) return "";
  return (typeof v === "object" ? JSON.stringify(v) : String(v)).trim().toLowerCase();
}

/** A cell as a number: thousands commas, a percent sign and a currency sign are not part of it. */
function numberOf(text: string): number | undefined {
  const t = text.replace(/[,\s%₩$€£¥]/g, "").replace(/^\((.*)\)$/, "-$1");
  return /^[-+]?(\d+\.?\d*|\.\d+)(e[-+]?\d+)?$/i.test(t) ? Number(t) : undefined;
}
/** The digits of a date (2026-12-24, 2026.12, 20261224, with or without a time), or undefined. */
function dayOf(text: string): string | undefined {
  const m = /^(\d{4})[-./](\d{1,2})(?:[-./](\d{1,2}))?(?![\d.])/.exec(text) ?? /^((?:19|20)\d{2})(\d{2})(\d{2})(?:$|[t\s])/.exec(text);
  return m ? m[1]! + m[2]!.padStart(2, "0") + (m[3]?.padStart(2, "0") ?? "") : undefined;
}

/** A moment given in Unix milliseconds or seconds (2001 to 2038) as 2026-12-30T08:00:00 in UTC; no other text. */
function unixOf(text: string): string | undefined {
  const ms = /^1\d{12}$/.test(text) ? Number(text) : /^1\d{9}$/.test(text) ? Number(text) * 1000 : undefined;
  return ms === undefined ? undefined : new Date(ms).toISOString().slice(0, 19).toLowerCase();
}

const parsed = new Map<string, Bound[] | null>();
/** The bounds a text condition states, or null when it is an ordinary value. */
function boundsOf(text: string): Bound[] | null {
  const known = parsed.get(text);
  if (known !== undefined) return known;
  let out: Bound[] | null = null;
  // "2026-12-01~2026-12-05", "100..200", "2026-01 to 2026-03": from the one to the other. A dash between is not read so: 010-1234.
  const span = /^([^<>~!]+?)\s*(?:\.{2,3}|[~〜∼]|\sto\s)\s*([^<>~!]+)$/.exec(text);
  if (span) {
    const [a, b] = [span[1]!, span[2]!].map((t) => ({ day: dayOf(t), num: numberOf(t) })) as [Omit<Bound, "op">, Omit<Bound, "op">];
    const both = (k: "day" | "num"): boolean => a[k] !== undefined && b[k] !== undefined;
    if (both("day") || both("num")) {
      const of = (x: Omit<Bound, "op">): Omit<Bound, "op"> => ({ ...(both("num") ? { num: x.num! } : {}), ...(both("day") ? { day: x.day! } : {}) });
      out = [{ op: ">=", ...of(a) }, { op: "<=", ...of(b) }];
    }
  } else if (/^[<>]/.test(text)) {
    out = [];
    for (const part of text.split(/(?=[<>])/)) {
      const m = /^([<>]=?)\s*(.+?)\s*(?:and|,|&+)?\s*$/.exec(part);
      const day = m ? dayOf(m[2]!) : undefined, num = m ? numberOf(m[2]!) : undefined;
      if (!m || (day === undefined && num === undefined)) { out = null; break; }
      out.push({ op: m[1] as Op, ...(num !== undefined ? { num } : {}), ...(day !== undefined ? { day } : {}) });
    }
  }
  if (parsed.size > 500) parsed.clear();
  parsed.set(text, out);
  return out;
}
const holds = (op: Op, d: number): boolean => (op === ">" ? d > 0 : op === ">=" ? d >= 0 : op === "<" ? d < 0 : d <= 0);

function within(actual: string, b: Bound): boolean {
  if (b.day !== undefined) {
    // A time in milliseconds met no date: ">=2026-12-30" kept none of Binance's funding times (2027-01-01). 20261230 may be an amount.
    const day = dayOf(actual) ?? (b.num === undefined ? dayOf(unixOf(actual) ?? "") : undefined);
    // Told to the month, a bound compares months.
    if (day !== undefined) { const a = day.slice(0, b.day.length); return holds(b.op, a < b.day ? -1 : a > b.day ? 1 : 0); }
  }
  const n = b.num === undefined ? undefined : numberOf(actual);
  return n !== undefined && holds(b.op, n - b.num!);
}

/** {gte: 1, lt: 5} as ">=1 <5", {contains: "서울"} as "~서울", {between: [1, 5]} as ">=1 <=5"; undefined when it is none of these. */
function boundsText(v: Obj): string | undefined {
  const keys = Object.keys(v);
  if (keys.length === 1) {
    const word = keys[0]!.replace(/^\$/, "").toLowerCase(), of = v[keys[0]!];
    if (["contains", "includes", "like"].includes(word) && typeof of === "string") { const text = of.replace(/^%+|%+$/g, "").trim(); return text === "" ? undefined : `~${text}`; }
    if (["ne", "neq", "not", "!="].includes(word) && scalar(of)) return `!=${String(of)}`;
    if (word === "between" && Array.isArray(of) && of.length === 2) return boundsText({ gte: of[0], lte: of[1] });
  }
  if (keys.length === 0 || !keys.every((k) => opOf(k) !== undefined && ["string", "number"].includes(typeof v[k]))) return undefined;
  const text = keys.map((k) => `${opOf(k)}${String(v[k])}`).join(" ");
  return boundsOf(text.toLowerCase()) ? text : undefined;
}

const scalar = (v: unknown): boolean => v === null || ["string", "number", "boolean"].includes(typeof v);

/**
 * What is wrong with a where filter, or undefined when it reads. A condition given as an object ({"contains": ...})
 * would match no row in silence, so it is named with the grammar.
 */
export function whereProblem(where: unknown): string | undefined {
  if (where === undefined || where === null) return undefined;
  if (!isObj(where)) return 'where must be an object: {"field": value | [values] | "~substring" | ">=100"}';
  for (const [key, v] of Object.entries(where)) {
    if (key === ORDER_KEY) {
      if (orderOf(where) === undefined) return 'where.order_by is a text: a field, then asc or desc, then how many rows to keep, e.g. {"order_by": "close desc 10"}';
      continue;
    }
    if (key === GROUP_KEY) {
      if (groupOf(where) === undefined) return 'where.group_by is a text: the field to group by, then what to reckon of which field (sum, mean, median, min, max, first, last, std), e.g. {"group_by": "itmsNm sum trPrc"}, {"group_by": "month(date) mean close, max high"}; the field alone counts the rows';
      continue;
    }
    if (key === CHANGES_KEY) {
      if (changesOf(where) === undefined) return 'where.changes is a text: the field whose changes are wanted, e.g. {"changes": "DATA_VALUE"}; of several names in one list {"changes": "rate by country"}';
      if (where[GROUP_KEY] !== undefined) return "where takes changes or group_by, not both: get the changes first, then group them in a second call";
      continue;
    }
    if (Array.isArray(v) ? v.every(scalar) : scalar(v) || (isObj(v) && boundsText(v) !== undefined)) continue;
    const between = isObj(v) && Array.isArray(v.between) && v.between.length === 2 ? v.between : [100, 200];
    return `where.${key} is ${Array.isArray(v) ? "a list with an object in it" : "an object"}; a condition is a value, a list of values, `
      + `"~substring" (for text that contains pdf: {"${key}": "~pdf"}) or a comparison (greater than: {"${key}": ">100"}; between: {"${key}": ">=${String(between[0])} <=${String(between[1])}"})`;
  }
  return undefined;
}

/**
 * The brands of Korean apartments the ministry's list writes in two or more ways, put into one (counted in 5,884 names of 63 districts, 2026-10:
 * 아이파크 99 and IPARK, I-PARK, I'PARK 20; e편한세상 80 and 이편한세상 26; SK뷰 4, SKVIEW 14, 에스케이뷰 11). "~아이파크" found none of 문수로2차IPARK1단지,
 * and an empty list reads as "no sale". Takes lower-case text.
 */
const BRANDS: ReadonlyArray<readonly [RegExp, string]> = [
  [/(?<![a-z])i['’\-\s]?park(?![a-z])/g, "아이파크"], [/(?:이|e\s*-?\s*)편한\s?세상/g, "e편한세상"], [/(?:sk|에스케이)\s*(?:view|뷰)/g, "sk뷰"],
  [/(?:s|에스)\s*-?\s*클래스/g, "s클래스"], [/케이씨씨/g, "kcc"], [/디엠씨/g, "dmc"], [/엘에이치/g, "lh"], [/지에스/g, "gs"], [/(?<![a-z])the\s*sharp(?![a-z])/g, "더샵"],
];
export const oneSpelling = (lower: string): string => BRANDS.reduce((s, [from, to]) => s.replace(from, to), lower);

/** Whether a cell meets a condition; case-insensitive, any option of a list may match. null is an empty cell or none: tables show both so. */
export function meets(cell: unknown, expected: unknown): boolean {
  const actual = cellText(cell), brand = oneSpelling(actual);
  // Not that: a list of such means none of them.
  const nots = (Array.isArray(expected) ? expected : [expected]).map((e) => /^\s*(?:!=|<>|!(?=~))\s*(.*)$/s.exec(isObj(e) ? boundsText(e) ?? "" : typeof e === "string" ? e : "")?.[1]);
  if (nots.every((n) => n !== undefined)) return nots.every((n) => !meets(cell, n));
  return (Array.isArray(expected) ? expected : [expected]).some((e) => {
    if (e === null && actual === "") return true;
    const want = (isObj(e) ? boundsText(e) ?? cellText(e) : String(e)).trim().toLowerCase();
    if (want.startsWith("~")) return actual.includes(want.slice(1)) || brand.includes(oneSpelling(want.slice(1)));
    if (actual === want || brand === oneSpelling(want)) return true;
    // A month or a day asked of dates, however the column writes them (20261205, a time): "2026-12" kept none of its days.
    if (/^\d{4}-\d{2}(?:-\d{2})?$/.test(want) && dayOf(unixOf(actual) ?? actual)?.startsWith(want.replace(/-/g, ""))) return true;
    const star = /^(\*|%(?=.*%$))?([^*]+?)([*%])?$/.exec(want);   // 2026-12-*, *서울*, %서울%
    if (star && (star[1] !== undefined || star[3] === "*")) {
      const part = star[2]!;
      if (star[3] === undefined ? actual.endsWith(part) : star[1] === undefined ? actual.startsWith(part) : actual.includes(part)) return true;
    }
    const bounds = boundsOf(want);
    return bounds !== null && bounds.every((b) => within(actual, b));
  });
}

/** Text conditions with a bound in them, one by one. */
const boundsIn = (expected: unknown): Bound[][] => (Array.isArray(expected) ? expected : [expected])
  .map((e) => boundsOf((isObj(e) ? boundsText(e) ?? "" : String(e)).trim().toLowerCase())).filter((b): b is Bound[] => b !== null);
const NOTHING = /^[-–—.·*]*$/;

/**
 * Cells that a comparison could not judge because they are neither a number nor a date ("1조 2,000억" for ">100"): such a
 * row is left out, and without a word that reads as "none is larger".
 */
export function notCompared<T>(rows: readonly T[], where: Obj, at: (row: T, field: string) => { value: unknown } | undefined): string | undefined {
  const said: string[] = [];
  for (const [field, want] of Object.entries(where)) {
    const bounds = isCondition(field) ? boundsIn(want) : [];
    if (bounds.length === 0) continue;
    const odd = rows.map((r) => cellText(at(r, field)?.value)).filter((t) => !NOTHING.test(t) && !meets(t, want)
      && !bounds.some((bs) => bs.every((b) => (b.day !== undefined && dayOf(t) !== undefined) || (b.num !== undefined && numberOf(t) !== undefined))));
    if (odd.length > 0) said.push(`${odd.length} of ${rows.length} rows have text in ${field} that is no plain number or date (e.g. "${odd[0]!.slice(0, 40)}"), so they could not be compared and are left out: that does not mean they do not fit`);
  }
  return said.length > 0 ? said.join("; ") : undefined;
}

export interface Order { field: string; desc: boolean; top?: number }
/** The order_by of a filter: "field", "field desc", "field desc 10", "-field 10". */
export function orderOf(where: Obj | undefined): Order | undefined {
  const raw = where?.[ORDER_KEY], one = isObj(raw) ? Object.entries(raw) : [];
  // ["close", "desc"] and {"close": "desc"} say the same.
  const given = Array.isArray(raw) && raw.length <= 3 && raw.every(scalar) ? raw.join(" ") : one.length === 1 && scalar(one[0]![1]) ? `${one[0]![0]} ${String(one[0]![1]).replace(/^-1$/, "desc").replace(/^1$/, "asc")}` : raw;
  if (typeof given !== "string") return undefined;
  const m = /^\s*(-?)(.+?)(?:[\s:]+(asc|desc|ascending|descending))?(?:[\s:]+(?:limit\s+)?(\d+))?\s*$/i.exec(given);
  if (!m || m[2]!.trim() === "") return undefined;
  return { field: m[2]!.trim(), desc: m[1] === "-" || /^desc/i.test(m[3] ?? ""), ...(m[4] !== undefined ? { top: Number(m[4]) } : {}) };
}
/** The names a filter asks the rows for, its order_by's field among them. */
export function namesOf(where: Obj): string[] {
  const o = orderOf(where), g = groupOf(where), c = changesOf(where);
  return [...new Set([...Object.keys(where).filter(isCondition), ...(c ? [c.field, ...(c.by !== undefined ? [c.by] : [])] : []), ...(g ? [...g.by.map((b) => b.field), ...g.of.map((x) => x.field)] : o ? [o.field] : [])])];
}

/** The rows in order, the first `top` of them; empty cells come last either way. Rows none of which has the field stay as they are. */
export function ordered<T>(rows: readonly T[], o: Order, at: (row: T, field: string) => { value: unknown } | undefined): T[] {
  if (!rows.some((r) => at(r, o.field) !== undefined)) return [...rows];
  const keyed = rows.map((row) => { const text = cellText(at(row, o.field)?.value); return { row, text, day: dayOf(text), num: numberOf(text) }; });
  const filled = keyed.filter((k) => k.text !== "");
  // One kind for the whole column: a compact date is a number too.
  const kind = filled.every((k) => k.num !== undefined) ? "num" : filled.every((k) => k.day !== undefined) ? "day" : "text";
  // A column mostly of numbers ("-" for none) is told by its numbers; what is no number goes last.
  const mostly = kind === "text" && filled.filter((k) => k.num !== undefined).length * 2 > filled.length ? "num" : kind;
  const empty = (k: (typeof keyed)[number]): boolean => (mostly === "text" ? k.text === "" : mostly === "num" ? k.num === undefined : k.day === undefined);
  const cmp = (a: (typeof keyed)[number], b: (typeof keyed)[number]): number =>
    mostly === "num" ? a.num! - b.num! : mostly === "day" ? (a.day! < b.day! ? -1 : a.day! > b.day! ? 1 : a.text < b.text ? -1 : a.text > b.text ? 1 : 0) : a.text.localeCompare(b.text);
  const full = keyed.filter((k) => !empty(k)).sort((a, b) => (o.desc ? cmp(b, a) : cmp(a, b)));
  const out = [...full, ...keyed.filter(empty)].map((k) => k.row);
  return o.top !== undefined ? out.slice(0, o.top) : out;
}

// ---- changes ---------------------------------------------------------------------------------------------------------

export interface Changes { field: string; by?: string }
/** The changes of a filter: "rate", or "rate by country" when one list holds several names. */
export function changesOf(where: Obj | undefined): Changes | undefined {
  const given = where?.[CHANGES_KEY];
  if (typeof given !== "string" || given.trim() === "") return undefined;
  const m = /^(.+?)\s+by\s+(.+)$/i.exec(given.trim());
  return m ? { field: m[1]!.trim(), by: m[2]!.trim() } : { field: given.trim() };
}

/** Whether a list goes back in time, by the first column whose day differs between its ends; a number is a time only in a column named so (a volume has ten digits too). */
function newestFirst<T>(rows: readonly T[], at: (row: T, field: string) => { value: unknown } | undefined): boolean {
  const first = rows[0], last = rows.at(-1);
  if (rows.length < 2 || !isObj(first)) return false;
  const ends = (k: string, read: (t: string) => string | undefined): [string, string] | undefined => {
    const a = read(cellText(at(first, k)?.value)), b = read(cellText(at(last!, k)?.value));
    return a !== undefined && b !== undefined && a !== b ? [a, b] : undefined;
  };
  const keys = Object.keys(first);
  const days = keys.map((k) => ends(k, dayOf)).find(Boolean) ?? keys.filter((k) => /time|date|^ts$|^t$/i.test(k)).map((k) => ends(k, unixOf)).find(Boolean);
  return days !== undefined && days[0] > days[1];
}
/**
 * The first row and each whose value is another than the one before it in time: a policy rate comes as 2,500 days alike.
 * A list with its newest row first is read from its end, so that the day of the change stays and not the last day before it.
 */
export function changed<T>(rows: readonly T[], c: Changes, at: (row: T, field: string) => { value: unknown } | undefined): T[] {
  if (!rows.some((r) => at(r, c.field) !== undefined)) return [...rows];
  const value = (r: T): string => { const t = cellText(at(r, c.field)?.value), n = numberOf(t); return n !== undefined ? String(n) : t; };
  const backwards = newestFirst(rows, at);
  const before = new Map<string, string>(), kept: T[] = [];
  for (const r of backwards ? [...rows].reverse() : rows) {
    const v = value(r), of = c.by === undefined ? "" : cellText(at(r, c.by)?.value);
    if (v === "" || before.get(of) === v) continue;
    before.set(of, v); kept.push(r);
  }
  return backwards ? kept.reverse() : kept;
}

// ---- groups ----------------------------------------------------------------------------------------------------------

type Reckon = "sum" | "mean" | "median" | "min" | "max" | "first" | "last" | "std";
const RECKON: Readonly<Record<string, Reckon>> = { sum: "sum", total: "sum", mean: "mean", avg: "mean", average: "mean", median: "median", min: "min", max: "max", first: "first", last: "last", std: "std", stdev: "std" };
type Span = "year" | "quarter" | "month" | "week" | "weekday" | "day" | "hour";
/** first, last and std are names of columns too (last: a ticker's price): they reckon only before the name of a field. */
const PLAIN = "sum|total|mean|avg|average|median|min|max|count", WORDS = `(?:(?:${PLAIN})(?:[\\s,]|$)|(?:first|last|stdev|std)\\s+(?!(?:${PLAIN})\\b)[^\\s,])`;
const HEAD = new RegExp(`^(.*?)(?:[\\s,:]+(?=${WORDS})(.*))?$`, "is"), PARTS = new RegExp(`,|\\s+(?=${WORDS})`, "i");
const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
/** The year, quarter, month, week (its Monday), weekday, day or hour a cell falls in; null when it is no date. */
function spanOf(span: Span, text: string): string | null {
  const unix = unixOf(text), day = dayOf(unix ?? text);
  if (day === undefined) return null;
  const y = day.slice(0, 4), m = day.slice(4, 6), d = day.slice(6, 8);
  if (span === "year") return y;
  if (span === "quarter") return `${y}-Q${Math.ceil(Number(m) / 3)}`;
  if (span === "month") return `${y}-${m}`;
  if (d === "") return null;
  if (span === "day") return `${y}-${m}-${d}`;
  if (span === "hour") { const h = /^\S{8,10}[t\s]+(\d{2})/.exec(unix ?? text)?.[1]; return h === undefined ? null : h; }
  const at = Date.UTC(Number(y), Number(m) - 1, Number(d)), w = new Date(at).getUTCDay();
  return span === "weekday" ? WEEKDAYS[w]! : new Date(at - ((w + 6) % 7) * 864e5).toISOString().slice(0, 10);
}
export interface Group { by: Array<{ field: string; span?: Span }>; of: Array<{ how: Reckon; field: string }> }

/** The group_by of a filter: "name", "name sum amount", "name, size mean price, max price", "month(date) sum volume"; or {by, sum, mean, ...}. */
export function groupOf(where: Obj | undefined): Group | undefined {
  const raw = where?.[GROUP_KEY];
  const given = isObj(raw) ? asText(raw) : raw;
  if (typeof given !== "string") return undefined;
  // "sum(amount)" reads as "sum amount"; year(...) and month(...) stay.
  const text = given.replace(/\b(sum|total|mean|avg|average|median|min|max|count|first|last|stdev|std)\s*\(\s*([^()]*?)\s*\)/gi, "$1 $2").trim();
  const m = HEAD.exec(text)!;
  const by = m[1]!.split(",").map((f) => f.trim()).filter(Boolean).map((f) => {
    const span = /^(year|quarter|month|weekday|week|day|hour)\s*\(\s*(.+?)\s*\)$/i.exec(f);
    return span ? { field: span[2]!, span: span[1]!.toLowerCase() as Span } : { field: f };
  });
  if (by.length === 0) return undefined;
  const of: Group["of"] = [];
  let how: Reckon | undefined;
  // "count mean price median price" is three things: read as one, only the count came, and "apt: count, mean price" grouped nothing.
  for (const part of (m[2] ?? "").split(PARTS).map((p) => p.trim()).filter(Boolean)) {
    const word = /^(\w+)(?:\s+(.+))?$/.exec(part), named = word ? word[1]!.toLowerCase() : "";
    if (named === "count") continue;   // the rows are counted anyway
    if (RECKON[named] !== undefined) how = RECKON[named];
    const field = RECKON[named] !== undefined ? word![2]?.trim() : part;
    if (how === undefined || !field) return undefined;
    of.push({ how, field });
  }
  return { by, of };
}
/** {by: "name", sum: "amount", mean: ["price"]} as the text. */
function asText(v: Obj): string | undefined {
  const names = (x: unknown): string => (Array.isArray(x) ? x.map(String).join(", ") : String(x));
  const by = v.by ?? v.field ?? v.fields, rest = Object.entries(v).filter(([k]) => !["by", "field", "fields"].includes(k));
  if (by === undefined || rest.some(([k]) => k !== "count" && RECKON[k.toLowerCase()] === undefined)) return undefined;
  return [names(by), rest.filter(([k]) => k !== "count").map(([k, x]) => `${k} ${names(x)}`).join(", ")].filter(Boolean).join(" ");
}

/** How many rows had no number to add up or average, by field: a sum over fewer rows than the group has looks like the whole. */
export function notCounted<T>(rows: readonly T[], g: Group, at: (row: T, field: string) => { value: unknown } | undefined): string | undefined {
  const said = [...new Set(g.of.map((x) => x.field))].flatMap((field) => {
    const n = rows.filter((r) => numberOf(cellText(at(r, field)?.value)) === undefined).length;
    return n > 0 ? [`${field}: ${n} of ${rows.length} rows`] : [];
  });
  return said.length > 0 ? `no number there, so not in what was reckoned (rows counts them): ${said.join("; ")}` : undefined;
}

const near = (n: number): number => Number(n.toPrecision(12));
function reckon(how: Reckon, v: number[]): number | null {
  if (v.length === 0) return null;
  if (how === "first") return v[0]!;
  if (how === "last") return v.at(-1)!;
  if (how === "std") { const mean = v.reduce((a, b) => a + b, 0) / v.length; return v.length < 2 ? null : near(Math.sqrt(v.reduce((a, b) => a + (b - mean) ** 2, 0) / (v.length - 1))); }
  if (how === "min" || how === "max") return v.reduce((a, b) => ((how === "max" ? b > a : b < a) ? b : a));
  if (how === "median") { const s = [...v].sort((a, b) => a - b), h = s.length >> 1; return near(s.length % 2 === 1 ? s[h]! : (s[h - 1]! + s[h]!) / 2); }
  const sum = v.reduce((a, b) => a + b, 0);
  return near(how === "sum" ? sum : sum / v.length);
}

/** One row per group: its fields, how many rows it had, and what was asked of them; the largest first, months in time. Undefined when no row has a field to group by. */
export function grouped<T>(rows: readonly T[], g: Group, at: (row: T, field: string) => { value: unknown } | undefined): Obj[] | undefined {
  if (rows.length > 0 && !g.by.some((b) => rows.some((r) => at(r, b.field) !== undefined))) return undefined;
  const groups = new Map<string, { head: unknown[]; rows: number; v: number[][] }>();
  for (const row of newestFirst(rows, at) ? [...rows].reverse() : rows) {   // first and last are told in time
    const head = g.by.map(({ field, span }) => {
      const value = at(row, field)?.value;
      if (span === undefined) return value ?? null;
      return spanOf(span, cellText(value));
    });
    const key = JSON.stringify(head.map(cellText));
    let e = groups.get(key);
    if (e === undefined) groups.set(key, e = { head, rows: 0, v: g.of.map(() => []) });
    e.rows++;
    g.of.forEach(({ field }, i) => { const n = numberOf(cellText(at(row, field)?.value)); if (n !== undefined) e.v[i]!.push(n); });
  }
  const names = g.by.map((b) => (b.span === undefined ? b.field : `${b.span}_${b.field}`));
  const out = [...groups.values()].map((e) => ({
    ...Object.fromEntries(names.map((n, i) => [n, e.head[i]])), rows: e.rows, ...Object.fromEntries(g.of.map(({ how, field }, i) => [`${how}_${field}`, reckon(how, e.v[i]!)])),
  }) as Obj);
  const inTime = g.by.some((b) => b.span !== undefined), first = g.of[0] ? `${g.of[0].how}_${g.of[0].field}` : "rows";
  const week = names[g.by.findIndex((b) => b.span === "weekday")];
  if (week !== undefined) { const at = (r: Obj): number => { const i = WEEKDAYS.indexOf(String(r[week])); return i < 0 ? 9 : (i + 6) % 7; }; return out.sort((a, b) => at(a) - at(b)); }
  return ordered(out, inTime ? { field: names[g.by.findIndex((b) => b.span !== undefined)]!, desc: false } : { field: first, desc: true }, (r, k) => ({ value: r[k] }));
}
/** The order asked for, in the names a grouped row has: "trPrc" is its sum_trPrc, "count" its rows. */
export function orderInGroups(o: Order, g: Group): Order {
  const names = [...g.by.map((b) => (b.span === undefined ? b.field : `${b.span}_${b.field}`)), "rows", ...g.of.map((x) => `${x.how}_${x.field}`)];
  if (names.includes(o.field)) return o;
  const same = o.field.toLowerCase().replace(/[\s()_]+/g, "");
  const field = names.find((n) => n.toLowerCase().replace(/_/g, "") === same) ?? (/^(?:count|n|cnt)$/i.test(o.field) ? "rows" : undefined)
    ?? g.of.map((x) => (x.field === o.field ? `${x.how}_${x.field}` : undefined)).find(Boolean) ?? g.by.map((b, i) => (b.field === o.field ? names[i] : undefined)).find(Boolean);
  return field === undefined ? o : { ...o, field };
}
