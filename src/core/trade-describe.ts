// Human-readable description of a trade request, shown to the person who approves it (design section 6.7 step 1).
import type { ConnectorContext, ConnectorModule } from "../connectors/api.js";
import type { CallerRequest, PreparedRequest } from "./types.js";

export type TradeKind = "order" | "cancel" | "transfer" | "withdraw" | "other";
export const TRADE_KINDS: ReadonlySet<string> = new Set<TradeKind>(["order", "cancel", "transfer", "withdraw", "other"]);

/** One request field the summary line does not state, as the approver sees it (masked and cut where needed). */
export interface TradeDetail { name: string; value: string }

export interface TradeDescription {
  kind: TradeKind;
  summary: string;
  amount?: { currency: string; value: number; estimated?: boolean };
  /**
   * Filled by the core, never by a connector: every other field the request sends in its query or body, keys sorted.
   * Keys, signatures and tokens never show; account-identifying values show masked.
   */
  details?: TradeDetail[];
  /**
   * From a connector's describeTrade only: the request field names (query or body, case-insensitive) its summary line
   * states. Every field not named here is listed in details. The core drops it after use.
   */
  covered?: string[];
}

/** How the core shows field values to the approver. Without it, values only pass through `redact`. */
export interface DetailOptions {
  /** A value as it may be shown: secret tokens as references, registered secrets masked. */
  view?: (value: string) => string;
  /** True when a value carries a secret token: such a value shows as the mask. */
  hasSecret?: (value: string) => boolean;
  /** Field names that identify the user's account (ConnectorModule.maskedFields); case-insensitive. */
  masked?: readonly string[];
  /** Non-secret values stored for the profile (e.g. an account number); values that contain or are part of one show masked. */
  accountValues?: readonly string[];
}

export const DETAIL_MASK = "***";
/** A shown value is cut to this many characters. */
export const DETAIL_VALUE_MAX = 120;
/** The default description shows a body that is not split into fields up to this many characters. */
export const DETAIL_BODY_MAX = 500;
/** At most this many fields are listed; a last entry says how many more there are. */
export const DETAILS_MAX = 60;
/** Values of fields with these names are never shown, whatever they hold. */
const SENSITIVE_NAME = /sig|token|secret|passw|api[-_]?key|hmac|auth/i;
/** An account value counts when it has at least this many characters; a part of one when it has at least ACCOUNT_PART_MIN. */
const ACCOUNT_VALUE_MIN = 6;
const ACCOUNT_PART_MIN = 8;

/** Used when a connector has no description of its own: `METHOD /path k=v, k=v` from the params as displayed. */
export function defaultDescription(req: CallerRequest, prepared: PreparedRequest): TradeDescription {
  const params = Object.entries(prepared.shown).map(([k, v]) => `${k}=${v}`).join(", ");
  const head = `${prepared.method || req.method} ${prepared.path || req.path}`;
  return { kind: "other", summary: params ? `${head} ${params}` : head };
}

const errorText = (e: unknown): string => (e instanceof Error ? e.message : String(e));
const cut = (s: string, max: number): string => (s.length > max ? `${s.slice(0, max)}…` : s);

/** The connector's answer as a description, or a throw when it is not one (no object, no summary text). */
function normalise(raw: unknown): TradeDescription {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error(`describeTrade returned ${Array.isArray(raw) ? "an array" : String(raw === null ? "null" : typeof raw)}, not a description`);
  const r = raw as Record<string, unknown>;
  if (typeof r.summary !== "string") throw new Error("describeTrade returned no summary text");
  const kind = typeof r.kind === "string" && TRADE_KINDS.has(r.kind) ? (r.kind as TradeKind) : "other";
  const out: TradeDescription = { kind, summary: r.summary };
  const a = r.amount as Record<string, unknown> | undefined;
  if (a && typeof a === "object" && typeof a.currency === "string" && a.currency.trim() !== ""
    && typeof a.value === "number" && Number.isFinite(a.value) && a.value > 0) {
    out.amount = { currency: a.currency, value: a.value, ...(typeof a.estimated === "boolean" ? { estimated: a.estimated } : {}) };
  }
  if (Array.isArray(r.covered)) out.covered = r.covered.filter((x): x is string => typeof x === "string");
  return out;
}

