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
const NAMED: Readonly<Record<string, Op>> = { gt: ">", gte: ">=", ge: ">=", lt: "<", lte: "<=", le: "<=", min: ">=", max: "<=", ">": ">", ">=": ">=", "<": "<", "<=": "<=" };
const opOf = (k: string): Op | undefined => NAMED[k.replace(/^\$/, "").toLowerCase()];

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

const parsed = new Map<string, Bound[] | null>();
/** The bounds a text condition states, or null when it is an ordinary value. */
function boundsOf(text: string): Bound[] | null {
  const known = parsed.get(text);
  if (known !== undefined) return known;
  let out: Bound[] | null = null;
  if (/^[<>]/.test(text)) {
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
    const day = dayOf(actual);
    // Told to the month, a bound compares months.
    if (day !== undefined) { const a = day.slice(0, b.day.length); return holds(b.op, a < b.day ? -1 : a > b.day ? 1 : 0); }
  }
  const n = b.num === undefined ? undefined : numberOf(actual);
  return n !== undefined && holds(b.op, n - b.num!);
}

/** {gte: 1, lt: 5} as ">=1 <5"; undefined when it is not only such operators. */
function boundsText(v: Obj): string | undefined {
  const keys = Object.keys(v);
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
      if (typeof v !== "string" || orderOf(where) === undefined) return 'where.order_by is a text: a field, then asc or desc, then how many rows to keep, e.g. {"order_by": "close desc 10"}';
      continue;
    }
    if (key === GROUP_KEY) {
      if (groupOf(where) === undefined) return 'where.group_by is a text: the field to group by, then what to reckon of which field (sum, mean, median, min, max), e.g. {"group_by": "itmsNm sum trPrc"}, {"group_by": "month(date) mean close, max high"}; the field alone counts the rows';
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

/** Whether a cell meets a condition; case-insensitive, any option of a list may match. */
export function meets(cell: unknown, expected: unknown): boolean {
  const actual = cellText(cell);
  return (Array.isArray(expected) ? expected : [expected]).some((e) => {
    const want = (isObj(e) ? boundsText(e) ?? cellText(e) : String(e)).trim().toLowerCase();
    if (want.startsWith("~")) return actual.includes(want.slice(1));
    if (actual === want) return true;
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
  const given = where?.[ORDER_KEY];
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

/**
 * The first row and each whose value is another than the one before it in time: a policy rate comes as 2,500 days alike.
 * A list with its newest row first is read from its end, so that the day of the change stays and not the last day before it.
 */
export function changed<T>(rows: readonly T[], c: Changes, at: (row: T, field: string) => { value: unknown } | undefined): T[] {
  if (!rows.some((r) => at(r, c.field) !== undefined)) return [...rows];
  const value = (r: T): string => { const t = cellText(at(r, c.field)?.value), n = numberOf(t); return n !== undefined ? String(n) : t; };
  const first = rows[0]!, last = rows.at(-1)!, days = isObj(first) ? Object.keys(first).map((k) => [dayOf(cellText(at(first, k)?.value)), dayOf(cellText(at(last, k)?.value))]).find(([a, b]) => a !== undefined && b !== undefined && a !== b) : undefined;
  const newestFirst = days !== undefined && days[0]! > days[1]!;
  const before = new Map<string, string>(), kept: T[] = [];
  for (const r of newestFirst ? [...rows].reverse() : rows) {
    const v = value(r), of = c.by === undefined ? "" : cellText(at(r, c.by)?.value);
    if (v === "" || before.get(of) === v) continue;
    before.set(of, v); kept.push(r);
  }
  return newestFirst ? kept.reverse() : kept;
}

// ---- groups ----------------------------------------------------------------------------------------------------------

type Reckon = "sum" | "mean" | "median" | "min" | "max";
const RECKON: Readonly<Record<string, Reckon>> = { sum: "sum", total: "sum", mean: "mean", avg: "mean", average: "mean", median: "median", min: "min", max: "max" };
type Span = "year" | "month" | "day";
export interface Group { by: Array<{ field: string; span?: Span }>; of: Array<{ how: Reckon; field: string }> }

/** The group_by of a filter: "name", "name sum amount", "name, size mean price, max price", "month(date) sum volume"; or {by, sum, mean, ...}. */
export function groupOf(where: Obj | undefined): Group | undefined {
  const raw = where?.[GROUP_KEY];
  const given = isObj(raw) ? asText(raw) : raw;
  if (typeof given !== "string") return undefined;
  // "sum(amount)" reads as "sum amount"; year(...) and month(...) stay.
  const text = given.replace(/\b(sum|total|mean|avg|average|median|min|max|count)\s*\(\s*([^()]*?)\s*\)/gi, "$1 $2").trim();
  const m = /^(.*?)(?:[\s,:]+(?=(?:sum|total|mean|avg|average|median|min|max|count)(?:\s|$))(.*))?$/is.exec(text)!;
  const by = m[1]!.split(",").map((f) => f.trim()).filter(Boolean).map((f) => {
    const span = /^(year|month|day)\s*\(\s*(.+?)\s*\)$/i.exec(f);
    return span ? { field: span[2]!, span: span[1]!.toLowerCase() as Span } : { field: f };
  });
  if (by.length === 0) return undefined;
  const of: Group["of"] = [];
  let how: Reckon | undefined;
  for (const part of (m[2] ?? "").split(",").map((p) => p.trim()).filter(Boolean)) {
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
  if (how === "min" || how === "max") return v.reduce((a, b) => ((how === "max" ? b > a : b < a) ? b : a));
  if (how === "median") { const s = [...v].sort((a, b) => a - b), h = s.length >> 1; return near(s.length % 2 === 1 ? s[h]! : (s[h - 1]! + s[h]!) / 2); }
  const sum = v.reduce((a, b) => a + b, 0);
  return near(how === "sum" ? sum : sum / v.length);
}

/** One row per group: its fields, how many rows it had, and what was asked of them; the largest first, months in time. Undefined when no row has a field to group by. */
export function grouped<T>(rows: readonly T[], g: Group, at: (row: T, field: string) => { value: unknown } | undefined): Obj[] | undefined {
  if (rows.length > 0 && !g.by.some((b) => rows.some((r) => at(r, b.field) !== undefined))) return undefined;
  const groups = new Map<string, { head: unknown[]; rows: number; v: number[][] }>();
  for (const row of rows) {
    const head = g.by.map(({ field, span }) => {
      const value = at(row, field)?.value;
      if (span === undefined) return value ?? null;
      const day = dayOf(cellText(value));
      return day === undefined ? null : span === "year" ? day.slice(0, 4) : span === "month" ? `${day.slice(0, 4)}-${day.slice(4, 6)}` : `${day.slice(0, 4)}-${day.slice(4, 6)}-${day.slice(6, 8)}`;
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
