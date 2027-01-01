// The request pipeline (design 6.9): every outside request passes here. classify -> policy -> prepare ->
// reclassify -> cache -> block rest -> limiter -> secret injection and send -> retry -> parse -> 418/429 back-off ->
// envelope -> audit. It never throws: every failure comes back as an `ok: false` envelope with its cause.
// A host that blocked this network (its answer said so: see web/block-rest.ts) gets no request until the rest ends.
//
// A trade (design 6.7) takes another way after prepare: describe -> hash -> approval -> decision. Only an approving
// decision sends it, once, as prepared (refreshed only in its volatile params): no cache, no retry, no resend.
import { nearest } from "../mcp/names.js";
import { askKey } from "./ask-key.js";
import { keyExpiry, type KeyExpiry } from "./key-expiry.js";
import { parseJsonExact } from "./json-exact.js";
import { createHash } from "node:crypto";
import { BRAND } from "../brand.js";
import type { ConnectorContext, PrepareResult, RawRequest, SoftError, UpstreamResponse } from "../connectors/api.js";
import { sourceOrder } from "../connectors/bundle.js";
import { catalogEntryFor } from "../connectors/catalog.js";
import { notItsNames } from "../connectors/param-names.js";
import { inItsUnits } from "../connectors/units.js";
import { splitPath } from "../connectors/paths.js";
import { limiterName, profileBase, profileHost } from "../connectors/profiles.js";
import type { LoadedConnector } from "../connectors/registry.js";
import type { ConnectorDef, LimitGroup } from "../connectors/schema.js";
import { getPath } from "../connectors/template.js";
import { adminPageRefusal, requestBlockedOrigins } from "./admin-origin.js";
import { auditSession, type AuditApproval, type AuditRecord } from "./audit.js";
import { originOf, requestMatches, resolveHost, stricter } from "./effects.js";
import { unbracket } from "./netaddr.js";
import type { SendResult } from "./http.js";
import type { Core } from "./index.js";
import { phases, timed } from "./phases.js";
import { backoffSeconds, effectiveSpec, limitSpec, LimiterChain, parseWindows, RateLimited, type Limiter, type RateLimiter } from "./limiter.js";
import { fetchAll, MAX_PAGES_DEFAULT, MAX_PAGES_LIMIT, NOTHING_MATCHED, type PagesInfo } from "./pages.js";
import { checkPolicy, type PolicyDecision } from "./policy.js";
import type { SecretUse } from "./secrets.js";
import { headerNames, sendResultOf, type SiteRequest } from "./site-request.js";
import { stamp } from "./time.js";
import { Done, maskedFieldsOf } from "./flow-parts.js";
import { TradeFlow } from "./trade-flow.js";
import { ConnectionCuts, cutFailure } from "./cuts.js";
import { blockFailure, BlockRests, retryAfterOf, SELF_NETWORK, type Rest, type Started } from "../web/block-rest.js";
import { htmlPageSummary, networkBlockQuote } from "../web/direct-failure.js";
import { DETAIL_MASK, maskAccountText } from "./trade-describe.js";
import type { TradeSettings } from "./trade-settings.js";
import { PROFILE_PATTERN, RAW_BYTES, SonbalError, type Cause, type CallerRequest, type Effect, type Envelope, type PreparedRequest, type QueryPairs, type SessionInfo } from "./types.js";
import { errorText } from "./util.js";

export interface CallOptions {
  tool: string; session: SessionInfo; mode: "get" | "send"; via?: string; resent?: boolean;
  signal?: AbortSignal;        // aborts the HTTP request in flight and stops retries (a caller that stops waiting)
  // all: true. callAll follows the connector's paging; in a connector context only ctx.get to the connector's own API
  // pages, and each finished set is pushed to `reports` (the toolset shows them when a tool's answer drops them).
  pages?: PagesRequest;
  // Skip a cached answer and fetch fresh (the fresh answer is still cached). Set by callAll for the later pages of a
  // set whose first page was fetched fresh; never passed on to calls made from connector code.
  refresh?: boolean;
  /**
   * Set when the MCP request asked for progress (a progressToken): a trade waiting for a person reports here about every
   * approvalProgressMs, so a client whose request timeout resets on progress keeps waiting for the answer.
   */
  progress?: (p: ProgressUpdate) => void;
  /** The tracked tool call this request belongs to; its ids go into the audit records. `late` tells whether it answered still_running. */
  call?: { id: string; sequence?: string; same_as?: string; late?: () => boolean };
  /** Sent from a tab of the user's browser on the connector's session site (core.siteSender), not from here. Reads only. */
  site?: boolean;
}
/** One progress report: `progress` grows with every report (milliseconds waited), `total` is the wait budget. */
export interface ProgressUpdate { progress: number; total?: number; message: string; /** A repeat of the same wait (the text only refreshes); the first report of it is not. */ refresh?: boolean }
/** `size`: rows per page where the request has fewer (a tool's own default is made for one answer, not for a whole set). */
export interface PagesRequest { max: number; size?: number; reports?: PagesInfo[]; attempts?: number }
type ToolRunner = (tool: string, args: Record<string, unknown>, o: CallOptions) => Promise<Envelope>;

const BINARY_NOTE = "Binary body. File output (save) ships in stage 2; document reading ships in stage 3.";
const DEFAULT_PROFILE = "default";

const ERROR_BODY_CHARS = 2_000;
/** A wait for a limiter slot after which a request signed with the time is signed again. */
const STALE_SIGNATURE_MS = 1000;
const READ_RETRIES = 2;
const SHORT_RETRY_AFTER_S = 5;        // a 429 asking for longer is reported, not retried
const MAX_RETRY_WAIT_MS = 8_000;

/** The value of a connector's `limits.back_off_by` field in a JSON body: a short text or number; anything else counts as none. */
function backOffValue(field: string | undefined, body: string | undefined): string | undefined {
  if (field === undefined || body === undefined) return undefined;
  let v = parseMaybeJson(body);
  for (const k of field.split(".")) v = v !== null && typeof v === "object" && Object.hasOwn(v, k) ? (v as Record<string, unknown>)[k] : undefined;
  return (typeof v === "string" && v !== "" && v.length <= 100) || typeof v === "number" ? String(v) : undefined;
}

/** A finished failure envelope thrown from deep inside a step. */
class Stop extends Error {
  constructor(readonly env: Envelope) { super(String(env.error)); }
}

/** A request with its secrets in place, ready to send. */
interface Injected { url: string; init: { method: string; headers: Record<string, string>; body?: string } }

/**
 * A request or answer body with its account-identifying parts masked: values of the named fields (any depth,
 * case-insensitive) and, in any string, the profile's non-secret stored values (e.g. an account number).
 */
function maskAccount(value: unknown, names: readonly string[], accountValues: readonly string[]): unknown {
  if (names.length === 0 && accountValues.length === 0) return value;
  const lower = new Set(names.map((n) => n.toLowerCase()));
  const walk = (v: unknown): unknown => {
    if (typeof v === "string") return maskAccountText(v, accountValues);
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === "object") {
      const out: Record<string, unknown> = {};
      for (const [k, x] of Object.entries(v)) out[k] = lower.has(k.toLowerCase()) && x !== null && x !== "" ? DETAIL_MASK : walk(x);
      return out;
    }
    return v;
  };
  return walk(value);
}

/** What is known about one call so far; every exit builds its envelope and audit record from it. */
export interface Flow {
  o: CallOptions;
  /** What of the request was put into the unit the address takes. */
  told?: string;
  connector: string;
  account?: string;
  method: string;
  def?: ConnectorDef;
  effect?: Effect;
  endpoint?: string;
  params?: Record<string, string>;
  url?: string;                        // as audited: before tokens are resolved
  result?: { http_status?: number; elapsed_ms?: number; bytes?: number; items?: number; cached?: boolean };
  bodies?: { sent?: unknown; received?: unknown };
  trade?: { approval: TradeSettings["approval"]; expiry_s: number };   // the trade settings read in step 1
  approval?: AuditApproval;            // the approval this call made or ran, for the audit record
  saving?: Promise<void>;              // a block rest's store write, finished before the call answers
  note?: string;                       // the audit record's note (a site tab's request: its site and header names)
}

type Unusable = { cause: Cause; error: string; next_steps: string[]; disabled?: true };
/**
 * A PC that answers on its own while its hub is away has none of the hub's keys: that is no missing key (the user would
 * be asked to enter one that is there), it is the hub that cannot be reached.
 */
function keysAway(why: Unusable | undefined, id: string, session: SessionInfo): Unusable | undefined {
  if (why === undefined || session.standalone === undefined || why.cause !== "not_configured" || why.disabled === true) return why;
  return {
    cause: "unreachable", error: `${id}'s keys are on the hub, which cannot be reached right now (${session.standalone}); nothing was sent.`,
    next_steps: ["Call again in half a minute: the hub is usually back by then.", `\`${BRAND.cli} hub status\` on this PC shows the link.`],
  };
}

const isSafe = (method: string): boolean => ["GET", "HEAD"].includes(method.toUpperCase());
const sha256 = (s: string): string => createHash("sha256").update(s).digest("hex");
const sorted = (o: Record<string, string> | undefined): Array<[string, string]> =>
  Object.entries(o ?? {}).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));

function shownOf(pairs: QueryPairs, hide: (v: string) => boolean): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of pairs) if (!hide(v)) out[k] = Object.hasOwn(out, k) ? `${out[k]},${v}` : v;
  return out;
}

