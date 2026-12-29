// What an attached PC and its hub agree on over the link (design 6.5), shared by both sides so neither imports the
// other's modules. The link protocol number itself is NODE_PROTOCOL in src/version.ts.
import { phasesFrom, type Phases } from "./core/phases.js";
import { BRAND } from "./brand.js";
import { CAUSES, SonbalError, type Cause, type FailureExtra } from "./core/types.js";
import type { EnvelopeImage } from "./mcp/toolset.js";

/** Every path the hub serves to attached PCs starts with this. */
export const NODE_PREFIX = "/node/";

/** The hub path an attached PC relays its clients' MCP sessions to. */
export const NODE_MCP_PATH = "/node/mcp";

/**
 * The `_meta` key a PC sets on a relayed tools/call that may already have reached the hub (its shim sent it again
 * after a reconnect, or the link broke while it was on its way): the hub then does not run it again if it is a write.
 */
export const RESENT_META = `${BRAND.formatKey}/resent`;

/** The most a `read_file` job hands back (also the cap of the CLI's secret import and connector add). */
export const READ_FILE_MAX_BYTES = 1024 * 1024;

/** The kinds of job a hub hands to an attached PC (`browser.*` is for a later browser extension link). */
export type JobKind = "notify" | "save_file" | "open_url" | "read_file" | `browser.${string}` | "site.request" | "web.fetch" | "web.convert" | "mcp.call" | "room.nudge";

/** Where an attached PC uploads the audit records of a standalone period (design 6.5). */
export const NODE_AUDIT_PATH = "/node/audit";
/** The most records one /node/audit upload may carry. */
export const AUDIT_UPLOAD_RECORDS = 500;
/** The largest /node/audit body the hub reads; the PC keeps each upload under half of it. */
export const AUDIT_UPLOAD_BYTES = 4 * 1024 * 1024;

/** Where an attached PC runs commands of the hub's CLI table (plan ruling 3). */
export const NODE_CLI_PATH = "/node/cli";

/**
 * The connector part of the seal context of an env-file value sent by `secret import` over the link
 * (sealContext(ENV_SEAL_SLOT, NAME)): the hub decides the key slot from NAME, so the value is bound to NAME. A connector id
 * cannot hold ":", so no connector's slot gives the same context.
 */
export const ENV_SEAL_SLOT = ":env";

/** The most a job result POST (`/node/jobs/<id>`) may carry; every other authenticated body stays at 4 MB. */
export const JOB_RESULT_MAX_BYTES = 28 * 1024 * 1024;
/** The largest file a PC hands back for a browser or fetch job (the PC refuses before sending). */
export const PC_FILE_MAX_BYTES = 20 * 1024 * 1024;
/** The longest `timeout_ms` a `browser.read` job may ask for. */
export const BROWSER_READ_TIMEOUT_MAX_MS = 60_000;
/** How long past its `timeout_ms` the hub waits for a PC's answer to a browser or fetch job. */
export const PC_JOB_GRACE_MS = 15_000;

/** Where an attached PC tells the hub its current capabilities and the sites it signed in to. */
export const NODE_PUSH_PATH = "/node/push";
/** Where an attached PC sends the catalog of its external MCP servers (design 7 section 7); up to 4 MB. */
export const NODE_MCP_CATALOG_PATH = "/node/mcp-catalog";
/** Where an attached PC asks about a press its browser is about to make (the context filter's action rules). */
export const NODE_FILTER_PATH = "/node/filter";
export type NodePush = { kind: "capabilities"; capabilities: string[]; version?: string } | { kind: "login_hosts"; domains: string[] };

/** What a PC advertises when it can render pages (an extension is paired or a browser is found). */
export const BROWSER_CAPABILITIES = ["browser.read", "browser.open"] as const;
/** A PC whose own browser, with the user's sign-ins, is paired: the hub prefers it for reads. */
export const OWN_BROWSER_CAPABILITY = "browser.own";
/** Every PC can fetch a page over its own network. */
export const WEB_FETCH_CAPABILITY = "web.fetch";
/** ...and turn a large page the hub holds into Markdown (src/web/pc-convert.ts). */
export const WEB_CONVERT = "web.convert";

