import { LineCounter, parseDocument } from "yaml";
import { z } from "zod";
import { BRAND } from "../brand.js";
import { yamlErrorLines } from "../core/config.js";
import { addKeyExpiryField } from "../core/key-expiry.js";
import { parseWindows } from "../core/limiter.js";
import { EffectIndex, resolveHost } from "../core/effects.js";
import { templateIssues, type SiteSessionDecl } from "../core/site-request.js";
import { PROFILE_PATTERN, type Effect } from "../core/types.js";
import { toParams } from "./paths.js";

export const ID_PATTERN = /^[a-z0-9_]+$/;

export type Cond = {
  exists?: string; eq?: Record<string, unknown>; ne?: Record<string, unknown>;
  in?: Record<string, readonly unknown[]>; not_in?: Record<string, readonly unknown[]>;
  contains?: string; any?: Cond[]; all?: Cond[];
};
export type InputType = "string" | "number" | "integer" | "boolean" | "array" | "object";
export interface InputItems { type: InputType | readonly InputType[]; enum?: readonly unknown[] }
export interface InputField {
  type: InputType | readonly InputType[]; required?: boolean; description?: string; pattern?: string; enum?: readonly unknown[]; default?: unknown;
  /** Left out: the day (YYYYMMDD, for an integer its year) this many days before `before`, or today; with `with`, only when that one is given. The answer says so. */
  default_days?: { days: number; before?: string; with?: string };
  /** What callers also write for one of the choices, whatever its letter case: { KOSPI: domestic_stock }. Not shown to the model. */
  words?: Readonly<Record<string, unknown>>;
  /** The most the provider takes. A read that asks for more gets this many, and its answer says so. Not in the schema: some clients refuse the call then. */
  max?: number;
  items?: InputItems;      // element type of an array argument (any element when omitted)
}
/** A rate limit of one group of a provider's functions (design 2026-12-21): the first group whose match fits a request applies. */
export interface LimitGroup { name: string; match: EffectRule["match"]; enforce: string; /** Counts apart what differs in the first N parts of the path: a portal's services, each with its own quota. */ each?: number; /** Seconds one request of these may take, over the connector's: one slow service of a portal. */ timeout_s?: number }

export interface EffectRule {
  match: { host?: string; method?: string; path?: string; header?: Record<string, string>; param?: Record<string, string>; tool?: string };
  effect: Effect;
}
export interface ToolDecl {
  name: string; description: string; input?: Record<string, InputField>; effect?: Effect;
  /** What callers also call an argument, and the argument meant: { query: id }. Not shown to the model. */
  names?: Record<string, string>;
  /** session: sent from a tab of the user's browser on the connector's session site (a read only). */
  via?: "session";
  request: { method?: string; path: string; params?: Record<string, string>; headers?: Record<string, string>; json?: unknown; /** A form body (application/x-www-form-urlencoded); needs content-type in headers_allowed. */ form?: Record<string, string> };
  result?: { rows?: string; /** Where the provider says how many rows there are in all. */ total?: string; /** The most rows the provider gives in one call (at the path `rows`), and how to get the ones after them. */ most?: { rows: string; count: number; next: string }; empty_when_absent?: boolean; note_from?: string; empty_note?: string; fields?: string[]; /** Row fields whose tags and character references are turned into plain text. */ plain?: string[]; man_won?: string[]; /** The same for amounts in won. */ won?: string[]; drop?: string[]; meta?: Record<string, unknown> };
}
export interface CredentialDecl { label: string; required?: boolean; secret?: boolean; help?: string; profiles?: boolean; env?: string[] }
/**
 * How the API pages a list, for `all: true` (design 6.10, 7.2). `param` is the page number (page), the row offset
 * (offset) or the cursor (cursor) to send; `size_param`/`size` the page size sent when the caller gives none;
 * `start` the first page number or offset; `next` (cursor only) and `items` dot paths in the answer ("." is the
 * answer itself); `total` an optional dot path to the total row count, which ends the set without another request.
 * `defaults` are query parameters sent with every page when the caller gives none of that name (a stable sort);
 * `paths` the request paths that page (`*` wildcards; every path when omitted).
 */