function encodeQuery(pairs: QueryPairs): string[] {
  return pairs.map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`);
}

function headerValue(headers: Record<string, string>, name: string): string | undefined {
  return Object.entries(headers).find(([k]) => k.toLowerCase() === name)?.[1];
}

/** How a secret is escaped inside a body: JSON string escapes, form encoding, or as is. */
function bodyEncoder(headers: Record<string, string>, body: string): (v: string) => string {
  const ct = (headerValue(headers, "content-type") ?? "").toLowerCase();
  if (ct.includes("json") || (!ct && /^\s*[[{]/.test(body))) return (v) => JSON.stringify(v).slice(1, -1);
  if (ct.includes("x-www-form-urlencoded")) return encodeURIComponent;
  return (v) => v;
}

function parseMaybeJson(text: string | undefined): unknown {
  if (text === undefined) return undefined;
  try { return parseJsonExact(text); } catch { return text; }
}

/** Error bodies up to 2,000 characters. Redaction runs before the cut: a key cut in half would no longer match. */
function clip(data: unknown, redact: (text: string) => string): unknown {
  if (typeof data === "string") return redact(data).slice(0, ERROR_BODY_CHARS);
  const text = JSON.stringify(data);
  return text !== undefined && text.length > ERROR_BODY_CHARS ? redact(text).slice(0, ERROR_BODY_CHARS) : data;
}

function retryAfterSeconds(value: string | null, nowMs: number): number | undefined {
  if (!value) return undefined;
  const n = Number(value);
  if (Number.isFinite(n)) return Math.max(0, n);
  const date = Date.parse(value);
  return Number.isFinite(date) ? Math.max(0, (date - nowMs) / 1000) : undefined;
}

/**
 * A connector's softError answer in one shape. Anything but a non-empty message (an empty string, a malformed object)
 * is no soft error, as an empty string was before; a retry_in_s that is not a positive number is dropped.
 */
/** account beside a question about accounts (a balance sheet, a bank) is taken for a part of the question. */
const NOT_THE_QUESTION = "account only says which of the user's saved keys to use, nothing about the data: leave it out and call again. To keep some rows of the answer use where: {\"<column>\": \"<value>\"}.";
/** The wait before a read whose answer was broken (SoftError.again) is sent once more. */
const AGAIN_AFTER_MS = 1_000;
const SOFT_CAUSES = new Set<string>(["rate_limited", "outcome_unknown", "not_configured", "bad_request", "upstream_error"]);
type SoftCause = NonNullable<SoftError["cause"]>;

function softOf(v: string | SoftError | undefined): SoftError | undefined {
  if (typeof v === "string") return v ? { message: v } : undefined;
  if (v === null || typeof v !== "object" || typeof v.message !== "string" || v.message === "") return undefined;
  const out: SoftError = { message: v.message };
  if (typeof v.cause === "string" && SOFT_CAUSES.has(v.cause)) out.cause = v.cause as SoftCause;
  if (typeof v.retry_in_s === "number" && Number.isFinite(v.retry_in_s) && v.retry_in_s > 0) out.retry_in_s = Math.ceil(v.retry_in_s);
  if (v.again === true) out.again = true;
  if (Array.isArray(v.next_steps)) out.next_steps = v.next_steps.filter((x): x is string => typeof x === "string");
  return out;
}

const BAD_RAW_PATH = "ctx.fetch path must be a path on the connector's host (no scheme, host, '\\', '#', '?' or dot segments; put the query in `query`)";

/** The longest text of a provider's own error put into the error itself. */
const SAID_CHARS = 300;
/** Where APIs commonly put what went wrong (RFC 9457 detail and title among them), the most telling first. */
const SAID_KEYS = ["detail", "error_description", "error_message", "message", "msg", "errMsg", "error", "title", "errors"] as const;
/** A provider's own words in an error answer no error rule of its connector reads: a short text, or a common JSON field. */
export function providerSaid(data: unknown, depth = 0): string | undefined {
  if (typeof data === "string") {
    const text = data.replace(/\s+/g, " ").trim();
    return text === "" || text.length > SAID_CHARS || text.startsWith("<") ? undefined : text;
  }
  if (typeof data !== "object" || data === null || depth > 2) return undefined;
  if (Array.isArray(data)) return providerSaid(data[0], depth + 1);
  for (const k of SAID_KEYS) {
    const said = Object.hasOwn(data, k) ? providerSaid((data as Record<string, unknown>)[k], depth + 1) : undefined;
    if (said !== undefined) return said;
  }
  return undefined;
}

function rawPath(path: string): string {
  const p = (path ?? "").trim();
  // eslint-disable-next-line no-control-regex
  if (!p || /[\u0000-\u001f\u007f\\#?]/.test(p) || p.includes("://") || p.startsWith("//")) throw new SonbalError("bad_request", BAD_RAW_PATH);
  const out = p.startsWith("/") ? p : `/${p}`;
  const dot = (seg: string): boolean => { let s = seg; try { s = decodeURIComponent(seg); } catch { /* raw */ } return s === "." || s === ".."; };
  if (out.split("/").some(dot)) throw new SonbalError("bad_request", BAD_RAW_PATH);
  return out;
}

export class Pipeline {
  private runner?: ToolRunner;

  private readonly trades: TradeFlow;

  /** Hosts whose connections are cut one after another: reads stop there for a while. */
  private readonly cuts: ConnectionCuts;

  constructor(private readonly core: Core) { this.trades = new TradeFlow(core, this); this.cuts = new ConnectionCuts(() => core.clock.now()); }

  /** A trade made by a tool (code or external MCP): held for approval like a request; see TradeFlow. */
  approveToolTrade(...a: Parameters<TradeFlow["approveToolTrade"]>): ReturnType<TradeFlow["approveToolTrade"]> { return this.trades.approveToolTrade(...a); }

  setToolRunner(run: ToolRunner): void { this.runner = run; }

  /** Same category, usable (keys present), not the connector itself, and not a bundle (it takes no get or send). */
  alternatives(connector: string): string[] {
    const me = this.core.registry.get(connector)?.def;
    if (me?.category === undefined) return [];
    return this.core.registry.list()
      .filter((c) => c.def.id !== connector && c.def.kind !== "bundle" && c.def.category === me.category && this.core.registry.usable(c.def.id))
      .map((c) => c.def.id);
  }

  async call(req: CallerRequest, o: CallOptions): Promise<Envelope> {
    const f: Flow = { o, connector: req.connector, method: String(req.method ?? "").toUpperCase(), ...(req.account !== undefined ? { account: req.account } : {}) };
    return this.guard(f, async () => {
      const c = this.connectorOf(f);
      this.siteCheck(c, f);
      this.checkAccount(c, req.account);
      this.checkKeys(c, req.account, f.o.session);
      const units = inItsUnits(c.def, req);
      if (units.told !== undefined) { req = units.req; f.told = units.told; }
      const split = splitPath(req.path, req.params);
      const origins = this.candidateOrigins(c.def, split.path, req.account);
      const shownOrigin = origins.length === 1 ? origins[0]! : "";
      f.endpoint = `${f.method} ${shownOrigin}${split.path}`;
      f.url = shownOrigin + split.path + (split.params.length ? `?${encodeQuery(split.params).join("&")}` : "");
      f.params = shownOf(split.params, () => false);
      this.gate(f, c, origins, { method: f.method, path: split.path, headers: req.headers, params: split.params });
      // A trade's approval id exists before prepare, so the connector can put it in the request (a client order id).
      const approvalId = f.effect === "trade" ? this.core.approvals.newId() : undefined;
      const ctx = this.context(c.def.id, req.account, o, approvalId);
      const prepare = () => this.prepare(c, req, ctx, f);
      if (approvalId !== undefined) return this.trades.trade(c, f, req, await prepare(), ctx, approvalId);
      return this.execute(c, f, await prepare(), ctx, req.headers, prepare);
    });
  }

  /**
   * all: true. Every page is a call() of its own (limits, cache, audit, redaction, effect checks per page); the pages'
   * lists are merged into the first page's answer with `pages` saying how far it got. Only reads page: the request must
   * come in read mode. A connector without paginate gives its one answer with a pages_note; a request that cannot page is a bad_request before anything
   * is sent; those answers carry no audit_id (the toolset records them).
   */
  async callAll(req: CallerRequest, o: CallOptions): Promise<Envelope> {
    const { pages, ...one } = o;
    if (pages) pages.attempts = (pages.attempts ?? 0) + 1;
    const max = pages?.max ?? MAX_PAGES_DEFAULT;
    const c = this.core.registry.get(req.connector);
    // Unknown, disabled or bundle: the normal answer of call(), which names the problem and is audited.
    if (!c || c.def.kind === "bundle") return this.call(req, one);
    const pg = c.def.paginate;
    if (pg === undefined && o.mode === "get") {
      // What was meant is "all of it": the one answer there is, with a word on how to see whether it is all.
      const env = await this.call(req, one);
      return env.ok ? { ...env, pages_note: `all had no effect: this is ${c.def.id}'s answer to one request. If it stops at a round number of rows (100, 500, 1000), ask for the next ones with ${c.def.id}'s own page, offset or limit parameter (describe("${c.def.id}") notes them)` } : env;
    }
    if (pg === undefined || o.mode !== "get") {
      return { ok: false, cause: "bad_request", error: "all: true fetches pages of reads only; nothing was sent.", next_steps: ["Send the request without all."] };
    }
    if (!Number.isInteger(max) || max < 1 || max > MAX_PAGES_LIMIT) {
      return { ok: false, cause: "bad_request", error: `max_pages must be a whole number from 1 to ${MAX_PAGES_LIMIT} (got ${max}).` };
    }
    try { splitPath(req.path, req.params); } catch { return this.call(req, one); }   // a bad path: call() reports and audits it
    let env: Envelope;
    try {
      env = await fetchAll(req, pg, max, (r, fresh) => this.call(r, fresh ? { ...one, refresh: true } : one), () => o.signal?.aborted === true, pages?.size);
    } catch (e) {
      if (!(e instanceof SonbalError)) throw e;
      return { ok: false, cause: e.cause, error: e.message, ...(e.extra.next_steps ? { next_steps: e.extra.next_steps } : {}) };
    }
    if (env.pages !== undefined) pages?.reports?.push(env.pages as PagesInfo);
    return env;
  }

  /** ctx.fetch: a request to the connector's own hosts that skips prepare (steps 1 and 3 to 9). */
  async raw(connector: string, profile: string | undefined, req: RawRequest, o: CallOptions): Promise<Envelope> {
    const f: Flow = { o, connector, method: String(req.method ?? "").toUpperCase(), ...(profile !== undefined ? { account: profile } : {}) };
    return this.guard(f, async () => {
      const c = this.connectorOf(f);
      this.siteCheck(c, f);
      this.checkAccount(c, profile);
      this.checkKeys(c, profile, f.o.session);
      const path = rawPath(req.path);
      const origin = req.host !== undefined
        ? this.hostOrigin(c.def, req.host, "bad_request")
        : this.chooseHost(c.def, path, profile, (hosts) => new SonbalError("bad_request",
          `ctx.fetch cannot choose a host of ${c.def.id} for ${path}; pass host (one of: ${hosts}) for a connector with several hosts.`));
      const query: QueryPairs = [...(req.query ?? [])];
      const headers = { ...(req.headers ?? {}) };
      f.endpoint = `${f.method} ${origin}${path}`;
      this.gate(f, c, [origin], { method: f.method, path, headers, params: query });
      const prepared: PreparedRequest = {
        method: f.method, origin, path, query, headers, cacheTtl: req.cacheTtl ?? c.def.cache?.ttl ?? 0,
        shown: shownOf(query, (v) => this.core.broker.hasTokens(v)), meta: {},
        ...(req.body !== undefined ? { body: req.body } : {}), ...(req.register ? { register: req.register } : {}),
      };
      const ctx = this.context(connector, profile, o);
      if (f.effect === "trade") {
        // A trade from connector code (ctx.fetch) is held like any other; the caller's view of it, for its description.
        const asCaller: CallerRequest = {
          connector, method: f.method, path, params: Object.fromEntries(query),
          ...(req.body !== undefined ? { body: req.body } : {}), ...(profile !== undefined ? { account: profile } : {}),
        };
        return this.trades.trade(c, f, asCaller, prepared, ctx, this.core.approvals.newId());
      }
      return this.execute(c, f, prepared, ctx, req.headers);
    });
  }

  /** `approvalId`: the trade approval a prepare runs for (ctx.approvalId); undefined everywhere else. */
  context(connector: string, profile: string | undefined, o: CallOptions, approvalId?: string): ConnectorContext {
    const { broker, vault, kv, clock, log } = this.core;
    // all: true reaches only this connector's own reads (ctx.get); every other call from its code runs without it.
    const { pages, refresh: _refresh, ...base } = o;
    o = base;
    const loaded = this.core.registry.get(connector), def = loaded?.def, catalog = loaded?.module?.catalog;
    const firstOrigin = def ? Object.values(def.hosts).map(originOf)[0] ?? "" : "";
    const use = (): SecretUse => ({ connector, origin: firstOrigin, session: o.session });
    // The caller's choice travels on only to the same connector, and only when one was made.
    const account = (target: string, given: string | undefined): string | undefined =>
      given !== undefined ? given : target === connector ? profile : undefined;
    const request = (target: string, path: string, method: string, opts: Omit<CallerRequest, "connector" | "path" | "method"> = {}): CallerRequest => {
      const a = account(target, opts.account);
      const { account: _drop, ...rest } = opts;
      return { ...rest, connector: target, path, method, ...(a !== undefined ? { account: a } : {}) };
    };
    return {
      connector,
      profile: profile ?? DEFAULT_PROFILE,
      profileBase: def ? profileBase(def, profile ?? DEFAULT_PROFILE) : profile ?? DEFAULT_PROFILE,
      ...(def && profileHost(def, profile ?? DEFAULT_PROFILE) !== undefined ? { profileHost: profileHost(def, profile ?? DEFAULT_PROFILE)! } : {}),
      account: this.accountFields(connector, def, profile),
      ...(catalog !== undefined ? { catalog } : {}),
      secret: (field) => broker.token(connector, profile, field),
      secretId: (field) => vault.resolveField(connector, profile, field)?.id,
      secretValue: (field) => broker.raw(connector, profile, field, use()),
      oauthToken: () => this.core.oauth.token(connector, profile ?? DEFAULT_PROFILE),
      oauthExpired: (carried) => this.core.oauth.expired(connector, profile ?? DEFAULT_PROFILE, carried),
      sign: (s) => broker.sign(s, use()),
      fetch: (req) => this.raw(connector, profile, req, { ...o, via: connector }),
      // Reads only: the request is checked in read mode whatever the caller's mode.
      siteFetch: (req) => this.raw(connector, profile, req, { ...o, mode: "get", via: connector, site: true }),
      get: (target, path, opts) => {
        const { method, site, ...rest } = opts ?? {};
        const r = request(target, path, method ?? "GET", rest);
        if (site === true && target !== connector) {
          return Promise.resolve({ ok: false, cause: "bad_request", error: `site: true sends through ${connector}'s own session; ${target} is another connector, so nothing was sent.` });
        }
        const go: CallOptions = { ...o, mode: "get", via: connector, ...(site === true ? { site: true } : {}) };
        return pages !== undefined && target === connector ? this.callAll(r, { ...go, pages }) : this.call(r, go);
      },
      // A read-only caller (mode "get") stays read-only: its sends must classify as reads too.
      send: (target, path, method, opts) => this.call(request(target, path, method, opts), { ...o, via: connector }),
      // The tool runs with the caller's mode (a read-only caller cannot reach send or an admin tool) and records `via`.
      use: (tool, args) => this.runner
        ? this.runner(tool, args, { ...o, via: connector })
        : Promise.resolve({ ok: false, cause: "bad_request", error: `Tool ${tool} cannot be called from connector code here (no tool runner is attached).` }),
      usable: (id) => this.core.registry.usable(id),
      unusableReason: (id) => {
        const why = keysAway(this.unusable(id, undefined), id, o.session);
        if (why === undefined) return undefined;
        // A connector the config switched off counts as not configured, as it did for connector code before.
        return { cause: why.cause, error: why.error, next_steps: why.next_steps };
      },
      // The user's order replaces the code's; a bundle keeps only its members (see sourceOrder).
      sources: (category, fallback) =>
        sourceOrder((id) => this.core.registry.get(id)?.def, this.core.config.get().sources, connector, category, fallback),
      kv: {
        get: (key) => kv.get(connector, key),
        set: (key, value, opts) => kv.set(connector, key, value, opts),
        delete: (key) => kv.delete(connector, key),
      },
      timeZone: () => this.core.config.get().timezone,
      allPages: () => pages !== undefined,
      approvalId: () => approvalId,
      now: () => clock.now(),
      sleep: (ms) => clock.sleep(ms),
      log: (message) => log.info(`[${connector}] ${message}`),
    };
  }

  // ---- step 1 -------------------------------------------------------------------------------------------------

  private connectorOf(f: Flow): LoadedConnector {
    const { registry } = this.core;
    const c = registry.get(f.connector);
    if (c?.def.kind === "bundle") {
      // A bundle has no hosts of its own: requests go to its members, through its tools.
      const tools = registry.exposedTools().filter((t) => t.id === c.def.id).map((t) => t.name);
      const members = c.def.members ?? [];
      throw new SonbalError("bad_request", `${c.def.id} is a bundle of ${members.join(", ")}; call its tools (${tools.join(", ") || "none"})`, {
        next_steps: [
          ...(tools.length ? [`${tools[0]}(...) runs the request through ${c.def.id}'s source order; describe("${c.def.id}") lists its tools.`] : []),
          ...(members.length ? [`get("${members[0]}", ...) calls one member directly.`] : []),
        ],
      });
    }
    if (c) { f.def = c.def; return c; }
    const why = keysAway(this.unusable(f.connector, undefined), f.connector, f.o.session);
    throw new SonbalError(why!.cause, why!.error, { next_steps: why!.next_steps });
  }

  /** A request for the session site's tab needs the connector's session block. */
  private siteCheck(c: LoadedConnector, f: Flow): void {
    if (f.o.site !== true || c.def.session !== undefined) return;
    throw new SonbalError("bad_request", `${c.def.id} declares no session (session: { site, headers }), so it cannot send from a site tab; nothing was sent.`, {
      next_steps: [`Add a session block to ${c.def.id}'s definition (help("connector-format")), or send the request directly.`],
    });
  }

  /** An account must name a profile the definition declares or the vault holds; a typo must not fall back to defaults. */
  private checkAccount(c: LoadedConnector, account: string | undefined): void {
    if (account === undefined) return;
    const id = c.def.id;
    if (typeof account !== "string" || !PROFILE_PATTERN.test(account)) {
      throw new SonbalError("bad_request", `Invalid account name ${JSON.stringify(account)} for ${id}: use letters, digits, "_" and "-".`, {
        next_steps: [NOT_THE_QUESTION, `describe("${id}") lists its profiles.`],
      });
    }
    const known = [...new Set([...Object.keys(c.def.profiles ?? {}), ...this.core.vault.profiles(id)])].sort();
    if (known.includes(account)) return;
    if (this.core.vault.state === "locked") throw this.lockedError();
    throw new SonbalError("bad_request", `Unknown account "${account}" for ${id}. Registered profiles: ${known.join(", ") || "none"}.`, {
      next_steps: known.length ? [NOT_THE_QUESTION, `Or use one of: ${known.join(", ")}.`] : [`secret_request("${id}") registers keys for a profile.`],
    });
  }

  private lockedError(): SonbalError {
    return new SonbalError("vault_locked", `The vault is locked: ${this.core.vault.lockedReason ?? "unknown reason"}`, {
      next_steps: [`${BRAND.cli} doctor`],
    });
  }

  private checkKeys(c: LoadedConnector, profile: string | undefined, session: SessionInfo): void {
    const why = keysAway(this.unusable(c.def.id, profile), c.def.id, session);
    if (why !== undefined) throw new SonbalError(why.cause, why.error, { next_steps: why.next_steps });
  }

  /**
   * Why a connector cannot take a request now: unknown, disabled, vault locked or required keys missing. The one source
   * of these answers for the pipeline's checks and for ctx.unusableReason; it sends nothing and writes no audit record.
   * `disabled` marks a connector switched off in the config (not_configured, with the setting to change).
   */
  /** @internal used by TradeFlow */
  unusable(id: string, profile: string | undefined): { cause: Cause; error: string; next_steps: string[]; disabled?: true } | undefined {
    const { registry, vault } = this.core;
    const c = registry.get(id);
    if (c === undefined) {
      if (registry.allDefs().some((d) => d.def.id === id)) {
        return {
          // A connector the config switched off is not configured for use: the same cause for tools and connector code.
          cause: "not_configured", error: `Connector "${id}" is disabled (connectors.disabled in the config file).`, disabled: true,
          next_steps: [`Remove "${id}" from connectors.disabled in the config file to use it.`],
        };
      }
      const known = registry.list().map((x) => x.def.id), like = nearest(id, known);
      return { cause: "bad_request", error: `Unknown connector "${id}". ${like.length > 0 ? `Did you mean ${like.join(" or ")}? ` : ""}Known: ${known.join(", ") || "none"}.`, next_steps: [`find("${id}") searches connectors and tools by keyword.`] };
    }
    const required = Object.entries(c.def.credentials ?? {}).filter(([, d]) => d.required !== false);
    if (required.length === 0) return undefined;
    if (vault.state === "locked") {
      const e = this.lockedError();
      return { cause: e.cause, error: e.message, next_steps: e.extra.next_steps ?? [] };
    }
    const missing = required.filter(([field]) => vault.resolveField(id, profile, field) === undefined);
    if (missing.length === 0) return undefined;
    const names = missing.map(([field, d]) => `${field} (${d.label})`).join(", ");
    const whose = profile !== undefined ? ` for profile "${profile}"` : "";
    return { cause: "not_configured", error: `${id} needs ${names}${whose}, which the user has not added yet.`, next_steps: [...(c.def.without_key ? [`Without the key: ${c.def.without_key}`] : []), askKey(id)] };
  }

  /** @internal used by TradeFlow */
  blocked(d: Exclude<PolicyDecision, { allowed: true }>): Stop {
    return new Stop({ ok: false, error: d.reason, cause: "blocked_by_policy", setting: d.setting, next_steps: d.next_steps });
  }

  /**
   * The origin the caller's request goes to. When only the connector's code can choose the host (no default host,
   * route or profile host matches), every host of the connector is a candidate and the strictest effect counts;
   * step 2 then checks the real origin.
   */
  private candidateOrigins(def: ConnectorDef, path: string, account: string | undefined): string[] {
    try {
      return [resolveHost(def, path, account).origin];
    } catch (e) {
      const all = [...new Set(Object.values(def.hosts).map(originOf))];
      if (!(e instanceof SonbalError) || all.length === 0) throw e;
      return all;
    }
  }

  /** Classification of the caller's request, then mode, resend and policy checks. Nothing is sent before this passes. */
  private gate(f: Flow, c: LoadedConnector, origins: string[], q: { method: string; path: string; headers?: Record<string, string>; params?: QueryPairs }): void {
    const id = c.def.id;
    if (!/^[A-Z]+$/.test(q.method)) throw new SonbalError("bad_request", `Invalid HTTP method ${JSON.stringify(q.method)}.`);
    for (const origin of origins) this.notAdminPage(id, origin);
    const effect = origins.map((origin) => this.core.effects.classify({ ...q, origin, connector: id }).effect).reduce(stricter);
    f.effect = effect;
    this.denied(f, id, q.path, effect);
    if (f.o.mode === "get" && effect !== "read") {
      if (f.o.via !== undefined) {
        throw new SonbalError("bad_request", `${q.method} ${q.path} on ${id} is classified as ${effect}, but ${f.o.via} code asked for it in read mode (ctx.get, or a call from the read-only ${f.o.tool}); it was not sent.`, {
          next_steps: [`Call send with the same connector, path and method yourself, or use a ${f.o.via} tool that is declared as a write.`],
        });
      }
      throw new SonbalError("bad_request", `${q.method} ${q.path} on ${id} is classified as ${effect}; use send.`, {
        next_steps: [`Call send with the same connector, path and method.`],
      });
    }
    if (f.o.resent && effect === "trade") {
      // The first attempt may be waiting for approval, approved or already sent: never a second approval for it.
      throw new SonbalError("outcome_unknown", `This trade was re-sent by the client after an earlier attempt; it was not sent again and no new approval was made, because the first attempt may have been approved and sent.`, {
        next_steps: [
          `If the first attempt answered with an approval id, read its outcome with approval_result("<id>").`,
          `Otherwise check open orders and recent fills at ${id} (with a read, or in the exchange or broker app) and audit_query before sending again.`,
        ],
      });
    }
    if (f.o.resent && effect !== "read") {
      throw new SonbalError("outcome_unknown", `This ${effect} request was retried by the client after an earlier attempt; it was not sent again because the first attempt may have gone through.`, {
        next_steps: ["Check audit_query for the earlier attempt and its result.", `Check the current state at ${id} with a read (e.g. a list or status endpoint) before sending again.`],
      });
    }
    if (effect === "trade") {
      // From the vault; locked or damaged settings fail the trade visibly (vault_locked, plugin_error), never as defaults.
      const s = this.core.tradeSettings.get();
      f.trade = { approval: s.approval, expiry_s: s.expiry_s };
    }
    const d = checkPolicy(this.core.config.get(), { connector: id, method: q.method, path: q.path, effect }, f.trade);
    if (!d.allowed) throw this.blocked(d);
  }

  /** A personal token's deny list: the request it blocks is not sent, and a trade it blocks never asks for approval. */
  private denied(f: Flow, connector: string, path: string, effect: Effect): void {
    const why = f.o.session.denies?.({ connector, path, effect });
    if (why === undefined) return;
    throw new Stop({
      ok: false, cause: "token_scope", error: `${why}; nothing was sent`, blocked: { tool: f.o.tool, connector, path },
      next_steps: ["The owner can change what this app may use on the hub's admin page: Settings, Apps and PCs, this app."],
    });
  }

  /**
   * A request to this daemon's own admin page is refused before anything is sent, whoever builds it (a definition,
   * prepare, ctx.fetch): approvals, trade settings and its one-time links are for the user's browser only.
   */
  private notAdminPage(id: string, url: string): void {
    const r = adminPageRefusal(requestBlockedOrigins(this.core), url, "connectors");
    if (!r) return;
    this.core.log.warn(`${id}: a request to the admin page (${r.origin}) was refused`);
    throw new Stop({ ok: false, cause: "blocked_by_policy", setting: "admin_page", error: r.error, next_steps: r.next_steps });
  }

  // ---- step 2 -------------------------------------------------------------------------------------------------

  private hostOrigin(def: ConnectorDef, host: string, cause: "bad_request" | "plugin_error"): string {
    if (!Object.hasOwn(def.hosts, host)) {
      throw new SonbalError(cause, `${def.id} has no host "${host}" (hosts: ${Object.keys(def.hosts).join(", ")}).`);
    }
    return originOf(def.hosts[host]!);
  }

  /** resolveHost, with the caller's own error when no host fits (default host, route or profile host). */
  private chooseHost(def: ConnectorDef, path: string, profile: string | undefined, fail: (hosts: string) => SonbalError): string {
    try {
      return resolveHost(def, path, profile).origin;
    } catch (e) {
      if (e instanceof SonbalError) throw fail(Object.keys(def.hosts).join(", "));
      throw e;
    }
  }

  private async prepare(c: LoadedConnector, req: CallerRequest, ctx: ConnectorContext, f: Flow): Promise<PreparedRequest> {
    const id = c.def.id;
    if (!c.module.prepare) throw new SonbalError("plugin_error", `${id} has no prepare step.`);
    const r: PrepareResult = await c.module.prepare(req, ctx);
    const { host, ...rest } = r;
    const path = r.path.startsWith("/") ? r.path : `/${r.path}`;
    const origin = host !== undefined
      ? this.hostOrigin(c.def, host, "plugin_error")
      : this.chooseHost(c.def, path, req.account, (hosts) => new SonbalError("plugin_error",
        `The ${id} connector prepared ${path} without a host, and none can be chosen for it; its prepare must set host (one of: ${hosts}).`));
    const prepared: PreparedRequest = { ...rest, method: r.method.toUpperCase(), origin, path, query: r.query ?? [], headers: r.headers ?? {}, shown: r.shown ?? {}, meta: r.meta ?? {},
      cacheTtl: r.cacheTtl ?? c.def.cache?.ttl ?? 0 };
    // Re-classify what will really be sent; a request stricter than the one checked in step 1 is never sent.
    const params: QueryPairs = [...prepared.query, ...(prepared.rawQuery ? [...new URLSearchParams(prepared.rawQuery)] : [])];
    const { effect } = this.core.effects.classify({ origin, method: prepared.method, path, headers: prepared.headers, params, connector: id });
    const checked = f.effect!;
    if (stricter(checked, effect) !== checked) {
      throw new Stop({
        ok: false, cause: "blocked_by_policy", setting: "effects",
        error: `${id} prepared ${prepared.method} ${path}, which is classified as ${effect}, stricter than the ${checked} request it was checked as; it was not sent.`,
        next_steps: [`This is a problem in the ${id} connector; send the ${effect} request directly so it is checked as ${effect}.`],
      });
    }
    this.denied(f, id, path, effect);
    const d = checkPolicy(this.core.config.get(), { connector: id, method: prepared.method, path, effect: checked }, f.trade);
    if (!d.allowed) throw this.blocked(d);
    return prepared;
  }

  // ---- steps 3 to 9 -------------------------------------------------------------------------------------------

  /**
   * The limiter of a profile's calls. Upstream limits count per key, so it is the limiter of the profile that owns the
   * key the call uses (limiterProfile: a profile borrowing the default keys shares the default's limiter); the windows
   * follow the calling profile's host (limits.hosts), which is the owner's host too, since another host never borrows.
   * For a session an attached PC answers on its own (SessionInfo.standalone), a connector with secret keys gets half
   * of each window (design 6.5).
   */
  /** @internal used by TradeFlow */
  /**
   * The limits a request must fit: the connector's (or its profile host's), then the first limits.groups entry that
   * matches it, then its API's own limit from the API list (design 2026-12-21). Without `p` (or with neither), the first.
   */
  limiter(c: LoadedConnector, profile: string, standalone: boolean, p?: PreparedRequest, callerHeaders?: Record<string, string>): Limiter {
    const id = c.def.id;
    const hostKey = profileHost(c.def, profile);
    const spec = effectiveSpec(limitSpec(this.core.config.get().limits, id, c.def.limits, hostKey), c.def, standalone);
    const { name } = limiterName(c.def, profile, (field) => this.core.vault.resolveField(id, profile, field)?.id);
    try {
      const main = this.core.limiters.for(id, name, spec);
      if (p === undefined) return main;
      const parts: RateLimiter[] = [main];
      const group = this.groupOf(c, p, callerHeaders);
      if (group) {
        const apart = group.each === undefined ? "" : `:/${p.path.split("/").filter(Boolean).slice(0, group.each).join("/")}`;
        parts.push(this.core.limiters.for(id, name, effectiveSpec(group.enforce, c.def, standalone), { key: `g:${group.name}${apart}`, label: `${id} ${group.name}${apart} group` }));
      }
      const api = this.apiLimit(c, p);
      if (api) {
        parts.push(this.core.limiters.for(id, name, effectiveSpec(api.limit, c.def, standalone), { key: `api:${api.id}`, label: `${id} API ${api.id}` }));
      }
      // A 429 of one value (an AI model) holds that value only: the last part of the chain, without a limit of its own.
      const value = backOffValue(c.def.limits?.back_off_by, p.body);
      if (value !== undefined) parts.push(this.core.limiters.for(id, name, "", { key: `by:${value}`, label: `${id} ${value}` }));
      return parts.length === 1 ? main : new LimiterChain(parts);
    } catch (e) {
      throw new SonbalError("bad_request", `Invalid rate limit for ${id}: ${errorText(e)}`, {
        next_steps: [`Fix limits.${id} in the config file (or limits.enforce or limits.hosts in the connector), e.g. 10/s, 50/h, 1000/d.`],
      });
    }
  }

  /** The first limits.groups entry a request matches. */
  private groupOf(c: LoadedConnector, p: PreparedRequest, callerHeaders?: Record<string, string>): LimitGroup | undefined {
    const q = { origin: p.origin, method: p.method, path: p.path, headers: { ...(callerHeaders ?? {}), ...p.headers }, params: p.query };
    return c.def.limits?.groups?.find((g) => requestMatches(g.match, c.def, q));
  }

  /** The API-list entry with its own limit that a request is, when exactly one entry has its method and path. */
  private apiLimit(c: LoadedConnector, p: PreparedRequest): { id: string; limit: string } | undefined {
    const catalog = c.module.catalog;
    if (!catalog?.some((e) => e.limit !== undefined)) return undefined;
    const entry = catalogEntryFor(catalog, p.method, p.path);
    if (entry?.limit === undefined || entry.method.toUpperCase() !== p.method.toUpperCase()) return undefined;
    // Several functions on one method and path (told apart by a header, as Kiwoom's api-id): which one is unknown.
    if (catalog.filter((e) => e.method.toUpperCase() === entry.method.toUpperCase() && e.path === entry.path).length > 1) return undefined;
    parseWindows(entry.limit);
    return { id: entry.id, limit: entry.limit };
  }

  /** @internal used by TradeFlow */
  describe(f: Flow, p: PreparedRequest): void {
    f.method = p.method;
    f.endpoint = `${p.method} ${p.origin}${p.path}`;
    f.params = p.shown;
    // The audit url carries what the envelope shows, never the query as sent (account numbers, signatures, timestamps).
    const q = encodeQuery(Object.entries(p.shown));
    f.url = p.origin + p.path + (q.length ? `?${q.join("&")}` : "");
  }

  private cacheKey(id: string, f: Flow, p: PreparedRequest, profile: string, callerHeaders: Record<string, string> | undefined): string {
    // The query pairs as they will be sent (a repeated key stays two pairs) and the body are part of the key, so
    // a=1&a=2 and a="1,2", or POST reads with different bodies, never share an answer.
    return sha256(JSON.stringify([id, f.endpoint, p.query, p.rawQuery ?? null, profile, sorted(callerHeaders), p.body ?? null]));
  }

  private async execute(
    c: LoadedConnector, f: Flow, first: PreparedRequest, ctx: ConnectorContext,
    callerHeaders: Record<string, string> | undefined, reprepare?: () => Promise<PreparedRequest>,
  ): Promise<Envelope> {
    const id = c.def.id;
    const { cache, log } = this.core;
    // Trades never come here: they go through approval (trade) and are sent by sendTrade.
    if (f.effect === "trade") throw new SonbalError("plugin_error", `Internal error: a trade to ${id} reached the send step without an approval; it was not sent.`);
    let prepared = first;
    this.describe(f, prepared);

    // 3. cache (reads only)
    const ttl = prepared.cacheTtl ?? 0;
    const key = f.effect === "read" && ttl > 0 ? this.cacheKey(id, f, prepared, ctx.profile, callerHeaders) : undefined;
    if (key !== undefined && f.o.refresh !== true) {
      const hit = cache.get(key);
      if (hit) {
        f.result = { http_status: hit.http_status as number | undefined, cached: true };
        return { ...hit, cached: true };
      }
    }

    // 4. limiter (a connector without limits still honours upstream back-off blocks); a rebuilt resend takes its own slot
    const limiter = this.limiter(c, ctx.profile, f.o.session.standalone !== undefined, prepared, callerHeaders);
    let sent!: SendResult;
    let data: unknown;
    const sendOnce = async (): Promise<void> => {
      // 5-6. inject secrets, send, retry
      try {
        const injected = await this.inject(id, f, prepared);
        sent = await timed("provider", () => f.o.site === true
          ? this.siteSend(c, f, prepared, injected)
          : this.sendWithRetries(c, f, prepared, injected, limiter), ["wait_limit"]);
      } catch (e) {
        if (e instanceof SonbalError && e.cause === "unreachable") {
          log.warn(`${id} ${f.endpoint} unreachable: ${e.message}`);
          if (f.effect !== "read") {
            throw new SonbalError("unreachable", e.message, {
              next_steps: ["The request may or may not have reached the provider. Check its current state with a read before sending again."],
            });
          }
        }
        throw e;
      }
      data = this.parse(sent);
      this.register(prepared, data);
    };
    for (let round = 0; ; round++) {
      this.restCheck(f, id, prepared);
      const queued = this.core.clock.now();
      await this.take(limiter, id, f.effect);
      // A signature holds the time it was made, and exchanges take it for 5 seconds or so: made again after a wait for a slot.
      if (prepared.volatileParams?.length && reprepare && this.core.clock.now() - queued > STALE_SIGNATURE_MS) prepared = await reprepare();
      await sendOnce();
      // A block answer is never sent again: the rest starts in respond.
      if (this.blockQuote(sent, f.url) !== undefined) break;
      // A read the upstream refused at its rate limit with a 2xx answer (a 5xx one was retried above): once more, after
      // retry_in_s and a new limiter slot. Writes and trades are never sent again.
      if (f.effect === "read" && sent.status >= 200 && sent.status < 300) {
        const soft = this.softAnswer(c, f, data, sent);
        // One that says to wait longer than a minute (a day's quota) is told at once, not slept through.
        if (soft?.cause === "rate_limited" && (soft.retry_in_s ?? 1) <= 60 && !f.o.signal?.aborted) {
          await this.sleepUnlessAborted((soft.retry_in_s ?? 1) * 1000, f.o.signal);
          if (!f.o.signal?.aborted) {
            await this.take(limiter, id, f.effect, soft.message);
            await sendOnce();
          }
        } else if (soft?.again === true && !f.o.signal?.aborted) {
          await this.sleepUnlessAborted(AGAIN_AFTER_MS, f.o.signal);
          if (!f.o.signal?.aborted) {
            await this.take(limiter, id, f.effect, soft.message);
            await sendOnce();
          }
        }
      }
      if (round > 0 || !reprepare) break;
      const res: UpstreamResponse = { status: sent.status, headers: sent.headers };
      const m = c.module;
      const again = f.effect === "read"
        ? m.retryHint !== undefined && (await m.retryHint(prepared, res, data, ctx))
        : m.rejectedForSure?.(res, data) === true && m.retryHint !== undefined && (await m.retryHint(prepared, res, data, ctx));
      if (!again) break;
      prepared = await reprepare();
      this.describe(f, prepared);
    }

    const env = this.respond(c, f, prepared, sent, data, limiter);
    if (env.ok && key !== undefined) cache.set(key, { ...env }, ttl);
    return env;
  }

  /** Steps 7 and 8: the envelope of an answer (soft errors, error bodies, upstream back-off), and what the audit keeps. */
  /**
   * True when the connector reads an answer as a failure that a retry cannot change (bad_request, not_configured).
   * A rate limit, a timeout the upstream reports (outcome_unknown, which for a read changed nothing) or an unknown cause
   * may still pass on a retry.
   */
  private sureFailure(c: LoadedConnector, f: Flow, sent: SendResult): boolean {
    if (c.module.softError === undefined) return false;
    const cause = this.softAnswer(c, f, this.parse(sent), sent)?.cause;
    return cause === "bad_request" || cause === "not_configured";
  }

  /** The clock's sleep, cut short when the caller gives up (the caller then checks the signal). */
  private async sleepUnlessAborted(ms: number, signal: AbortSignal | undefined): Promise<void> {
    if (signal === undefined) return this.core.clock.sleep(ms);
    if (signal.aborted) return;
    let onAbort: () => void = () => {};
    const aborted = new Promise<void>((resolve) => { onAbort = () => resolve(); signal.addEventListener("abort", onAbort, { once: true }); });
    try {
      await Promise.race([this.core.clock.sleep(ms), aborted]);
    } finally {
      signal.removeEventListener("abort", onAbort);
    }
  }

  /** Each answer's block judgment, made once (it is asked at the retry, the resend and the envelope). */
  private readonly blockQuotes = new WeakMap<SendResult, string | null>();

  /**
   * The network-block wording of an answer (web/direct-failure.ts), quoted; undefined when it has none. `requestUrl`: the
   * address as audited (its query echoed back is not a notice).
   */
  private blockQuote(sent: SendResult, requestUrl?: string): string | undefined {
    if (!(sent.bytes instanceof Uint8Array)) return undefined;   // a sender stub without the raw bytes
    let q = this.blockQuotes.get(sent);
    if (q === undefined) {
      const header = sent.headers.get("content-type") ?? "";
      const contentType = header.split(";")[0]!.trim().toLowerCase() || "application/octet-stream";
      q = networkBlockQuote({ status: sent.status, bytes: sent.bytes, contentType, contentTypeHeader: header, finalUrl: sent.finalUrl }, requestUrl) ?? null;
      this.blockQuotes.set(sent, q);
    }
    return q ?? undefined;
  }

  /** A request to a host this network rests on (after it blocked this network) is refused before anything is sent. */
  /** @internal used by TradeFlow */
  restCheck(f: Flow, id: string, p: Pick<PreparedRequest, "origin">): void {
    const host = unbracket(new URL(p.origin).hostname);
    const rest = BlockRests.of(this.core).active(SELF_NETWORK, host);
    if (rest) throw new Stop(this.restAnswer(f, id, rest));
    const cut = f.effect === "read" ? this.cuts.held(host) : undefined;
    if (cut !== undefined) throw new Stop({ ok: false, cause: "rate_limited", rate_limited: true, retry_in_s: cut, ...cutFailure(host, cut), alternatives: this.alternatives(id) });
  }

  /** The failure of a call the rest refused: rate_limited with when it ends and what to do meanwhile. */
  private restAnswer(f: Flow, id: string, rest: Rest): Envelope {
    const b = blockFailure(rest, this.core.config.get().timezone);
    return {
      ok: false, error: b.message, cause: "rate_limited", rate_limited: true, retry_in_s: b.retry_in_s, next_steps: b.next_steps,
      ...(f.effect === "read" ? { alternatives: this.alternatives(id) } : {}),
    };
  }

  /**
   * The answer was the host's block of this network: a rest started (`started`), and the envelope says so. A read is
   * rate_limited with the rest's advice; a write or trade was most likely refused at the edge, which is not certain:
   * it is looked up before anything is sent again (refusedAtLimit).
   */
  private blockedAnswer(env: Envelope, c: LoadedConnector, f: Flow, p: PreparedRequest, started: Started, data: unknown, approvalId?: string): void {
    f.saving = started.saved;
    const b = blockFailure(started.rest, this.core.config.get().timezone, started.resting);
    env.ok = false;
    env.data = clip(data, (t) => this.core.redactor.redact(t));
    if (f.effect === "read") {
      Object.assign(env, { error: b.message, cause: "rate_limited", rate_limited: true, retry_in_s: b.retry_in_s, next_steps: b.next_steps, alternatives: this.alternatives(c.def.id) });
      return;
    }
    this.refusedAtLimit(env, c, p, approvalId, b.message);
    if (approvalId === undefined) env.error = b.message;
    env.next_steps = [...((env.next_steps as string[] | undefined) ?? []), ...b.next_steps];
  }

  /** The connector's soft error of an answer, in one shape (softOf). */
  private softAnswer(c: LoadedConnector, f: Flow, data: unknown, sent: SendResult): SoftError | undefined {
    return softOf(c.module.softError?.(data, { status: sent.status, headers: sent.headers }, { profile: f.account ?? DEFAULT_PROFILE }));
  }

  /** `approvalId`: the approval of a trade being sent, for the lookup steps of an unclear outcome. */
  /** @internal used by TradeFlow */
  respond(c: LoadedConnector, f: Flow, prepared: PreparedRequest, sent: SendResult, data: unknown, limiter: Limiter, approvalId?: string): Envelope {
    const id = c.def.id;
    const { clock, log } = this.core;
    // 7. parse result, soft errors
    const res: UpstreamResponse = { status: sent.status, headers: sent.headers };
    const okStatus = sent.status >= 200 && sent.status < 300;
    const soft = this.softAnswer(c, f, data, sent);
    // The answer of a write or trade (kept whole in the audit with audit.writes full) shows no account number.
    data = this.maskIfAccount(c, f, data);
    const env: Envelope = {
      ok: okStatus && !soft, http_status: sent.status, retrieved_at: stamp(clock.now(), this.core.config.get().timezone),
      elapsed_ms: sent.elapsedMs, cached: false,
    };
    const upstream: Record<string, unknown> = { ...(c.module.upstreamMeta?.(res, data) ?? {}) };
    if (limiter.windows.some((w) => w.seconds > 60)) upstream.quota = limiter.summary();
    if (Object.keys(upstream).length) env.upstream = upstream;
    if (!okStatus) {
      const location = sent.status >= 300 && sent.status < 400 ? sent.headers.get("location") : null;
      env.error = `HTTP ${sent.status} from ${id}` + (soft ? `: ${soft.message}` : "") + (location ? ` (redirect to ${location} not followed)` : "");
      env.cause = "upstream_error";
      env.data = clip(data, (t) => this.core.redactor.redact(t));
      // The provider's own words when it answered with a short text (also JSON it broke), which no error rule reads.
      const said = soft ? undefined : providerSaid(data);
      if (said !== undefined) env.error += `: ${this.core.redactor.redact(said)}`;
      // A firewall, gateway or proxy page instead of the API's answer: its title and a short text, not the HTML.
      const page = typeof data === "string" && !soft ? htmlPageSummary(data, sent.headers.get("content-type")) : undefined;
      if (page) {
        env.error = `HTTP ${sent.status} from ${id}: an HTML page${page.page_title ? ` ("${page.page_title}")` : ""} instead of the API's answer` + (location ? ` (redirect to ${location} not followed)` : "");
        env.data = { ...page, page_text: this.core.redactor.redact(page.page_text) };
        const missing = sent.status === 404 || sent.status === 410;
        env.next_steps = [
          location
            ? `The provider moved this address to ${location}: call that path if it is on the connector's host.`
            : missing
            ? `The provider answered with a "not found" web page: ${f.endpoint} may not exist (a wrong path, or a moved or retired endpoint). Check it with describe(${id}) and the provider's documentation.`
            : "The provider (or a firewall or gateway in front of it) answered with a web page, not its API: the request may have been filtered. Try again later or with other parameters (a different date range or page size).",
          "Or use another source of the same category (alternatives); say so when you switch.",
        ];
        const alternatives = this.alternatives(id);
        if (alternatives.length) env.alternatives = alternatives;
      }
      log.info(`${id} ${f.endpoint} -> HTTP ${sent.status}`);
    } else {
      if (soft) { env.error = soft.message; env.cause = "upstream_error"; }
      else {
        const none = c.module.noData?.(data);
        if (none !== undefined) env.note = `${NOTHING_MATCHED}${this.core.redactor.redact(none)}`;
      }
      env.data = data;
    }
    // A connector that knows the upstream's own code (e.g. a rate limit answered as HTTP 500) names the cause.
    if (soft?.next_steps?.length) env.next_steps = soft.next_steps;
    if (soft?.cause === "rate_limited" && f.effect === "read") {
      Object.assign(env, { cause: "rate_limited", rate_limited: true, alternatives: this.alternatives(id) });
      if (soft.retry_in_s !== undefined) env.retry_in_s = soft.retry_in_s;
    } else if (soft?.cause === "rate_limited") {
      this.refusedAtLimit(env, c, prepared, approvalId, soft.message);
    } else if (soft?.cause === "outcome_unknown") {
      // The upstream says the outcome is unclear: a write or trade may have gone through, so it is looked up, never
      // sent again. A read stays an upstream error (it changed nothing).
      if (f.effect !== "read") {
        env.cause = "outcome_unknown";
        env.next_steps = [...(soft.next_steps ?? []), ...this.trades.lookupSteps(c, prepared, approvalId)];
      }
    } else if (soft?.cause === "not_configured" || soft?.cause === "bad_request") {
      env.cause = soft.cause;
    }

    // A path from the connector's API list that the provider no longer has (404, 405): the list may be older than the
    // provider's change, so its date and the function's doc go with the answer.
    if ((sent.status === 404 || sent.status === 405) && c.module.catalog?.length) {
      const entry = catalogEntryFor(c.module.catalog, prepared.method, prepared.path);
      const doc = entry?.doc ?? c.module.catalogInfo?.docs;
      if (entry) {
        const asOf = c.module.catalogInfo?.as_of;
        env.next_steps = [...((env.next_steps as string[] | undefined) ?? []),
          `${prepared.method} ${entry.path} is in ${id}'s API list (${entry.id}${asOf ? `, as of ${asOf}` : ""}); ${soft || providerSaid(data) !== undefined ? "if the error above is not about a wrong code or id, " : ""}the provider may have changed or removed it since.`
          + (doc ? ` Check its current form in the docs: ${doc} (read_url), then call the new path.` : ` Check the provider's docs (describe("${id}")).`)];
      }
    }

    // A retired address: some fail, others go on answering with an empty list, which reads as "there is none".
    const moved = c.def.moved?.find((m) => m.from === prepared.path);
    if (moved) {
      const said = `The provider retired ${moved.from}${moved.since !== undefined ? ` on ${moved.since}` : ""}. Call ${moved.to}.`;
      if (env.ok) env.note = [`${said} This address still answers, but an empty answer does not mean there is nothing.`, env.note].filter((x) => x !== undefined).join(" ");
      else env.next_steps = [said, ...((env.next_steps as string[] | undefined) ?? [])];
    }

    if (f.told !== undefined) env.note = [f.told, env.note].filter((x) => x !== undefined).join(" ");
    if (prepared.method === "GET" && (env.ok || sent.status === 400 || sent.status === 422)) {
      const names = [...new Set(prepared.query.map(([k]) => k))];
      const said = names.length === 0 ? undefined : notItsNames(c.def, c.module.catalog?.length ? catalogEntryFor(c.module.catalog, "GET", prepared.path) : undefined, prepared.path, names, env.ok);
      if (said !== undefined) { if (env.ok) env.note = [said, env.note].filter((x) => x !== undefined).join(" "); else env.next_steps = [said, ...((env.next_steps as string[] | undefined) ?? [])]; }
    }

    // The provider works and has nothing under this name: the way to the right one, instead of another guess.
    if (sent.status === 404 && env.next_steps === undefined && typeof env.data !== "string") {
      const finders = Object.keys(c.module.tools ?? {}).filter((n) => /(?:^|_)(?:search|place|tables|items|types|regions|complexes)$/.test(n)).map((n) => `${id}_${n}`);
      env.next_steps = [`${id} answered, but has nothing under what was asked: the code, id or symbol is most likely wrong. ${finders.length > 0 ? `Look the right one up with ${finders.slice(0, 3).join(" or ")}` : `describe("${id}") shows the form it takes, with examples`}, then call again; do not guess.`];
    }

    // 8. a block of this network (any status): the host rests; else the upstream back-off. A 429 is the provider's
    // per-key or per-second limit: the connector backs off (Retry-After or a reset header, else a minute) and is never
    // made to rest for web.block_rest_minutes, which is for sites that read 429s as a block (read_url keeps that rule).
    const host = unbracket(new URL(prepared.origin).hostname);
    const quote = this.blockQuote(sent, f.url);
    const rests = BlockRests.of(this.core);
    const started = quote !== undefined
      ? rests.start(SELF_NETWORK, host, `it answered ${sent.status}: ${quote}`, retryAfterOf(sent.headers, clock.now()))
      : undefined;
    if (started) {
      // The connector's own back-off stands as for any 418 or 429; the rest holds the host itself.
      if (sent.status === 418 || sent.status === 429) limiter.blockUntil(backoffSeconds(sent.status, sent.headers, data, clock.now()), `HTTP ${sent.status} from ${id}`);
      this.blockedAnswer(env, c, f, prepared, started, data, approvalId);
    } else if (sent.status === 418 || sent.status === 429) {
      // A connector that reads in the answer until when (a day's quota used up) knows better than the minute taken for none.
      // The group rests an hour at most at a time: the owner may be given more meanwhile.
      // A broker's code knows that its limit is free again in a second; the minute taken for none stopped the account for 60.
      const known = soft?.cause === "rate_limited" && soft.retry_in_s !== undefined && soft.retry_in_s <= 10 ? soft.retry_in_s : undefined;
      const short = sent.status === 429 ? known ?? c.def.limits?.back_off_s : undefined;
      const wait = Math.max(backoffSeconds(sent.status, sent.headers, data, clock.now(), short === undefined ? undefined : () => limiter.shortRest(short)), soft?.cause === "rate_limited" ? soft.retry_in_s ?? 0 : 0);
      const told = soft?.cause === "rate_limited" && wait > 3600 ? { why: soft.message, until: clock.now() + wait * 1000 } : undefined;
      limiter.blockUntil(Math.min(wait, 3600), `HTTP ${sent.status} from ${id}`, told);
      if (f.effect === "read") {
        Object.assign(env, { cause: "rate_limited", rate_limited: true, retry_in_s: Math.ceil(wait), alternatives: this.alternatives(id) });
      } else if (soft?.cause === "outcome_unknown") {
        // The connector already said the outcome is unclear: that stays, with the wait before the lookup.
        env.next_steps = [this.heldFor(id, Math.ceil(wait)), ...((env.next_steps as string[] | undefined) ?? [])];
      } else {
        // Worded once from the answer (a soft rate limit above may have written env.error already).
        this.refusedAtLimit(env, c, prepared, approvalId, `HTTP ${sent.status} from ${id}` + (soft ? `: ${soft.message}` : ""), Math.ceil(wait));
      }
    }

    // The provider's own server failed (a read has been tried again by now): that is no fault to look for in the request.
    if (sent.status >= 500 && env.cause === "upstream_error" && !started && f.effect === "read" && env.next_steps === undefined) {
      const others = this.alternatives(id);
      env.next_steps = [`${id}'s own server failed, also when the call was repeated. Do not try many variants: send one plain call (an example of describe("${id}")); if that fails too, ${id} is down for now.`,
        `Then get the figure elsewhere${others.length > 0 ? ` (${others.slice(0, 6).join(", ")}; find("<what you need>") names their tools)` : `: find("<what you need>"), or read_url on the publisher's page`}, and tell the user that ${id} did not answer and which source you used instead.`];
      if (others.length > 0) env.alternatives = others;
    }

    f.result = {
      http_status: sent.status, elapsed_ms: sent.elapsedMs, cached: false,
      bytes: sent.body.kind === "text" ? Buffer.byteLength(sent.body.text) : sent.body.bytes.length,
      ...(Array.isArray(data) ? { items: data.length } : {}),
    };
    f.bodies = { sent: this.maskIfAccount(c, f, parseMaybeJson(prepared.body)), received: data };
    return env;
  }

  /**
   * A write or trade refused at the upstream's rate limit (a connector's soft rate limit or HTTP 418/429) was most
   * likely not processed, but that is not certain: no retry hint and no alternatives; it is looked up before anything
   * is sent again. An approved trade reads as an unclear 5xx answer (outcome_unknown, the lookup first). `waitS` is the
   * provider's back-off the limiter now holds (the lookup read included): the lookup step says to wait it out first.
   */
  private refusedAtLimit(env: Envelope, c: LoadedConnector, p: PreparedRequest, approvalId: string | undefined, what: string, waitS?: number): void {
    const [lookup, ...more] = this.trades.lookupSteps(c, p, approvalId);
    const check = waitS !== undefined ? `${this.heldFor(c.def.id, waitS)} Then: ${lookup}` : lookup!;
    delete env.retry_in_s;
    delete env.alternatives;
    delete env.rate_limited;
    if (approvalId !== undefined) {
      env.cause = "outcome_unknown";
      env.error = `${what}: refused at the rate limit, but the order may or may not have been placed; it was not sent again.`;
      env.next_steps = [check, ...more];
    } else {
      env.cause = "rate_limited";
      env.rate_limited = false;
      env.next_steps = [`It was refused at the rate limit and most likely not processed. ${waitS !== undefined ? check : `First: ${lookup}`}`, ...more];
    }
  }

  /** The step for a provider back-off the limiter holds: every call to the connector waits, reads included. */
  private heldFor(id: string, waitS: number): string {
    return `Calls to ${id}, reads included, are held for about ${waitS} s (the provider's back-off).`;
  }

  /**
   * For writes and trades: the body or answer with the connector's account fields (maskedFields) and the profile's
   * non-secret stored values masked, so an account number filled in from the vault never lands in the audit log or an
   * answer as it was sent. Reads pass unchanged.
   */
  private maskIfAccount(c: LoadedConnector, f: Flow, value: unknown): unknown {
    if (f.effect === "read" || value === undefined) return value;
    return maskAccount(value, maskedFieldsOf(c), Object.values(this.accountFields(c.def.id, c.def, f.account)));
  }

  /** Resolves tokens (query values encoded once, raw query and headers as is, path encodeURIComponent, JSON bodies escaped). */
  /** @internal used by TradeFlow */
  async inject(id: string, f: Flow, p: PreparedRequest): Promise<Injected> {
    const b = this.core.broker;
    const use: SecretUse = { connector: id, origin: p.origin, session: f.o.session };
    const path = await b.resolve(p.path, use, encodeURIComponent);
    const parts: string[] = [];
    for (const [k, v] of p.query) parts.push(`${encodeURIComponent(k)}=${encodeURIComponent(await b.resolve(v, use))}`);
    if (p.rawQuery) parts.push(await b.resolve(p.rawQuery, use));
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(p.headers)) headers[k] = await b.resolve(v, use);
    const init: { method: string; headers: Record<string, string>; body?: string } = { method: p.method, headers };
    if (p.body !== undefined) init.body = await b.resolve(p.body, use, bodyEncoder(p.headers, p.body));
    const url = p.origin + path + (parts.length ? `?${parts.join("&")}` : "");
    if (originOf(url) !== p.origin) throw new SonbalError("bad_request", `The request path would leave the ${id} host.`);
    this.notAdminPage(id, url);   // the origin prepare chose, checked again right before the send
    return { url, init };
  }

  /**
   * A read waits its turn for as long as the per-minute windows make it (several complexes asked at once failed after 30 s and were asked again;
   * the client gets still_running meanwhile). A write waits 30 s: an order must not go out a minute after it was meant.
   */
  /** Takes a limiter slot; when none is left the call ends as rate_limited (`after` says what happened before). */
  /** @internal used by TradeFlow */
  async take(limiter: Limiter, id: string, effect: Effect | undefined, after?: string): Promise<void> {
    try {
      await timed("wait_limit", () => limiter.acquire(effect === "read" ? 75_000 : 30_000));
    } catch (e) {
      if (!(e instanceof RateLimited)) throw e;
      throw new Stop({
        ok: false, error: after ? `${e.message} (stopped retrying after: ${after})` : e.message, cause: "rate_limited", rate_limited: true,
        retry_in_s: Math.ceil(e.retryInS), ...(effect === "read" ? { alternatives: this.alternatives(id) } : {}), upstream: { rate_limit: limiter.usage() },
      });
    }
  }

  /** @internal used by TradeFlow */
  async sendWithRetries(
    c: LoadedConnector, f: Flow, p: PreparedRequest, { url, init }: Injected, limiter: Limiter,
  ): Promise<SendResult> {
    const id = c.def.id;
    const retries = f.effect === "read" ? READ_RETRIES : 0;
    // Every retry takes a limiter slot again: the upstream counts each request it sees, retries included.
    const { http, clock, effects, log } = this.core;
    // A same-host redirect is followed only while the new request is no stricter than the one that was checked.
    const checked = f.effect ?? "write";
    const follow = (next: string, method: string): boolean => {
      const u = new URL(next);
      // A hop to a host that rests (it blocked this network, maybe while this request was in flight) is not taken.
      this.restCheck(f, id, { origin: u.origin });
      const { effect } = effects.classify({ origin: p.origin, method, path: u.pathname, headers: init.headers, params: [...u.searchParams], connector: id });
      if (stricter(checked, effect) === checked) return true;
      log.warn(`${id} redirect to ${method} ${u.pathname} not followed: classified as ${effect}, stricter than the ${checked} request that was checked`);
      return false;
    };
    const host = unbracket(new URL(p.origin).hostname);
    const own = this.groupOf(c, p)?.timeout_s, limitS = own ?? c.def.timeout_s;
    for (let attempt = 0; ; attempt++) {
      let res: SendResult;
      try {
        // A trade never follows a redirect: it would re-send the approved order to a path nobody approved.
        res = await http.send(url, init, f.effect === "trade" ? "none" : c.def.redirects ?? "none", follow, f.o.signal,
          limitS !== undefined ? { timeoutMs: limitS * 1000 } : {});
        this.cuts.answered(host);
      } catch (e) {
        if (e instanceof SonbalError && (e.extra.net as { kind?: string } | undefined)?.kind === "reset") {
          this.cuts.cut(host);
          this.restCheck(f, id, p);
        }
        // A provider that let a whole time-out pass once more is not asked a third time: a batch waited a minute for it.
        // One given a longer time of its own is not asked twice.
        if (e instanceof SonbalError && (e.extra.net as { kind?: string } | undefined)?.kind === "timeout" && attempt >= (own === undefined ? 1 : 0)) throw e;
        if (f.o.signal?.aborted || attempt >= retries || !(e instanceof SonbalError && e.cause === "unreachable")) throw e;
        await clock.sleep(500 * 2 ** (attempt + 1));
        await this.take(limiter, id, f.effect, e.message);
        continue;
      }
      if (attempt < retries && !f.o.signal?.aborted && this.blockQuote(res, f.url) === undefined) {
        const ra = retryAfterSeconds(res.headers.get("retry-after"), clock.now());
        let wait: number | undefined;
        if (res.status === 429) wait = ra !== undefined && ra <= SHORT_RETRY_AFTER_S ? ra * 1000 : undefined;
        else if (res.status >= 500 && res.status <= 599 && !this.sureFailure(c, f, res)) wait = Math.min(ra !== undefined ? ra * 1000 : 600 * 2 ** (attempt + 1), MAX_RETRY_WAIT_MS);
        if (wait !== undefined) {
          await clock.sleep(wait);
          await this.take(limiter, id, f.effect, `HTTP ${res.status} from ${id}`);
          continue;
        }
      }
      return res;
    }
  }

  /**
   * Sends a read from a tab of the session site (core.siteSender): once, no retry (the tab is the user's browser). The
   * session's header templates go unfilled: the tab fills them, and the audit note keeps only the header names.
   */
  private async siteSend(c: LoadedConnector, f: Flow, p: PreparedRequest, { url, init }: Injected): Promise<SendResult> {
    const decl = c.def.session!;
    const sender = this.core.siteSender;
    f.note = `sent from a tab of ${decl.site}; headers: ${headerNames(decl.headers, init.headers).join(", ")}`;
    if (sender === undefined) {
      throw new SonbalError("no_browser", `${c.def.id} sends this request from a tab of ${decl.site} in your browser, and this daemon has no browser to drive; nothing was sent.`, {
        next_steps: ["Use a client on a PC with your Chrome (attached to the hub, or its own daemon), with the Sonbal extension on."],
      });
    }
    const req: SiteRequest = {
      connector: c.def.id, site: decl.site, templates: { ...(decl.headers ?? {}) }, url, method: init.method, headers: init.headers,
      maxBytes: this.core.config.get().web.max_bytes, session: f.o.session,
      ...(decl.login_check !== undefined ? { login_check: decl.login_check } : {}),
      ...(decl.logged_in !== undefined ? { logged_in: decl.logged_in } : {}),
      ...(decl.login !== undefined && this.core.config.get().browser.site_auto_login ? { login: decl.login } : {}),
      ...(init.body !== undefined ? { body: init.body } : {}),
      ...(f.o.signal !== undefined ? { signal: f.o.signal } : {}),
    };
    try {
      const answer = await sender.send(req);
      if (answer.signed_in !== undefined) f.note += `; signed in first (${answer.signed_in.join("; ")})`;
      return sendResultOf(answer);
    } catch (e) {
      if (e instanceof SonbalError) throw e;
      throw new SonbalError("unreachable", `the request from the ${decl.site} tab failed: ${errorText(e)}`, {
        next_steps: ["browser_tabs status shows the browser's state; call again once it is back."],
      });
    }
  }

  /** @internal used by TradeFlow */
  parse(sent: SendResult): unknown {
    if (sent.body.kind === "binary") {
      const b = sent.body;
      return { binary: true, content_type: b.contentType, bytes: b.bytes.length, ...(b.filename !== undefined ? { filename: b.filename } : {}), note: BINARY_NOTE, [RAW_BYTES]: b.bytes };
    }
    const text = sent.body.text;
    if (!text.trim()) return text;
    try { return parseJsonExact(text); } catch { return text; }
  }

  /** Values the connector marks (e.g. an issued access token) are redacted from here on. */
  /** @internal used by TradeFlow */
  register(p: PreparedRequest, data: unknown): void {
    for (const path of p.register ?? []) {
      const v = getPath(data, path);
      if (typeof v === "string" || typeof v === "number") this.core.redactor.register(String(v));
    }
  }

  private accountFields(connector: string, def: ConnectorDef | undefined, profile: string | undefined): Record<string, string> {
    const { vault } = this.core;
    const fields = new Set([...Object.keys(def?.credentials ?? {}), ...vault.list(connector).map((e) => e.field)]);
    const out: Record<string, string> = {};
    for (const field of fields) {
      // vault.resolveField never lends an identity field (e.g. an account number) or a different-host profile the default value.
      const r = vault.resolveField(connector, profile, field);
      if (!r || r.secret) continue;
      out[field] = r.value;
    }
    return out;
  }

  // ---- trades (design 6.7) ------------------------------------------------------------------------------------

  // ---- envelope and audit -------------------------------------------------------------------------------------

  private failure(f: Flow, e: unknown): Envelope {
    if (e instanceof Stop) return e.env;
    if (e instanceof SonbalError) {
      const env: Envelope = { ok: false, error: e.message, cause: e.cause };
      const x = e.extra;
      if (x.http_status !== undefined) env.http_status = x.http_status;
      if (x.data !== undefined) env.data = x.data;
      if (x.retry_in_s !== undefined) env.retry_in_s = x.retry_in_s;
      if (x.alternatives !== undefined) env.alternatives = x.alternatives;
      if (x.next_steps !== undefined) env.next_steps = x.next_steps;
      if (x.setting !== undefined) env.setting = x.setting;
      return env;
    }
    const detail = e instanceof Error ? e.stack ?? e.message : String(e);
    this.core.log.error(`${f.connector}: connector code failed: ${detail}`);
    return { ok: false, error: `The ${f.connector} connector code failed: ${errorText(e)}`, cause: "plugin_error" };
  }

  /** @internal used by TradeFlow */
  async guard(f: Flow, run: () => Promise<Envelope>): Promise<Envelope> {
    let env: Envelope;
    try {
      env = await run();
    } catch (e) {
      if (e instanceof Done) return e.env;
      try { env = this.failure(f, e); } catch { env = { ok: false, error: "internal error", cause: "plugin_error" }; }
    }
    return this.finish(f, env);
  }

  /** Puts the fields in their documented order, redacts the error, writes the audit record. */
  /** The keys' registered expiry when it is near or past (design 8 section 7); the request was sent all the same. */
  private keyExpiryNote(f: Flow): KeyExpiry | undefined {
    if (f.def === undefined) return undefined;
    try {
      const k = keyExpiry(this.core, f.connector, f.account);
      return k && k.state !== "ok" ? k : undefined;
    } catch { return undefined; }
  }

  private async finish(f: Flow, env: Envelope): Promise<Envelope> {
    const { audit, redactor, log, clock, config } = this.core;
    await f.saving;   // a rest that started is in the store before the call answers (its write never throws)
    // rate_limited: true marks an answer to try again later; a sent write or trade refused at the rate limit says
    // rate_limited: false in respond (check before sending again), which is dropped here.
    if (env.cause === "rate_limited") {
      if (env.rate_limited === false) delete env.rate_limited;
      else env.rate_limited = true;
    }
    if (typeof env.error === "string") env.error = redactor.redact(env.error);
    const id = audit.newId();
    const out: Envelope = { ok: env.ok };
    const put = (k: string, v: unknown): void => { if (v !== undefined) out[k] = v; };
    put("source", f.def?.title);
    put("connector", f.connector);
    put("endpoint", f.endpoint);
    put("params", f.params);
    put("account", f.account);
    put("http_status", env.http_status);
    put("retrieved_at", env.retrieved_at ?? stamp(clock.now(), config.get().timezone));
    put("elapsed_ms", env.elapsed_ms);
    put("cached", env.cached);
    put("upstream", env.upstream);
    put("effect", f.effect);
    put("key_expiry", this.keyExpiryNote(f));
    out.audit_id = id;
    put("data", env.data);
    for (const k of ["error", "cause", "retry_in_s", "alternatives", "next_steps", "rate_limited"]) put(k, env[k]);
    for (const [k, v] of Object.entries(env)) if (!Object.hasOwn(out, k)) put(k, v);

    const r = f.result ?? {};
    const record: Parameters<typeof audit.write>[0] = {
      id,
      session: auditSession(f.o.session),
      tool: f.o.tool,
      connector: f.connector,
      ...(f.o.via !== undefined ? { via: f.o.via } : {}),
      effect: f.effect ?? (isSafe(f.method) ? "read" : "write"),
      request: { method: f.method, url: f.url ?? f.endpoint ?? "", params: JSON.stringify(f.params ?? {}) },
      result: {
        ok: out.ok, ...r, ...(phases().snapshot() ? { phases: phases().snapshot()! } : {}),
        ...(typeof out.error === "string" ? { error: out.error } : {}),
        ...(typeof out.cause === "string" ? { cause: out.cause as NonNullable<AuditRecord["result"]>["cause"] } : {}),
      },
      ...(f.bodies ? { bodies: f.bodies } : {}),
      ...(f.approval ? { approval: f.approval } : {}),
      ...(f.note !== undefined ? { note: f.note } : {}),
      ...(f.o.call ? {
        call_id: f.o.call.id,
        ...(f.o.call.sequence !== undefined ? { sequence_id: f.o.call.sequence } : {}),
        ...(f.o.call.same_as !== undefined ? { same_as: f.o.call.same_as } : {}),
        ...(f.o.call.late?.() === true ? { late: true as const } : {}),
      } : {}),
    };
    try {
      await audit.write(record);
    } catch (e) {
      log.error(`audit write failed for ${id} (${f.connector}): ${errorText(e)}`);
    }
    return out;
  }
}
