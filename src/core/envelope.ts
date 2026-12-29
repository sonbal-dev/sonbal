/**
 * Response rendering: turns a tool result envelope into the text the AI sees.
 *
 * The main collection of `data` (the biggest list / big dict, or the lines of a text body) can be filtered
 * (`where`), projected (`fields`), paged (`offset`) and shown as a compact table (`fmt`). When it does not fit,
 * whole items are returned and `page.next_offset` says how to continue, so nothing is cut mid-item. A document
 * (`paging: "chars"`, read_url) is paged by characters at paragraph breaks instead. Redaction runs last, on the
 * rendered text.
 *
 * Size budget: Claude Code moves text tool results above ~50,000 characters into a file, and claude.ai connectors
 * accept up to ~150,000. The default stays inline-safe; nothing ever exceeds the hard cap.
 */
import { changed, CHANGES_KEY, changesOf, GROUP_KEY, grouped, groupOf, isCondition, meets, namesOf, notCompared, notCounted, ORDER_KEY, ordered, orderInGroups, orderOf } from "./where.js";
import { PART_OF, SonbalError, type Envelope, type PartOf, type ViewOptions } from "./types.js";
import { numbersOf } from "./numbers.js";
import { rowsInText } from "./text-rows.js";
import type { Redactor } from "./redact.js";

export const DEFAULT_MAX_CHARS = 45_000;
export const HARD_MAX_CHARS = 140_000;
const MIN_CHARS = 2_000;
const MIN_LIST = 4; // a list with at least this many items is a collection
const MIN_DICT_COLLECTION = 20; // a dict with at least this many keys is a collection (e.g. SDMX observations)
const TEXT_LINES_AS_ROWS = 20; // text with at least this many lines (CSV, logs) is paged by lines
const MAX_DEPTH = 5;

type Path = Array<string | number>;
type Obj = Record<string, unknown>;

export const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const dumps = (v: unknown): string => JSON.stringify(v) ?? "null";

function isCollection(v: unknown): boolean {
  return (Array.isArray(v) && v.length >= MIN_LIST) || (isObj(v) && Object.keys(v).length >= MIN_DICT_COLLECTION);
}

/** Path to the biggest collection up to 5 levels deep; small wrapper lists like [meta, rows] are looked through. */
function findMain(data: unknown): Path | null {
  const cands: Array<{ size: number; path: Path }> = [];
  const walk = (obj: unknown, path: Path, depth: number): void => {
    if (isCollection(obj)) cands.push({ size: dumps(obj).length, path });
    if (depth >= MAX_DEPTH) return;
    if (isObj(obj)) {
      for (const [k, v] of Object.entries(obj)) if (typeof v === "object" && v !== null) walk(v, [...path, k], depth + 1);
    } else if (Array.isArray(obj) && obj.length < MIN_LIST) {
      // items of a real list are rows: do not look inside them
      obj.forEach((v, i) => {
        if (typeof v === "object" && v !== null) walk(v, [...path, i], depth + 1);
      });
    }
  };
  walk(data, [], 0);
  if (cands.length === 0) return Array.isArray(data) && data.length > 0 ? [] : null;
  let best = cands.reduce((a, b) => (b.size > a.size ? b : a));
  // prefer an inner collection that carries most of the bytes (e.g. a record dict wrapping one big list)
  for (;;) {
    const cur = best;
    const inner = cands.filter(
      (c) => c.path.length > cur.path.length && cur.path.every((p, i) => c.path[i] === p) && c.size >= cur.size * 0.5,
    );
    if (inner.length === 0) return cur.path;
    best = inner.reduce((a, b) => (b.size > a.size ? b : a));
  }
}

/** Whether a row of some list of records inside `data` (up to MAX_DEPTH levels) has one of the keys. */
/** A field of a row: its own key, or a dotted path into nested records ("result.phases"); undefined when absent. */
function fieldAt(row: Obj, k: string): { value: unknown } | undefined {
  if (k in row) return { value: row[k] };
  if (!k.includes(".")) return undefined;
  let v: unknown = row;
  for (const part of k.split(".")) {
    if (!isObj(v) || !(part in v)) return undefined;
    v = v[part];
  }
  return { value: v };
}
const hasField = (row: Obj, k: string): boolean => fieldAt(row, k) !== undefined;
/** The row cut to the fields it has; a dotted field keeps its path as its key. */
function project(row: Obj, fields: readonly string[]): Obj {
  const out: Obj = {};
  for (const k of fields) { const f = fieldAt(row, k); if (f) out[k] = f.value; }
  return out;
}
/** The fields no row has: a misspelt or absent name is said, never dropped in silence. */
function missingFields(rows: readonly unknown[], fields: readonly string[]): string[] {
  return fields.filter((k) => !rows.some((r) => isObj(r) && hasField(r, k)));
}

/**
 * A field written with the way to its list (data.quotes.timestamp, or quotes.timestamp for a list inside data) as the
 * rows there name it (timestamp). Only when such a list has it; any other name stays as given.
 */
function inItsRows(fields: string[] | undefined, data: unknown): string[] | undefined {
  if (fields === undefined || !fields.some((k) => k.includes(".")) || !isObj(data)) return fields;
  const starts: Obj[] = [data, ...Object.values(data).filter(isObj)];
  const own = (k: string): string => {
    const parts = k.split(".");
    if (parts.length < 2 || hasField(data, k)) return k;
    for (const start of starts) {
      let at: unknown = start;
      for (let i = 0; i < parts.length - 1 && isObj(at); i++) {
        at = at[parts[i]!];
        if (!Array.isArray(at)) continue;
        const rest = parts.slice(i + 1).join(".");
        if (at.some((r) => isObj(r) && hasField(r, rest)) && !at.some((r) => isObj(r) && hasField(r, k))) return rest;
      }
    }
    return k;
  };
  return fields.map(own);
}