/** The largest POST /node/push body the hub reads. */
export const PUSH_BODY_MAX_BYTES = 16 * 1024;
/** The most domains one `login_hosts` push may carry (a PC splits a longer list by this and by the body size). */
export const PUSH_DOMAINS_MAX = 200;

/**
 * A job's failure as the PC sends it (POST /node/jobs/<id>): beside `error` (the message), a SonbalError's `cause` and
 * the parts of its extra listed here, so the hub fails the same way the PC did (a busy browser's retry_in_s, a refused
 * connection's unreachable, a size cap's setting, a redirect loop that a browser may get past). Steps, data and the
 * renderer-internal flags stay on the PC, except a same-site busy skip (skip with extension "busy"). An answer without a cause is an older PC's.
 */
export interface JobFailure { ok: false; error: string; cause?: Cause; extra?: FailureExtra }

const NEXT_STEPS_MAX = 10;
const TEXT_MAX = 2000;
const text = (v: unknown, max = TEXT_MAX): v is string => typeof v === "string" && v !== "" && v.length <= max;
const texts = (v: unknown, max: number): v is string[] => Array.isArray(v) && v.length > 0 && v.length <= max && v.every((x) => text(x));

/** A site name as a `{{secret:<site>.<field>}}` placeholder writes it. */
const SECRET_SITE = /^[A-Za-z0-9_-]{1,100}$/;
const NET_KINDS: readonly string[] = ["dns", "reset", "connect_timeout", "refused", "timeout", "cert", "other"];
const CERT_KINDS: readonly string[] = ["expired", "not_yet_valid", "name_mismatch", "missing_intermediate", "self_signed", "untrusted"];

/**
 * The extra of a job's failure with only the listed keys whose values have the right type: used by the PC before it
 * sends one and by the hub on what it got. Anything else is dropped key by key.
 */
export function jobFailureExtra(raw: unknown): FailureExtra {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return {};
  const x = raw as Record<string, unknown>;
  const out: FailureExtra = {};
  if (typeof x.retry_in_s === "number" && Number.isFinite(x.retry_in_s) && x.retry_in_s > 0) out.retry_in_s = Math.ceil(x.retry_in_s);
  if (texts(x.next_steps, NEXT_STEPS_MAX)) out.next_steps = [...x.next_steps];
  if (text(x.setting, 100)) out.setting = x.setting;
  if (typeof x.http_status === "number" && Number.isInteger(x.http_status) && x.http_status >= 100 && x.http_status <= 599) out.http_status = x.http_status;
  if (x.redirect_loop === true) out.redirect_loop = true;
  // A PC whose own network rests on the host (it blocked that network): the hub keeps the same rest for that PC.
  const br = x.block_rest;
  if (typeof br === "object" && br !== null && !Array.isArray(br) && text((br as Record<string, unknown>).why, 500)) {
    const h = (br as Record<string, unknown>).host;
    out.block_rest = { why: (br as Record<string, unknown>).why as string, ...(text(h, 300) ? { host: h } : {}) };
  }
  if (x.final === true) out.final = true;
  // Which entry a missing {{secret:...}} named (B5 M5): a site's name or a connector field, nothing else.
  const sr = x.secret_ref;
  if (typeof sr === "object" && sr !== null && !Array.isArray(sr)) {
    const { kind, site } = sr as Record<string, unknown>;
    if (kind === "connector") out.secret_ref = { kind: "connector" };
    else if (kind === "site" && typeof site === "string" && SECRET_SITE.test(site)) out.secret_ref = { kind: "site", site };
  }
  // The only renderer skip that travels: a PC whose browser kept the read waiting in the same-site line until its time ran short.
  if (x.skip === true && x.extension === "busy") { out.skip = true; out.extension = "busy"; }
  const n = x.net;
  if (typeof n === "object" && n !== null && !Array.isArray(n)) {
    const { kind, code, cert } = n as Record<string, unknown>;
    if (typeof kind === "string" && NET_KINDS.includes(kind) && typeof code === "string" && code.length <= 60) {
      out.net = { kind: kind as NonNullable<FailureExtra["net"]>["kind"], code, ...(typeof cert === "string" && CERT_KINDS.includes(cert) ? { cert: cert as NonNullable<NonNullable<FailureExtra["net"]>["cert"]> } : {}) };
    }
  }
  if (texts(x.blocked, 50)) out.blocked = [...x.blocked];
  const b = x.body;
  if (typeof b === "object" && b !== null && !Array.isArray(b)) {
    const body: NonNullable<FailureExtra["body"]> = {};
    const { content_type: type, bytes } = b as Record<string, unknown>;
    if (text(type, 200)) body.content_type = type;
    if (typeof bytes === "number" && Number.isInteger(bytes) && bytes >= 0) body.bytes = bytes;
    if (Object.keys(body).length > 0) out.body = body;
  }
  return out;
}

