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
import { SonbalError, type Envelope, type ViewOptions } from "./types.js";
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

function cell(v: unknown): string {
  if (v === undefined || v === null) return "";
  return (typeof v === "object" ? dumps(v) : String(v)).trim().toLowerCase();
}

/**
 * What is wrong with a where filter, or undefined when it reads: an object of fields, each a value (text, number, true
 * or false, null), a list of values or "~substring". A condition given as an object ({"contains": ...}) would match
 * no row in silence, so it is named with the grammar.
 */
export function whereProblem(where: unknown): string | undefined {
  if (where === undefined || where === null) return undefined;
  if (!isObj(where)) return 'where must be an object: {"field": value | [values] | "~substring"}';
  const scalar = (v: unknown): boolean => v === null || ["string", "number", "boolean"].includes(typeof v);
  for (const [key, v] of Object.entries(where)) {
    const ok = Array.isArray(v) ? v.every(scalar) : scalar(v);
    if (!ok) {
      return `where.${key} is ${Array.isArray(v) ? "a list with an object in it" : "an object"}; a condition is a value, a list of values `
        + `or "~substring" (for text that contains pdf: {"${key}": "~pdf"})`;
    }
  }
  return undefined;
}

/** where grammar: {field: value | [values] | "~substring"}, a field dotted for nested records; case-insensitive, any listed option may match. */
function match(row: unknown, where: Record<string, unknown>): boolean {
  if (!isObj(row)) return false;
  for (const [key, expected] of Object.entries(where)) {
    // A dotted key reaches into nested records, as fields does ("session.client"); a key the row has as it is wins.
    const actual = cell(fieldAt(row, key)?.value);
    const options = Array.isArray(expected) ? expected : [expected];
    const ok = options.some((e) => {
      const want = String(e).trim().toLowerCase();
      return want.startsWith("~") ? actual.includes(want.slice(1)) : actual === want;
    });
    if (!ok) return false;
  }
  return true;
}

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

/** The path of the collection view options act on: the caller's own, else the size-based guess, adjusted for fields / where. */
function locate(
  data: unknown, main: ReadonlyArray<string | number> | undefined, fields: string[] | undefined, where: Record<string, unknown> | undefined,
): Path | null {
  let path = main !== undefined && data !== undefined && data !== null ? [...main] : data !== undefined && data !== null ? findMain(data) : null;
  // fields / where are about rows: when the main collection is one wide record inside a short list of records
  // (e.g. a one-market ticker), the list is the collection, not that record's keys.
  if (path !== null && path.length > 0 && (fields || where) && typeof path[path.length - 1] === "number") {
    const parent = getAt(data, path.slice(0, -1));
    if (Array.isArray(parent) && parent.every(isObj)) path = path.slice(0, -1);
  }
  // With no list big enough to page, fields / where still apply to the largest list of records (a one-row answer).
  if (path === null && (fields || where) && data !== undefined && data !== null) path = largestRecordList(data);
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
    }
  }
  return path;
}

/**
 * fields on an answer that is one record, not rows: an object of which at least one field names a key, and whose
 * lists of records (if any: Kiwoom's deposit answer is 70 amounts and a one-row currency list) have none of the
 * fields in their rows. Returns the record cut to those keys, or undefined when the rule does not apply (the fields
 * are then for the rows).
 */
function pickRecord(data: unknown, fields: string[] | undefined): Obj | undefined {
  if (!fields || !isObj(data)) return undefined;
  if (!fields.some((k) => hasField(data, k))) return undefined;
  if (rowsHaveAny(data, fields)) return undefined;
  return project(data, fields);
}

/**
 * Narrows an answer's own rows without paging it (a batch item's fields / where): the collection render would page is
 * filtered by `where` and cut to `fields`, and `narrowed` says what was done. Data with no list of records is returned
 * as it is, with a note in `narrowed`.
 */
