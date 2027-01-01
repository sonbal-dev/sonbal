// Some providers give a series as lists side by side: Yahoo's chart has a list of times and one each of opens, highs and
// closes; Open-Meteo a list of hours and one of temperatures. fields and where ask for rows, found none in such an answer and
// were dropped without a word (2027-01-01: "the five highest months" came back as all 300). Alpha Vantage has a record under
// each day's name, and the ECB answers in CSV: the same.

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const isScalar = (v: unknown): boolean => v === null || typeof v === "number" || typeof v === "string" || typeof v === "boolean";
const DEPTH = 4, DAY_S = 86_400;

/** The lists of values under an object, also inside its objects and its lists of one (indicators.quote[0]). */
function listsOf(o: Obj, depth = 0): Array<[string, unknown[]]> {
  const out: Array<[string, unknown[]]> = [];
  for (const [k, v] of Object.entries(o)) {
    if (Array.isArray(v) && v.length > 1 && v.every(isScalar)) out.push([k, v]);
    else if (depth < DEPTH) { const inner = Array.isArray(v) && v.length === 1 ? v[0] : v; if (isObj(inner)) out.push(...listsOf(inner, depth + 1)); }
  }
  return out;
}

type Clock = (seconds: number) => string;
/** The first value a test accepts among an object's own fields and those of its objects. */
function first<T>(o: Obj, take: (k: string, v: unknown) => T | undefined, depth = 0): T | undefined {
  for (const [k, v] of Object.entries(o)) { const t = take(k, v); if (t !== undefined) return t; }
  if (depth < DEPTH) for (const given of Object.values(o)) {
    const v = Array.isArray(given) && given.length === 1 ? given[0] : given, t = isObj(v) ? first(v, take, depth + 1) : undefined;
    if (t !== undefined) return t;
  }
  return undefined;
}
/** Local time as the answer names its zone (its offset of today is an hour off for half of the year), else by the offset it gives, else UTC. */
export function clockOf(o: Obj): Clock {
  const zone = first(o, (k, v) => (/time_?zone/i.test(k) && typeof v === "string" && /^[A-Z][A-Za-z]+\/[A-Za-z_/-]+$/.test(v) ? v : undefined));
  try {
    if (zone !== undefined) { const f = new Intl.DateTimeFormat("sv-SE", { timeZone: zone, dateStyle: "short", timeStyle: "short" }); return (t) => f.format(new Date(t * 1000)); }
  } catch { /* a zone this computer does not know */ }
  const offset = first(o, (k, v) => (/^(?:gmtoffset|utc_offset_seconds)$/.test(k) && typeof v === "number" ? v : undefined)) ?? 0;
  return (t) => new Date((t + offset) * 1000).toISOString().slice(0, 16).replace("T", " ");
}

/** Epoch seconds or milliseconds as local days, or minutes when the steps are shorter than a day. */
function dates(times: unknown[], clock: Clock): string[] | undefined {
  if (!times.every((t) => typeof t === "number" && t > 1e8 && t < 1e13)) return undefined;
  const s = (times as number[]).map((t) => (t > 1e11 ? t / 1000 : t)), steps = s.slice(1).map((t, i) => t - s[i]!).sort((a, b) => a - b);
  const byDay = steps[steps.length >> 1]! >= DAY_S * 0.8;
  return s.map((t) => clock(t).slice(0, byDay ? 10 : 16));
}

/** The rows of such an answer when they have one of the names asked for; undefined when it is no such answer. */
export function sideBySide(data: unknown, names: readonly string[]): Obj[] | undefined {
  const walk = (v: unknown, depth: number): Obj[] | undefined => {
    if (Array.isArray(v)) return v.length === 1 ? walk(v[0], depth) : undefined;   // several series: whose rows would they be?
    if (!isObj(v) || depth > DEPTH) return undefined;
    const lists = listsOf(v), byLength = new Map<number, Map<string, unknown[]>>();
    for (const [k, list] of lists) { const m = byLength.get(list.length) ?? new Map<string, unknown[]>(); if (!m.has(k)) m.set(k, list); byLength.set(list.length, m); }
    // An answer may have hours and days, each with lists of their own length: those with the names asked for.
    for (const [n, columns] of [...byLength].filter(([, m]) => m.size > 1).sort((a, b) => b[1].size - a[1].size)) {
      const time = [...columns].find(([k]) => /^(?:timestamps?|times?|t)$/i.test(k)), day = time && !columns.has("date") ? dates(time[1], clockOf(v)) : undefined;
      if (!names.some((k) => columns.has(k) || (day !== undefined && k === "date"))) continue;
      return Array.from({ length: n }, (_, i) => ({ ...(day ? { date: day[i] } : {}), ...Object.fromEntries([...columns].map(([k, list]) => [k, list[i]])) }));
    }
    return undefined;
  };
  return walk(data, 0) ?? keyed(data, names);
}

const DAY = /^\d{4}-\d{2}(?:-\d{2})?/;
/** Records under the names of their days or codes ({"2026-12-30": {open, close}, …}) as rows, the name among them as date or key. */
function keyed(data: unknown, names: readonly string[], depth = 0): Obj[] | undefined {
  if (!isObj(data) || depth > DEPTH) return undefined;
  const all = Object.entries(data);
  if (all.length > 1 && all.every(([, v]) => isObj(v))) {
    const label = all.every(([k]) => DAY.test(k)) ? "date" : "key", rows = all.map(([k, v]) => ({ [label]: k, ...(v as Obj) }));
    if (names.some((n) => rows.some((r) => n in r && isScalar(r[n]) && n !== "key"))) return rows;
  }
  for (const [, v] of all) { const rows = keyed(v, names, depth + 1); if (rows !== undefined) return rows; }
  return undefined;
}

/** A text of lines with the same columns, the first line their names (CSV), as rows; undefined for any other text. */
export function csvRows(text: string): Obj[] | undefined {
  const lines = text.trim().split(/\r?\n/);
  if (lines.length < 2) return undefined;
  const cells = (line: string): string[] => [...line.matchAll(/(?:^|,)(?:"((?:[^"]|"")*)"|([^,]*))/g)].map((m) => (m[1] !== undefined ? m[1].replaceAll('""', '"') : m[2] ?? ""));
  const head = cells(lines[0]!);
  if (head.length < 2 || head.some((h) => h.trim() === "" || h.length > 80) || new Set(head).size < head.length) return undefined;
  const rows = lines.slice(1).map(cells);
  return rows.every((r) => r.length === head.length) ? rows.map((r) => Object.fromEntries(head.map((h, i) => [h, r[i]]))) : undefined;
}