export interface PaginateDecl {
  type: "page" | "offset" | "cursor"; param: string; size_param?: string; size?: number; start?: number;
  next?: string; items: string; total?: string; defaults?: Record<string, string>; paths?: string[];
}
export interface ConnectorDef extends Record<typeof BRAND.formatKey, 1> {
  id: string; kind: "http" | "plugin" | "mcp" | "bundle"; title: string; category?: string; docs?: string; notes?: string;
  /** What works while the user has no key, as a call to make; said wherever the missing key is. */
  without_key?: string;
  /** kind: mcp: what to do when the server cannot be reached (a phone whose app is off), written for the model. */
  when_down?: string; /** What the user's context filter treats this MCP server's answers as. */ filter?: "phone";
  hosts: Record<string, string>; routes?: Array<{ prefix: string; host: string }>; profiles?: Record<string, { host?: string }>;
  credentials?: Record<string, CredentialDecl>;
  key_expiry?: { renew?: string; note?: string };   // design 8 section 7: where keys are renewed
  auth?: Array<{ in: "query" | "header" | "path" | "body" | "raw_query"; name: string; value: string }>;
  /** User sign-in (OAuth 2 authorization code), design 2026-12-15-connector-oauth. */
  oauth2?: {
    authorize_url: string; token_url: string; client_id: string; client_secret?: string;
    client_auth?: "body" | "basic" | "query"; token_method?: "POST" | "GET"; scopes?: string[]; pkce?: boolean;
    authorize_params?: Record<string, string>; token_params?: Record<string, string>;
    revoke?: { url: string; method?: "POST" | "GET"; params?: Record<string, string> };
    paths?: string[]; header?: string; prefix?: string; expired_status?: number[];
  };
  defaults?: { params?: Record<string, string>; headers?: Record<string, string> }; headers_allowed?: string[];
  cache?: { ttl: number }; limits?: { enforce?: string; documented?: string; hosts?: Record<string, string>; groups?: LimitGroup[]; back_off_by?: string; /** Seconds to rest after a 429 that says nothing of it (60 when left out), for a provider that counts by the second. */ back_off_s?: number }; errors?: Array<{ when: Cond; message: string; no_data?: boolean }>;
  /** Addresses the provider retired: an answer from one says so and gives the new address (`to`: method, path, what differs). */
  moved?: Array<{ from: string; to: string; since?: string }>;
  /** The query parameters an address takes ("*" at its end: every address that begins so), where no API list beside the definition says; only: it takes no others. */
  takes?: Array<{ path: string; names: string[]; only?: boolean }>;
  /** Query parameters that hold a moment: in Unix milliseconds (ms), Unix seconds (s) or as YYYY-MM-DD (day). path may have "*" in it; without one it is every address. */
  times?: Array<{ path?: string; ms?: string[]; s?: string[]; day?: string[]; /** The moment before which rows come, where a day alone is refused: the end of that day in Korea. */ until?: string[]; /** until is Korean time written without an offset. */ bare?: boolean }>;
  health?: { path: string; params?: Record<string, string>; headers?: Record<string, string>; method?: string; account?: string; json?: unknown };
  effects?: EffectRule[]; money?: boolean; redirects?: "none" | "same_host"; tools?: ToolDecl[]; paginate?: PaginateDecl;
  /** The columns of answers whose rows are bare lists of values (candles): get names them for fields, where and a saved table. */
  row_names?: Array<{ paths: string[]; names: string[] }>;
  /** What the values of an address are, where its answer does not say (a currency, the hour a day's value is from): told as unit. */
  units?: Array<{ paths: string[]; unit: string }>;
  /** Requests sent from a tab of the user's own browser on this site (design 2026-12-18-browser-session-requests). */
  session?: SiteSessionDecl;
  runtime?: "node" | "python"; entry?: string; uses?: Record<string, unknown>;                     // kind: plugin
  // kind: mcp (design 7 section 4)
  transport?: "stdio" | "http"; command?: string; args?: string[]; cwd?: string; env?: Record<string, string>;
  url?: string; second_url?: string; headers?: Record<string, string>; list?: string[]; exclude?: string[];
  timeout_s?: number; idle_minutes?: number; remote?: boolean;
  /** A server with one screen (a phone): one session at a time changes it (design 2026-12-24-phone-turns). */
  turns?: { idle_s?: number; look: string[]; start: string[]; press: string[] };
  /** The screen as it is after a tool of `turns.start` or `turns.press`, in that tool's own answer (screen_after). */
  screen_after?: { look: string; args?: Record<string, unknown>; wait?: string; wait_args?: Record<string, unknown> };
  /** Tools that take `then` (names to press next in the same call), and the tools that press by node_id, tap at x and y, and scroll. */
  press_next?: { on: string[]; press: string; tap?: string; scroll?: string };
  /** Inputs ("tool.input") the server reads wrongly in Korean letters: refused before sending, or sent with a note. */
  hangul?: { refuse?: string[]; note?: string[] };
  /** http only: the OAuth sign-in (design 2026-12-18-mcp-oauth); false turns it off. */
  oauth?: false | { required?: boolean; scopes?: string[]; client_id?: string; client_secret?: string };
  members?: string[];                                                                             // kind: bundle
}
export interface FormatError { line?: number; message: string }