/** How many rows are looked through for where an absent name does stand, and how deep. */
const LOOK_ROWS = 200, LOOK_DEPTH = 4;
/** Where an absent field does stand in the rows' nested records: {"cause": "result.cause"}; undefined when nowhere. */
function standsAt(rows: readonly unknown[], absent: readonly string[]): Record<string, string> | undefined {
  const out: Record<string, string> = {};
  const walk = (o: Obj, at: string, depth: number, want: string): string | undefined => {
    for (const k of Object.keys(o)) if (at !== "" && k.toLowerCase() === want && !k.includes(".")) return `${at}.${k}`;
    if (depth < LOOK_DEPTH) {
      for (const [k, v] of Object.entries(o)) {
        const found = isObj(v) && !k.includes(".") ? walk(v, at === "" ? k : `${at}.${k}`, depth + 1, want) : undefined;
        if (found !== undefined) return found;
      }
    }
    return undefined;
  };
  for (const name of absent) {
    for (const row of rows.slice(0, LOOK_ROWS)) {
      const found = isObj(row) ? walk(row, "", 1, name.toLowerCase()) : undefined;
      if (found !== undefined) { out[name] = found; break; }
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/** What to say of the names no row has: fields of `fields`, conditions of `where` (which then match nothing). */
const DATE_NAME = /^(?:date|time|datetime|timestamp|ts|period|period_end|open_?time|funding_?time|time_period|prd_de|year)$/i;
/** The column that tells the rows apart in time, when `fields` leaves it out: the rows then cannot be dated ("no period end is given"). */
function dateLeftOut(rows: readonly unknown[], fields: readonly string[] | undefined): Obj {
  const first = rows[0], second = rows[1];
  if (!fields || !isObj(first) || !isObj(second)) return {};
  const names = Object.keys(first).filter((k) => DATE_NAME.test(k));
  const name = names.find((k) => first[k] !== second[k]);
  return name === undefined || names.some((k) => fields.includes(k)) || !fields.some((k) => hasField(first, k)) ? {} : { date_left_out: `${name}: add it to fields to see which date each row is of` };
}

function absentNames(rows: readonly unknown[], fields: readonly string[] | undefined, where: Record<string, unknown> | undefined): Obj {
  if (rows.length === 0) return {};
  const f = fields ? missingFields(rows, fields) : [], w = where ? missingFields(rows, namesOf(where)) : [];
  const at = standsAt(rows, [...new Set([...f, ...w])]);
  return { ...(f.length > 0 ? { missing_fields: f } : {}), ...(w.length > 0 ? { missing_where: w } : {}), ...(at ? { use_instead: at } : {}), ...dateLeftOut(rows, fields) };
}

function rowsHaveAny(data: unknown, keys: string[]): boolean {
  const walk = (obj: unknown, depth: number): boolean => {
    if (Array.isArray(obj)) {
      if (obj.some((r) => isObj(r) && keys.some((k) => hasField(r, k)))) return true;
      return depth < MAX_DEPTH && obj.some((v) => typeof v === "object" && v !== null && walk(v, depth + 1));
    }
    if (depth >= MAX_DEPTH || !isObj(obj)) return false;
    return Object.values(obj).some((v) => typeof v === "object" && v !== null && walk(v, depth + 1));
  };
  return walk(data, 0);
}

/** Path to the non-empty array of records with the most JSON text, up to MAX_DEPTH levels deep; null when none. */
export function largestRecordList(data: unknown): Path | null {
  let best: { size: number; path: Path } | null = null;
  const walk = (obj: unknown, path: Path, depth: number): void => {
    if (Array.isArray(obj) && obj.length > 0 && obj.every(isObj)) {
      const size = dumps(obj).length;
      if (!best || size > best.size) best = { size, path };
      return;   // rows: do not look inside them
    }
    if (depth >= MAX_DEPTH || !isObj(obj)) return;
    for (const [k, v] of Object.entries(obj)) if (typeof v === "object" && v !== null) walk(v, [...path, k], depth + 1);
  };
  walk(data, [], 0);
  return (best as { path: Path } | null)?.path ?? null;
}

export function getAt(obj: unknown, path: Path): unknown {
  let cur = obj;
  for (const k of path) cur = (cur as Record<string | number, unknown>)[k];
  return cur;
}

/** A copy of `obj` with `value` at `path` (objects and arrays on the way are copied, never changed). */
export function putAt(obj: unknown, path: Path, value: unknown): unknown {
  if (path.length === 0) return value;
  const [head, ...tail] = path as [string | number, ...Array<string | number>];
  const child = putAt((obj as Record<string | number, unknown>)[head], tail, value);
  if (Array.isArray(obj)) {
    const copy = [...obj];
    copy[head as number] = child;
    return copy;
  }
  return { ...(obj as Obj), [head]: child };
}

const pathStr = (path: Path): string => "data" + path.map((p) => (typeof p === "number" ? `[${p}]` : `['${p}']`)).join("");

/** The rows a where filter keeps, in its order. */
const TEXT_NOT_NARROWED = "this answer is text, so where and fields were NOT applied to it";
/** Whether a row meets every condition of a where filter (its order aside). */
export function meetsWhere(row: unknown, where: Record<string, unknown>): boolean {
  return isObj(row) && Object.entries(where).every(([k, want]) => !isCondition(k) || meets(fieldAt(row, k)?.value, want));
}
/** From how many rows on, and with one change in how many at most, a column counts as one that mostly stands still. */
const STILL_ROWS = 100, STILL_SHARE = 20;
/** The columns to keep: none are picked of grouped rows, whose columns are what was asked to be reckoned. */
const columnsOf = (fields: string[] | undefined, where: Obj | undefined): string[] | undefined => (fields && fields.length > 0 && groupOf(where) === undefined ? fields : undefined);
export function filtered(rows: readonly unknown[], where: Obj): unknown[] {
  const conditions = Object.keys(where).filter(isCondition);
  // A dotted key reaches into nested records, as fields does ("session.client"); a key the row has as it is wins.
  const met = conditions.length === 0 ? [...rows] : rows.filter((row) => meetsWhere(row, where));
  const order = orderOf(where), group = groupOf(where), changes = changesOf(where), cell = (row: unknown, k: string) => (isObj(row) ? fieldAt(row, k) : undefined);
  const kept = changes ? changed(met, changes, cell) : met;
  const groups = group ? grouped(kept, group, cell) : undefined;
  if (groups) return order ? ordered(groups, orderInGroups(order, group!), cell) : groups;
  return order ? ordered(kept, order, cell) : kept;
}
/** What of the rows a filter could not judge or reckon with. */
function unread(rows: readonly unknown[], where: Obj): Obj {
  const cell = (row: unknown, k: string) => (isObj(row) ? fieldAt(row, k) : undefined), group = groupOf(where);
  const compared = notCompared(rows, where, cell), counted = group ? notCounted(rows.filter((r) => meetsWhere(r, where)), group, cell) : undefined;
  return { ...(compared !== undefined ? { not_compared: compared } : {}), ...(counted !== undefined ? { not_counted: counted } : {}) };
}
/** A filter on the first 100 of 4,026 rows finds what is among those: "none" is then no answer to the question asked. */
/** Names providers give the number of rows there are in all, beside the rows they sent. */
const COUNT_KEY = /^(?:list_?)?total_?(?:count|cnt|rows|records|elements|results)$/i;
/** An answer that says itself that it holds only some of its rows, from a connector that does not declare where it says so. */
function ofItsOwnCount(data: unknown, rows: unknown[]): PartOf | undefined {
  const here = rows.length;
  let total: number | undefined;
  const look = (v: unknown, depth: number): void => {
    if (total !== undefined || depth > 5 || v === rows) return;   // a row's own count is not the answer's
    if (Array.isArray(v)) { if (v.length <= 3) for (const x of v) look(x, depth + 1); return; }
    if (!isObj(v)) return;
    const beside = Object.values(v).includes(rows);   // a bare "total" is the rows' count only beside them
    for (const [k, x] of Object.entries(v)) {
      if ((COUNT_KEY.test(k) || (beside && k === "total")) && (typeof x === "number" || (typeof x === "string" && /^\d+$/.test(x)))) { total = Number(x); return; }
      if (typeof x === "object") look(x, depth + 1);
    }
  };
  look(data, 0);
  return total !== undefined && total > here && here > 0 ? { here, total, rest: "ask for the next rows with this tool's or API's own page, cursor or row-number arguments (describe names them), or for all rows in one call if it allows it" } : undefined;
}

/** Of how many of the provider's rows these are some; undefined when they are all, or nothing says so. */
function partOf(env: Envelope, rows: unknown[]): PartOf | undefined {
  if (isObj(env.pages)) return undefined;   // its own report says how far it was read
  const said = (env as { [PART_OF]?: PartOf | null })[PART_OF];
  return said === null ? undefined : said ?? ofItsOwnCount(env.data, rows);
}
/** Said without a filter too: 5 of 2,881 prices of a day were told as "all 5 rows", total 5. */
function notAll(env: Envelope, rows: unknown[]): Obj {
  const part = typeof env.endpoint === "string" ? partOf(env, rows) : undefined;
  return part === undefined ? {} : { not_all: `${part.total !== undefined ? `these are ${part.here} of the ${part.total} rows the provider has` : `these are ${part.here} rows, and the provider may have more`}: ${part.rest}` };
}
function partNote(env: Envelope, where: Obj, left: number, rows: unknown[]): Obj {
  const part = partOf(env, rows);
  if (part === undefined) return {};
  const others = part.total !== undefined ? `NOT at the other ${part.total - part.here} the provider has` : "NOT at any the provider has beyond them";
  return { where_note: `where${groupOf(where) ? " and its groups" : changesOf(where) ? " and its changes" : orderOf(where) ? " and its order" : ""} looked at the ${part.here} rows of this one call only, ${others}${left === 0 ? ', so this does not mean "none"' : ""}: ${part.rest}` };
}
/** An order among the rows of the pages fetched so far is not the order of all. */
const orderNote = (env: Envelope, where: Obj): Obj =>
  (orderOf(where) || groupOf(where) || changesOf(where)) && isObj(env.pages) && env.pages.complete === false ? { order_note: groupOf(where) ? "the groups are of the rows fetched, not of all the provider has: call with all: true (or a higher max_pages)" : "ordered among the rows fetched, not all the provider has: call with all: true (or a higher max_pages)" } : {};

/** Largest n in [0, max] with ok(n) true, assuming ok is monotone (true then false). */
function largest(max: number, ok: (n: number) => boolean): number {
  if (ok(max)) return max;
  let lo = 0;
  let hi = max;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (ok(mid)) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

/** Whether a list or a record stands at the path. A tool names its list even when the picked fields left it out, or the provider's answer has none. */
function stands(data: unknown, path: ReadonlyArray<string | number>): boolean {
  let at: unknown = data;
  for (const k of path) { if (at === null || typeof at !== "object") return false; at = (at as Record<string | number, unknown>)[k]; }
  return at !== null && typeof at === "object";
}

/** The path of the collection view options act on: the caller's own, else the size-based guess, adjusted for fields / where. */
function locate(
  data: unknown, given: ReadonlyArray<string | number> | undefined, fields: string[] | undefined, where: Record<string, unknown> | undefined,
): Path | null {
  const main = given !== undefined && stands(data, given) ? given : undefined;
  let path = main !== undefined && data !== undefined && data !== null ? [...main] : data !== undefined && data !== null ? findMain(data) : null;
  // An answer's `rows` is its list, also when it holds one or two: a longer list inside a row (the 중개사 of one 매물) was
  // paged in its place, and which of the two it was changed from call to call.
  if (main === undefined && path !== null && path[0] === "rows" && typeof path[1] === "number" && isObj(data) && (data.rows as unknown[]).every(isObj)) path = ["rows"];
  // fields / where are about rows: when the main collection is one wide record inside a short list of records
  // (e.g. a one-market ticker), the list is the collection, not that record's keys.
  if (path !== null && path.length > 0 && (fields || where) && typeof path[path.length - 1] === "number") {
    const parent = getAt(data, path.slice(0, -1));
    if (Array.isArray(parent) && parent.every(isObj)) path = path.slice(0, -1);
  }
  // With no list big enough to page, fields / where still apply to the largest list of records (a one-row answer).
  if (path === null && (fields || where) && data !== undefined && data !== null) path = largestRecordList(data);
  // A dictionary of column names beside the rows (meta.labels) has the fields too: the rows are what they are for.
  if (path !== null && fields && main === undefined && isObj(getAt(data, path))) {
    const list = largestRecordList(data), at = path;
    const rows = list === null ? undefined : getAt(data, list);
    const inside = list !== null && at.every((p, i) => list[i] === p);
    if (list !== null && !inside && Array.isArray(rows) && fields.every((k) => rows.some((r) => isObj(r) && hasField(r, k)))) path = list;
  }
  // A wide record chosen as the collection (its keys outweigh a short list inside it) while the fields name keys of
  // that list's rows, not of the record: the list is what the fields are for.
  if (path !== null && fields) {
    const coll = getAt(data, path);
    if (isObj(coll) && !fields.some((k) => hasField(coll, k))) {
      const list = largestRecordList(coll);
      const rows = list === null ? undefined : getAt(coll, list);
      if (list !== null && Array.isArray(rows) && rows.some((r) => isObj(r) && fields.some((k) => hasField(r, k)))) path = [...path, ...list];
    }
  }
  // A list nested in the rows of a short list (each 매물 carries its other 중개사' copies) can outweigh it, while the
  // fields name keys of the outer rows: the nearest enclosing list whose rows have them is the one meant.
  if (path !== null && fields) {
    const has = (v: unknown) => Array.isArray(v) && v.some((r) => isObj(r) && fields.some((k) => hasField(r, k)));
    if (!has(getAt(data, path))) {
      for (let n = path.length - 1; n >= 0; n--) {
        if (has(getAt(data, path.slice(0, n)))) { path = path.slice(0, n); break; }
      }
      // No enclosing list either: the fields may be those of another list, beside a longer one of plain texts.
      if (!has(getAt(data, path))) {
        const other = largestRecordList(data);
        if (other !== null && has(getAt(data, other))) path = other;
      }
    }
  }
  // An answer of several lists (sizes beside pyeongs): fields that are the row keys of another one mean that one, not
  // the largest, whose every row came back empty.
  if (path !== null && fields && main === undefined && isObj(data)) {
    const has = (v: unknown) => Array.isArray(v) && v.some((r) => isObj(r) && fields.some((k) => hasField(r, k)));
    const chosen = getAt(data, path);
    if (!has(chosen) && !(isObj(chosen) && fields.some((k) => hasField(chosen, k)))) {
      const other = Object.keys(data).filter((k) => has(data[k]));
      if (other.length === 1) path = [other[0]!];
    }
  }
  return path;
}

/** A where that left nothing because it asked for equal where the rows only contain the words: the condition to use. */
function containsHint(rows: readonly unknown[], where: Record<string, unknown> | undefined, left: number): Obj {
  if (!where || left > 0) return {};
  const loose = Object.fromEntries(Object.entries(where).map(([k, v]) => [k, isCondition(k) && typeof v === "string" && v.trim() !== "" && !v.trim().startsWith("~") ? `~${v.trim()}` : v]));
  if (JSON.stringify(loose) === JSON.stringify(where)) return {};
  const n = filtered(rows, loose).length;
  return n === 0 ? {} : { where_hint: `no row equals that, ${n} contain it: use where: ${JSON.stringify(loose)}` };
}

/**
 * fields on an answer that is one record, not rows: an object of which at least one field names a key, and whose
 * lists of records (if any: Kiwoom's deposit answer is 70 amounts and a one-row currency list) have none of the
 * fields in their rows. Returns the record cut to those keys, or undefined when the rule does not apply (the fields
 * are then for the rows). A name that stands only deeper in the record is taken from there, under its whole path
 * ("부칙" of a law's answer is "법령.부칙"): it came back as the whole answer otherwise, with no word of it.
 */
function pickRecord(data: unknown, given: string[] | undefined): { record: Obj; fields: string[]; missing: string[] } | undefined {
  if (!given || !isObj(data) || rowsHaveAny(data, given)) return undefined;
  const at = standsAt([data], given.filter((k) => !hasField(data, k))) ?? {};
  const fields = given.map((k) => at[k] ?? k), missing = fields.filter((k) => !hasField(data, k));
  return missing.length === fields.length ? undefined : { record: project(data, fields), fields, missing };
}

const DATA_LEFT_OUT = "fields names only what stands beside data, so data is not shown; call again without fields for it";
/** Whether `fields` names only objects standing beside `data` (a chart's summary) and nothing in it: the data was not asked for. */
function onlyBeside(env: Obj, fields: string[] | undefined): boolean {
  return fields !== undefined && fields.length > 0 && typeof env.data === "object" && env.data !== null
    && fields.every((f) => { const head = f.split(".")[0]!; return head !== "data" && typeof env[head] === "object" && env[head] !== null; })
    && !(isObj(env.data) && fields.some((f) => hasField(env.data as Obj, f))) && !rowsHaveAny(env.data, fields);
}

/**
 * Narrows an answer's own rows without paging it (a batch item's fields / where): the collection render would page is
 * filtered by `where` and cut to `fields`, and `narrowed` says what was done. Data with no list of records is returned
 * as it is, with a note in `narrowed`.
 */
export function narrow(env: Envelope, fields: string[] | undefined, where: Record<string, unknown> | undefined): Envelope {
  const f = inItsRows(columnsOf(fields, where), env.data);
  const w = where && Object.keys(where).length > 0 ? where : undefined;
  if ((!f && !w) || !env.ok) return env;
  if (typeof env.data === "string") return { ...env, narrowed: { note: TEXT_NOT_NARROWED } };
  if (!w && onlyBeside(env, f)) { const { data: _left, ...rest } = env; return { ...rest, narrowed: { fields: f, data_left_out: DATA_LEFT_OUT } } as Envelope; }
  const picked = pickRecord(env.data, f);
  if (picked) return { ...env, data: picked.record, narrowed: { fields: picked.fields, record: true, ...(picked.missing.length > 0 ? { missing_fields: picked.missing } : {}) } };
  const path = locate(env.data, undefined, f, w);
  const coll = path === null ? undefined : getAt(env.data, path);
  if (path === null || !Array.isArray(coll)) return { ...env, narrowed: { note: "no list of records to narrow; data shown as it is" } };
  let rows: unknown[] = coll;
  const info: Obj = { list_path: pathStr(path) };
  if (w) {
    rows = filtered(rows, w);
    info.where = w;
    info.total_before_filter = coll.length;
    Object.assign(info, containsHint(coll, w, rows.length), orderNote(env, w), partNote(env, w, rows.length, coll), differentNames(rows, w), unread(coll, w));
  }
  if (f) {
    rows = rows.map((row) => (isObj(row) ? project(row, f) : row));
    info.fields = f;
  }
  // Judged by the rows before where: a field the rows have is not missing because the filter left none.
  Object.assign(info, absentNames(coll, f, w));
  info.returned = rows.length;
  return { ...env, data: putAt(env.data, path, rows), narrowed: info };
}

/**
 * `main` names the collection to page (a path inside `data`) when the caller knows it, instead of the size-based guess;
 * a tool whose `data` is itself a short list of big records (batch) needs this, or the guess walks into one record.
 */
/**
 * What the model reads, without what it can work out: retrieved_at as the local time with its offset (the UTC time
 * follows from it), and cached false, http_status 200 on success and effect "read" (the defaults) left out. Only the
 * rendered text changes: the envelope kept for the audit, call_result and the hub is the full one.
 */
export function compactEnvelope(env: Envelope): Envelope {
  const out: Envelope = { ...env };
  const at = out.retrieved_at as unknown;
  if (isObj(at) && typeof at.local === "string") out.retrieved_at = at.local as never;
  if (out.cached === false) delete out.cached;
  if (out.ok === true && out.http_status === 200) delete out.http_status;
  if (out.effect === "read") delete out.effect;
  return out;
}

const AUTO_TABLE_ROWS = 3;

const TABLE_FORMAT = "table (data at list_path is {columns, rows})";
const ABSENT = "null: the row has no such key";

/**
 * Whether rows can be told as a table without losing anything: they all have the same keys ("same"), or a key only some
 * have is null in none of them, so that null in its column can only mean "no such key" ("absent").
 */
function tableKeeps(rows: Obj[]): "same" | "absent" | undefined {
  const seen = new Map<string, { n: number; nulls: boolean }>();
  for (const row of rows) {
    for (const [k, v] of Object.entries(row)) {
      const s = seen.get(k);
      if (s === undefined) seen.set(k, { n: 1, nulls: v === null || v === undefined });
      else (s.n++, s.nulls ||= v === null || v === undefined);
    }
  }
  const some = [...seen.values()].filter((s) => s.n < rows.length);
  return some.length === 0 ? "same" : some.some((s) => s.nulls) ? undefined : "absent";
}

function tableOf(rows: Obj[]): { columns: string[]; rows: unknown[][] } {
  const columns = [...new Set(rows.flatMap((row) => Object.keys(row)))];
  return { columns, rows: rows.map((row) => columns.map((c) => (c in row ? row[c] : null))) };
}

/** `rows` as a table when that loses nothing and is shorter; undefined otherwise. */
function shorterTable(rows: unknown): { table: ReturnType<typeof tableOf>; absent: boolean } | undefined {
  if (!Array.isArray(rows) || rows.length < AUTO_TABLE_ROWS || !rows.every(isObj)) return undefined;
  const keeps = tableKeeps(rows);
  if (keeps === undefined) return undefined;
  const table = tableOf(rows);
  return dumps(table).length < dumps(rows).length ? { table, absent: keeps === "absent" } : undefined;
}

/** The other lists of rows of an answer (beside the one at `main`, outside any list) as tables, and where they are. */
function otherTables(data: unknown, main: Path): { data: unknown; at: string[]; absent: boolean } {
  const at: string[] = [];
  let absent = false;
  const walk = (v: unknown, path: Path): unknown => {
    const holds = path.every((k, i) => k === main[i]);   // the list at `main` is in here: as a table it could not be found again
    if (holds && path.length === main.length) return v;
    const t = holds ? undefined : shorterTable(v);
    if (t !== undefined) { at.push(pathStr(path)); absent ||= t.absent; return t.table; }
    return isObj(v) && path.length < 8 ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x, [...path, k])])) : v;
  };
  const out = walk(data, []);
  return at.length > 0 ? { data: out, at, absent } : { data, at, absent };
}

