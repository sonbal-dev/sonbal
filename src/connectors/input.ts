import { countryCode, isCountryCode } from "./country.js";
import { saidCode, ofCoins } from "./said-code.js";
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

/**
 * "33평", "84㎡" for a size people say, which looks itself for 평 and for ㎡. Never for a limit in ㎡ (area_min): 100평 is
 * 330 there, and 100 would be searched without a word.
 */
const takesSize = (f: InputField): boolean => /^(?:A s|S)izes? people say|^Exclusive ㎡/.test(f.description ?? "");
const saidSize = (f: InputField, s: string): number | undefined => (takesSize(f) ? Number(/^(?:전용\s*|공급\s*)?(\d+(?:\.\d+)?)\s*(?:평형?|㎡|m²|m2|제곱미터)$/.exec(s.trim())?.[1] ?? NaN) || undefined : undefined);

function coerce(name: string, f: InputField, v: unknown): unknown {
  if (typeof v === "number" && f.type === "string" && DATE_NAME.test(name) && /^(?:19|20)\d{2}(?:\d{2}){0,2}$/.test(String(v))) return String(v);
  // A list of one where one is asked for (ids: ["a_1"]).
  if (f.type === "string" && Array.isArray(v) && v.length === 1 && typeof v[0] === "string") return v[0];
  // 84.96, as another tool gave the exclusive area, for 84.
  if (f.type === "integer" && takesSize(f) && /^\d+\.\d+$/.test(String(v).trim())) return Math.floor(Number(v));
  if (typeof v !== "string" || Array.isArray(f.type)) return v;
  const t = typesOf(f)[0]!;
  const s = v.trim();
  if ((t === "number" || t === "integer") && /^-?(\d+\.?\d*|\.\d+)$/.test(s)) return Number(s);
  if (t === "number" || t === "integer") { const n = saidSize(f, s); if (n !== undefined) return t === "integer" ? Math.floor(n) : n; }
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
const SAME_THING = [["endpoint", "path", "dataset"], ["flow", "dataflow", "dataset"], ["symbol", "ticker", "code", "stock_code", "srtn_cd"], ["company", "corp", "corp_code", "corp_name", "company_name", "symbol", "ticker", "stock_code", "code"], ["query", "q", "keyword", "keywords", "search", "text", "name"], ["items", "item", "item_code", "item_code1"], ["pyeong", "area", "size"], ["near", "region"], ["title", "place", "city", "page"]];
/** What an exchange calls the coin or contract asked for, by whom it is called symbol. Not the other way round: market is KOSPI too. */
const isPair = (asked: string, own: string): boolean => ["symbol", "ticker", "coin"].includes(asked) && ["instid", "contract", "pair", "market", "markets", "ids", "id", "coins"].includes(own);
/** The smallest size of a home that is no number of rows. */
const SIZE_FROM = 30;
const rowCount = (name: string, own: string, value: unknown): boolean => name === "size" && own === "pyeong" && Number(value) < SIZE_FROM;
/** The same for arguments that may be left out: fewer, since nothing is missing that says one was meant. */
const SAME_OPTION = [["near", "place"], ["near", "location"], ["report", "reprt_code"], ["year", "bsns_year"], ["symbol", "base", "coin"], ["kind", "type", "category", "target"], ["country", "nation"], ["place", "city", "location"],
  ["company", "corp", "corp_code", "corp_name", "company_name", "symbol", "ticker", "stock_code"], ["interval", "unit", "timeframe", "granularity", "resolution"], ["provider", "source", "connector"], ["body", "json", "payload"],
  ["query", "q", "keyword", "keywords", "search", "name"], ["pyeong", "area"], ["near", "region"], ["home", "ho"]];
/** The spans an argument may be meant by its unit (days): the tool's one span in that unit (forecast_days). */
const spansNamed = (unit: string, input: Record<string, InputField>): string[] => (/^(?:hours|days|weeks|months|years)$/i.test(unit)
  ? Object.entries(input).filter(([k, f]) => /^(?:integer|number)$/.test(String(f.type)) && k.toLowerCase().endsWith(`_${unit.toLowerCase()}`)).map(([k]) => k) : []);
/** One name is the other's plural, or both are SAME_OPTION. */
const isOption = (a: string, b: string): boolean => a === `${b}s` || a.replace(/ies$/, "y") === b || b === `${a}s` || SAME_OPTION.some((g) => g.includes(a) && g.includes(b));

/**
 * Several names not the tool's own, each taken for the one argument it can mean and that is not given ({ city, days } for
 * place and forecast_days). All or none of them by itself: a name that could be two arguments, or two names for one, stay.
 */
function eachUnderNearName(given: Record<string, unknown>, unknown: string[], input: Record<string, InputField>): Record<string, unknown> {
  const free = Object.entries(input).filter(([k]) => given[k] === undefined || given[k] === null);
  const to = new Map<string, string>();
  for (const name of unknown) {
    const a = name.toLowerCase(), spans = spansNamed(name, input).filter((k) => free.some(([f]) => f === k));
    const meant = spans.length === 1 ? spans : free.filter(([k, f]) => { const b = k.toLowerCase(); return isOption(a, b) || (f.required === true && f.default === undefined && !rowCount(a, b, given[name]) && ((isPair(a, b) && ofCoins(f)) || SAME_THING.some((g) => g.includes(a) && g.includes(b)))); }).map(([k]) => k);
    if (meant.length === 1) to.set(name, meant[0]!);
  }
  const taken = [...to.values()];
  for (const [k, v] of [...to]) if (taken.filter((x) => x === v).length > 1) to.delete(k);
  return to.size === 0 ? given : Object.fromEntries(Object.entries(given).filter(([k]) => !([...to.values()].includes(k) && Object.hasOwn(input, k))).map(([k, v]) => [to.get(k) ?? k, v]));
}

/** The parts of an argument written as one path ("provider/dataset/series, e.g. ECB/EXR/M.USD.EUR") given each by its name. */
function joined(given: Record<string, unknown>, input: Record<string, InputField>): Record<string, unknown> {
  for (const [name, f] of Object.entries(input)) {
    const parts = given[name] === undefined && f.required === true ? /^[a-z_]+(?:\/[a-z_]+)+(?=[,. ])/.exec(f.description ?? "")?.[0].split("/") : undefined;
    if (!parts?.every((p) => typeof given[p] === "string" && !Object.hasOwn(input, p))) continue;
    return { ...Object.fromEntries(Object.entries(given).filter(([k]) => !parts.includes(k))), [name]: parts.map((p) => given[p]).join("/") };
  }
  return given;
}

/**
 * A name that is almost the one asked for (series for series_id, symbols for symbol) is taken as it: only when it is the
 * one unknown argument, and either one optional argument is its singular, plural or SAME_OPTION, or exactly one required argument is missing, and one name is the other's first or last word or plural, or both are
 * words for the same thing (code and symbol).
 */
export function underNearName(args: unknown, input: Record<string, InputField>): unknown {
  if (typeof args !== "object" || args === null || Array.isArray(args)) return args;
  const given = joined(underUsualNames(args as Record<string, unknown>, input), input);
  const unknown = Object.keys(given).filter((k) => !Object.hasOwn(input, k));
  const missing = Object.entries(input).filter(([k, f]) => f.required && f.default === undefined && (given[k] === undefined || given[k] === null)).map(([k]) => k);
  // A span of time by its unit (days) is the tool's one span in that unit (forecast_days).
  if (unknown.length > 1) return eachUnderNearName(given, unknown, input);
  if (unknown.length === 1 && missing.length === 0) {
    const spans = spansNamed(unknown[0]!, input);
    if (spans.length === 1 && given[spans[0]!] === undefined) { const { [unknown[0]!]: v, ...rest } = given; return { ...rest, [spans[0]!]: v }; }
  }
  if (unknown.length === 1 && missing.length === 0) {
    const a = unknown[0]!.toLowerCase();
    const meant = Object.keys(input).filter((k) => isOption(a, k.toLowerCase()));
    if (meant.length === 1 && given[meant[0]!] === undefined) return Object.fromEntries(Object.entries(given).map(([k, v]) => [k === unknown[0] ? meant[0]! : k, v]));
  }
  if (unknown.length !== 1 || missing.length !== 1) return given;
  const [a, b] = [unknown[0]!.toLowerCase(), missing[0]!.toLowerCase()];
  const within = (s: string, l: string): boolean => l.startsWith(`${s}_`) || l.endsWith(`_${s}`) || l === `${s}s`;
  // size: 5 is five rows to the one who writes it, and was answered with the trades of a complex's type no. 5.
  if (rowCount(a, b, given[unknown[0]!])) return given;
  const alike = (isPair(a, b) && ofCoins(input[missing[0]!]!)) || SAME_THING.some((g) => g.includes(a) && g.includes(b)) || (isCountryCode(input[missing[0]!]!) && /^(?:name|nation|country(?:_?(?:name|code))?|code)$/.test(a));
  if (a !== b && !alike && !within(a, b) && !within(b, a)) return given;
  return Object.fromEntries(Object.entries(given).filter(([k]) => k !== missing[0]).map(([k, v]) => [k === unknown[0] ? missing[0]! : k, v]));
}

/** Text that is a list with commas between, by its own description. */
const COMMA_LIST = /joined with ['"`]?,|comma[- ]separated|separated by commas/i;
/** Words for one length of time: what an AI writes where a provider wants its own letter. */
const PERIODS = [["year", "yearly", "annual", "annually"], ["half", "half year", "half-year", "semiannual"], ["quarter", "quarterly"], ["month", "monthly"], ["week", "weekly"], ["day", "daily"]];
const samePeriod = (a: string, b: string): boolean => PERIODS.some((g) => g.includes(a) && g.includes(b));

const UNITS: Array<[RegExp, string]> = [[/^(?:m|min|mins|minutes?)$/, "min"], [/^(?:h|hr|hrs|hours?|hourly)$/, "h"], [/^(?:d|days?|daily|date)$/, "d"], [/^(?:w|wk|weeks?|weekly)$/, "w"], [/^(?:mo|mon|months?|monthly)$/, "mo"], [/^(?:y|yr|years?|yearly|annual(?:ly)?)$/, "y"]];
/** One length of time however it is written: 1h, 60min, minutes/60 and hour are 60 minutes; 1M is a month and 1m a minute. */
function lengthOf(text: string): string | undefined {
  const s = text.trim(), p = /^(\d+)?[\s_-]?([A-Za-z]+)$/.exec(s) ?? undefined, q = /^([A-Za-z]+)\/(\d+)$/.exec(s);
  const n = q ? q[2] : p?.[1], word = q ? q[1]! : p?.[2];
  if (word === undefined || (word.length === 1 && n === undefined)) return undefined;
  const unit = word === "M" ? "mo" : UNITS.find(([re]) => re.test(word.toLowerCase()))?.[1];
  if (unit === undefined) return undefined;
  const count = Number(n ?? 1);
  return unit === "h" ? `${count * 60}min` : `${count}${unit}`;
}
/** The one choice of the same length of time; a bare number is minutes where the choices are lengths. */
function choiceOfLength(f: InputField, v: string): unknown {
  const lengths = f.enum!.map((e) => (typeof e === "string" ? lengthOf(e) : undefined));
  if (lengths.filter((x) => x !== undefined).length < 2) return undefined;
  const asked = lengthOf(/^\d+$/.test(v.trim()) ? `${v.trim()}min` : v);
  const same = f.enum!.filter((_, i) => lengths[i] !== undefined && lengths[i] === asked);
  return same.length === 1 ? same[0] : undefined;
}

/** The one choice whose name in the field's own description is this word: "stk KOSPI, ksq KOSDAQ" makes kospi stk; "M month" makes monthly M. */
function choiceNamed(f: InputField, v: string): unknown {
  const asked = v.trim().toLowerCase();
  const named = f.enum!.filter((e) => {
    const code = String(e).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const label = new RegExp(`(?:^|[,.;:]\\s*)${code}(?:\\s+|:\\s*)(?:\\(([^()]+)\\)|([^,.;:()]+))`, "u").exec(f.description ?? "");
    const name = (label?.[1] ?? label?.[2])?.trim().toLowerCase();
    return name !== undefined && (name === asked || samePeriod(name, asked));
  });
  return named.length === 1 ? named[0] : undefined;
}

/** What may be given, each with the words that stand for it: a list of bare codes made a small model guess another code. */
function choicesOf(choices: readonly unknown[], words: Readonly<Record<string, unknown>> = {}): string {
  return choices.map((e) => { const said = Object.entries(words).filter(([, v]) => v === e).map(([w]) => w); return `${JSON.stringify(e)}${said.length > 0 ? ` (${said.join(", ")})` : ""}`; }).join(", ");
}

/** One value, or several in one text, where a list is wanted: "A1", "A1,B1", '["A1"]'; and a list's own words ("매매" for A1). */
function asList(f: InputField, v: unknown): unknown {
  let list = v;
  if (typeof v === "string" && f.items !== undefined) {
    const s = v.trim(), plain = typesOf(f.items).every((t) => t === "string" || t === "integer" || t === "number");
    if (s.startsWith("[")) { try { const p: unknown = JSON.parse(s); if (Array.isArray(p)) list = p; } catch { /* told as it is */ } }
    else if (plain && s !== "") list = s.split(",").map((x) => x.trim()).filter((x) => x !== "");
  } else if (typeof v === "number" && f.items !== undefined && typesOf(f.items).some((t) => matches(t, v))) list = [v];
  if (!Array.isArray(list) || f.items === undefined) return v;
  const choices = f.items.enum, words = Object.entries(f.words ?? {}), number = typesOf(f.items).every((t) => t === "integer" || t === "number");
  const out = list.map((x: unknown) => {
    if (typeof x !== "string") return x;
    if (number && /^-?\d+(?:\.\d+)?$/.test(x)) return Number(x);
    const size = number ? saidSize(f, x) : undefined; if (size !== undefined) return Math.floor(size);
    if (choices?.includes(x)) return x;
    return words.find(([w]) => w.toLowerCase() === x.trim().toLowerCase())?.[1] ?? choices?.find((e) => String(e).toLowerCase() === x.trim().toLowerCase()) ?? x;
  });
  return list === v && out.every((x, i) => x === (v as unknown[])[i]) ? v : out;
}

/** "10억", "3억 5천", "5,000만원" where a price is a number: in the unit the field's own description names. Undefined for a bare number, and where the unit is not plain. */
function saidMoney(name: string, f: InputField, v: string): number | undefined {
  const said = f.description ?? "", man = /만원/.test(said), won = /(?:in|,) 원(?![가-힣])/.test(said);
  if (!typesOf(f).some((t) => t === "integer" || t === "number") || !/price|deposit|rent|gap|amount/i.test(name) || man === won) return undefined;
  const m = /^(?:(\d+(?:\.\d+)?)억)?(?:(\d+(?:\.\d+)?)(천만|백만|만|천)?)?원?$/.exec(v.replace(/[\s,]/g, "")); if (m === null || (m[1] === undefined && m[3] === undefined)) return undefined;
  if (m[1] === undefined && m[3] === "천") return undefined;   // 5천 alone may be 5천원 or 5천만원
  const rest = m[2] === undefined ? 0 : Number(m[2]) * (m[3] === "천만" || m[3] === "천" ? 1000 : m[3] === "백만" ? 100 : 1);
  return Math.round((Number(m[1] ?? 0) * 10_000 + rest) * (won ? 10_000 : 1));
}

/**
 * A choice in other letter case: KOSDAQ where kosdaq is wanted; and a list where the provider takes text with commas. For tools that only read: an order takes its side and
 * type exactly as declared. Whole words only: 1M is a month and 1m a minute.
 */
export function inTheirCase(args: unknown, input: Record<string, InputField>): unknown {
  if (typeof args !== "object" || args === null || Array.isArray(args)) return args;
  return Object.fromEntries(Object.entries(args).map(([k, v]) => {
    const f = Object.hasOwn(input, k) ? input[k]! : undefined, choices = f?.enum;
    if (f?.type === "array") return [k, asList(f, v)];
    if (f?.max !== undefined && /^\d+$/.test(String(v)) && Number(v) > f.max) return [k, f.max];
    if (f?.type === "string" && Array.isArray(v) && v.length > 0 && v.every((x) => typeof x === "string" || typeof x === "number") && COMMA_LIST.test(f.description ?? "")) return [k, v.join(",")];
    const sum = f !== undefined && !choices && typeof v === "string" ? saidMoney(k, f, v) : undefined; if (sum !== undefined) return [k, sum];
    if (!choices || choices.includes(v) || (typeof v !== "string" && typeof v !== "number")) return [k, v];
    if (typeof v === "number") return [k, f!.type === "string" ? (choices.includes(String(v)) ? String(v) : choiceOfLength(f!, String(v))) ?? v : v];
    const word = Object.entries(f!.words ?? {}).find(([w]) => w.toLowerCase() === v.trim().toLowerCase());
    if (word) return [k, word[1]];
    const same = /^[a-z_]{3,}$/i.test(v) ? choices.filter((e) => String(e).toLowerCase() === v.toLowerCase()) : [];
    return [k, same.length === 1 ? same[0] : choiceNamed(f!, v) ?? choiceOfLength(f!, v) ?? v];
  }));
}

/**
 * What the names and words above were taken as, for the answer: a wrong guess is seen only when it is told ("days as
 * forecast_days", 'market "kospi" as "stk"'). Letter case, a number written as text and a list with commas change nothing.
 */
export function takenAs(given: unknown, used: unknown): string | undefined {
  if (typeof given !== "object" || given === null || typeof used !== "object" || used === null || Array.isArray(given) || Array.isArray(used)) return undefined;
  const a = given as Record<string, unknown>, b = used as Record<string, unknown>;
  const text = (v: unknown): string => String(v).trim().toLowerCase(), said: string[] = [];
  const gone = Object.keys(a).filter((k) => !Object.hasOwn(b, k)), come = Object.keys(b).filter((k) => !Object.hasOwn(a, k));
  for (const k of [...gone]) {
    const as = come.findIndex((c) => b[c] === a[k]);
    if (as >= 0) { said.push(`${k} as ${come.splice(as, 1)[0]!}`); gone.splice(gone.indexOf(k), 1); }
  }
  if (gone.length > 0 && come.length > 0) said.push(`${gone.join(", ")} as ${come.map((c) => `${c} ${JSON.stringify(b[c])}`).join(", ")}`);
  for (const k of Object.keys(a)) if (Object.hasOwn(b, k) && a[k] !== b[k] && text(a[k]) !== text(b[k])) said.push(`${k} ${JSON.stringify(a[k])} as ${JSON.stringify(b[k])}`);
  return said.length > 0 ? said.join(", ") : undefined;
}

/**
 * 20261230 or 2026.12.30 where the field is written YYYY-MM-DD, and 202612 where it is YYYY-MM: half of the tools take one form
 * and half the other. And back: 2026-11 where the field is written YYYYMM. A field that says it takes the bare form too is left as it is.
 */
function dashed(f: InputField, given: string): string {
  const said = f.description ?? "", k = /YYYY/.test(said) ? /^\s*((?:19|20)\d{2})년\s*(\d{1,2})월(?:\s*(\d{1,2})일)?\s*$/.exec(given) : null, two = (x: string): string => x.padStart(2, "0");
  // 2026-12-1, 2026/12/1: people leave the zeros out.
  const loose = /YYYY/.test(said) ? /^\s*((?:19|20)\d{2})([-./])(\d{1,2})\2(\d{1,2})\.?\s*$/.exec(given) : null;
  if (loose !== null) given = `${loose[1]}-${two(loose[3]!)}-${two(loose[4]!)}`;
  let v = k === null ? given : [k[1]!, two(k[2]!), ...(k[3] !== undefined ? [two(k[3])] : [])].join("-");
  // A month is wanted and its first or last day given: that month. Any other day of it would bring more than was asked, and is told.
  const day = /YYYY-?MM(?!-?DD)/.test(said) && !/YYYY-?MM-?DD/.test(said) ? /^\s*((?:19|20)\d{2})[-./]?(0[1-9]|1[0-2])[-./]?(0[1-9]|[12]\d|3[01])\.?\s*$/.exec(v) : null;
  if (day !== null && (day[3] === "01" || Number(day[3]) === new Date(Date.UTC(Number(day[1]), Number(day[2]), 0)).getUTCDate())) v = `${day[1]}-${day[2]}`;
  if (f.pattern !== undefined) return v;
  // The other way round: 2026-11 where YYYYMM is wanted. The ministry's trades answered it with "OK" and no trade at all.
  if (/YYYYMM/.test(said) && !/YYYY-MM/.test(said)) return /^\s*(?:19|20)\d{2}[-./](?:0[1-9]|1[0-2])(?:[-./](?:0[1-9]|[12]\d|3[01]))?\.?\s*$/.test(v) ? v.replace(/\D/g, "") : v;
  if (!/YYYY-MM/.test(said) || /YYYYMM/.test(said)) return v;
  const m = /^\s*((?:19|20)\d{2})[./]?(0[1-9]|1[0-2])(?:[./]?(0[1-9]|[12]\d|3[01]))?\.?\s*$/.exec(v);
  if (m === null) return v;
  if (m[3] !== undefined) return /YYYY-MM-DD/.test(said) ? `${m[1]}-${m[2]}-${m[3]}` : v;
  return /YYYY-MM(?!-DD)/.test(said) ? `${m[1]}-${m[2]}` : v;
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
    // World Bank: 한국;미국 as KR;US.
    if (typeof v === "string" && /^ISO2\/ISO3 code/.test(f.description ?? "")) v = v.split(";").map((c) => (/^[A-Za-z]{2,3}$/.test(c.trim()) ? c : countryCode(c) ?? c)).join(";");
    if (v === undefined) continue;
    if (!typesOf(f).some((t) => matches(t, v))) { errors.push(`"${name}" must be ${f.enum ? `one of ${f.enum.map((e) => JSON.stringify(e)).join(", ")}` : typesOf(f).join(" or ")}${typeof v === "number" && typesOf(f).includes("string") ? ` (in quotes, with any leading zeros: ${JSON.stringify(String(v))})` : ""}${f.description ? ` (${short(f.description)})` : ""}`); continue; }
    if (f.enum && !f.enum.some((e) => e === v)) { errors.push(`"${name}" must be one of ${choicesOf(f.enum, f.words)}${f.description ? ` (${short(f.description)})` : ""}`); continue; }
    if (f.max !== undefined && typeof v === "number" && v > f.max) { errors.push(`"${name}" is at most ${f.max}`); continue; }
    if (typeof v === "string") {
      v = dashed(f, v);
      const code = saidCode(defs, f, v as string, given);
      if ("error" in code) { errors.push(`"${name}" ${code.error}`); continue; }
      v = code.value;
    }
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
        const want = items.enum ? `one of ${choicesOf(items.enum, f.words)}` : typesOf(items).join(" or ");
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

const ROWS_NAMES = SAME_PLACE[2]!;
/** A number of rows asked of a tool that has no such argument: taken out, since every row (or its pages) comes anyway. */
export function withoutRowCount(args: unknown, input: Record<string, InputField>): { args: unknown; dropped?: string } {
  if (typeof args !== "object" || args === null || Array.isArray(args)) return { args };
  const own = Object.keys(input).some((k) => ROWS_NAMES.includes(k.toLowerCase()));
  const asked = Object.entries(args).filter(([k, v]) => /^(?:limit|rows|top|max_results|page_size)$/i.test(k) && !Object.hasOwn(input, k) && /^\d+$/.test(String(v)));
  if (own || asked.length !== 1) return { args };
  const name = asked[0]![0];
  return { args: Object.fromEntries(Object.entries(args).filter(([k]) => k !== name)), dropped: name };
}
