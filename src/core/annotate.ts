// Helpers for annotating tool answers: date parsing, timestamps, number coercion, coverage notes.
import { SonbalError } from "./types.js";
import { stamp } from "./time.js";

export type Stamp = { utc: string; local: string };

const DAY_MS = 86_400_000;
const ACCEPTED = "use YYYY-MM-DD (also YYYYMMDD, YYYY/MM/DD, YYYY-MM, YYYYMM, YYYY or an ISO date-time)";

function badDate(v: unknown): SonbalError {
  return new SonbalError("bad_request", `unrecognised date '${String(v)}' (${ACCEPTED})`);
}

function validYmd(y: number, m: number, d: number): string | undefined {
  const t = new Date(Date.UTC(y, m - 1, d));
  if (t.getUTCFullYear() !== y || t.getUTCMonth() !== m - 1 || t.getUTCDate() !== d) return undefined;
  return `${String(y).padStart(4, "0")}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
}

/** Normalises the accepted date forms to YYYY-MM-DD. */
export function parseDay(v: string): string {
  const s = String(v ?? "").trim();
  const forms: Array<[RegExp, (m: RegExpMatchArray) => [number, number, number]]> = [
    [/^(\d{4})-(\d{2})-(\d{2})$/, (m) => [+m[1]!, +m[2]!, +m[3]!]],
    [/^(\d{4})(\d{2})(\d{2})$/, (m) => [+m[1]!, +m[2]!, +m[3]!]],
    [/^(\d{4})\/(\d{2})\/(\d{2})$/, (m) => [+m[1]!, +m[2]!, +m[3]!]],
    [/^(\d{4})-(\d{2})$/, (m) => [+m[1]!, +m[2]!, 1]],
    [/^(\d{4})(\d{2})$/, (m) => [+m[1]!, +m[2]!, 1]],
    [/^(\d{4})$/, (m) => [+m[1]!, 1, 1]],
    [/^(\d{4})-(\d{2})-(\d{2})[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?$/i, (m) => [+m[1]!, +m[2]!, +m[3]!]],
  ];
  for (const [re, pick] of forms) {
    const m = s.match(re);
    if (!m) continue;
    const out = validYmd(...pick(m));
    if (out) return out;
  }
  throw badDate(v);
}

/** YYYY-MM-DD (UTC midnight), ISO date-time (UTC when no zone) or epoch ms -> epoch ms. */
export function toMs(v: string | number): number {
  if (typeof v === "number") {
    if (Number.isFinite(v)) return v;
    throw badDate(v);
  }
  const s = String(v ?? "").trim();
  if (/^\d{12,}$/.test(s)) return Number(s);
  const iso = s.match(/^(\d{4}-\d{2}-\d{2})[T ](.+)$/);
  if (iso) {
    const hasZone = /(?:Z|[+-]\d{2}:?\d{2})$/i.test(iso[2]!);
    const ms = Date.parse(hasZone ? `${iso[1]}T${iso[2]}` : `${iso[1]}T${iso[2]}Z`);
    if (Number.isFinite(ms)) return ms;
    throw badDate(v);
  }
  const day = parseDay(s);
  return Date.parse(`${day}T00:00:00Z`);
}

export function msStamp(ms: number | string | undefined, timeZone: string): Stamp | undefined {
  if (ms === undefined || ms === null || ms === "") return undefined;
  const n = typeof ms === "number" ? ms : toMs(ms);
  if (!Number.isFinite(n)) return undefined;
  return stamp(n, timeZone);
}

/** Provider placeholders ("." "NA" "" "-" null) become null; numeric strings become numbers. */
export function num(v: unknown): number | null {
  if (v === null || v === undefined) return null;
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  if (typeof v !== "string") return null;
  const s = v.trim();
  if (s === "" || s === "." || s === "-" || s.toUpperCase() === "NA") return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}

export interface Coverage { first_trade_date?: string; requested_start?: string; first_bar?: string; note?: string; no_data_reason?: string }

const dayNum = (d: string): number => Date.parse(`${parseDay(d)}T00:00:00Z`) / DAY_MS;

/** Explains gaps between the requested range and the data returned (listing date, history depth). */
export function coverage(o: { firstTradeDate?: string; requestedStart?: string; firstBar?: string; requestedEnd?: string }): Coverage | undefined {
  const info: Coverage = {};
  const ft = o.firstTradeDate ? parseDay(o.firstTradeDate) : undefined;
  if (ft) info.first_trade_date = ft;
  if (!o.firstBar) {
    if (!ft && !o.requestedStart && !o.requestedEnd) return undefined;
    info.no_data_reason = ft && o.requestedEnd && dayNum(o.requestedEnd) < dayNum(ft)
      ? "requested range ends before the first trade date (listing)"
      : "no bars in the requested range";
  } else if (o.requestedStart) {
    const first = parseDay(o.firstBar);
    const start = parseDay(o.requestedStart);
    if (dayNum(first) - dayNum(start) > 7) {
      info.requested_start = start;
      info.first_bar = first;
      info.note = "no data before first_bar: " + (ft && dayNum(first) <= dayNum(ft) + 7
        ? "listing date"
        : "listing date, provider history depth or market holidays");
    }
  }
  return Object.keys(info).length ? info : undefined;
}