/**
 * A provider's answer inside a list of answers (a batch item): its rows as a table when render would show them so on
 * their own, with `format` saying it. Anything else comes back as it is.
 */
export function tabled(env: Envelope): Envelope {
  if (!env.ok || typeof env.endpoint !== "string" || typeof env.data === "string") return env;
  const path = locate(env.data, undefined, undefined, undefined);
  if (path === null) return env;
  const main = shorterTable(getAt(env.data, path));
  const others = otherTables(env.data, path);
  if (main === undefined && others.at.length === 0) return env;
  const where = [...(main ? [pathStr(path)] : []), ...others.at];
  return {
    ...env, data: main ? putAt(others.data, path, main.table) : others.data,
    format: `table (${where.join(", ")} ${where.length > 1 ? "are each" : "is"} {columns, rows}${main?.absent || others.absent ? `; ${ABSENT}` : ""})`,
  };
}

/** A list from this many rows on comes with its number columns' sums, for this many columns. */
const NUMBERS_FROM_ROWS = 30, NUMBER_COLUMNS = 6;
/** The last row of a cut list is told with its first part when it is no longer than this. */
const LAST_ROW_CHARS = 600;

/** The rows of an answer's main list; undefined when it has none, or not of records. */
export function rowsOf(env: Envelope): Record<string, unknown>[] | undefined {
  if (!env.ok || env.data === undefined || typeof env.data === "string") return undefined;
  const path = locate(env.data, undefined, undefined, undefined);
  const rows = path === null ? undefined : getAt(env.data, path);
  return Array.isArray(rows) && rows.length > 0 && rows.every(isObj) ? rows as Obj[] : undefined;
}

