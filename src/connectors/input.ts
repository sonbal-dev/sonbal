import { countryCode, isCountryCode } from "./country.js";
import type { InputField, InputItems, InputType } from "./schema.js";

const typesOf = (f: InputField | InputItems): readonly InputType[] => (Array.isArray(f.type) ? f.type : [f.type as InputType]);

function matches(t: InputType, v: unknown): boolean {
  switch (t) {
    case "string": return typeof v === "string";
    case "number": return typeof v === "number" && Number.isFinite(v);
    case "integer": return typeof v === "number" && Number.isInteger(v);
    case "boolean": return typeof v === "boolean";
    case "array": return Array.isArray(v);
    case "object": return typeof v === "object" && v !== null && !Array.isArray(v);
  }
}

const DATE_NAME = /(?:^|_)(?:year|month|date|day|start|end|from|to|since|until|period)$/i;

/**
 * Strings become numbers/booleans when the field has exactly one such type (clients often send everything as text). A
 * number never becomes text: an order number or a code would lose its leading zeros unseen, so the caller sends it quoted.
 * The exception is a year, month or day (2027, 202701, 20270131) in an argument named for one: it had no zeros to lose.
 */
const OFF_WORDS = ["never", "none", "off"], ON_WORDS = ["always", "on"];
/**
 * true or false for a choice that has a word for off (read_url's render: auto, always, never): its word for on or off.
 * Without a word for on, true is what the argument does unasked (undefined here).
 */
function switched(f: InputField, v: unknown): unknown {
  const on = v === true || v === "true";
  if (!f.enum || (!on && v !== false && v !== "false") || f.enum.some((e) => e === v)) return v;
  const word = (words: string[]): unknown => f.enum!.find((e) => words.includes(String(e)));
  const off = word(OFF_WORDS);
  if (off === undefined) return v;
  return on ? word(ON_WORDS) ?? f.default : off;
}

function coerce(name: string, f: InputField, v: unknown): unknown {
  if (typeof v === "number" && f.type === "string" && DATE_NAME.test(name) && /^(?:19|20)\d{2}(?:\d{2}){0,2}$/.test(String(v))) return String(v);
  if (typeof v !== "string" || Array.isArray(f.type)) return v;
  const t = typesOf(f)[0]!;
  const s = v.trim();
  if ((t === "number" || t === "integer") && /^-?(\d+\.?\d*|\.\d+)$/.test(s)) return Number(s);
  if (t === "boolean" && (s === "true" || s === "false")) return s === "true";
  return v;
}

/**
 * The provider's own names for a tool's arguments: a request that sends `observation_start: "{{start}}"` takes
 * observation_start for start. An AI that knows the provider's API calls them so. Only a value that is the argument and
 * nothing else counts, never a name that is an argument itself or that stands for two.
 */
export function providerNames(input: Record<string, InputField> | undefined, ...sent: unknown[]): Record<string, string> {
  const names: Record<string, string> = {}, twice = new Set<string>();
  const walk = (v: unknown): void => {
    if (typeof v !== "object" || v === null) return;
    if (Array.isArray(v)) { v.forEach(walk); return; }
    for (const [k, x] of Object.entries(v)) {
      const own = typeof x === "string" ? /^\{\{\s*(\w+)\s*(?:\|[^{}]*)?\}\}$/.exec(x)?.[1] : undefined;
      if (own === undefined) { walk(x); continue; }
      if (own === k || !input || !Object.hasOwn(input, own) || Object.hasOwn(input, k)) continue;
      if (Object.hasOwn(names, k) && names[k] !== own) twice.add(k);
      names[k] = own;
    }
  };
  sent.forEach(walk);
  return Object.fromEntries(Object.entries(names).filter(([k]) => !twice.has(k)));
}