function headerValue(headers: Record<string, string>, name: string): string | undefined {
  return Object.entries(headers ?? {}).find(([k]) => k.toLowerCase() === name)?.[1];
}

/**
 * The fields a prepared request sends, as name and value: query pairs, raw query pairs, then the body's fields (a JSON
 * object, or a form). Volatile params (a timestamp, its signature) are left out. A body that has no fields comes back
 * as text.
 */
export function requestFields(p: PreparedRequest): { fields: Array<[string, string]>; bodyText?: string } {
  const volatile = new Set((p.volatileParams ?? []).map(String));
  const fields: Array<[string, string]> = [];
  for (const [k, v] of p.query ?? []) fields.push([String(k), String(v)]);
  if (p.rawQuery) for (const [k, v] of new URLSearchParams(p.rawQuery)) fields.push([k, v]);
  const out = { fields: fields.filter(([k]) => !volatile.has(k)) } as { fields: Array<[string, string]>; bodyText?: string };
  if (p.body === undefined || p.body === "") return out;
  const ct = (headerValue(p.headers, "content-type") ?? "").toLowerCase();
  if (ct.includes("x-www-form-urlencoded")) {
    for (const [k, v] of new URLSearchParams(p.body)) if (!volatile.has(k)) out.fields.push([k, v]);
    return out;
  }
  let parsed: unknown;
  try { parsed = JSON.parse(p.body); } catch { parsed = undefined; }
  if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (!volatile.has(k)) out.fields.push([k, typeof v === "string" ? v : JSON.stringify(v) ?? String(v)]);
    }
    return out;
  }
  out.bodyText = p.body;
  return out;
}

/** A value as the approver sees it: the mask for keys, tokens and account-identifying values; otherwise viewed and cut. */
function shownValue(name: string, value: string, o: Required<DetailOptions>): string {
  if (SENSITIVE_NAME.test(name) || o.hasSecret(value)) return DETAIL_MASK;
  const lower = name.toLowerCase();
  if (o.masked.some((m) => m.toLowerCase() === lower)) return DETAIL_MASK;
  if (isAccountValue(value, o.accountValues)) return DETAIL_MASK;
  return cut(o.view(value), DETAIL_VALUE_MAX);
}

function isAccountValue(value: string, accountValues: readonly string[]): boolean {
  const v = value.trim();
  if (v === "") return false;
  return accountValues.some((a) => a.length >= ACCOUNT_VALUE_MIN && (v.includes(a) || (v.length >= ACCOUNT_PART_MIN && a.includes(v))));
}

/** Text with every account value (and each part of one, e.g. 12345678 of 12345678-01) masked. */
export function maskAccountText(text: string, accountValues: readonly string[]): string {
  let out = text;
  const parts = new Set<string>();
  for (const a of accountValues) {
    if (a.length >= ACCOUNT_VALUE_MIN) parts.add(a);
    for (const piece of a.split(/[^A-Za-z0-9]+/)) if (piece.length >= ACCOUNT_PART_MIN) parts.add(piece);
  }
  for (const p of [...parts].sort((x, y) => y.length - x.length)) out = out.split(p).join(DETAIL_MASK);
  return out;
}

function withDefaults(o: DetailOptions | undefined, redact: (s: string) => string): Required<DetailOptions> {
  const view = o?.view ?? ((v: string) => v);
  return {
    view: (v) => redact(view(v)),
    hasSecret: o?.hasSecret ?? (() => false),
    masked: o?.masked ?? [],
    accountValues: (o?.accountValues ?? []).filter((v) => typeof v === "string"),
  };
}

/**
 * Every field the request sends that the summary does not state (`covered`), sorted by name (repeated names keep their
 * order). `bodyAsText` (the default description) shows the body as one entry, cut to DETAIL_BODY_MAX characters.
 */