/** The sums of a list in at most a quarter of the answer: its later columns go first, a price told over time last. The rows are what was asked for. */
function numbersWithin(all: ReturnType<typeof numbersOf>, limit: number): ReturnType<typeof numbersOf> {
  const given = Object.entries(all ?? {}), columns = [...given.filter(([, v]) => v.over_time), ...given.filter(([, v]) => !v.over_time)];
  while (columns.length > 0 && dumps(Object.fromEntries(columns)).length > limit / 4) columns.pop();
  return columns.length > 0 ? Object.fromEntries(columns) : undefined;
}

/** Columns that name what a row is about: corp_name, itmsNm, ISU_NM. */
const NAME_COLUMN = /(?:name|nm)$/i;
/**
 * How many different names the rows that fit a filter have, where some name comes twice. "Which companies filed" is
 * answered with the number of rows otherwise: 24 filings became 24 companies, though one had filed two.
 */
function differentNames(rows: readonly unknown[], where: Obj): Obj {
  if (rows.length < 2 || !rows.every(isObj) || groupOf(where) !== undefined || !Object.keys(where).some(isCondition)) return {};
  const out: Record<string, number> = {};
  for (const k of Object.keys(rows[0] as Obj).filter((x) => NAME_COLUMN.test(x)).slice(0, 6)) {
    const n = new Set(rows.map((r) => (r as Obj)[k]).filter((v) => typeof v === "string" && v !== "")).size;
    if (n > 1 && n < rows.length) out[k] = n;
  }
  return Object.keys(out).length > 0 ? { different_names: out } : {};
}