/** The arguments under the tool's own names. A name given both ways stays as it is, and is refused as unknown. */
export function underOwnNames(args: unknown, names: Record<string, string> | undefined, input: Record<string, InputField>): unknown {
  if (!names || typeof args !== "object" || args === null || Array.isArray(args)) return args;
  const given = args as Record<string, unknown>;
  if (!Object.keys(given).some((k) => Object.hasOwn(names, k) && !Object.hasOwn(input, k))) return args;
  return Object.fromEntries(Object.entries(given).map(([k, v]) => [Object.hasOwn(names, k) && !Object.hasOwn(input, k) && !Object.hasOwn(given, names[k]!) ? names[k]! : k, v]));
}

/** The usual names of a period's start and end and of how many rows to give: one of a tool's own is taken for another. */
const SAME_PLACE = [
  ["start", "from", "since", "begin", "start_date", "startdate", "date_from", "from_date", "fromdate", "start_time", "starttime"],
  ["end", "to", "until", "end_date", "enddate", "date_to", "to_date", "todate", "end_time", "endtime"],
  ["rows", "limit", "count", "size", "page_size", "pagesize", "per_page", "perpage", "display", "numofrows", "max_results", "top"],
];
/** A name of a group the tool has exactly one argument of, not given, when no other name given is of that group. */
function underUsualNames(given: Record<string, unknown>, input: Record<string, InputField>): Record<string, unknown> {
  const to = new Map<string, string>();
  for (const [at, group] of SAME_PLACE.entries()) {
    const names = (o: object): string[] => Object.keys(o).filter((k) => group.includes(k.toLowerCase()));
    const own = names(input), asked = names(given);
    // "from" may be a coordinate system, "start" a row's number: a period's end is a free text, a number of rows a number.
    const f = own.length === 1 ? input[own[0]!]! : undefined;
    if (f === undefined || f.enum !== undefined || !typesOf(f).includes(at < 2 ? "string" : "integer") && !(at === 2 && typesOf(f).includes("number"))) continue;
    if (own.length === 1 && asked.length === 1 && own[0] !== asked[0]) to.set(asked[0]!, own[0]!);
  }
  return asRange(to.size === 0 ? given : Object.fromEntries(Object.entries(given).map(([k, v]) => [to.get(k) ?? k, v])), input);
}

/** A period's two ends for a tool that takes them as one range of years ("date: Year or range, e.g. 2015:2025"). */
function asRange(given: Record<string, unknown>, input: Record<string, InputField>): Record<string, unknown> {
  const ends = SAME_PLACE.slice(0, 2).map((group) => Object.keys(given).filter((k) => group.includes(k.toLowerCase())));
  const range = Object.entries(input).filter(([, f]) => f.type === "string" && /range.*\b\d{4}:\d{4}\b/.test(f.description ?? "")).map(([k]) => k);
  if (range.length !== 1 || given[range[0]!] !== undefined || ends[0]!.length !== 1 || ends[1]!.length > 1 || ends.flat().some((k) => Object.hasOwn(input, k))) return given;
  const year = (k: string | undefined): string | undefined => (k === undefined ? String(new Date().getUTCFullYear()) : /^\d{4}(?=$|-|\d{4}$)/.exec(String(given[k]))?.[0]);
  const [from, to] = [year(ends[0]![0]), year(ends[1]![0])];
  if (from === undefined || to === undefined) return given;
  return { ...Object.fromEntries(Object.entries(given).filter(([k]) => !ends.flat().includes(k))), [range[0]!]: `${from}:${to}` };
}

/** Words the tools use for one thing: a security, what to search for, and an API's table. */
const SAME_THING = [["endpoint", "path", "dataset"], ["flow", "dataflow"], ["symbol", "ticker", "code", "stock_code", "srtn_cd"], ["query", "q", "keyword", "keywords", "search", "text", "name"], ["items", "item", "item_code", "item_code1"]];
/** The same for arguments that may be left out: fewer, since nothing is missing that says one was meant. */
const SAME_OPTION = [["symbol", "base", "coin"], ["kind", "type", "category"], ["country", "nation"], ["place", "city", "location"]];
/**
 * A name that is almost the one asked for (series for series_id, symbols for symbol) is taken as it: only when it is the
 * one unknown argument, and either one optional argument is its singular, plural or SAME_OPTION, or exactly one required argument is missing, and one name is the other's first or last word or plural, or both are
 * words for the same thing (code and symbol).
 */
