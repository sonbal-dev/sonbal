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

/**
 * Fills {{name}} placeholders. Filters: upper, lower, default:value, urlencode (percent-encode the value), json (escape for
 * the inside of a JSON string), path (in a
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
  if (filters.some((f) => f === "upper" || f === "lower")) return renderTemplate(tpl, vars);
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