/** What a list's numbers are of: "all" only when nothing says that the provider has more. */
const ofRows = (n: number, some: boolean): string => (some ? `the ${n} rows of this answer only` : `all ${n} rows`);

/** The same for an answer inside a list of answers, which has no page of its own. */
export function notAllIn(env: Envelope): string | undefined {
  const rows = env.ok && typeof env.endpoint === "string" ? rowsOf(env) : undefined;
  return rows === undefined ? undefined : notAll(env, rows).not_all as string | undefined;
}

/** What `page.numbers` says of a long list, for an answer inside a list of answers (a batch item). */
export function numbersIn(env: Envelope): Record<string, unknown> | undefined {
  const rows = typeof env.endpoint === "string" ? rowsOf(env) : undefined;
  const numbers = rows !== undefined && rows.length >= NUMBERS_FROM_ROWS ? numbersOf(rows, NUMBER_COLUMNS) : undefined;
  return numbers === undefined ? undefined : { of: ofRows(rows!.length, partOf(env, rows!) !== undefined), ...numbers };
}

/**
 * render, and the answer as plain JSON text when showing it as rows fails: the call was made and its answer is there, so a
 * mistake in how it is shown must not lose it. `failed` hears of the mistake.
 */
export function renderSafe(env: Envelope, view: ViewOptions, redactor: Redactor, main: ReadonlyArray<string | number> | undefined, failed: (e: unknown) => void): string {
  try { return render(env, view, redactor, main); } catch (e) {
    failed(e);
    const hint = "the answer is shown as plain JSON text: showing it as rows failed (fields, where and fmt were not applied)";
    return render({ ...env, data: dumps(env.data), hints: [...(Array.isArray(env.hints) ? env.hints : []), hint] }, { max_chars: view.max_chars, ...(typeof view.offset === "number" ? { offset: view.offset } : {}) }, redactor);
  }
}