export function underNearName(args: unknown, input: Record<string, InputField>): unknown {
  if (typeof args !== "object" || args === null || Array.isArray(args)) return args;
  const given = underUsualNames(args as Record<string, unknown>, input);
  const unknown = Object.keys(given).filter((k) => !Object.hasOwn(input, k));
  const missing = Object.entries(input).filter(([k, f]) => f.required && f.default === undefined && (given[k] === undefined || given[k] === null)).map(([k]) => k);
  // A span of time by its unit (days) is the tool's one span in that unit (forecast_days).
  if (unknown.length === 1 && missing.length === 0 && /^(?:hours|days|weeks|months|years)$/i.test(unknown[0]!)) {
    const spans = Object.entries(input).filter(([k, f]) => /^(?:integer|number)$/.test(String(f.type)) && k.toLowerCase().endsWith(`_${unknown[0]!.toLowerCase()}`)).map(([k]) => k);
    if (spans.length === 1 && given[spans[0]!] === undefined) { const { [unknown[0]!]: v, ...rest } = given; return { ...rest, [spans[0]!]: v }; }
  }
  if (unknown.length === 1 && missing.length === 0) {
    const a = unknown[0]!.toLowerCase();
    const meant = Object.keys(input).filter((k) => { const b = k.toLowerCase(); return a === `${b}s` || a.replace(/ies$/, "y") === b || b === `${a}s` || SAME_OPTION.some((g) => g.includes(a) && g.includes(b)); });
    if (meant.length === 1 && given[meant[0]!] === undefined) return Object.fromEntries(Object.entries(given).map(([k, v]) => [k === unknown[0] ? meant[0]! : k, v]));
  }
  if (unknown.length !== 1 || missing.length !== 1) return given;
  const [a, b] = [unknown[0]!.toLowerCase(), missing[0]!.toLowerCase()];
  const within = (s: string, l: string): boolean => l.startsWith(`${s}_`) || l.endsWith(`_${s}`) || l === `${s}s`;
  const alike = SAME_THING.some((g) => g.includes(a) && g.includes(b)) || (isCountryCode(input[missing[0]!]!) && /^(?:name|nation|country(?:_?(?:name|code))?|code)$/.test(a));
  if (a !== b && !alike && !within(a, b) && !within(b, a)) return given;
  return Object.fromEntries(Object.entries(given).filter(([k]) => k !== missing[0]).map(([k, v]) => [k === unknown[0] ? missing[0]! : k, v]));
}

/** The start of an argument's description, enough to fill it in. */
const short = (s: string): string => (s.length > 160 ? `${s.slice(0, 157).trimEnd()}...` : s);