const str = z.string();
const strMap = z.record(z.string(), z.string());
const effect = z.enum(["read", "write", "trade"]);
const inputType = z.enum(["string", "number", "integer", "boolean", "array", "object"]);
const idString = z.string().regex(ID_PATTERN, "must be lowercase letters, digits and underscores");

const cond: z.ZodType<Cond> = z.lazy(() => z.strictObject({
  exists: str.optional(), eq: z.record(z.string(), z.unknown()).optional(), ne: z.record(z.string(), z.unknown()).optional(),
  in: z.record(z.string(), z.array(z.unknown())).optional(), not_in: z.record(z.string(), z.array(z.unknown())).optional(),
  contains: str.optional(), any: z.array(cond).optional(), all: z.array(cond).optional(),
}));

const typeSpec = z.union([inputType, z.array(inputType).min(1)], { error: "must be one of string, number, integer, boolean, array, object, or a list of them" });
const inputField = z.strictObject({
  type: typeSpec, required: z.boolean().optional(), description: str.optional(),
  enum: z.array(z.unknown()).optional(), default: z.unknown().optional(),
  default_days: z.strictObject({ days: z.number().int().min(0), before: str.optional(), with: str.optional() }).optional(),
  // The form a text must have (a country code, a date): many APIs answer "nothing found" to any other.
  pattern: str.refine((s) => { try { new RegExp(s, "u"); return true; } catch { return false; } }, { error: "must be a regular expression" }).optional(),
  words: z.record(str, z.unknown()).optional(),
  max: z.number().optional(),
  items: z.strictObject({ type: typeSpec, enum: z.array(z.unknown()).optional() }).optional(),
}).refine((f) => f.words === undefined || Object.values(f.words).every((w) => (f.enum ?? f.items?.enum)?.includes(w)), { error: "words must each stand for one of enum" });

/** Connector ids that mean something else in a core tool: status("all"). */
export const RESERVED_CONNECTOR_IDS: readonly string[] = ["all", "site"];
/**
 * Argument names every connector tool gets from the MCP layer (profile choice, view options, save and the
 * fetch-everything options). A tool may not declare them itself: they are taken out before its handler runs.
 */
export const RESERVED_INPUT_NAMES: readonly string[] = ["account", "offset", "fields", "where", "fmt", "max_chars", "save", "all", "max_pages"];

const toolDecl = z.strictObject({
  name: idString, description: str, input: z.record(z.string(), inputField).optional(), effect: effect.optional(), names: strMap.optional(),
  via: z.literal("session").optional(),
  request: z.strictObject({ method: str.optional(), path: str, params: strMap.optional(), headers: strMap.optional(), json: z.unknown().optional(), form: strMap.optional() }),
  result: z.strictObject({ rows: str.optional(), total: str.optional(), most: z.strictObject({ rows: str.min(1), count: z.number().int().positive(), next: str.min(1) }).optional(), empty_when_absent: z.boolean().optional(), note_from: str.optional(), empty_note: str.optional(), fields: z.array(str).optional(), plain: z.array(str.min(1)).optional(), man_won: z.array(str.min(1)).optional(), won: z.array(str.min(1)).optional(), drop: z.array(str.min(1)).optional(), meta: z.record(z.string(), z.unknown()).optional() }).optional(),
});

const paginate = z.strictObject({
  type: z.enum(["page", "offset", "cursor"]), param: str.min(1), size_param: str.min(1).optional(),
  size: z.number().int().positive().optional(), start: z.number().int().nonnegative().optional(),
  next: str.min(1).optional(), items: str.min(1), total: str.min(1).optional(),
  defaults: strMap.optional(), paths: z.array(str.min(1)).min(1).optional(),
});

const requestMatch = z.strictObject({
  host: str.optional(), method: str.optional(), path: str.optional(), header: strMap.optional(), param: strMap.optional(), tool: str.optional(),
});
const effectRule = z.strictObject({ match: requestMatch, effect });
const limitGroup = z.strictObject({
  name: z.string().regex(/^[A-Za-z0-9_-]+$/, "a group name uses only letters, digits, \"_\" and \"-\""),
  match: requestMatch, enforce: str, each: z.number().int().min(1).max(4).optional(), timeout_s: z.number().int().min(1).max(200).optional(),
});