export function render(rawGiven: Envelope, view: ViewOptions, redactor: Redactor, main?: ReadonlyArray<string | number>): string {
  const given = compactEnvelope(rawGiven);
  const limit = Math.min(Math.max(Math.floor(view.max_chars || DEFAULT_MAX_CHARS), MIN_CHARS), HARD_MAX_CHARS);
  const offset = Number.isFinite(view.offset) ? Math.max(0, Math.floor(view.offset ?? 0)) : 0;
  const fmt = view.fmt ?? "auto";
  // One name as plain text, or several with commas, is what some callers send.
  const asked: unknown = view.fields;
  let fields = typeof asked === "string" ? asked.split(",").map((f) => f.trim()).filter((f) => f !== "") : view.fields;
  fields = inItsRows(columnsOf(fields, view.where), given.data);
  const where = view.where && Object.keys(view.where).length > 0 ? view.where : undefined;
  const viewRequested = offset > 0 || !!fields || !!where || fmt !== "auto";
  // `paging: "chars"` asks for a document's character paging; the marker itself is never shown.
  const chars = given.paging === "chars";
  let env = given;
  if (chars) {
    const { paging: _marker, ...rest } = given;
    env = rest;
  }
  if (!where && onlyBeside(env, fields)) {
    const { data: _left, ...rest } = env;
    env = { ...rest, page: { fields, data_left_out: DATA_LEFT_OUT } } as Envelope;
    const text = dumps(env);
    if (text.length <= limit) return redactor.redact(text);
    env = given;
  }
  let data = env.data;
  // One record (no list of rows): fields picks its keys.
  const picked = pickRecord(data, fields);
  let recordInfo: Obj = {};
  if (picked) {
    data = picked.record;
    recordInfo = { fields: picked.fields, record: true, ...(picked.missing.length > 0 ? { missing_fields: picked.missing } : {}) };
    env = { ...env, data, page: recordInfo };
    fields = undefined;   // done: the rows of a list inside the record have none of them, and were emptied by a second cut
  }

  // Text that may be cut is redacted in full first (a key cut in half no longer matches); offsets refer to the redacted text.
  if (typeof data === "string") {
    // Dropped without a word, a filter reads as applied.
    if (where || fields) env = { ...env, page: { ...(isObj(env.page) ? env.page : {}), view_note: TEXT_NOT_NARROWED } };
    const text = redactor.redactWhole(data);
    return redactor.redact(chars ? renderChars(env, text, limit, offset) : renderText(env, text, limit, offset));
  }

  const path = locate(data, main, fields, where);
  if (path === null) {
    const text = dumps(env);
    if (text.length <= limit) return redactor.redact(text);
    return redactor.redact(
      renderText(env, redactor.redactWhole(dumps(data)), limit, 0, "data had no list to page; shown as JSON text"),
    );
  }

  // The rows are paged below; the answer's other lists are told as tables whole (a provider's data only).
  const others = fmt === "auto" && typeof env.endpoint === "string" ? otherTables(data, path) : { data, at: [], absent: false };
  data = others.data;
  const coll = getAt(data, path);
  const isDict = isObj(coll);
  let items: unknown[] = isDict ? Object.entries(coll) : [...(coll as unknown[])];
  const unfiltered = items;
  const info: Obj = { ...recordInfo, list_path: pathStr(path) };
  if (where && !isDict) {
    const before = items.length;
    items = filtered(items, where);
    info.where = where;
    info.total_before_filter = before;
    Object.assign(info, containsHint(unfiltered, where, items.length), orderNote(env, where), partNote(env, where, items.length, coll as unknown[]), differentNames(items, where));
  }
  if (fields && !isDict) {
    items = items.map((row) => (isObj(row) ? project(row, fields) : row));
    info.fields = fields;
  }
  if (!isDict) Object.assign(info, absentNames(unfiltered, fields, where));
  const total = items.length, some = isDict ? {} : notAll(env, coll as unknown[]);   // the list itself: a bare total is known by standing beside it
  if (!where) Object.assign(info, some);   // with a filter where_note says it
  // The sums of a long list of a provider's: with its first part, of all its rows (also of those not shown).
  // A list told as a table already (an item of a batch) has its names beside its rows.
  const names = path.at(-1) === "rows" ? (getAt(data, path.slice(0, -1)) as Obj | undefined)?.columns : undefined;
  const named = items.every(isObj) ? items as Obj[]
    : Array.isArray(names) && items.every((r) => Array.isArray(r) && r.length === names.length) ? items.map((r) => Object.fromEntries((r as unknown[]).map((v, i) => [String(names[i]), v]))) : undefined;
  let numberColumns: string[] = [];
  if (!isDict && offset === 0 && total >= NUMBERS_FROM_ROWS && typeof env.endpoint === "string" && named !== undefined) {
    const all = numbersOf(named, NUMBER_COLUMNS), numbers = numbersWithin(all, limit);
    numberColumns = Object.keys(all ?? {});
    if (numbers !== undefined) info.numbers = { of: ofRows(total, "not_all" in some), ...numbers };
  }
  const rest = items.slice(offset);
  const tabular = !isDict && rest.length > 0 && rest.every(isObj);

  let kept: ReturnType<typeof tableKeeps> | null = null;
  const keeps = (): ReturnType<typeof tableKeeps> => (kept === null ? (kept = tabular ? tableKeeps(rest as Obj[]) : undefined) : kept);

  const build = (n: number, table: boolean): Envelope => {
    const part = rest.slice(0, n);
    const value = isDict ? Object.fromEntries(part as Array<[string, unknown]>) : table ? tableOf(part as Obj[]) : part;
    const out: Envelope = { ...env, data: putAt(data, path, value) };
    const page: Obj = { ...info, offset, returned: part.length, total };
    if (table) page.format = keeps() === "absent" ? TABLE_FORMAT.replace("})", `}; ${ABSENT})`) : TABLE_FORMAT;
    if (others.at.length > 0) page.other_tables = `${others.at.join(", ")}: {columns, rows}${others.absent ? `; ${ABSENT}` : ""}`;
    if (offset + part.length < total) {
      page.next_offset = offset + part.length;
      // Said where the model decides to read on: small models paged through 1,700 rows for the ten largest.
      const columns = numberColumns, who = named === undefined ? undefined : Object.keys(named[0] ?? {}).find((k) => NAME_COLUMN.test(k));
      if (columns.length > 0 && !(where && (orderOf(where) || groupOf(where) || changesOf(where)))) {
        // A rate that stands for months: 2,549 days alike were asked for seven times over to find the days it moved.
        const still = columns.find((k) => named!.length >= STILL_ROWS && changed(named!, { field: k }, fieldAt).length * STILL_SHARE <= named!.length);
        page.top_rows = `Only the largest, smallest or some of the rows wanted? Do not read on: call again with where: ${JSON.stringify({ [ORDER_KEY]: `${columns[0]!} desc 10` })} (asc for the smallest)`
          + ` or where: {"${columns[0]!}": ">100"}. Number columns: ${columns.join(", ")}.${who === undefined ? "" : ` A total per ${who}? where: ${JSON.stringify({ [GROUP_KEY]: `${who} sum ${columns[0]!}` })}.`}${still === undefined ? "" : ` ${still} stays the same for many rows: only the rows where it changed? where: ${JSON.stringify({ [CHANGES_KEY]: still })}.`}`;
      }
      // The end of the first part was read as the end of the data ("the source goes to 18 November only").
      const last = named?.at(-1);
      if (last !== undefined && dumps(last).length <= Math.min(LAST_ROW_CHARS, limit / 8)) page.last_row = last;
      page.hint =
        `Rows ${offset + 1} to ${offset + part.length} of ${total} are here; the data goes on${page.last_row !== undefined ? " up to last_row" : ""}. ` +
        "More items: call again with offset=next_offset, or narrow with where / fields / provider parameters, " +
        `or raise max_chars (up to ${HARD_MAX_CHARS}).`;
    }
    if (viewRequested || table || others.at.length > 0 || "next_offset" in page || "numbers" in page || "not_all" in page) out.page = page;   // a table says so (page.format)
    return out;
  };

  // No answer holds more items than fit by their values alone: without this bound each try serialized the whole rest.
  let room = 0;
  for (let used = 0; room < rest.length; room++) {
    const item = isDict ? (rest[room] as [string, unknown])[1] : rest[room];
    used += item === undefined ? 0 : tabular ? dumps(Object.values(item as Obj)).length : dumps(item).length;
    if (used > limit) break;
  }
  const most = (table: boolean): number => largest(room, (n) => dumps(build(n, table)).length <= limit);

  let useTable = tabular && fmt === "table";
  let n = most(useTable);
  if (fmt === "auto" && tabular && n < rest.length) {
    const nTable = most(true);
    if (nTable > n) (n = nTable, (useTable = true));
  }
  // Rows that all have the same keys read the same as a table, which names each key once instead of on every row:
  // auto picks it from AUTO_TABLE_ROWS rows on when it is shorter and nothing is lost (tableKeeps; other mixed rows
  // stay JSON unless they do not fit otherwise).
  // Only a provider's data (an answer with an endpoint): Sonbal's own lists (find, describe, help) keep their shape.
  if (fmt === "auto" && !useTable && tabular && typeof env.endpoint === "string" && n >= AUTO_TABLE_ROWS && keeps() !== undefined) {
    const nTable = most(true);
    if (nTable >= n && dumps(build(nTable, true)).length < dumps(build(n, false)).length) (n = nTable, (useTable = true));
  }
  if (n === 0 && rest.length > 0 && info.numbers !== undefined) {
    delete info.numbers;
    numberColumns = [];
    n = most(useTable);
  }
  if (n === 0 && rest.length > 0) {
    // a single item is bigger than the budget: show it as text so the caller still sees its shape
    const single = build(1, false);
    // What stands around the list (or before it) is the reason there is no room: the answer is shown from its start, not
    // one row from the middle of its longest list.
    if (path.length > 0 && offset === 0 && !where && dumps(rest[0]).length < limit / 4 && dumps({ ...env, data: null }).length < limit / 2) {
      return redactor.redact(renderText({ ...env, data }, redactor.redactWhole(dumps(data)), limit, 0, "the answer does not fit max_chars; shown from its start as partial JSON text. fields picks what is needed"));
    }
    // No whole row is here: nothing counts as returned, and there is no next_offset to walk past it with.
    const item = isDict ? (rest[0] as [string, unknown])[1] : rest[0], chars = dumps(item).length, after = offset + 1 < total ? offset + 1 : undefined;
    const largest_fields = isObj(item) ? Object.fromEntries(Object.entries(item).map(([k, v]) => [k, dumps(v).length] as const).sort((a, b) => b[1] - a[1]).slice(0, 3)) : undefined;
    single.page = chars < limit / 2 ? { ...info, offset, returned: 0, total, hint: `No room for a whole row beside the rest of this answer: call again with a larger max_chars (now ${limit}, up to ${HARD_MAX_CHARS}).` } : {
      ...info, offset, returned: 0, total,
      item_too_large: { offset, chars, ...(largest_fields !== undefined ? { largest_fields } : {}), ...(after !== undefined ? { offset_after: after } : {}) },
      hint: `Row ${offset + 1} of ${total} alone is ${chars} characters, more than fit in one answer: only its first part is here, as text. `
        + `${largest_fields !== undefined ? "To get it whole, call again with fields: the names you need, without its largest_fields. " : ""}`
        + (after !== undefined ? `The rows after it: offset=${after}.` : "It is the last row."),
    };
    return redactor.redact(
      renderText(single, redactor.redactWhole(dumps(getAt(single.data, path))), limit, 0, `one item at ${pathStr(path)} exceeds max_chars; shown as partial JSON text`),
    );
  }
  const out = dumps(build(n, useTable));
  if (out.length > limit) {
    // No item left to show (offset past the end, or where matched nothing) and what surrounds the list alone is too big.
    return redactor.redact(
      renderText(env, redactor.redact(dumps(data)), limit, 0, "data does not fit max_chars outside its list; shown as partial JSON text"),
    );
  }
  return redactor.redact(out);
}