export function validateInput(schema: Record<string, InputField> | undefined, args: unknown):
  { ok: true; value: Record<string, unknown> } | { ok: false; errors: string[] } {
  const defs = schema ?? {};
  if (args !== undefined && args !== null && (typeof args !== "object" || Array.isArray(args))) {
    return { ok: false, errors: ["arguments must be an object"] };
  }
  const given = (args ?? {}) as Record<string, unknown>;
  const errors: string[] = [];
  const value: Record<string, unknown> = {};
  const unknown = Object.keys(given).filter((key) => !Object.hasOwn(defs, key));
  for (const key of unknown) errors.push(`unknown argument "${key}"`);
  for (const [name, f] of Object.entries(defs)) {
    let v = Object.hasOwn(given, name) ? given[name] : undefined;
    if (v === undefined || v === null) {
      if (f.default !== undefined) value[name] = f.default;
      else if (f.required) errors.push(`missing required argument "${name}"${f.description ? ` (${short(f.description)})` : ""}`);
      continue;
    }
    v = coerce(name, f, switched(f, v));
    if (typeof v === "string" && isCountryCode(f)) v = countryCode(v) ?? v;
    if (v === undefined) continue;
    if (!typesOf(f).some((t) => matches(t, v))) { errors.push(`"${name}" must be ${f.enum ? `one of ${f.enum.map((e) => JSON.stringify(e)).join(", ")}` : typesOf(f).join(" or ")}${typeof v === "number" && typesOf(f).includes("string") ? ` (in quotes, with any leading zeros: ${JSON.stringify(String(v))})` : ""}${f.description ? ` (${short(f.description)})` : ""}`); continue; }
    if (f.enum && !f.enum.some((e) => e === v)) { errors.push(`"${name}" must be one of ${f.enum.map((e) => JSON.stringify(e)).join(", ")}${f.description ? ` (${short(f.description)})` : ""}`); continue; }
    if (f.pattern !== undefined && typeof v === "string" && (v !== "" || f.required)) {
      const form = new RegExp(f.pattern, "u"), bare = v.replace(/[-./\s]/g, "");
      // 2026-12-22 where 20261222 is wanted.
      if (!form.test(v) && form.test(bare)) v = bare;
      else if (!form.test(v)) { errors.push(`"${name}" has not the form it needs: ${JSON.stringify(v)}${f.description ? ` (${short(f.description)})` : ` (${f.pattern})`}`); continue; }
    }
    const items = f.items;
    if (items && Array.isArray(v)) {
      const bad = v.findIndex((x) => !typesOf(items).some((t) => matches(t, x)) || (items.enum !== undefined && !items.enum.some((e) => e === x)));
      if (bad >= 0) {
        const want = items.enum ? `one of ${items.enum.map((e) => JSON.stringify(e)).join(", ")}` : typesOf(items).join(" or ");
        errors.push(`"${name}" items must be ${want} (item ${bad} is not)`);
        continue;
      }
    }
    value[name] = v;
  }
  // A wrong name is most often a guess: say the names there are, so the next call is right.
  if (unknown.length > 0) {
    const names = Object.keys(defs);
    errors.push(names.length > 0 ? `the arguments are ${names.join(", ")}` : "it takes no arguments");
    // Often it is a column of the answer the caller knows from the description (fs_div: "CFS"): that is what where is for.
    const column = unknown.find((k) => ["string", "number", "boolean"].includes(typeof given[k]) && String(given[k]).length <= 60);
    if (Object.hasOwn(defs, "where") && column !== undefined) errors.push(`if ${column} is a column of the answer, keep the rows you want with where: ${JSON.stringify({ [column]: given[column] })}`);
  }
  return errors.length ? { ok: false, errors } : { ok: true, value };
}

export function toJsonSchema(schema: Record<string, InputField> | undefined):
  { type: "object"; properties: Record<string, object>; required?: string[] } {
  const properties: Record<string, object> = {};
  const required: string[] = [];
  for (const [name, f] of Object.entries(schema ?? {})) {
    const p: Record<string, unknown> = { type: Array.isArray(f.type) ? [...f.type] : f.type };
    if (f.description) p.description = f.description;
    if (f.enum) p.enum = [...f.enum];
    if (f.default !== undefined) p.default = f.default;
    // Some clients (VS Code language model tools, Gemini) reject an array schema without items.
    if (typesOf(f).includes("array")) {
      const items: Record<string, unknown> = {};
      if (f.items) {
        items.type = Array.isArray(f.items.type) ? [...f.items.type] : f.items.type;
        if (f.items.enum) items.enum = [...f.items.enum];
      }
      p.items = items;
    }
    properties[name] = p;
    if (f.required) required.push(name);
  }
  return required.length ? { type: "object", properties, required } : { type: "object", properties };
}
