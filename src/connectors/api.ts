// Contract for code connectors (built-in now, user plugins later). See design section 7.3.
import type { RealtimeAdapter } from "../realtime/types.js";
import type { CallerRequest, Cause, Effect, Envelope, PreparedRequest, QueryPairs } from "../core/types.js";
import type { TradeDescription } from "../core/trade-describe.js";
import type { InputField } from "./schema.js";

export interface UpstreamResponse { status: number; headers: { get(name: string): string | null } }

export interface RawRequest {
  method: string; host?: string; path: string; query?: QueryPairs; headers?: Record<string, string>;
  body?: string; register?: string[]; cacheTtl?: number;
}

export interface ConnectorContext {
  connector: string; profile: string; account: Record<string, string>;     // non-secret fields of the selected profile
  // The declared profile the selected one inherits its host from: the profile itself, or for "paper_fo" (a profile
  // named <base>_<x> or <base>-<x>) the declared "paper". Informational: code that maps a profile to a host checks profileHost.
  profileBase: string;
  // The host key the selected profile uses by declaration (its own profiles.<name>.host, or its family's); undefined when
  // none is declared. Code that maps a profile to a host (paper trading, testnet) checks this, not the name.
  profileHost?: string;
  /** The provider's own list of functions (apis.json beside the definition), when there is one. */
  catalog?: readonly CatalogEntry[];
  secret(field: string): string;                                           // opaque placeholder token, never the value
  secretId(field: string): string | undefined;                             // vault id after profile fallback, e.g. "kis.default.app_key"
  secretValue(field: string): Promise<string | undefined>;                 // raw value; first use recorded and notified
  sign(o: { algorithm: "hmac-sha256" | "hmac-sha512"; key: string; payload: string; encoding: "hex" | "base64" }): string;
  fetch(req: RawRequest): Promise<Envelope>;                               // through the pipeline, skipping prepare; not rendered
  // ctx.fetch sent from a tab of the user's own browser on the connector's session site (its `session` block): the
  // site's cookies and the session's header templates apply, filled inside the tab. Reads only (anything classified
  // otherwise is refused); not signed in is needs_user. Design 2026-12-18-browser-session-requests.
  siteFetch(req: RawRequest): Promise<Envelope>;
  // A read. `method` (default GET) lets a POST that classifies as a read go through, as the MCP `get` tool allows;
  // anything classified as non-read is still refused here (use send). `site: true` (the connector's own API only) sends it
  // from the session site's tab, after prepare, as ctx.siteFetch does.
  get(connector: string, path: string, opts?: Omit<CallerRequest, "connector" | "path" | "method"> & { method?: string; site?: boolean }): Promise<Envelope>;
  send(connector: string, path: string, method: string, opts?: Omit<CallerRequest, "connector" | "path" | "method">): Promise<Envelope>;
  use(tool: string, args: Record<string, unknown>): Promise<Envelope>;
  usable(connector: string): boolean;                                      // active, and its required keys are registered
  // Why a connector cannot take a request now (disabled or unknown, vault locked, keys missing), in the pipeline's words,
  // with its next steps; undefined when it can. Sends nothing and writes no audit record. Disabled is not_configured.
  unusableReason(connector: string): { cause: Cause; error: string; next_steps?: string[] } | undefined;
  // config sources[key] ?? fallback, active connectors only; in a bundle key is its own category and only members stay.
  // Ids left out are on the result's `ignored` (SourceOrder in bundle.ts); firstOk reports them as sources_ignored.
  sources(category: string, fallback: string[]): string[] & { ignored?: string[] };
  kv: {
    get(key: string): string | undefined;
    set(key: string, value: string, opts?: { secret?: boolean; expiresAt?: number }): Promise<void>;
    delete(key: string): Promise<void>;
  };
  timeZone(): string;                                                      // config.timezone, for local-time stamps
  // True when the tool runs with all: true: ctx.get to this connector then fetches every page (paginate). A tool can
  // leave its own page size out so the declared one applies.
  allPages(): boolean;
  // The id of the approval this request is being prepared for: set inside prepare for a trade (so a connector can derive
  // a client order id from it), undefined for reads and writes and everywhere else.
  approvalId(): string | undefined;
  // oauth2 connectors: the signed-in user's access token (renewed when near its end; not_configured when not signed in),
  // and the report that the provider refused `carried` as expired (it is dropped, so the next oauthToken renews).
  oauthToken(): Promise<string>;
  oauthExpired(carried: string | undefined): Promise<void>;
  now(): number; sleep(ms: number): Promise<void>; log(message: string): void;
}

export type PrepareResult = Omit<PreparedRequest, "origin"> & { host?: string };  // host = key in def.hosts

/**
 * A soft error with more than a message: `cause` replaces upstream_error when the connector knows the upstream's code:
 * - rate_limited: the upstream's own rate limit; `retry_in_s` says when to try again. A read refused with a 2xx answer
 *   is sent once more after that wait and a limiter slot; writes and trades never are.
 * - outcome_unknown: the upstream says the outcome is unclear. A write or trade then ends outcome_unknown with the
 *   connector's order lookup (orderLookupHint) in next_steps; a read stays upstream_error.
 * - not_configured (the keys are wrong or missing) or bad_request (the request itself is refused for sure).
 * `next_steps` says what to do. The core never retries a write or a trade because of it.
 */
export interface SoftError {
  message: string; cause?: "rate_limited" | "outcome_unknown" | "not_configured" | "bad_request" | "upstream_error";
  retry_in_s?: number; next_steps?: string[];
  /** The answer is broken by chance (an empty body where there is always one): a read is sent once more, a second later. */
  again?: boolean;
}