function renderText(env: Envelope, text: string, limit: number, offset: number, note?: string): string {
  const lines = text.split("\n");
  if (lines.length >= TEXT_LINES_AS_ROWS && note === undefined) {
    const header = lines[0] ?? "";
    const body = lines.slice(1);
    const total = body.length;
    const rest = body.slice(offset);
    // A provider's CSV (the ECB's) is a list of rows as well: the sums a model would else add up itself.
    const table = typeof env.endpoint === "string" && header.includes(",") && total >= NUMBERS_FROM_ROWS ? rowsInText(text)?.rows : undefined;
    const numbers = offset === 0 && table !== undefined ? numbersWithin(numbersOf(table, NUMBER_COLUMNS), limit) : undefined;
    const last = table?.at(-1);
    const build = (n: number): Envelope => {
      const page: Obj = { unit: "lines (first line repeated as header)", ...(numbers !== undefined ? { numbers: { of: `all ${table!.length} rows`, ...numbers } } : {}), offset, returned: Math.min(n, rest.length), total };
      if (offset + n < total) {
        page.next_offset = offset + n;
        if (last !== undefined && dumps(last).length <= LAST_ROW_CHARS) page.last_row = last;
        page.hint = "More lines: call again with offset=next_offset, or narrow the query.";
      }
      const out: Envelope = { ...env, data: [header, ...rest.slice(0, n)].join("\n") };
      if (offset > 0 || "next_offset" in page || "numbers" in page) out.page = page;
      return out;
    };
    return dumps(build(largest(rest.length, (n) => dumps(build(n)).length <= limit)));
  }

  // plain text: largest prefix whose *escaped* JSON form fits
  const build = (k: number): Envelope => {
    const cut = k > 0 && k < text.length && /[\ud800-\udbff]/.test(text.charAt(k - 1)) ? k - 1 : k; // keep surrogate pairs whole
    const out: Envelope = { ...env, data: text.slice(0, cut) };
    if (cut < text.length)
      out.truncated = {
        data_is_partial_text: true,
        chars_returned: cut,
        chars_total: text.length,
        hint: note ?? `Narrow the query or raise max_chars (up to ${HARD_MAX_CHARS}).`,
      };
    return out;
  };
  return dumps(build(largest(Math.min(text.length, limit), (k) => dumps(build(k)).length <= limit)));
}

