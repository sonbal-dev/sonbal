import type { Cond } from "./schema.js";

const PLACEHOLDER = /\{\{\s*([^{}|]+?)\s*((?:\|[^{}]*)?)\}\}/g;

export function getPath(data: unknown, dotPath: string): unknown {
  let cur: unknown = data;
  for (const key of dotPath.split(".")) {
    if (cur === null || typeof cur !== "object") return undefined;
    if (!Object.hasOwn(cur, key)) return undefined;
    cur = (cur as Record<string, unknown>)[key];
  }
  return cur;
}

function lookup(vars: Record<string, unknown>, name: string): unknown {
  return Object.hasOwn(vars, name) ? vars[name] : getPath(vars, name);
}

function show(v: unknown): string {
  return typeof v === "string" ? v : typeof v === "object" ? JSON.stringify(v) : String(v);
}

/** Characters a path segment may carry unencoded (RFC 3986 pchar), except "@", which request paths refuse. */
const PCHAR_KEPT = /%(3A|2C|2B|3B|3D|24|26|21|27|28|29|2A)/gi;

/**
 * Encodes a value placed in a path. With the `path` filter, "/" separates segments and stays, and each segment keeps
 * the characters a path segment allows (":" "," "+" ...); dot segments are refused later by the request path check.
 */
function encodePathValue(text: string, segments: boolean): string {
  if (!segments) return encodeURIComponent(text);
  return text.split("/").map((s) => encodeURIComponent(s).replace(PCHAR_KEPT, (m) => decodeURIComponent(m))).join("/");
}

/** 20260320 as 20260321, 2026-03-20 as 2026-03-21; a time of day or anything else as it is. */
function nextDay(text: string): string {
  const m = /^(\d{4})(-?)(\d{2})\2(\d{2})$/.exec(text), at = m === null ? NaN : Date.UTC(Number(m[1]), Number(m[3]) - 1, Number(m[4]) + 1);
  return Number.isNaN(at) ? text : new Date(at).toISOString().slice(0, 10).replaceAll("-", m![2]!);
}

/** 2026-12-01T00:00:00Z as "2026-12-01 09:00:00", for a provider that takes Korean time and no offset; other text as it is. */
function koreanTime(text: string): string {
  const at = /^\d{4}-\d\d-\d\d[T ]\d\d:\d\d(?::\d\d(?:\.\d+)?)?\s*(?:Z|[+-]\d\d:?\d\d)$/i.test(text) ? Date.parse(text.replace(/ (?=\d\d:)/, "T").replace(/\s+/g, "")) : NaN;
  return Number.isNaN(at) ? text : new Date(at + 9 * 3_600_000).toISOString().slice(0, 19).replace("T", " ");
}

const BARE_DAY = /^\d{4}-?\d{2}-?\d{2}$/;
/** 2026-12-05 as the moment that day is over in Korea, for a provider that gives what is before a time: that day is meant to be in. */
function koreanDayEnd(text: string): string {
  return BARE_DAY.test(text) ? `${nextDay(text).replace(/^(\d{4})-?(\d{2})-?(\d{2})$/, "$1-$2-$3")}T00:00:00+09:00` : text;
}

/** A day or a time as the seconds or milliseconds of Unix (UTC where no offset stands); as an end, a day counts to its last moment. Numbers and other text stay. */
function epoch(text: string, filter: string): string {
  const day = BARE_DAY.test(text), end = filter.endsWith("_end"), unit = filter.startsWith("epoch_ms") ? 1 : 1000;
  if (!day && !/^\d{4}-\d\d-\d\d[T ]\d\d:\d\d/.test(text)) return text;
  const iso = day ? `${(end ? nextDay(text) : text).replace(/^(\d{4})-?(\d{2})-?(\d{2})$/, "$1-$2-$3")}T00:00:00Z` : /(?:Z|[+-]\d\d:?\d\d)$/i.test(text) ? text.replace(" ", "T") : `${text.replace(" ", "T")}Z`;
  const at = Date.parse(iso);
  return Number.isNaN(at) ? text : String(Math.floor(at / unit) - (day && end ? 1 : 0));
}
const EPOCH = /^epoch_m?s(?:_end)?$/;
/** The same for a tool written in code: a number, or the value as it was when it is no day or time. */
export function epochOf(value: unknown, filter: "epoch_s" | "epoch_ms" | "epoch_s_end" | "epoch_ms_end"): unknown {
  const text = typeof value === "string" ? epoch(value.trim(), filter) : undefined;
  return text !== undefined && /^\d+$/.test(text) ? Number(text) : value;
}