/** One function of a provider's API, from its official list: describe(connector, search) and find search these. */
export interface CatalogEntry {
  /** The provider's id of the function (a TR code, an api-id, an operationId); "A/B" when real and mock differ. */
  id: string; method: string; path: string; name: string; group: string;
  /** Request field -> its label in the provider's words; a trailing * marks a required field. */
  fields: Record<string, string>;
  /** The provider's documentation page for this function, when the source names one. */
  doc?: string;
  /** This function's own rate limit (e.g. "2/s"), from the provider's machine-readable list (design 2026-12-21). */
  limit?: string;
}

/** Where a catalog came from: the date it was generated, its sources with their versions, the provider's docs. */
export interface CatalogInfo {
  as_of?: string;
  source?: string;
  docs?: string;
}

export interface ConnectorModule {
  /**
   * The provider's own list of functions, read from apis.json beside the connector's definition (built-in lists are
   * generated from official SDKs or specs by scripts/update-catalogs.py, weekly in .github/workflows/catalogs.yml),
   * so an agent can find the path and id of a function that has no tool of its own.
   */
  catalog?: CatalogEntry[];
  /** The header of apis.json ({as_of, source, docs, apis}); a plain list has none. */
  catalogInfo?: CatalogInfo;
  /** Realtime channels over WebSocket (design 8 section 6). */
  realtime?: RealtimeAdapter;
  prepare?(req: CallerRequest, ctx: ConnectorContext): Promise<PrepareResult>;
  /** Changes a request before the definition's own prepare builds it (a company's name into the provider's code). Not used with prepare. */
  rewrite?(req: CallerRequest, ctx: ConnectorContext): Promise<CallerRequest>;
  /** Code around a tool the definition declares (by its name), for a call that must be made again with other arguments. `run` is the declared tool. */
  around?: Record<string, (run: (args: Record<string, unknown>) => Promise<Envelope>, args: Record<string, unknown>, ctx: ConnectorContext) => Promise<Envelope>>;
  // `info.profile`: the profile the request was sent for (for a next step naming it).
  softError?(data: unknown, res: UpstreamResponse, info?: { profile: string }): string | SoftError | undefined;
  /** The provider's words when its answer means "nothing matched": no failure, an empty result (an `errors` rule with no_data). */
  noData?(data: unknown): string | undefined;
  retryHint?(prepared: PreparedRequest, res: UpstreamResponse, data: unknown, ctx: ConnectorContext): Promise<boolean>;
  rejectedForSure?(res: UpstreamResponse, data: unknown): boolean;         // lets a write be rebuilt and sent once (6.9 step 6)
  /** Facts about an answer that belong beside it (`upstream`): the next page's mark, that a list is only a part. `data` is the parsed body. */
  upstreamMeta?(res: UpstreamResponse, data?: unknown): Record<string, unknown>;
  /**
   * Describes a trade (a request classified `trade`) for the person who approves it: what it does and, when it can be
   * worked out, the amount in one currency. Without it a default description (method, path, shown params) is used.
   * A throw also falls back to the default. The summary is masked by the core; it must not need secrets.
   * `covered` names the request fields the summary states; the core lists every other field sent (query and body)
   * under the summary, so the approver sees all of the request.
   */
  describeTrade?(req: CallerRequest, prepared: PreparedRequest, ctx: ConnectorContext): Promise<TradeDescription>;
  /**
   * The last day (YYYY-MM-DD, in ctx.timeZone()) the selected profile's keys work, as the provider reports it; undefined
   * when the provider does not say. The core stores it as key_expires after keys are saved without a date.
   */
  keyExpiry?(ctx: ConnectorContext): Promise<string | undefined>;
  /**
   * Request field names (query or body, case-insensitive) that identify the user's account, e.g. an account number
   * that prepare fills in from the profile. Their values show masked to the approver, and in the bodies and answers of
   * writes and trades kept in the audit log.
   */
  maskedFields?: string[];
  /**
   * Called for an approved trade right before secrets are injected and it is sent: renews the time-bearing parts
   * (PreparedRequest.volatileParams, e.g. a timestamp and its signature). The approved request it gets is frozen, so
   * it must return a new object (e.g. `{ ...prepared, query: [...] }`); the core copies and freezes that too, then
   * hashes it again with the volatile params left out. If anything else changed, it is refused ("the request changed
   * after approval"). Built-in connector code only.
   */
  refresh?(prepared: PreparedRequest, ctx: ConnectorContext): Promise<PreparedRequest>;
  /**
   * How to look up an order whose outcome is unknown (a trade that was sent but got no clear answer), as one next step,
   * e.g. a call of the connector's order status tool with the client order id. Must not need secrets.
   */
  orderLookupHint?(prepared: PreparedRequest): string;
  /**
   * kind: bundle only: how its tools use the members, as describe shows it. `ordered`: they try the members in order
   * (ctx.sources, so config sources.<category> sets the order) and answer from the first that succeeds. Otherwise the
   * code picks the members itself and `how` says how; a sources entry for the bundle then has no effect. Without this
   * field a bundle counts as ordered.
   */
  sourceUse?: { ordered: boolean; how: string };
  tools?: Record<string, {
    description: string; input?: Record<string, InputField>; effect?: Effect;
    /** The provider's own names for arguments, and the tool's name for each: taken as well. */
    names?: Record<string, string>;
    /** The input that `account` is meant for when it cannot name a key profile (models put 영업이익 there). */
    account_as?: string;
    /** An external MCP server's tool (kind: mcp): its own name, JSON Schema, and whether the definition lists it. */
    mcp?: { connector: string; tool: string; schema: object; listed: boolean };
    handler(args: Record<string, unknown>, ctx: ConnectorContext): Promise<Envelope>;
  }>;
}