/** The PC's failure of a job as the hub reads it: a known cause, else undefined (an older PC's answer, or a malformed one). */
export const jobFailureCause = (v: unknown): Cause | undefined => (CAUSES as readonly unknown[]).includes(v) ? (v as Cause) : undefined;

/** The job that runs one browser tool call on an attached PC (design 10.2); a hub session's call is sent as it. */
export const BROWSER_CONTROL = "browser.control";
/** The job that opens this PC's own site entry page (B3), so a hub session stores a sign-in on the PC, never on the hub (J16). */
export const SITE_REQUEST = "site.request";

/** The browser tools a `browser.control` job may name. */
export const BROWSER_CONTROL_TOOLS = ["browser", "browser_run", "browser_shot", "browser_input", "browser_tabs", "browser_dialog", "browser_login", "browser_read"] as const;
export type ControlTool = (typeof BROWSER_CONTROL_TOOLS)[number];

/** The args of a `browser.control` job: the hub's session (client, name) keys the PC-side session. */
export interface BrowserControlJob {
  tool: ControlTool;
  args: Record<string, unknown>;
  session: { client: string; name: string };
  /** The most the PC waits in the session's line before it answers not_executed. */
  wait_ms: number;
  /** The call's own limit (its `timeout_ms`); the hub's deadline is controlDeadlineMs(limit_ms). */
  limit_ms: number;
}

/** The job of the hub's /step page: the user's own look, tap or text in a tab whose sign-in waits for them (web/control/user-step.ts). */
export const USER_STEP = "browser.user_step";
/** The hub's page for one such sign-in: `<hub>/step/<id>`. */
export const STEP_PATH = "/step/";
export interface UserStepJob { session: { client: string; name: string }; tab: number; action: unknown }

/** The args of a `site.request` job. The answer is `{ opened_on, where }`. */
export interface SiteRequestJob { site: string; url?: string; fields?: string[] }

/**
 * The job that sends a connector's request from a tab of the PC's browser on the connector's site (design
 * 2026-12-18-browser-session-requests). Its args are SiteFetchJob (the session's header templates unfilled: the PC's tab
 * fills them); the answer is a SiteAnswer (core/site-request.ts). Sent to the PC the hub session's browser calls go to.
 */
export const SITE_FETCH = "browser.site_fetch";
export interface SiteFetchJob {
  connector: string; site: string; login_check?: string; logged_in?: { text?: string; cookie?: string };
  templates: Record<string, string>; url: string; method: string; headers: Record<string, string>; body?: string; max_bytes: number;
  login?: { url: string; click?: string[]; signed_out?: string };
}