export function narrow(env: Envelope, fields: string[] | undefined, where: Record<string, unknown> | undefined): Envelope {
  const f = fields && fields.length > 0 ? fields : undefined;
  const w = where && Object.keys(where).length > 0 ? where : undefined;
  if ((!f && !w) || !env.ok || typeof env.data === "string") return env;
  const record = pickRecord(env.data, f);
  if (record) return { ...env, data: record, narrowed: { fields: f, record: true } };
  const path = locate(env.data, undefined, f, w);
  const coll = path === null ? undefined : getAt(env.data, path);
  if (path === null || !Array.isArray(coll)) return { ...env, narrowed: { note: "no list of records to narrow; data shown as it is" } };
  let rows: unknown[] = coll;
  const info: Obj = { list_path: pathStr(path) };
  if (w) {
    rows = rows.filter((row) => match(row, w));
    info.where = w;
    info.total_before_filter = coll.length;
  }
  if (f) {
    // Judged by the rows before where: a field the rows have is not missing because the filter left none.
    const missing = missingFields(coll, f);
    rows = rows.map((row) => (isObj(row) ? project(row, f) : row));
    info.fields = f;
    if (missing.length > 0) info.missing_fields = missing;
  }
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

function sameKeys(rows: Obj[]): boolean {
  const first = Object.keys(rows[0] ?? {}).join("\u0000");
  return rows.every((r) => Object.keys(r).join("\u0000") === first);
}

export function render(rawGiven: Envelope, view: ViewOptions, redactor: Redactor, main?: ReadonlyArray<string | number>): string {
  const given = compactEnvelope(rawGiven);
  const limit = Math.min(Math.max(Math.floor(view.max_chars || DEFAULT_MAX_CHARS), MIN_CHARS), HARD_MAX_CHARS);
  const offset = Number.isFinite(view.offset) ? Math.max(0, Math.floor(view.offset ?? 0)) : 0;
  const fmt = view.fmt ?? "auto";
  const fields = view.fields && view.fields.length > 0 ? view.fields : undefined;
  const where = view.where && Object.keys(view.where).length > 0 ? view.where : undefined;
  const viewRequested = offset > 0 || !!fields || !!where || fmt !== "auto";
  // `paging: "chars"` asks for a document's character paging; the marker itself is never shown.
  const chars = given.paging === "chars";
  let env = given;
  if (chars) {
    const { paging: _marker, ...rest } = given;
    env = rest;
  }
  let data = env.data;
  // One record (no list of rows): fields picks its keys.
  const record = pickRecord(data, fields);
  if (record) {
    const missing = (fields ?? []).filter((k) => !hasField(record, k));
    data = record;
    env = { ...env, data, page: { fields, record: true, ...(missing.length > 0 ? { missing_fields: missing } : {}) } };
  }

  // Text that may be cut is redacted in full first (a key cut in half no longer matches); offsets refer to the redacted text.
  if (typeof data === "string") {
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

  const coll = getAt(data, path);
  const isDict = isObj(coll);
  let items: unknown[] = isDict ? Object.entries(coll) : [...(coll as unknown[])];
  const unfiltered = items;
  const info: Obj = { list_path: pathStr(path) };
  if (where && !isDict) {
    const before = items.length;
    items = items.filter((row) => match(row, where));
    info.where = where;
    info.total_before_filter = before;
  }
  if (fields && !isDict) {
    const missing = missingFields(unfiltered, fields);
    items = items.map((row) => (isObj(row) ? project(row, fields) : row));
    info.fields = fields;
    if (missing.length > 0) info.missing_fields = missing;
  }
  const total = items.length;
  const rest = items.slice(offset);
  const tabular = !isDict && rest.length > 0 && rest.every(isObj);

  const asTable = (rows: Obj[]): unknown => {
    const columns: string[] = [];
    const seen = new Set<string>();
    for (const row of rows)
      for (const k of Object.keys(row)) if (!seen.has(k)) (seen.add(k), columns.push(k));
    return { columns, rows: rows.map((row) => columns.map((c) => (c in row ? row[c] : null))) };
  };

  const build = (n: number, table: boolean): Envelope => {
    const part = rest.slice(0, n);
    const value = isDict ? Object.fromEntries(part as Array<[string, unknown]>) : table ? asTable(part as Obj[]) : part;
    const out: Envelope = { ...env, data: putAt(data, path, value) };
    const page: Obj = { ...info, offset, returned: part.length, total };
    if (table) page.format = "table (data at list_path is {columns, rows})";
    if (offset + part.length < total) {
      page.next_offset = offset + part.length;
      page.hint =
        "More items: call again with offset=next_offset, or narrow with where / fields / provider parameters, " +
        `or raise max_chars (up to ${HARD_MAX_CHARS}).`;
    }
    if (viewRequested || table || "next_offset" in page) out.page = page;   // a table says so (page.format)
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
  // auto picks it from AUTO_TABLE_ROWS rows on when it is shorter (nothing is lost; a missing key would be, so mixed
  // rows stay JSON unless they do not fit otherwise).
  // Only a provider's data (an answer with an endpoint): Sonbal's own lists (find, describe, help) keep their shape.
  if (fmt === "auto" && !useTable && tabular && typeof env.endpoint === "string" && n >= AUTO_TABLE_ROWS && sameKeys(rest as Obj[])) {
    const nTable = most(true);
    if (nTable >= n && dumps(build(nTable, true)).length < dumps(build(n, false)).length) (n = nTable, (useTable = true));
  }
  if (n === 0 && rest.length > 0) {
    // a single item is bigger than the budget: show it as text so the caller still sees its shape
    const single = build(1, false);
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
    const build = (n: number): Envelope => {
      const page: Obj = { unit: "lines (first line repeated as header)", offset, returned: Math.min(n, rest.length), total };
      if (offset + n < total) {
        page.next_offset = offset + n;
        page.hint = "More lines: call again with offset=next_offset, or narrow the query.";
      }
      const out: Envelope = { ...env, data: [header, ...rest.slice(0, n)].join("\n") };
      if (offset > 0 || "next_offset" in page) out.page = page;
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
 * the text redacted in full, then cut as render cuts it, with its own `page`.
 */
export function documentPart(given: Envelope, view: Pick<ViewOptions, "offset" | "max_chars">, redactor: Redactor): Envelope {
  if (given.paging !== "chars" || typeof given.data !== "string") return given;
  const limit = Math.min(Math.max(Math.floor(view.max_chars || DEFAULT_MAX_CHARS), MIN_CHARS), HARD_MAX_CHARS);
  const offset = Number.isFinite(view.offset) ? Math.max(0, Math.floor(view.offset ?? 0)) : 0;
  const { paging: _marker, ...rest } = given;
  return JSON.parse(renderChars(rest, redactor.redact(given.data), limit, offset)) as Envelope;
}

const isHigh = (c: number): boolean => c >= 0xd800 && c <= 0xdbff;
const isLow = (c: number): boolean => c >= 0xdc00 && c <= 0xdfff;
/** A paragraph break after this share of a page's text is where the page ends. */
const PARAGRAPH_AFTER = 0.6;

/**
 * Character paging of a document (web reading, design 5.1): the largest part from `offset` whose answer fits, ended at
 * the last paragraph break (`\n\n`, kept with this part) found after 60% of it. No header line is repeated.
 * `page` = {offset, next_offset?, hint?, total_chars} and comes before `data`. An offset above 0 at or past the end
 * (also of an empty text) gives the last part that fits, with a note.
 */
function renderChars(env: Envelope, text: string, limit: number, offset: number): string {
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
    const out: Envelope = { ok: base.ok };
    for (const [k, v] of Object.entries(base)) {
      if (k === "data") out.page = page;
      if (k !== "ok") out[k] = v;
    }
    out.data = text.slice(start, end);
    return out;
  };
  const fits = (start: number, end: number): boolean => dumps(build(start, end)).length <= limit;

  if (past) {
    let start = total - largest(Math.min(total, limit), (n) => fits(total - n, total));
    if (start > 0 && start < total && isLow(text.charCodeAt(start))) start++;
    return dumps(build(start, total));
  }
  const room = Math.min(total - offset, limit);   // a character takes at least one of the answer's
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
  const fields = view.fields && view.fields.length > 0 ? view.fields : undefined;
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
  if (where) items = items.filter((row) => match(row, where));
  if (fields) items = items.map((row) => (isObj(row) ? project(row, fields) : row));
  return { data: putAt(data, path, items), main: path };
}