/**
 * One part of a document answer (`paging: "chars"`) as an envelope, for a tool that holds it among others (batch):
 * the text redacted in full, then cut as render cuts it, with its own `page`. `whole`: max_chars is a share of a larger
 * answer, so it counts everything the part takes.
 */
export function documentPart(given: Envelope, view: Pick<ViewOptions, "offset" | "max_chars"> & { whole?: boolean }, redactor: Redactor): Envelope {
  if (given.paging !== "chars" || typeof given.data !== "string") return given;
  const limit = Math.min(Math.max(Math.floor(view.max_chars || DEFAULT_MAX_CHARS), MIN_CHARS), HARD_MAX_CHARS);
  const offset = Number.isFinite(view.offset) ? Math.max(0, Math.floor(view.offset ?? 0)) : 0;
  const { paging: _marker, ...rest } = given;
  return JSON.parse(renderChars(rest, redactor.redact(given.data), limit, offset, view.whole)) as Envelope;
}

const isHigh = (c: number): boolean => c >= 0xd800 && c <= 0xdbff;
const isLow = (c: number): boolean => c >= 0xdc00 && c <= 0xdfff;
/** Up to this max_chars counts the text of a document only. */
const TEXT_ALONE_UNDER = 10_000;
/** A paragraph break after this share of a page's text is where the page ends. */
const PARAGRAPH_AFTER = 0.6;

/**
 * Character paging of a document (web reading, design 5.1): the largest part from `offset` whose answer fits, ended at
 * the last paragraph break (`\n\n`, kept with this part) found after 60% of it. No header line is repeated.
 * `page` = {offset, next_offset?, hint?, total_chars} and comes before `data`. An offset above 0 at or past the end
 * (also of an empty text) gives the last part that fits, with a note.
 */
function renderChars(env: Envelope, text: string, limit: number, offset: number, whole = false): string {
  const total = text.length;
  const past = offset > 0 && offset >= total;   // an empty text has no part past offset 0 either
  const base: Envelope = past
    ? { ...env, notes: [...(Array.isArray(env.notes) ? env.notes : []), `offset is past the end (${total.toLocaleString("en-US")} characters); showing the last part`] }
    : env;
  const build = (start: number, end: number): Envelope => {
    const page: Obj = { offset: start };
    if (end < total) {
      page.next_offset = end;
      page.hint = `More text: call again with offset=next_offset (the other arguments unchanged; fresh, save_original and images: attach apply to the first part only), or raise max_chars (up to ${HARD_MAX_CHARS}).`;
    }
    page.total_chars = total;
    if (end < total && start === 0 && env.source === "web" && typeof env.format === "string") {
      page.one_point = "Looking for one point? Do not read on: call read_url again with search: \"words of the text\" and only the places with them come back.";
    }
    const out: Envelope = { ok: base.ok };
    for (const [k, v] of Object.entries(base)) {
      if (k === "data") out.page = page;
      if (k !== "ok") out[k] = v;
    }
    out.data = text.slice(start, end);
    return out;
  };
  // Of a small answer the parts around the text would leave little: there max_chars is the text's own length.
  const most = !whole && limit <= TEXT_ALONE_UNDER ? limit + dumps(build(0, 0)).length : limit;
  const fits = (start: number, end: number): boolean => dumps(build(start, end)).length <= most;

  if (past) {
    let start = total - largest(Math.min(total, most), (n) => fits(total - n, total));
    if (start > 0 && start < total && isLow(text.charCodeAt(start))) start++;
    return dumps(build(start, total));
  }
  const room = Math.min(total - offset, most);   // a character takes at least one of the answer's
  let end = offset + largest(room, (n) => fits(offset, offset + n));
  if (end < total && end > offset && isHigh(text.charCodeAt(end - 1))) end--;
  if (end === offset && offset < total) end = Math.min(total, offset + (isHigh(text.charCodeAt(offset)) ? 2 : 1));   // always move on
  if (end < total) {
    const part = text.slice(offset, end);
    const at = part.lastIndexOf("\n\n");
    if (at >= 0 && at >= part.length * PARAGRAPH_AFTER) end = offset + at + 2;
  }
  return dumps(build(offset, end));
}

/**
 * What `save` writes: `data` with `where` and `fields` applied to its main collection (offset and max_chars do not
 * apply to a whole answer). `main` is the path of the list the rows come from, or null when `data` has none.
 */
export function rowsForSave(env: Envelope, view: ViewOptions, main?: ReadonlyArray<string | number>): { data: unknown; main: Path | null } {
  const fields = columnsOf(view.fields, view.where);
  const where = view.where && Object.keys(view.where).length > 0 ? view.where : undefined;
  const data = env.data;
  if (data === undefined || data === null || typeof data === "string") return { data, main: null };
  let path = locate(data, main, fields, where);
  if (path === null) path = largestRecordList(data);
  if (path === null) return { data, main: null };
  const coll = getAt(data, path);
  if (!Array.isArray(coll)) {
    if (isObj(coll) && (fields || where)) {
      // render does not filter a keyed collection either; a file must not silently ignore what the caller asked for
      throw new SonbalError("bad_request", "where and fields apply to a list of rows; this answer's main collection is a keyed object.", {
        next_steps: ["Save without where and fields, or narrow with the connector's own parameters."],
      });
    }
    return { data, main: path };
  }
  let items: unknown[] = coll;
  if (where) items = filtered(items, where);
  if (fields) items = items.map((row) => (isObj(row) ? project(row, fields) : row));
  return { data: putAt(data, path, items), main: path };
}