/**
 * How long after a `browser.control` job arrives its call may start on the PC (a PC never answers `still_running` into a
 * job): the session's open (browser launch, engine install) and the line wait both count, and a call not started by then
 * answers not_executed (B5 M4). The work then has its own limit, so 5 s of the grace are left for the answer's way back.
 */
export const CONTROL_WAIT_MS = 10_000;
/** How a PC's not_executed answer starts when its browser was still starting (the hub sends such a call again). */
export const BROWSER_STARTING = "the browser on this PC was still starting";
/** How long the hub waits for a `browser.control` answer: the call's limit plus the grace. */
export const controlDeadlineMs = (limitMs: number): number => limitMs + PC_JOB_GRACE_MS;

/** The envelope a PC answers a `browser.control` job with, as the hub reads it (parseWireEnvelope). */
export interface WireEnvelope {
  ok: boolean;
  data?: unknown;
  cause?: Cause;
  error?: string;
  next_steps?: string[];
  hints?: string[];
  note?: string;
  browser?: string;
  browser_events?: unknown[];
  open_dialogs?: unknown[];
  steps_started?: unknown[];
  /** How long the PC's own parts of the call took (browser start, session wait, engine, code), in ms. */
  phases?: Phases;
  images?: EnvelopeImage[];
  audit_id?: string;
  /** A needs_decision answer: the dialog that waits and how long the question stands (seconds). */
  dialog?: Record<string, unknown>;
  ask_timeout_s?: number;
  /** A failure's own parts (steps beyond the listed ones, whether to retry, the tab's visibility). */
  steps_more?: number;
  retry?: boolean;
  visibility_state?: string;
  /** A document answer (browser_read, browser): paged by characters, with the fields that describe it. */
  paging?: "chars";
}

/** The fields of a tool's document answer (`BrowserResult.doc`) that travel beside `data`. */
export const WIRE_DOC_KEYS = ["tab", "final_url", "title", "format", "via", "retrieved_at", "steps", "notes", "images_attached", "cmd", "text_of", "output"] as const;
export type WireDocKey = (typeof WIRE_DOC_KEYS)[number];
/** What parseWireEnvelope returns: the listed keys of a tool's answer, flat, as they sit in the envelope. */
export type WireAnswer = WireEnvelope & Partial<Record<WireDocKey, unknown>> & Omit<FailureExtra, WireDocKey | "next_steps">;

const MALFORMED = "the PC could not do it: malformed answer";
const malformed = (): SonbalError => new SonbalError("upstream_error", MALFORMED);
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;
const IMAGE_MIME = /^image\/[a-z0-9.+-]{1,40}$/;
const WIRE_LIST_MAX = 1000;

/**
 * What the hub takes from a PC's `browser.control` answer: listed keys with the right types, nothing else. Anything
 * malformed (an unknown cause, a hint that is not text, an image that is not base64, more than the job result cap)
 * fails the whole answer with upstream_error, and no key outside the list is passed on (J16: a PC cannot make the hub
 * echo what it did not ask for).
 */