/**
 * Fills {{name}} placeholders. Filters: upper, lower, default:value, urlencode (percent-encode the value), json (escape for
 * the inside of a JSON string), next_day (the day after a date, for a provider that leaves the end date out: the user's last day
 * is meant to be in), korean_time (a time with an offset as Korean time without one), korean_day_end (a day without a time as the
 * midnight that ends it in Korea), epoch_s, epoch_ms, epoch_s_end, epoch_ms_end (a day or a time as Unix seconds or milliseconds), two_digits (2 as "02"), path (in a
 * request path: keep "/" between segments). {{secret.*}} is left for the pipeline.
 * Returns undefined when any variable without a default is missing, so a partly filled value is never sent
 * (the caller omits the field or reports it).
 */
export function renderTemplate(tpl: string, vars: Record<string, unknown>, encode = false): string | undefined {
  let anyMissing = false;
  const out = tpl.replace(PLACEHOLDER, (all, name: string, filters: string) => {
    if (name === "secret" || name.startsWith("secret.")) return all;
    let value = lookup(vars, name);
    let missing = value === undefined || value === null;
    let text = missing ? "" : show(value);
    let segments = false;
    for (const f of filters.split("|").slice(1).map((s) => s.trim())) {
      if (f === "upper") text = text.toUpperCase();
      else if (f === "lower") text = text.toLowerCase();
      else if (f === "next_day") text = nextDay(text);
      else if (f === "korean_time") text = koreanTime(text);
      else if (f === "korean_day_end") text = koreanDayEnd(text);
      else if (EPOCH.test(f)) text = epoch(text, f);
      else if (f === "two_digits") text = /^\d$/.test(text) ? `0${text}` : text;
      else if (f === "path") segments = true;
      else if (f === "urlencode") text = encodeURIComponent(text);
      else if (f === "json") text = JSON.stringify(text).slice(1, -1);
      else if (f.startsWith("default:") && missing) { text = f.slice("default:".length); missing = false; value = text; }
    }
    if (missing) anyMissing = true;
    return encode ? encodePathValue(text, segments) : text;
  });
  return anyMissing ? undefined : out;
}

const SINGLE = /^\{\{\s*([^{}|]+?)\s*((?:\|[^{}]*)?)\}\}$/;

/** Like renderTemplate, but a template that is exactly one placeholder keeps the value's type (number, boolean, ...). */
export function renderTyped(tpl: string, vars: Record<string, unknown>): unknown {
  const m = SINGLE.exec(tpl);
  if (!m || m[1]!.startsWith("secret")) return renderTemplate(tpl, vars);
  const filters = m[2]!.split("|").slice(1).map((x) => x.trim());
  if (filters.some((f) => f === "upper" || f === "lower" || f === "next_day" || f === "korean_time" || f === "korean_day_end" || EPOCH.test(f) || f === "two_digits")) return renderTemplate(tpl, vars);
  const value = lookup(vars, m[1]!);
  if (value !== undefined && value !== null) return value;
  return renderTemplate(tpl, vars);
}

export function renderValues(obj: Record<string, string> | undefined, vars: Record<string, unknown>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(obj ?? {})) {
    const r = renderTemplate(v, vars);
    if (r !== undefined) out[k] = r;
  }
  return out;
}

const isPrimitive = (v: unknown) => v === null || ["string", "number", "boolean"].includes(typeof v);
function same(a: unknown, b: unknown): boolean {
  if (a === undefined) return false;
  return isPrimitive(a) && isPrimitive(b) ? String(a) === String(b) : JSON.stringify(a) === JSON.stringify(b);
}

/** The text `contains` looks in, made when first asked for and kept: several rules look at the same answer, which may be megabytes. */
export function textOf(data: unknown): () => string {
  let text: string | undefined;
  return () => (text ??= typeof data === "string" ? data : JSON.stringify(data) ?? "");
}

/** Evaluates a condition against a parsed response (or a text body for `contains`). Keys of one condition are ANDed. */
export function evalCond(c: Cond, data: unknown, text: () => string = textOf(data)): boolean {
  const checks: boolean[] = [];
  if (c.exists !== undefined) checks.push(getPath(data, c.exists) !== undefined);
  for (const [p, v] of Object.entries(c.eq ?? {})) checks.push(same(getPath(data, p), v));
  for (const [p, v] of Object.entries(c.ne ?? {})) checks.push(!same(getPath(data, p), v));
  for (const [p, vs] of Object.entries(c.in ?? {})) checks.push(vs.some((v) => same(getPath(data, p), v)));
  for (const [p, vs] of Object.entries(c.not_in ?? {})) checks.push(!vs.some((v) => same(getPath(data, p), v)));
  if (c.contains !== undefined) checks.push(text().includes(c.contains));
  if (c.any) checks.push(c.any.some((s) => evalCond(s, data, text)));
  if (c.all) checks.push(c.all.every((s) => evalCond(s, data, text)));
  return checks.length > 0 && checks.every(Boolean);
}