export function tradeDetails(
  p: PreparedRequest, covered: readonly string[], o: DetailOptions | undefined, redact: (s: string) => string, bodyAsText: boolean,
): TradeDetail[] {
  const opts = withDefaults(o, redact);
  const skip = new Set(covered.map((c) => c.toLowerCase()));
  const { fields, bodyText } = bodyAsText ? textBody(p) : requestFields(p);
  const out: TradeDetail[] = fields
    .filter(([k]) => !skip.has(k.toLowerCase()))
    .map(([k, v]) => ({ name: redact(k), value: shownValue(k, v, opts) }))
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));   // Array.prototype.sort is stable
  if (bodyText !== undefined && bodyText !== "") {
    let shown = opts.view(bodyText);
    shown = maskAccountText(shown, opts.accountValues);
    for (const m of opts.masked) {
      // A masked field written as "NAME":"value" or NAME=value in a body that is shown as text.
      const re = new RegExp(`("${escapeRe(m)}"\\s*:\\s*)("(?:[^"\\\\]|\\\\.)*"|[^,}\\s]+)|(\\b${escapeRe(m)}=)([^&\\s]*)`, "gi");
      shown = shown.replace(re, (_x, a?: string, _b?: string, c?: string) => (a !== undefined ? `${a}"${DETAIL_MASK}"` : `${c}${DETAIL_MASK}`));
    }
    // Any field whose name means a key, token or signature, as in shownValue.
    shown = shown.replace(/("([^"\\]*)"\s*:\s*)("(?:[^"\\]|\\.)*"|[^,{}[\]\s"]+)|\b([A-Za-z0-9_.-]+)=([^&\s]*)/g,
      (x, a?: string, jsonName?: string, _v?: string, formName?: string) => {
        if (jsonName !== undefined) return SENSITIVE_NAME.test(jsonName) ? `${a}"${DETAIL_MASK}"` : x;
        return formName !== undefined && SENSITIVE_NAME.test(formName) ? `${formName}=${DETAIL_MASK}` : x;
      });
    out.push({ name: "body", value: cut(shown, DETAIL_BODY_MAX) });
  }
  if (out.length > DETAILS_MAX) {
    const more = out.length - (DETAILS_MAX - 1);
    return [...out.slice(0, DETAILS_MAX - 1), { name: "…", value: `${more} more field(s) not listed here` }];
  }
  return out;
}

const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** The default description: query fields as fields, the body (if any) as one text entry. */
function textBody(p: PreparedRequest): { fields: Array<[string, string]>; bodyText?: string } {
  const { fields } = requestFields({ ...p, body: undefined });
  return { fields, ...(p.body !== undefined && p.body !== "" ? { bodyText: p.body } : {}) };
}

/** Details as one line for a chat question: `name=value; name=value`. */
export function detailsLine(details: readonly TradeDetail[] | undefined): string {
  return (details ?? []).map((d) => `${d.name}=${d.value}`).join("; ");
}

/**
 * Asks the connector to describe the trade, falling back to the default description when it has none, fails or
 * answers with something that is not a description (the redacted error goes to `warn`). The result is normalised:
 * an unknown kind becomes "other"; an amount without a currency, or whose value is not a finite positive number, is
 * dropped. The summary is always passed through `redact`. `details` lists every field the summary does not state
 * (see tradeDetails); it is left out when there is none.
 */
export async function describeTrade(
  mod: ConnectorModule, req: CallerRequest, prepared: PreparedRequest, ctx: ConnectorContext, redact: (s: string) => string,
  warn?: (message: string) => void, detail?: DetailOptions,
): Promise<TradeDescription> {
  let d: TradeDescription;
  let fromDefault = false;
  if (mod.describeTrade) {
    try { d = normalise(await mod.describeTrade(req, prepared, ctx)); } catch (e) {
      try { warn?.(redact(`${req.connector}: describeTrade failed, the default description is used: ${errorText(e)}`)); } catch { /* logging must not fail the trade */ }
      const base = defaultDescription(req, prepared);
      d = { ...base, summary: `${base.summary} (connector description failed)` };
      fromDefault = true;
    }
  } else {
    d = defaultDescription(req, prepared);
    fromDefault = true;
  }
  // The default summary states the params as displayed; a connector's states what it names in covered.
  const covered = fromDefault ? Object.keys(prepared.shown ?? {}) : d.covered ?? [];
  const details = tradeDetails(prepared, covered, detail, redact, fromDefault);
  const { covered: _drop, details: _given, ...rest } = d;
  return { ...rest, summary: redact(String(d.summary)), ...(details.length > 0 ? { details } : {}) };
}