const siteSession = z.strictObject({
  site: z.string().regex(/^https?:\/\/[^/?#\s]+$/i, "site must be an http(s) origin without a path, e.g. https://example.com"),
  login_check: z.string().regex(/^\//, "login_check is a path of the site starting with /").optional(),
  logged_in: z.strictObject({ text: str.min(1).optional(), cookie: str.min(1).optional() })
    .refine((o) => (o.text === undefined) !== (o.cookie === undefined), "logged_in takes exactly one of text or cookie").optional(),
  headers: strMap.optional(),
  login: z.strictObject({ url: str.min(1), click: z.array(str.min(1)).min(1).optional(), signed_out: str.min(1).optional() }).optional(),
  default: z.boolean().optional(),
});

const credential = z.strictObject({
  label: str, required: z.boolean().optional(), secret: z.boolean().optional(), help: str.optional(),
  profiles: z.boolean().optional(), env: z.array(str).optional(),
});

const SCHEMA = z.strictObject({
  [BRAND.formatKey]: z.literal(1),
  id: idString, kind: z.enum(["http", "plugin", "mcp", "bundle"]), title: str.optional(),
  category: str.optional(), docs: str.optional(), notes: str.optional(), without_key: str.optional(), when_down: str.optional(), filter: z.enum(["phone"]).optional(),
  hosts: z.record(z.string(), z.string().regex(/^https?:\/\/[^/?#\s]+$/i, "must be an http(s) address without a path")).default({}),
  routes: z.array(z.strictObject({ prefix: str, host: str })).optional(),
  profiles: z.record(z.string(), z.strictObject({ host: str.optional() })).optional(),
  credentials: z.record(z.string(), credential).optional(),
  key_expiry: z.strictObject({ renew: str.optional(), note: str.optional() }).optional(),
  auth: z.array(z.strictObject({ in: z.enum(["query", "header", "path", "body", "raw_query"]), name: str, value: str })).optional(),
  oauth2: z.strictObject({
    authorize_url: z.string().regex(/^https:\/\/[^\s]+$/i, "must be an https address"),
    token_url: z.string().regex(/^https:\/\/[^\s]+$/i, "must be an https address"),
    client_id: str, client_secret: str.optional(),
    client_auth: z.enum(["body", "basic", "query"]).optional(), token_method: z.enum(["POST", "GET"]).optional(),
    scopes: z.array(str).optional(), pkce: z.boolean().optional(),
    authorize_params: strMap.optional(), token_params: strMap.optional(),
    revoke: z.strictObject({ url: z.string().regex(/^https:\/\/[^\s]+$/i, "must be an https address"), method: z.enum(["POST", "GET"]).optional(), params: strMap.optional() }).optional(),
    paths: z.array(str.min(1)).optional(), header: str.optional(), prefix: z.string().optional(),
    expired_status: z.array(z.number().int()).optional(),
  }).optional(),
  defaults: z.strictObject({ params: strMap.optional(), headers: strMap.optional() }).optional(),
  headers_allowed: z.array(str).optional(),
  cache: z.strictObject({ ttl: z.number().nonnegative() }).optional(),
  limits: z.strictObject({ enforce: str.optional(), documented: str.optional(), hosts: strMap.optional(), groups: z.array(limitGroup).optional(), back_off_by: str.min(1).optional(), back_off_s: z.number().int().min(1).max(3600).optional() }).optional(),
  errors: z.array(z.strictObject({ when: cond, message: str, no_data: z.boolean().optional() })).optional(),
  moved: z.array(z.strictObject({ from: str.regex(/^\//, "must be a path starting with /"), to: str, since: str.optional() })).optional(),
  takes: z.array(z.strictObject({ path: str.regex(/^\//, "must be a path starting with /"), names: z.array(str), only: z.boolean().optional() })).optional(),
  times: z.array(z.strictObject({ path: str.regex(/^\//, "must be a path starting with /").optional(), ms: z.array(str).optional(), s: z.array(str).optional(), day: z.array(str).optional(), until: z.array(str).optional(), bare: z.boolean().optional() })).optional(),
  health: z.strictObject({ path: str, params: strMap.optional(), headers: strMap.optional(), method: str.optional(), account: str.optional(), json: z.unknown().optional() }).optional(),
  effects: z.array(effectRule).optional(), money: z.boolean().optional(), redirects: z.enum(["none", "same_host"]).optional(),
  tools: z.array(toolDecl).optional(), paginate: paginate.optional(), session: siteSession.optional(),
  row_names: z.array(z.strictObject({ paths: z.array(str.min(1)).min(1), names: z.array(str.min(1)).min(1) })).optional(),
  units: z.array(z.strictObject({ paths: z.array(str.min(1)).min(1), unit: str.min(1) })).optional(),
  runtime: z.enum(["node", "python"]).optional(), entry: str.optional(), uses: z.record(z.string(), z.unknown()).optional(),
  transport: z.enum(["stdio", "http"]).optional(), command: str.optional(), args: z.array(str).optional(),
  env: strMap.optional(), cwd: str.optional(), url: str.optional(), second_url: str.optional(), headers: strMap.optional(),
  list: z.array(str).optional(), exclude: z.array(str).optional(), timeout_s: z.number().optional(), idle_minutes: z.number().optional(),
  remote: z.boolean().optional(), expose: z.unknown().optional(),
  turns: z.strictObject({ idle_s: z.number().int().min(5).max(600).optional(), look: z.array(str).min(1), start: z.array(str), press: z.array(str) }).optional(),
  screen_after: z.strictObject({ look: str, args: z.record(z.string(), z.unknown()).optional(), wait: str.optional(), wait_args: z.record(z.string(), z.unknown()).optional() }).optional(),
  press_next: z.strictObject({ on: z.array(str).min(1), press: str, tap: str.optional(), scroll: str.optional() }).optional(),
  hangul: z.strictObject({ refuse: z.array(str).optional(), note: z.array(str).optional() }).optional(),
  oauth: z.union([z.literal(false), z.strictObject({ required: z.boolean().optional(), scopes: z.array(str).optional(), client_id: str.optional(), client_secret: str.optional() })]).optional(),
  members: z.array(idString).optional(),
});

/** The only keys a bundle may have: it sends nothing itself, so hosts, keys and YAML tools belong to its members. */
const BUNDLE_KEYS: readonly string[] = [BRAND.formatKey, "id", "kind", "title", "category", "docs", "notes", "members"];

/** Keys that belong to format 1 but have no implementation yet. */
const NOT_YET = ["sign", "token"] as const;

type Issue = { path: PropertyKey[]; message: string };

const SECRET_REF = /\{\{\s*secret\.([^{}|\s]+)\s*(?:\|[^{}]*)?\}\}/g;

function secretRefs(value: unknown, path: PropertyKey[], out: Array<{ path: PropertyKey[]; field: string }>): void {
  if (typeof value === "string") {
    for (const m of value.matchAll(SECRET_REF)) out.push({ path, field: m[1]! });
  } else if (Array.isArray(value)) {
    value.forEach((v, i) => secretRefs(v, [...path, i], out));
  } else if (value && typeof value === "object") {
    for (const [k, v] of Object.entries(value)) secretRefs(v, [...path, k], out);
  }
}

/** Checks that need more than one field: references between sections, secret fields, id vs file name. */
function crossCheck(def: ConnectorDef, expectedId: string | undefined): Issue[] {
  const issues: Issue[] = [];
  const hostKeys = Object.keys(def.hosts);
  const needHost = (path: PropertyKey[], host: string | undefined) => {
    if (host !== undefined && !hostKeys.includes(host)) issues.push({ path, message: `unknown host "${host}" (hosts: ${hostKeys.join(", ") || "none"})` });
  };
  if (expectedId !== undefined && def.id !== expectedId) {
    issues.push({ path: ["id"], message: `id "${def.id}" must match the file name (or folder name) "${expectedId}"` });
  }
  if (RESERVED_CONNECTOR_IDS.includes(def.id)) {
    issues.push({ path: ["id"], message: `id "${def.id}" is reserved (status("all") checks every connector, "site" holds site sign-ins); choose another id` });
  }
  if (def.kind === "http" && hostKeys.length === 0) issues.push({ path: ["hosts"], message: "an http connector needs at least one host" });
  if (def.oauth !== undefined && def.kind === "mcp" && def.transport !== "http") issues.push({ path: ["oauth"], message: "oauth applies to kind: mcp with transport: http (http connectors use oauth2)" });
  if (def.oauth !== undefined && def.oauth !== false && def.oauth.client_secret !== undefined && def.oauth.client_id === undefined) issues.push({ path: ["oauth", "client_secret"], message: "client_secret needs client_id" });
  if (def.oauth2 !== undefined) {
    if (def.kind === "mcp" || def.kind === "bundle") issues.push({ path: ["oauth2"], message: "oauth2 applies to http and plugin connectors" });
    def.oauth2.paths?.forEach((p, i) => {
      if (!p.startsWith("/")) issues.push({ path: ["oauth2", "paths", i], message: "a path starts with /" });
    });
    if (Object.hasOwn(def.credentials ?? {}, "oauth_refresh_token")) issues.push({ path: ["credentials", "oauth_refresh_token"], message: "oauth_refresh_token is kept by the sign-in itself; do not declare it" });
  }
  mcpIssues(def as ConnectorDef & { expose?: unknown }, hostKeys.length, issues);
  if (def.kind === "bundle") {
    for (const [key, value] of Object.entries(def)) {
      if (BUNDLE_KEYS.includes(key) || value === undefined || (key === "hosts" && hostKeys.length === 0)) continue;
      issues.push({ path: [key], message: `${key} does not apply to kind: bundle (a bundle sends nothing itself: its members have the hosts and keys, and its tools come from code); a bundle has only ${BUNDLE_KEYS.join(", ")}` });
    }
    if (!def.members?.length) issues.push({ path: ["members"], message: "a bundle needs members: a list of at least one connector id" });
    if (def.members?.includes(def.id)) issues.push({ path: ["members"], message: `a bundle cannot list itself (${def.id}) as a member` });
    def.members?.forEach((m, i) => {
      if (def.members!.indexOf(m) !== i) issues.push({ path: ["members", i], message: `member "${m}" is listed more than once` });
    });
  } else if (def.members !== undefined) {
    issues.push({ path: ["members"], message: "members applies only to kind: bundle" });
  }
  const pg = def.paginate;
  if (pg !== undefined) {
    if (def.kind === "mcp") issues.push({ path: ["paginate"], message: "paginate applies to http and plugin connectors (an MCP server pages its own tools)" });
    if (pg.type === "cursor" && pg.next === undefined) issues.push({ path: ["paginate", "next"], message: "a cursor paginate needs next: the dot path of the next cursor in the answer" });
    if (pg.type !== "cursor" && pg.next !== undefined) issues.push({ path: ["paginate", "next"], message: "next applies only to type: cursor" });
    if (pg.type === "cursor" && pg.start !== undefined) issues.push({ path: ["paginate", "start"], message: "start applies to type: page and offset" });
    if (pg.size_param !== undefined && pg.size_param === pg.param) issues.push({ path: ["paginate", "size_param"], message: "size_param and param must differ" });
    for (const k of Object.keys(pg.defaults ?? {})) {
      if (k === pg.param || k === pg.size_param) issues.push({ path: ["paginate", "defaults", k], message: `${k} is set by paging itself (param, size_param, size); leave it out of defaults` });
    }
    pg.paths?.forEach((p, i) => {
      if (!p.startsWith("/")) issues.push({ path: ["paginate", "paths", i], message: "a path starts with /" });
    });
  }
  def.routes?.forEach((r, i) => needHost(["routes", i, "host"], r.host));
  for (const [name, p] of Object.entries(def.profiles ?? {})) {
    if (!PROFILE_PATTERN.test(name)) {
      issues.push({ path: ["profiles", name], message: `profile name ${JSON.stringify(name)} must use only letters, digits, "_" and "-" (it becomes part of vault ids and file names)` });
    }
    needHost(["profiles", name, "host"], p.host);
  }
  def.effects?.forEach((e, i) => needHost(["effects", i, "match", "host"], e.match.host));
  // Rate limits: windows that parse; limits.hosts (a declared profile host -> its own windows) names known hosts.
  const windows = (path: PropertyKey[], spec: string) => {
    try { parseWindows(spec); } catch (e) { issues.push({ path, message: (e as Error).message }); }
  };
  if (def.limits?.enforce !== undefined) windows(["limits", "enforce"], def.limits.enforce);
  // Limiters are per profile (per key), so a host's limit applies through the profiles that declare that host.
  const profileHosts = new Set(Object.values(def.profiles ?? {}).map((p) => p.host).filter((h): h is string => h !== undefined));
  for (const [host, spec] of Object.entries(def.limits?.hosts ?? {})) {
    needHost(["limits", "hosts", host], host);
    if (hostKeys.includes(host) && !profileHosts.has(host)) {
      issues.push({
        path: ["limits", "hosts", host],
        message: `limits.hosts.${host} would never apply: it covers the profiles that declare host "${host}" (profiles.<name>.host, and their <name>_<x> family), and no profile declares it. Declare such a profile, or use limits.enforce`,
      });
    }
    windows(["limits", "hosts", host], spec);
  }
  // Several entries may share a name (one group of several paths, as Upbit's order group); they share one limit.
  const groupLimits = new Map<string, string>();
  def.limits?.groups?.forEach((g, i) => {
    const had = groupLimits.get(g.name);
    if (had !== undefined && had !== g.enforce) {
      issues.push({ path: ["limits", "groups", i, "enforce"], message: `group "${g.name}" has two limits ("${had}" and "${g.enforce}"); entries of one group share one limit` });
    }
    groupLimits.set(g.name, g.enforce);
    needHost(["limits", "groups", i, "match", "host"], g.match.host);
    windows(["limits", "groups", i, "enforce"], g.enforce);
  });
  def.tools?.forEach((t, i) => {
    if (t.request.form !== undefined && t.request.json !== undefined) issues.push({ path: ["tools", i, "request"], message: "a request has either json or form, not both" });
    if (t.request.form !== undefined && !(def.headers_allowed ?? []).some((h) => h.toLowerCase() === "content-type")) {
      issues.push({ path: ["tools", i, "request", "form"], message: "a form body sets content-type: add content-type to headers_allowed" });
    }
    for (const name of Object.keys(t.input ?? {})) {
      if (RESERVED_INPUT_NAMES.includes(name)) {
        issues.push({ path: ["tools", i, "input", name], message: `input name "${name}" is reserved (every connector tool gets ${RESERVED_INPUT_NAMES.join(", ")}); rename it` });
      }
    }
  });
  sessionIssues(def, issues);
  const refs: Array<{ path: PropertyKey[]; field: string }> = [];
  for (const [key, value] of Object.entries(def)) if (key !== "credentials" && key !== "uses") secretRefs(value, [key], refs);
  for (const { path, field } of refs) {
    if (field.includes(".")) continue; // {{secret.<connector>.<field>}} points at another connector
    if (!def.credentials || !Object.hasOwn(def.credentials, field)) issues.push({ path, message: `secret field "${field}" is not declared in credentials` });
  }
  return issues;
}

/**
 * The session block and its tools: templates that the tab can fill, a session for every via: session tool, and (first
 * version) only reads go that way: the tool's declared effect, and the effect its request classifies as.
 */
function sessionIssues(def: ConnectorDef, issues: Issue[]): void {
  const s = def.session;
  for (const [name, value] of Object.entries(s?.headers ?? {})) {
    for (const message of templateIssues(value)) issues.push({ path: ["session", "headers", name], message });
  }
  const tools = (def.tools ?? []).map((t, i) => ({ t, i })).filter(({ t }) => t.via === "session");
  if (tools.length === 0) return;
  const index = new EffectIndex();
  index.rebuild([{ def, builtin: false }]);
  for (const { t, i } of tools) {
    if (s === undefined) {
      issues.push({ path: ["tools", i, "via"], message: `tool ${t.name} is via: session, so the connector needs a session block (session: { site, headers })` });
      continue;
    }
    if (t.effect !== undefined && t.effect !== "read") {
      issues.push({ path: ["tools", i, "effect"], message: `tool ${t.name} is a ${t.effect}; via: session sends reads only in this version` });
      continue;
    }
    const path = t.request.path.replace(/\{\{[^{}]*\}\}/g, "x");
    const method = (t.request.method ?? "GET").toUpperCase();
    let origin: string;
    try { origin = resolveHost(def, path).origin; } catch { continue; }   // no host: reported elsewhere
    const params = toParams(t.request.params).map(([k, v]) => [k, v.replace(/\{\{[^{}]*\}\}/g, "x")] as [string, string]);
    const { effect } = index.classify({ origin, method, path, params, ...(t.request.headers ? { headers: t.request.headers } : {}), connector: def.id });
    if (effect !== "read") {
      issues.push({ path: ["tools", i, "request"], message: `tool ${t.name} (${method} ${t.request.path}) is classified as ${effect}; via: session sends reads only in this version (an effects rule can call it a read)` });
    }
  }
}

/** Keys only a kind: mcp definition has, and keys an mcp definition does not take (its tools come from the server). */
const MCP_ONLY = ["transport", "command", "args", "cwd", "env", "url", "second_url", "headers", "list", "exclude", "idle_minutes", "remote", "oauth", "filter", "turns", "screen_after", "press_next", "hangul"] as const;
const NOT_FOR_MCP = ["routes", "profiles", "auth", "defaults", "headers_allowed", "cache", "errors", "moved", "takes", "times", "health", "money", "redirects", "tools", "runtime", "entry", "uses", "session"] as const;

function mcpIssues(def: ConnectorDef & { expose?: unknown }, hostCount: number, issues: Array<{ path: PropertyKey[]; message: string }>): void {
  if (def.expose !== undefined) issues.push({ path: ["expose"], message: "expose was replaced by list and exclude (list: tools to show in the tool list; exclude: tools to hide entirely)" });
  // http: how long one request may take (default 20 s); mcp: one tool call (default 60 s).
  if (def.timeout_s !== undefined) {
    if (def.kind !== "mcp" && def.kind !== "http") issues.push({ path: ["timeout_s"], message: "timeout_s applies to kind: http and kind: mcp" });
    else if (!(Number.isInteger(def.timeout_s) && def.timeout_s >= 1 && def.timeout_s <= 200)) {
      issues.push({ path: ["timeout_s"], message: `timeout_s is a whole number of seconds from 1 to 200 (default ${def.kind === "mcp" ? 60 : 20})` });
    }
  }
  if (def.kind !== "mcp") {
    for (const k of MCP_ONLY) if (def[k] !== undefined) issues.push({ path: [k], message: `${k} applies only to kind: mcp` });
    return;
  }
  if (hostCount > 0) issues.push({ path: ["hosts"], message: "hosts does not apply to kind: mcp (a stdio server runs locally; an http server has url)" });
  for (const k of NOT_FOR_MCP) if (def[k] !== undefined) issues.push({ path: [k], message: `${k} does not apply to kind: mcp (its tools and their inputs come from the server)` });
  if (def.screen_after !== undefined && def.turns === undefined) issues.push({ path: ["screen_after"], message: "screen_after needs turns: its start and press tools are the ones that get the screen" });
  if (def.press_next !== undefined && def.screen_after === undefined) issues.push({ path: ["press_next"], message: "press_next needs screen_after: its look tool shows where the next thing stands" });
  if (def.transport === undefined) issues.push({ path: ["transport"], message: "a kind: mcp connector needs transport: stdio (a local command) or http (a Streamable HTTP url)" });
  if (def.transport === "stdio") {
    if (def.command === undefined) issues.push({ path: ["command"], message: "a stdio mcp connector needs command (the program that starts the server)" });
    for (const k of ["url", "second_url", "headers"] as const) if (def[k] !== undefined) issues.push({ path: [k], message: `${k} applies to transport: http` });
  }
  if (def.transport === "http") {
    if (def.url === undefined) issues.push({ path: ["url"], message: "an http mcp connector needs url (the server's Streamable HTTP address)" });
    // A whole address kept as a key ("{{secret.url}}": the user's own phone) is checked when it is used.
    for (const k of ["url", "second_url"] as const) {
      const v = def[k];
      if (v !== undefined && !/^\{\{\s*secret\.[\w-]+\s*\}\}$/.test(v) && !/^https?:\/\/[^\s/?#]+/i.test(v.replace(/\{\{[^}]*\}\}/g, "x"))) issues.push({ path: [k], message: `${k} must be an http(s) address` });
    }
    for (const k of ["command", "args", "cwd", "env"] as const) if (def[k] !== undefined) issues.push({ path: [k], message: `${k} applies to transport: stdio` });
  }
  if (def.idle_minutes !== undefined && !(Number.isInteger(def.idle_minutes) && def.idle_minutes >= 0)) {
    issues.push({ path: ["idle_minutes"], message: "idle_minutes is a whole number, 0 or more (0, the default, keeps the server running)" });
  }
}

/** Parses and validates one connector file. `expectedId` is the file (or folder) name without extension. */
export function parseConnector(text: string, expectedId?: string): { def?: ConnectorDef; errors: FormatError[] } {
  const lc = new LineCounter();
  const doc = parseDocument(text.replace(/^\uFEFF/, ""), { lineCounter: lc });
  if (doc.errors.length) return { errors: yamlErrorLines(doc, lc, []) };
  const raw = doc.toJS();
  if (raw === null || raw === undefined) return { errors: [{ message: "the connector file is empty" }] };
  if (typeof raw !== "object" || Array.isArray(raw)) return { errors: [{ line: 1, message: "a connector must be a YAML mapping" }] };
  const data = { ...(raw as Record<string, unknown>) };

  const issues: Issue[] = [];
  for (const key of NOT_YET) {
    if (key in data) {
      issues.push({ path: [key], message: `${key} is part of format 1 but not implemented in this version yet; use a built-in code connector` });
      delete data[key];
    }
  }
  const parsed = SCHEMA.safeParse(data);
  if (parsed.success) {
    issues.push(...crossCheck(parsed.data as unknown as ConnectorDef, expectedId));
  } else {
    for (const i of parsed.error.issues) {
      if (i.code === "unrecognized_keys") for (const k of i.keys) issues.push({ path: [...i.path, k], message: "unknown key" });
      else issues.push({ path: i.path, message: i.message });
    }
  }
  if (issues.length) {
    return { errors: yamlErrorLines(doc, lc, issues) };
  }
  const def = parsed.data as unknown as ConnectorDef;
  def.title ??= def.id;
  addKeyExpiryField(def);
  return { def, errors: [] };
}