export function parseWireEnvelope(raw: unknown): WireAnswer {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw malformed();
  const x = raw as Record<string, unknown>;
  if (typeof x.ok !== "boolean") throw malformed();
  const out: WireAnswer = { ok: x.ok };
  const str = (k: string, max: number): string | undefined => {
    const v = x[k];
    if (v === undefined) return undefined;
    if (typeof v !== "string" || v.length > max) throw malformed();
    return v;
  };
  const strs = (k: string): string[] | undefined => {
    const v = x[k];
    if (v === undefined) return undefined;
    if (!Array.isArray(v) || v.length > WIRE_LIST_MAX || !v.every((s) => typeof s === "string" && s.length <= 20_000)) throw malformed();
    return [...v] as string[];
  };
  const list = (k: string): unknown[] | undefined => {
    const v = x[k];
    if (v === undefined) return undefined;
    if (!Array.isArray(v) || v.length > WIRE_LIST_MAX) throw malformed();
    return [...v];
  };
  if (x.data !== undefined) out.data = x.data;
  if (x.cause !== undefined) {
    if (!(CAUSES as readonly unknown[]).includes(x.cause)) throw malformed();
    out.cause = x.cause as Cause;
  }
  const error = str("error", 100_000); if (error !== undefined) out.error = error;
  const next = strs("next_steps"); if (next !== undefined) out.next_steps = next;
  const hints = strs("hints"); if (hints !== undefined) out.hints = hints;
  const note = str("note", 20_000); if (note !== undefined) out.note = note;
  const browser = str("browser", 500); if (browser !== undefined) out.browser = browser;
  const events = list("browser_events"); if (events !== undefined) out.browser_events = events;
  const dialogs = list("open_dialogs"); if (dialogs !== undefined) out.open_dialogs = dialogs;
  const steps = list("steps_started"); if (steps !== undefined) out.steps_started = steps;
  const audit = str("audit_id", 200); if (audit !== undefined) out.audit_id = audit;
  const ph = phasesFrom(x.phases); if (ph !== undefined) out.phases = ph;
  if (x.dialog !== undefined) {
    if (typeof x.dialog !== "object" || x.dialog === null || Array.isArray(x.dialog)) throw malformed();
    out.dialog = x.dialog as Record<string, unknown>;
  }
  const count = (k: string): number | undefined => {
    const v = x[k];
    if (v === undefined) return undefined;
    if (typeof v !== "number" || !Number.isFinite(v) || v < 0) throw malformed();
    return v;
  };
  const ask = count("ask_timeout_s"); if (ask !== undefined) out.ask_timeout_s = ask;
  const more = count("steps_more"); if (more !== undefined) out.steps_more = more;
  // What a list of commands had done before the one that failed, and what browser_run's code threw.
  const ran = count("ran"); if (ran !== undefined) out.ran = ran;
  const at = count("stopped_at"); if (at !== undefined) out.stopped_at = at;
  const typedN = count("typed"); if (typedN !== undefined) out.typed = typedN;
  const results = list("results"); if (results !== undefined) out.results = results;
  const errName = str("error_name", 200); if (errName !== undefined) out.error_name = errName;
  const stack = str("stack", 100_000); if (stack !== undefined) out.stack = stack;
  const codeAt = str("code_at", 1_000); if (codeAt !== undefined) out.code_at = codeAt;
  const tail = strs("stderr_tail"); if (tail !== undefined) out.stderr_tail = tail;
  if (x.retry !== undefined) {
    if (typeof x.retry !== "boolean") throw malformed();
    out.retry = x.retry;
  }
  const vis = str("visibility_state", 40); if (vis !== undefined) out.visibility_state = vis;
  if (x.paging !== undefined) {
    if (x.paging !== "chars") throw malformed();
    out.paging = "chars";
  }
  for (const k of WIRE_DOC_KEYS) if (x[k] !== undefined) out[k] = x[k];
  // The typed extras of a failure, by the job failure's own whitelist (next_steps already read above).
  const { next_steps: _next, ...typed } = jobFailureExtra(x);
  Object.assign(out, typed);
  if (x.images !== undefined) {
    if (!Array.isArray(x.images) || x.images.length > 100) throw malformed();
    let total = 0;
    out.images = x.images.map((i: unknown) => {
      if (typeof i !== "object" || i === null || Array.isArray(i)) throw malformed();
      const { mime, base64 } = i as Record<string, unknown>;
      if (typeof mime !== "string" || !IMAGE_MIME.test(mime) || typeof base64 !== "string" || !BASE64.test(base64) || base64.length % 4 !== 0) throw malformed();
      total += base64.length;
      if (total > JOB_RESULT_MAX_BYTES) throw malformed();
      return { mime, base64 };
    });
  }
  return out;
}
