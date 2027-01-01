// The tools one MCP session sees and calls: registered core tools plus the connectors' own tools, filtered by
// config `tools.exposure`. Every call is validated, run, audited and rendered here; failures come back as
// `ok: false` envelopes, never as protocol errors.
import { RENAMED } from "../connectors/renamed.js";
import { bareName, nearest, properNames } from "./names.js";
import { homeSource } from "./home-source.js";
import { FILTER_REMOVED } from "../core/audit.js";
import { recalled } from "./slips.js";
import { FILTERED_TOOLS, filterAnswer } from "../filter/answer.js";
import { wildcard } from "../core/effects.js";
import { EventEmitter } from "node:events";
import type { CallToolResult, Tool } from "@modelcontextprotocol/sdk/types.js";
import type { ConnectorModule } from "../connectors/api.js";
import { PHASES_OF, PhaseRecorder, timed, withPhases, type Phases } from "../core/phases.js";
import { toJsonSchema, inTheirCase, takenAs, underNearName, underOwnNames, validateInput, withoutRowCount } from "../connectors/input.js";
import { RESERVED_INPUT_NAMES, type InputField, type PaginateDecl } from "../connectors/schema.js";
import { getPath } from "../connectors/template.js";
import { keyIsOnHub, standaloneNotice } from "../attach/fallback.js";
import { auditSession } from "../core/audit.js";
import { documentPart, filtered, getAt, HARD_MAX_CHARS, render, renderSafe, rowsForSave } from "../core/envelope.js";
import { narrowTables } from "../core/text-rows.js";
import { GROUP_KEY, whereProblem } from "../core/where.js";
import { searched } from "../web/find-text.js";
import { ownTools } from "../connectors/topics.js";
import { answeredAt } from "./web-search.js";
import { checkSave, checkSaveData, checkSaveFormat, saveAnswer, withFormat, type SaveResult, type TextSaveResult } from "../core/save.js";
import { callOption, saveOnSessionPc } from "./tools/common.js";
import type { CallHandle } from "../core/calls.js";
import { CallTracker, currentHandle, KEEP_MS, type Finished } from "./calls/tracker.js";
import type { Core } from "../core/index.js";
import type { Config } from "../core/config.js";
import { MAX_PAGES_DEFAULT, MAX_PAGES_LIMIT, type PagesInfo } from "../core/pages.js";
import type { CallOptions, PagesRequest } from "../core/pipeline.js";
import type { ConnectorDef } from "../connectors/schema.js";
import { CAUSES, PART_OF, PROFILE_PATTERN, SonbalError, type Cause, type Effect, type Envelope, type PartOf, type ViewOptions } from "../core/types.js";
import { Session } from "./session.js";
import { alwaysRefused, CallCounter, SCOPE_WRAPPERS, denyBlocks, scopeBlocks, scopeConnectors, type ParsedScope, type ScopeKnown } from "../server/oauth/scope.js";
import { runMcpTool } from "../mcp-ext/call.js";
import { checkArgs, inSchemaNames, inSchemaTypes, strangers, takes, schemaProperties } from "../mcp-ext/schema-check.js";
import type { SessionKey } from "../web/control/session.js";
import { BROWSER_CONTROL_TOOLS } from "../node-link.js";
import { errorText, isRecord } from "../core/util.js";

/** How long an attached PC has to write a saved file and answer. */
export const SAVE_JOB_DEADLINE_MS = 15_000;

/** Names of the core tools (Task 19). The daemon passes them to createCore as reservedToolNames. */
export const CORE_TOOL_NAMES = [
  "find", "describe", "get", "send", "use", "batch", "align", "status", "connector_add", "connector_remove", "connector_import",
  "read_url", "read_image", "web_rule_add", "web_rule_remove", "browser_open", "config", "secret_request", "secret_set", "oauth_connect", "oauth_disconnect", "audit_query", "feedback", "room", "room_post", "approval_result", "call_result", "sequence", "remember", "help",
  // Realtime (design 8 section 6).
  "realtime_subscribe", "realtime_read", "realtime_list", "realtime_stop",
  // The browser control tools (B2), registered by registerBrowserTools.
  "browser", "browser_run", "browser_shot", "browser_tabs", "browser_dialog", "browser_read", "browser_login", "browser_input",
] as const;

const BROWSER_TOOL_NAMES: ReadonlySet<string> = new Set(BROWSER_CONTROL_TOOLS);

/** An image a handler hands back (envelope field `_images`): an MCP image block after the text, never part of the text. */
export interface EnvelopeImage { mime: string; base64: string }

export interface ToolCtx {
  session: Session; requestId: string | number; resent: boolean;
  view?: ViewOptions;          // the view options given with this call (core tools with view: true); rendering applies them
  mode?: "get" | "send";       // set when connector code runs the tool (ctx.use): a read-only caller stays read-only
  via?: string;                // the connector whose code ran the tool, recorded in the audit log
  pages?: PagesRequest;        // all: true was given to this tool (set by the toolset from the all and max_pages options)
  /**
   * The MCP request asked for progress: the raw sender when the server hands the call to Toolset.call, which gives it to
   * the tracker (the only sender) and passes tools a function that sets the call's step instead.
   */
  progress?: CallOptions["progress"];
  call?: CallHandle;           // the tracked call this tool runs for (steps, extras, the budget)
  sequenceId?: string;         // the sequence the call is a step of (audit)
  /**
   * Answers the client now with `env` (rendered, with the call's call_id) while the tool works on: its final answer
   * becomes the call's late result (call_result). False when the call has already answered. Inside a sequence or a
   * batch it answers the top-level call, naming the step (stepCall). Absent when the call is not tracked (the CLI).
   */
  answerNow?(env: Envelope): boolean;
  /** The request's `params._meta` as the client sent it (the server passes it); never audited. */
  meta?: Record<string, unknown>;
  /**
   * B5: the browser session key a hub's `browser.control` job names (set by the PC's job handler). The browser tools use
   * it as it is, in place of the key made from the session's client and the call's `session` argument.
   */
  browserKey?: SessionKey;
  /**
   * B5 M4: the latest time (epoch ms) a browser call may start: a session that is still opening then (the browser starting,
   * an engine installing) answers not_executed and keeps opening for the next call. A hub's `browser.control` job sets it
   * (the PC's handler), so the open counts inside the hub's deadline; local calls have none.
   */
  startBy?: number;
  /**
   * B3 M6: what runs once the call's answer is rendered (or, through `run`, once the caller is done with the envelope): a
   * tool puts here what must last until then, such as a browser session's hold on its masked values. The toolset makes
   * the list when the caller gives none and runs it after its own rendering; a caller that gives one runs it itself.
   */
  settle?: (() => void)[];
}

/** Runs a call's settle list (ToolCtx.settle); one that throws does not stop the others. */
export function settleCall(list: (() => void)[] | undefined): void {
  for (const f of (list ?? []).splice(0)) { try { f(); } catch { /* the others still run */ } }
}

/** Tools that are not read-only but keep a read-only caller read-only themselves (send then only sends reads). */
const FOLLOWS_MODE = new Set(["send", "use"]);
/** Calls the general memory (memory/sonbal.md) neither watches nor speaks on. */
const NO_LESSONS = new Set(["use", "sequence", "remember", "room", "room_post", "status", "call_result", "feedback", "filter", "config"]);

export interface ToolSpec {
  name: string; description: string; input: Record<string, InputField>; readOnly: boolean;
  auditArgs?: string[];        // argument names that may be written to the audit log (default none)
  view?: boolean;              // register() adds the view options; call() strips them and renders with them
  viewOmit?: string[];         // view options a tool does not take (send: offset, paging a write would repeat it)
  /** Short names of the answer's columns (ok for result.ok), taken in where and fields, and as an argument of their own. */
  columns?: Readonly<Record<string, string>>;
  pages?: boolean;             // register() adds all and max_pages; the handler finds them as t.pages (get)
  /** A result that must never be fetched again by sending the call (browser_read): its paging hint points to call_result, also for a read. */
  pageByCallResult?: boolean;
  /**
   * Whether list() shows the tool (config tools.exposure: all shows every one). Only the list follows it: a call and
   * use() run the tool either way (the browser tools hide while this computer has no browser).
   */
  listed?: (core: Core, session: Session) => boolean;
  /** Text added to the description each time the list is built (find: the connector ids, which change with connector_add). */
  describeMore?: (core: Core) => string;
  /** Claude Code loads the tool and its description upfront instead of behind its tool search (_meta "anthropic/alwaysLoad"). */
  alwaysLoad?: boolean;
  handler(args: Record<string, unknown>, t: ToolCtx): Promise<Envelope>;
}

type ConnectorTool = NonNullable<ConnectorModule["tools"]>[string];

/** A resolved tool, ready to validate and run. */
interface Target {
  input: Record<string, InputField>;
  extras: string[];            // argument names taken out before the handler runs (account, view options)
  readOnly: boolean;
  effect: Effect | "admin";    // audit effect when the pipeline did not record the call
  auditArgs: string[];
  /** Other names an argument is known by (the provider's own), and the tool's name for each. */
  names?: Record<string, string>;
  columns?: Readonly<Record<string, string>>;
  connector?: string;
  description: string;
  noPages?: string;            // a read of a connector without paginate: all and max_pages are left out, and the answer says this
  pagesRefused?: string;       // why all and max_pages do not apply (a connector without paginate, a write tool)
  pageByCallResult?: boolean;  // the spec's pageByCallResult
  /** An external MCP tool's own JSON Schema: the arguments (minus the extras) are checked against it, not against input. */
  schema?: object;
  invoke(args: Record<string, unknown>, extras: Record<string, unknown>, t: ToolCtx): Promise<Envelope>;
}

const VIEW_INPUT: Record<string, InputField> = {
  offset: { type: "integer", description: "page.next_offset of the previous answer." },
  fields: { type: "array", items: { type: "string" }, description: "Row keys to keep." },
  where: { type: "object", description: '{"field" (or "a.b" nested): value | [values] | "~substring" | ">=100 <200"}; top rows: {"order_by": "field desc 10"}; totals: {"group_by": "name sum amount"}; only rows where a value moved: {"changes": "field"}' },
  fmt: { type: "string", enum: ["auto", "json", "table"], description: "table = {columns, rows}", words: { csv: "table", tsv: "table", text: "auto", markdown: "auto", md: "auto", compact: "auto", rows: "json", records: "json" } },
  max_chars: { type: "integer", description: "Default 45000, max 140000." },
  // Repeated on every read tool, so kept short: help("overview") has the details.
  save: { type: "string", description: "The user wants a file (CSV, ...)? Give its name here, e.g. \"rates.csv\" (.csv .json .ndjson .md .txt): this call writes the whole answer to it in the workspace, no other tool is needed; a summary comes back, with the sum, mean, lowest and highest of each number column." },
};
const VIEW_KEYS = Object.keys(VIEW_INPUT);
/** The view options that only shape an answer (no paging, no file). */
const SHAPE_KEYS = ["fields", "where", "fmt", "max_chars"].filter((k) => VIEW_KEYS.includes(k));
/** A view option given outside a tool's schema, as the type the view takes; what cannot be read is left as it came. */
function looseValue(key: string, v: unknown): unknown {
  if (typeof v !== "string") return v;
  const t = v.trim();
  if (key === "fields") {
    if (t.startsWith("[")) { try { const a: unknown = JSON.parse(t); if (Array.isArray(a)) return a.map(String); } catch { /* as a list below */ } }
    return t.split(",").map((x) => x.trim()).filter((x) => x !== "");
  }
  if (key === "where") { try { return JSON.parse(t) as unknown; } catch { return v; } }
  if (key === "max_chars" || key === "offset") { const n = Number(t); return Number.isFinite(n) ? n : v; }
  return v;
}

/** On an argument error: the agent may have been misled by a description, which only it can tell (once per problem). */
const FEEDBACK_HINT = "If a tool description or help text led you to these arguments, report it once with feedback(text, kind: \"confusing\").";
/**
 * A tool that takes max_chars says how large its answers may be (Claude Code: _meta "anthropic/maxResultSizeChars").
 * Without it Claude Code writes any answer over 50,000 characters to a file, so a max_chars the agent asked for above
 * that never reached the conversation. The answer is max_chars of data plus its envelope (source, steps, notes).
 */
export const RESULT_SIZE_META = "anthropic/maxResultSizeChars";
/** Claude Code: a tool with this _meta loads upfront, description included, instead of behind its tool search. */
export const ALWAYS_LOAD_META = "anthropic/alwaysLoad";
const ENVELOPE_ROOM = 10_000;
function sizeMeta(input: Record<string, InputField>): { _meta?: Record<string, unknown> } {
  return "max_chars" in input ? { _meta: { [RESULT_SIZE_META]: HARD_MAX_CHARS + ENVELOPE_ROOM } } : {};
}
/** Fetch-everything options (design 6.10): get, and read tools of connectors that declare paginate. */
export const PAGES_INPUT: Record<string, InputField> = {
  all: {
    type: "boolean",
    description: "true: fetch every page (the connector's declared paging) and merge them; pages tells how far it got (complete, next). "
      + "Each page is a request of its own. With large sets also pass save.",
  },
  max_pages: { type: "integer", description: `With all: the most pages to fetch, 1-${MAX_PAGES_LIMIT} (default ${MAX_PAGES_DEFAULT}).` },
};
const PAGES_KEYS = Object.keys(PAGES_INPUT);
const ACCOUNT_INPUT: InputField = { type: "string", description: "Key profile; default when omitted." };
// Kept in step with the connector format's reserved names, so a connector tool can never shadow them.
const CONNECTOR_EXTRAS: Record<string, InputField> = { account: ACCOUNT_INPUT, ...VIEW_INPUT, ...PAGES_INPUT };
/**
 * A connector tool as listed: the shared extras (account, view and fetch-everything options) keep their names and types
 * but not their descriptions, which the instructions and help("overview") give once instead of on each of ~160 tools.
 */
function listedInput(input: Record<string, InputField>): Record<string, InputField> {
  const out: Record<string, InputField> = {};
  for (const [k, f] of Object.entries(input)) {
    if (Object.hasOwn(CONNECTOR_EXTRAS, k)) { const { description: _d, ...rest } = f; out[k] = rest; } else out[k] = f;
  }
  return out;
}
if (JSON.stringify(Object.keys(CONNECTOR_EXTRAS).sort()) !== JSON.stringify([...RESERVED_INPUT_NAMES].sort())) {
  throw new Error("RESERVED_INPUT_NAMES and the connector tool extras differ");
}

/** Arguments that are never written to the audit log, whatever a tool's auditArgs say. */
const NEVER_AUDITED: Record<string, string[]> = { secret_set: ["value"] };

/** Where a handler leaves the view options of an inner tool it ran (see withView). */
const VIEW_OF = Symbol("view");
const AS_IT_IS = Symbol("as it is");

const fail = (error: string, cause: Cause, extra: Record<string, unknown> = {}): Envelope => ({ ok: false, error, cause, ...extra });
/** What a token_scope refusal tells the caller to do. */
const SCOPE_STEP = "Only the owner can change what this app may use: on the hub's admin page, Settings, Apps and PCs, this app (or server tokens --edit on the hub). Tell the user this; do not look for another way.";

function pick(args: unknown, names: string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (!isRecord(args)) return out;
  for (const n of names) if (Object.hasOwn(args, n) && args[n] !== undefined) out[n] = args[n];
  return out;
}

/** Drops never-audited arguments, also from a nested call such as use({ tool: "secret_set", args: {...} }). */
function scrub(name: string, picked: Record<string, unknown>): Record<string, unknown> {
  const out = { ...picked };
  for (const k of NEVER_AUDITED[name] ?? []) delete out[k];
  if (typeof out.tool === "string" && Object.hasOwn(NEVER_AUDITED, out.tool) && isRecord(out.args)) {
    const inner = { ...out.args };
    for (const k of NEVER_AUDITED[out.tool]!) delete inner[k];
    out.args = inner;
  }
  return out;
}

/**
 * Hands the view options of an inner tool call to the renderer: a handler that runs another tool (like `use`)
 * returns withView(r.env, r.view) from runWithView so the caller's offset and max_chars still apply.
 */
export function withView(env: Envelope, view: ViewOptions): Envelope {
  Object.defineProperty(env, VIEW_OF, { value: view, enumerable: false, configurable: true });
  return env;
}

/** Whether this call answers with a text (a page), not with data. */
const isText = (tool: string, args: Record<string, unknown>): boolean => (tool === "read_url" || tool === "browser_read") && args.table === undefined;

/** An answer that is given whole whatever view options came with the call: there is nothing in it to cut, shape or save. */
export function asItIs(env: Envelope): Envelope {
  Object.defineProperty(env, AS_IT_IS, { value: true, enumerable: false, configurable: true });
  return env;
}

/** What a tool's audit record keeps beyond the summary line (a browser tool's call, design 5 8.3): redacted, never rendered. */
export interface AuditDetail {
  /** The tool and the address it acted on (a browser tool: the tab's address). */
  request: { method: string; url: string };
  /** What was sent (the arguments as given) and what came back (a summary): kept under audit.writes (full keeps both). */
  sent?: unknown;
  received?: unknown;
}

/** Where a handler leaves its audit detail (see withAuditDetail). */
const AUDIT_DETAIL = Symbol("auditDetail");

/**
 * Hands `d` to the audit record of this call (a symbol field: never rendered, saved or copied into another answer).
 * record() writes `request`, and `body {sent, received}` under the audit.writes rule, both redacted.
 */
export function withAuditDetail(env: Envelope, d: AuditDetail): Envelope {
  Object.defineProperty(env, AUDIT_DETAIL, { value: d, enumerable: false, configurable: true });
  return env;
}

/** Envelope field (a symbol, so it is never rendered or saved) carrying an answer to return as it is: call_result's. */
export const STORED = Symbol("stored");

/** Where a handler names the collection of its `data` that view options page over (see withMain). */
const MAIN_OF = Symbol("main");

/** Marks a path inside env.data as the list to page, instead of the size-based guess (batch: its item list). */
export function withMain(env: Envelope, path: ReadonlyArray<string | number>): Envelope {
  Object.defineProperty(env, MAIN_OF, { value: path, enumerable: false, configurable: true });
  return env;
}

/**
 * Envelope field (a symbol, never rendered) marking an answer that must not be fetched again by sending the call: a
 * pageByCallResult tool's, or a tool's that is not read-only and carries no effect of its own (sequence: sending it
 * again re-runs its writes). Set in exec, so it survives `use`. send and use are left to the effect they carry.
 */
const BY_CALL = Symbol("byCall");

/**
 * A result of a write or trade, of a tool that is not read-only (sequence), or of a pageByCallResult tool, is never
 * fetched again by paging: sending the call again would repeat it. With the call's id the page hint names call_result of the kept answer (page.next_offset is
 * its offset); without one (an untracked call) next_offset goes and the hint points to the audit record, which keeps
 * a write's full response.
 */
function noRepeat(text: string, env: Envelope, o: { callId?: string; byCall?: boolean } = {}): string {
  const effect = typeof env.effect === "string" && env.effect !== "read" ? env.effect : undefined;
  const byCall = o.callId !== undefined && (effect !== undefined || o.byCall === true);
  if (effect === undefined && !byCall) return text;
  let out: Record<string, unknown>;
  try { out = JSON.parse(text) as Record<string, unknown>; } catch { return text; }
  const auditId = typeof env.audit_id === "string" ? env.audit_id : undefined;
  const what = effect !== undefined ? `a ${effect} result` : "this result";
  // Up to: past the daemon's cap the oldest results go first (KEEP_MAX), so the promise is not a full 30 minutes.
  const kept = `(kept up to ${KEEP_MS / 60_000} minutes${effect !== undefined && auditId !== undefined ? `; the full response is also in audit record ${auditId}: audit_query {"id": "${auditId}"}` : ""})`;
  const viaCall = (args: string): string =>
    `Partial view of ${what}. Do not send the call again to see more: read the kept answer with call_result {"call_id": "${o.callId}"${args}} ${kept}, never by sending again.`;
  const viaAudit = `Partial view of ${what}. Do not send the request again to see more: the full response is kept in ${auditId !== undefined ? `audit record ${auditId}` : "the audit log"} `
    + `(audit.writes: full, the default). Read it with audit_query${auditId !== undefined ? ` {"id": "${auditId}"}` : ""}, never by sending again.`;
  let changed = false;
  if (isRecord(out.page) && ("next_offset" in out.page || "hint" in out.page)) {
    const next = out.page.next_offset;
    if (byCall) out.page.hint = viaCall(typeof next === "number" ? `, "offset": ${next}` : "");
    else { delete out.page.next_offset; out.page.hint = viaAudit; }
    changed = true;
  }
  if (isRecord(out.truncated)) { out.truncated.hint = byCall ? viaCall(`, "max_chars": ${HARD_MAX_CHARS}`) : viaAudit; changed = true; }
  return changed ? JSON.stringify(out) : text;
}

/** The answer a step's answerNow gives the top-level call: ok false, its cause, the step's label, then its own fields. */
function stepAnswer(env: Envelope, label: string): Envelope {
  const { ok: _ok, cause, step, ...rest } = env;
  return { ok: false, ...(cause !== undefined ? { cause } : {}), step: typeof step === "string" ? `${label}: ${step}` : label, ...rest };
}

/**
 * The call of a step an outer tool runs (a sequence step, a batch item): a child handle whose steps read
 * "<label>: <text>", and an answerNow that answers the top-level call naming the step, so the outer tool goes on and
 * its whole answer becomes the late result.
 */
export function stepCall(t: Pick<ToolCtx, "call" | "answerNow">, label: string): Pick<ToolCtx, "call" | "answerNow"> {
  const top = t.answerNow;
  return {
    ...(t.call !== undefined ? { call: t.call.child(label) } : {}),
    ...(top !== undefined ? { answerNow: (env: Envelope) => top(stepAnswer(env, label)) } : {}),
  };
}

/** all and max_pages as given: the paging request, a refusal, or neither (all not asked for). */
function pagesOf(extras: Record<string, unknown>): { request?: PagesRequest; refused?: Envelope } {
  const all = extras.all === true;
  const max = extras.max_pages;
  if (max !== undefined && !all) {
    return { refused: fail("max_pages works only with all: true; nothing was sent.", "bad_request", { next_steps: ["Add all: true, or leave max_pages out."] }) };
  }
  if (typeof max === "number" && (!Number.isInteger(max) || max < 1 || max > MAX_PAGES_LIMIT)) {
    return { refused: fail(`max_pages must be a whole number from 1 to ${MAX_PAGES_LIMIT} (got ${max}); nothing was sent.`, "bad_request") };
  }
  return all ? { request: { max: typeof max === "number" ? max : MAX_PAGES_DEFAULT, reports: [] } } : {};
}

/** The rows a page of a whole set should have: the connector's own size, unless the caller asked for a number of rows. */
function pageSize(args: Record<string, unknown>, by: PaginateDecl | undefined): number | undefined {
  const given = isRecord(args.params) ? { ...args.params, ...args } : args;
  return by?.size_param === undefined || ["rows", "limit", "display", "size", by.size_param].some((k) => given[k] !== undefined) ? undefined : by.size;
}

/** Pages fetched without being asked, so that a where (or its order) looks at every row there is. */
const WHERE_PAGES = 10, GROUP_PAGES = 20;
/**
 * The paging of a call whose where looked at some of the provider's rows: on the first 1,000 of 3,011 it found four
 * months of a year and nothing said so but a note. Undefined when the answer is whole, the caller pages on its own, or
 * the rest is more than WHERE_PAGES pages (the note on the answer then says what was left out).
 */
function restForWhere(env: unknown, where: unknown, args: Record<string, unknown>, by: PaginateDecl | undefined): PagesRequest | undefined {
  if (!isRecord(env) || env.ok !== true || env.pages !== undefined) return undefined;
  // A tool that gives the provider's answer as it is does not say how much of it this is: the count stands where the pages say.
  const here = by === undefined ? undefined : getPath(env.data, by.items), total = by?.total === undefined ? undefined : Number(getPath(env.data, by.total));
  const part = (env as { [PART_OF]?: PartOf })[PART_OF] ?? (Array.isArray(here) && total !== undefined && total > here.length ? { here: here.length, total } : undefined);
  if (by === undefined || !isRecord(where) || Object.keys(where).length === 0 || part?.total === undefined || part.here < 1) return undefined;
  if (["page", "offset", "cursor"].some((k) => args[k] !== undefined)) return undefined;
  const size = pageSize(args, by), most = where[GROUP_KEY] !== undefined ? GROUP_PAGES : WHERE_PAGES;
  return Math.ceil(part.total / Math.max(size ?? 0, part.here)) <= most ? { max: most, ...(size !== undefined ? { size } : {}), reports: [] } : undefined;
}

/**
 * A tool's answer after all: true keeps the pages report of its paged requests even when the tool built its answer
 * without it (connector code may drop fields); a tool that made no paged request says so instead of looking complete.
 */
function withPages(env: Envelope, req: PagesRequest): Envelope {
  if (env.pages !== undefined || env.pages_note !== undefined || !env.ok) return env;
  // Set in place: the envelope may carry hidden markers (withMain, withView) that a copy would lose.
  const reports = req.reports ?? [];
  if (reports.length === 1) env.pages = reports[0];
  else if (reports.length > 1) {
    const combined: { fetched: number; complete: boolean; requests: PagesInfo[] } = {
      fetched: reports.reduce((n, r) => n + r.fetched, 0), complete: reports.every((r) => r.complete), requests: reports,
    };
    env.pages = combined;
  } else if ((req.attempts ?? 0) > 0) {
    env.pages_note = "all: true: the paged request of this tool failed or was refused before any page came back, so this answer holds none of its pages.";
  } else {
    env.pages_note = "all: true had no effect: this tool made no paged request to its connector (only plain reads of the connector's own API are paged).";
  }
  return env;
}

/** A merged answer (all: true, or a tool that pages on its own) still too big for one reply: offset fetches every page again, save does not. */
function saveHint(text: string, env: Envelope): string {
  if (env.pages === undefined) return text;
  let out: Record<string, unknown>;
  try { out = JSON.parse(text) as Record<string, unknown>; } catch { return text; }
  if (!isRecord(out.page) || (out.page.next_offset === undefined && !(out.page.returned === 0 && out.truncated !== undefined))) return text;
  out.page.hint = `${typeof out.page.hint === "string" ? `${out.page.hint} ` : ""}This answer merges every page fetched (with all: true, or by the tool's own paging), and each offset call fetches them again; `
    + "pass save (a file name ending in .csv, .json or .ndjson) to get the whole set in one file instead.";
  return JSON.stringify(out);
}

/**
 * all: false asks for nothing, so a tool that cannot page takes it as a no-op instead of an unknown argument. So does
 * overwrite: save never replaces a file, and the answer names the one it wrote.
 */
function dropAllFalse(given: unknown, input: Record<string, InputField>): unknown {
  let args = given;
  if (isRecord(args) && typeof args.overwrite === "boolean" && !Object.hasOwn(input, "overwrite")) { const { overwrite: _o, ...rest } = args; args = rest; }
  if (!isRecord(args) || Object.hasOwn(input, "all") || !(args.all === false || args.all === "false")) return args;
  const { all: _off, ...rest } = args;
  return rest;
}

/** `where`, `fields` and loose arguments with the short names of columns written out: {ok: false} is where {"result.ok": false}. */
function underColumns(args: unknown, input: Record<string, InputField>, columns: Readonly<Record<string, string>>): unknown {
  if (!isRecord(args)) return args;
  const full = (k: string): string => (Object.hasOwn(columns, k) ? columns[k]! : k);
  const inText = (v: unknown): unknown => (typeof v === "string" ? v.split(",").map((s) => s.replace(/^(\s*)([A-Za-z_]+)(?=\s|$)/, (_m, sp: string, w: string) => sp + full(w))).join(",") : Array.isArray(v) ? v.map(inText) : v);
  let where: unknown = args.where;
  if (typeof where === "string") try { where = JSON.parse(where); } catch { /* said by the check of where */ }
  const loose = Object.entries(args).filter(([k]) => Object.hasOwn(columns, k) && !Object.hasOwn(input, k));
  if (isRecord(where) || loose.length > 0) {
    where = { ...(isRecord(where) ? Object.fromEntries(Object.entries(where).map(([k, v]) => (/^(?:order|group)_by$/.test(k) ? [k, inText(v)] : [full(k), v]))) : {}), ...Object.fromEntries(loose.map(([k, v]) => [columns[k]!, v])) };
  }
  const rest = Object.fromEntries(Object.entries(args).filter(([k]) => !loose.some(([l]) => l === k)));
  return { ...rest, ...(where !== undefined ? { where } : {}), ...(args.fields !== undefined ? { fields: inText(args.fields) } : {}) };
}

/** Takes an envelope's `_images` out of it (in place: hidden markers stay), so they are never rendered or saved as text. */
function takeImages(env: Envelope): EnvelopeImage[] {
  const raw = env._images;
  if (!Object.hasOwn(env, "_images")) return [];
  delete env._images;
  return Array.isArray(raw) ? raw.filter((i): i is EnvelopeImage => isRecord(i) && typeof i.mime === "string" && typeof i.base64 === "string") : [];
}

/** Inserts audit_id before data (or at the end), the place the pipeline gives it. */
function withAuditId(env: Envelope, id: string): Envelope {
  const out: Envelope = { ok: env.ok };
  for (const [k, v] of Object.entries(env)) {
    if (k === "data") out.audit_id = id;
    out[k] = v;
  }
  if (!Object.hasOwn(out, "audit_id")) out.audit_id = id;
  const main = (env as { [MAIN_OF]?: ReadonlyArray<string | number> })[MAIN_OF];
  return main ? withMain(out, main) : out;
}

/**
 * A batch item to be cut whose fields or where picked rows: those rows alone. What stands around them (a provider's own
 * query, a longer list) took the room, and the rows that were asked for did not come.
 */
function pickedRows(item: Record<string, unknown>): Record<string, unknown> {
  const picked = item.narrowed as { list_path?: unknown } | undefined;
  if (typeof picked?.list_path !== "string" || !picked.list_path.startsWith("data[")) return item;
  let v: unknown = item.data;
  for (const m of picked.list_path.matchAll(/\['([^']*)'\]|\[(\d+)\]/g)) v = (v as Record<string | number, unknown> | null | undefined)?.[m[1] ?? Number(m[2])];
  const table = Array.isArray((v as { rows?: unknown } | null | undefined)?.rows);
  return Array.isArray(v) || table ? { ...item, data: v, narrowed: { ...picked, shown: "data is only the picked rows" } } : item;
}

export class Toolset extends EventEmitter {
  private readonly specs = new Map<string, ToolSpec>();
  /** Calls a minute of scoped personal tokens (design 2026-12-20-token-scope). */
  private readonly scopeCalls = new CallCounter();
  /** The tool definitions that are the same for every session, by exposure; built once per "changed" (see emit). */
  private readonly built = new Map<Config["tools"]["exposure"], { specs: Map<string, Tool>; connectors: Tool[] }>();
  /** The same for attached PCs' MCP tools, by name and description (which names the PC). */
  private readonly builtRemote = new Map<string, Tool>();
  private readonly viewKeys = new Map<string, string[]>();   // view option names each registered tool accepts
  /** Every top-level call goes through it: the answer budget, still_running, late results and progress. */
  readonly calls: CallTracker;

  constructor(private readonly core: Core) {
    super();
    this.calls = new CallTracker({ config: () => core.config.get(), log: core.log, redactor: core.redactor, kv: core.kv });
    this.setMaxListeners(0);   // one listener per connected session
    const changed = (): void => { this.emit("changed"); };
    core.registry.on("changed", changed);
    core.vault.on("changed", changed);
    core.config.on("change", changed);
    core.extension?.pairings.onChange(changed);   // a browser tool's listed rule follows the pairings (a stub core has no hub)
    core.pipeline.setToolRunner((tool, args, o) => {
      const t: ToolCtx = {
        session: new Session(o.session), requestId: "ctx", resent: !!o.resent, mode: o.mode, ...(o.via !== undefined ? { via: o.via } : {}),
        ...(o.progress !== undefined ? { progress: o.progress } : {}),
      };
      // Only the top-level handle is known here: an answerNow from connector code answers the top-level call without a
      // step label, even when that code runs as a sequence step.
      const handle = o.call !== undefined ? this.calls.handleOf(o.call.id) : undefined;
      if (o.call !== undefined) { t.sequenceId = o.call.sequence; t.call = handle; }
      if (handle !== undefined) t.answerNow = (env) => this.answerEarly(handle, env, t);
      return this.run(tool, args, t);
    });
  }

  register(spec: ToolSpec): void {
    if (this.specs.has(spec.name)) throw new Error(`Tool ${spec.name} is already registered.`);
    let input = spec.input;
    let keys: string[] = [];
    const omit = spec.viewOmit ?? [];
    if (omit.length > 0 && !spec.view) throw new Error(`Tool ${spec.name} sets viewOmit without view.`);
    const unknown = omit.filter((k) => !VIEW_KEYS.includes(k));
    if (unknown.length) throw new Error(`Tool ${spec.name} omits unknown view options: ${unknown.join(", ")}.`);
    if (spec.view) {
      const clash = VIEW_KEYS.filter((k) => Object.hasOwn(spec.input, k));
      if (clash.length) throw new Error(`Tool ${spec.name} declares view option names itself: ${clash.join(", ")}.`);
      keys = VIEW_KEYS.filter((k) => !omit.includes(k));
      input = { ...spec.input, ...Object.fromEntries(keys.map((k) => [k, VIEW_INPUT[k]!])) };
    }
    if (spec.pages) {
      const clash = PAGES_KEYS.filter((k) => Object.hasOwn(spec.input, k));
      if (clash.length) throw new Error(`Tool ${spec.name} declares fetch-everything option names itself: ${clash.join(", ")}.`);
      keys = [...keys, ...PAGES_KEYS];
      input = { ...input, ...PAGES_INPUT };
    }
    this.specs.set(spec.name, { ...spec, input });
    this.viewKeys.set(spec.name, keys);
    this.emit("changed");
  }

  /** Core tools, then the connector tools that config.tools.exposure shows. Hidden tools still run via call/run. */
  /** The shared definitions are dropped before any session hears of the change, so each lists afresh. */
  override emit(event: string | symbol, ...args: unknown[]): boolean {
    if (event === "changed") { this.built.clear(); this.builtRemote.clear(); }
    return super.emit(event, ...args);
  }

  list(session: Session): Tool[] {
    // A scoped token sees the tools it may call (and batch, use, sequence), whatever tools.exposure hides.
    const scope = session.scope?.get();
    if (scope?.deny !== undefined) {
      const deny = scope.deny;
      return this.listAs(session, this.core.config.get().tools.exposure)
        .filter((x) => { const target = this.resolve(x.name); return target !== undefined && denyBlocks(deny, x.name, {}, target) === undefined; });
    }
    if (scope !== undefined) {
      return this.listAs(session, "all").filter((x) => SCOPE_WRAPPERS.has(x.name)
        || (x.annotations?.readOnlyHint === true && !alwaysRefused(x.name) && scope.tools.has(x.name)));
    }
    return this.listAs(session, this.core.config.get().tools.exposure);
  }

  /**
   * Every session listens for "changed" and compares its list, so on a hub with many sessions one renewed token would
   * otherwise build every definition once per session (seconds in which nothing else runs).
   */
  private sharedTools(exposure: Config["tools"]["exposure"]): { specs: Map<string, Tool>; connectors: Tool[] } {
    const have = this.built.get(exposure);
    if (have) return have;
    const specs = new Map([...this.specs.values()].map((s) => {
      const tool = this.describe(s.name, s.describeMore ? `${s.description}${s.describeMore(this.core)}` : s.description, s.input, s.readOnly);
      return [s.name, s.alwaysLoad ? { ...tool, _meta: { ...(tool._meta ?? {}), [ALWAYS_LOAD_META]: true } } : tool] as const;
    }));
    const tools: Tool[] = [];
    const { registry } = this.core;
    if (exposure !== "core") for (const e of registry.exposedTools()) {
      if (this.specs.has(e.name)) continue;
      if (exposure === "auto" && !registry.usable(e.id)) continue;
      const t = this.connectorTarget(e.name, e.id, e.tool);
      if (!t) continue;
      // An external MCP server's tools stay out of the list unless its definition lists them (find and use reach them all).
      const mcp = registry.get(e.id)?.module.tools?.[e.tool]?.mcp;
      if (mcp !== undefined && !mcp.listed && exposure !== "all") continue;
      tools.push(t.schema !== undefined ? this.describeSchema(e.name, t.description, t.schema, listedInput(t.input), t.readOnly) : this.describe(e.name, t.description, listedInput(t.input), t.readOnly));
    }
    const made = { specs, connectors: tools };
    this.built.set(exposure, made);
    return made;
  }

  private listAs(session: Session, exposure: Config["tools"]["exposure"]): Tool[] {
    const shared = this.sharedTools(exposure);
    const tools: Tool[] = [...this.specs.values()].filter((s) => exposure === "all" || s.listed === undefined || s.listed(this.core, session))
      .map((s) => shared.specs.get(s.name)!);
    if (exposure === "core") return tools;
    tools.push(...shared.connectors);
    // A hub: the listed tools of attached PCs' MCP servers (one entry per name; a hub-local one of that name wins).
    const seen = new Set(tools.map((x) => x.name));
    for (const r of this.core.hubMcp?.tools(session.info) ?? []) {
      if (seen.has(r.name) || (!r.listed && exposure !== "all")) continue;
      seen.add(r.name);
      const key = `${r.name}\n${r.description}`;
      let tool = this.builtRemote.get(key);
      if (tool === undefined) {
        const t = this.remoteTarget(r.name)!;
        this.builtRemote.set(key, tool = this.describeSchema(r.name, t.description, t.schema!, listedInput(t.input), t.readOnly));
      }
      tools.push(tool);
    }
    return tools;
  }

  /**
   * A tool call as a client makes it, tracked: past the client's answer budget it answers `still_running` and goes on,
   * and its result reaches the client's next call as `late_results`. The tracker is the only sender of progress.
   */
  async call(name: string, args: unknown, t: ToolCtx): Promise<CallToolResult> {
    const { progress: sender, ...rest } = t;
    // A request the shim sent again: its first try is still here, so nothing runs twice. Only when there is none does
    // the pipeline's resent rule (reads re-run, writes and trades outcome_unknown) apply.
    if (t.resent) {
      const first = this.calls.resentFirstTry(t.session, name, args, t.requestId);
      if (first !== undefined) return this.withLate(first, t.session, name);
    }
    const result = await this.calls.run(
      { session: t.session, tool: name, args, requestId: t.requestId, readOnly: this.readOnlyOf(name) ?? true, ...(sender !== undefined ? { progress: sender } : {}) },
      (handle) => currentHandle.run(handle, () => this.finish(name, args, {
        ...rest, call: handle, progress: (p) => handle.step(p.message, p.refresh), answerNow: (env) => this.answerEarly(handle, env, t),
      })),
    );
    return this.withLate(result, t.session, name);
  }

  /** answerNow: `env` rendered (redacted) as the call's answer with its call_id after cause (and step), handed to answerWith. */
  private answerEarly(handle: CallHandle, env: Envelope, t: ToolCtx): boolean {
    if (handle.answered) return false;
    const { ok, cause, step, call_id: _given, ...rest } = env;
    const out: Envelope = { ok, ...(cause !== undefined ? { cause } : {}), ...(step !== undefined ? { step } : {}), call_id: handle.id, ...rest };
    const images = takeImages(out);
    const text = render(this.withNotice(out, t), {}, this.core.redactor);
    return handle.answerWith({ content: [{ type: "text", text }, ...images.map((i) => ({ type: "image" as const, data: i.base64, mimeType: i.mime }))] });
  }

  /** The answer with the client's undelivered late results right after `ok` (they are not paged and not saved), at most LATE_RESULTS_MAX. */
  private withLate(result: CallToolResult, session: Session, tool: string): CallToolResult {
    const first = result.content[0];
    if (first?.type !== "text") return result;
    let obj: unknown;
    try { obj = JSON.parse(first.text); } catch { return result; }
    if (!isRecord(obj)) return result;
    const { late, more } = this.calls.lateFor(session, result);
    // The user's other AIs wrote to this one: any answer says so, so an AI need not think of looking (the rooms' own tools show it).
    const rooms = tool === "room" || tool === "room_post" ? undefined : this.core.rooms.waitingLine(session.info);
    if (late.length === 0 && rooms === undefined) return result;
    const { ok, ...rest } = obj;
    // At most LATE_RESULTS_MAX per answer: late_more says how many come with the next answers.
    const text = JSON.stringify({ ok, ...(rooms !== undefined ? { rooms } : {}), ...(late.length > 0 ? { late_results: late } : {}), ...(more > 0 ? { late_more: more } : {}), ...rest });
    return { ...result, content: [{ type: "text", text }, ...result.content.slice(1)] };
  }

  /** Runs, notes, saves and renders one call: the answer as sent, plus the envelope and view it was rendered from. */
  private async finish(name: string, args: unknown, given: ToolCtx): Promise<Finished> {
    // What the tool keeps until its answer is rendered (a browser session's masked values) is let go after this.
    const t: ToolCtx = { ...given, settle: given.settle ?? [] };
    try {
      return await this.finishWith(name, args, t);
    } finally {
      if (given.settle === undefined) settleCall(t.settle);
    }
  }

  private async finishWith(name: string, args: unknown, t: ToolCtx): Promise<Finished> {
    const ran = await this.exec(name, args, t);
    const main = (ran.env as { [MAIN_OF]?: ReadonlyArray<string | number> })[MAIN_OF];   // before withNotice: not copied
    let byCall = (ran.env as { [BY_CALL]?: true })[BY_CALL] === true;
    const images = takeImages(ran.env);
    // call_result hands back a stored answer as it was sent: nothing is rendered again.
    const stored = (ran.env as unknown as Record<symbol, CallToolResult | undefined>)[STORED];
    if (stored !== undefined) {
      const env = { ...ran.env };
      delete (env as unknown as Record<symbol, unknown>)[STORED];
      return { result: stored, env, view: ran.view, ...(main !== undefined ? { main } : {}) };
    }
    if (t.call?.same) {
      const hints = Array.isArray(ran.env.hints) ? ran.env.hints : [];
      // A tool may carry the hint in its own place already (the browser tools' runner): it is given once.
      if (!hints.includes(t.call.same.hint)) ran.env.hints = [...hints, t.call.same.hint];
    }
    const own = ran.env.ok !== false ? homeSource(this.core, name, args) : undefined;
    if (own !== undefined) ran.env.hints = [...(Array.isArray(ran.env.hints) ? ran.env.hints : []), own];
    // The new version notice: a call is what starts the day's check, and the day's one line rides on an answer.
    const updates = this.core.updates;
    if (updates !== undefined) {
      void updates.touch();
      const line = ran.env.ok !== false ? updates.hint() : undefined;
      if (line !== undefined) ran.env.hints = [...(Array.isArray(ran.env.hints) ? ran.env.hints : []), line];
    }
    const env = this.withNotice(ran.env, t);
    const view = ran.view;
    // The kept answer to page: call_result pages the answer of the call it names (and says so, whatever that call was),
    // every other tool this call's own.
    const kept = name === "call_result" && typeof env.call_id === "string" ? env.call_id : undefined;
    if (kept !== undefined) byCall = true;
    const callId = kept ?? t.call?.id;
    const repeatless = { ...(callId !== undefined ? { callId } : {}), byCall };
    const shown = (e: Envelope, v: ViewOptions): string => renderSafe(e, v, this.core.redactor, main, (x) => {
      this.core.log.error(`showing the answer of ${name} failed: ${x instanceof Error ? x.stack ?? x.message : String(x)}`);
      // The call itself was recorded as it went: without a record of its own the issues report would never hear of this.
      void this.core.audit.write({
        session: auditSession(t.session.info), tool: name, effect: "read", ...(t.call ? { call_id: t.call.id } : {}),
        result: { ok: false, cause: "plugin_error", error: `showing the answer failed: ${errorText(x)}` },
      }).catch((w: unknown) => this.core.log.error(`audit write for a failed display failed: ${errorText(w)}`));
    });
    const result = (text: string): CallToolResult => ({
      content: [{ type: "text", text }, ...images.map((i) => ({ type: "image" as const, data: i.base64, mimeType: i.mime }))],
    });
    if (view.save !== undefined && env.ok) {
      const saved = this.withNotice(await this.save(env, view, main, t), t);
      if (saved.save_error === undefined) return { result: result(render(saved, {}, this.core.redactor)), env: saved, view, ...(main !== undefined ? { main } : {}) };
      // The request ran, so its answer is kept whole; only the file is missing.
      return { result: result(noRepeat(shown(saved, { ...view, save: undefined }), saved, repeatless)), env: saved, view, ...(main !== undefined ? { main } : {}) };
    }
    return { result: result(saveHint(noRepeat(shown(env, view), env, repeatless), env)), env, view, ...(main !== undefined ? { main } : {}) };
  }

  /** A session an attached PC answers on its own (design 6.5, SessionInfo.standalone): the answer says so, right after `ok`. */
  private withNotice(env: Envelope, t: ToolCtx): Envelope {
    const cause = t.session.info.standalone;
    if (cause === undefined) return env;
    const { ok, ...rest } = keyIsOnHub(env, cause);
    return { ok, notice: t.session.info.hubNotice?.() ?? standaloneNotice(cause), ...rest };
  }

  /** The failure envelope for a save argument that can never work, or undefined when it can. */
  private refuseSave(name: string, t: ToolCtx): Envelope | undefined {
    try {
      // An attached session's file is written on its PC, under that PC's own rules: only the format is checked here.
      if (t.session.info.route === "attached") { checkSaveFormat(name); return undefined; }
      checkSave({ name, paths: this.core.paths, config: this.core.config.get(), route: t.session.info.route });
      return undefined;
    } catch (e) {
      if (e instanceof SonbalError) return fail(e.message, e.cause, e.extra as Record<string, unknown>);
      return fail(`save failed: ${errorText(e)}`, "plugin_error");
    }
  }

  /** The answer with its data replaced by the summary of the file; when the file cannot be written, the answer plus save_error. */
  private async save(env: Envelope, view: ViewOptions, main: ReadonlyArray<string | number> | undefined, t: ToolCtx): Promise<Envelope> {
    try {
      const rows = rowsForSave(env, view, main, /\.(?:csv|ndjson|jsonl)$/i.test(String(view.save)));
      if (t.session.info.route === "attached") {
        const out: Envelope = { ...env, data: await this.saveOnPc(env, view.save as string, rows, t) };
        delete out.page; delete out.truncated;
        return out;
      }
      const result = saveAnswer({
        data: rows.data, name: view.save as string, paths: this.core.paths, config: this.core.config.get(), redactor: this.core.redactor,
        route: t.session.info.route, main: rows.main,
      });
      const out: Envelope = { ...env, data: result };
      delete out.page; delete out.truncated;
      const size = "chars" in result ? `${result.chars} characters` : `${result.rows} rows`;
      this.core.log.info(`save: ${typeof env.audit_id === "string" ? `audit ${env.audit_id}` : "call"} written to ${result.saved} (${size})`);
      return out;
    } catch (e) {
      const err = e instanceof SonbalError
        ? { cause: e.cause, error: e.message, ...(e.extra.next_steps ? { next_steps: e.extra.next_steps } : {}) }
        : { cause: "plugin_error", error: `save failed: ${errorText(e)}` };
      return { ...env, save_error: err };
    }
  }

  /**
   * Saving for an attached session: nothing is written on the hub. The redacted answer goes to the session's own PC as a
   * `save_file` job; the PC writes it with its own save rules and answers with the file summary. Throws SonbalError.
   */
  private async saveOnPc(env: Envelope, name: string, rows: { data: unknown; main: ReadonlyArray<string | number> | null }, t: ToolCtx): Promise<SaveResult | TextSaveResult> {
    const { ext } = checkSaveFormat(name);
    // A text answer is checked here too, so the PC is not asked for a file that cannot be written.
    checkSaveData(ext, rows.data);
    // The PC saves what it is given with no path hint: a csv or ndjson gets the rows themselves.
    const rowList = rows.main !== null && ext !== ".json" ? getAt(rows.data, [...rows.main]) : undefined;
    const body = this.core.redactor.redact(JSON.stringify(Array.isArray(rowList) ? rowList : (rows.data ?? null)));
    const r = await saveOnSessionPc(this.core, t.session, { name, ext, text: body }, SAVE_JOB_DEADLINE_MS);
    this.core.log.info(`save: ${typeof env.audit_id === "string" ? `audit ${env.audit_id}` : "call"} written on PC "${r.pc}"`);
    return r.result as SaveResult | TextSaveResult;
  }

  /** One batch item's answer written to its own file: the answer with its data replaced by the file summary (or save_error). */
  async saveItem(env: Envelope, name: string, t: ToolCtx): Promise<Envelope> {
    if (!env.ok) return env;
    const refused = this.refuseSave(name, t);
    if (refused !== undefined) return refused;
    const main = (env as { [MAIN_OF]?: ReadonlyArray<string | number> })[MAIN_OF];
    return this.save(env, { save: name } as ViewOptions, main, t);
  }

  /** The unrendered envelope (view options are accepted and dropped). Used by ctx.use. */
  async run(name: string, args: Record<string, unknown>, t: ToolCtx): Promise<Envelope> {
    return (await this.exec(name, args, t)).env;
  }

  /** The unrendered envelope and the view options given with it; `use` returns withView(env, view). */
  async runWithView(name: string, args: Record<string, unknown>, t: ToolCtx): Promise<{ env: Envelope; view: ViewOptions }> {
    return this.exec(name, args, t);
  }

  /** Whether a tool is read-only, found by name like `use` does (exposed or not); undefined when there is no such tool. */
  /** A batch item cut to max characters as an answer of its own would be: whole rows, with page or truncated saying so. */
  itemPart(item: Record<string, unknown>, max: number): Record<string, unknown> {
    // An item has lost its endpoint, by which a provider's list is known: its sums are wanted most where rows are left out.
    const { endpoint, ...rest } = JSON.parse(render({ endpoint: "item", ...pickedRows(item) } as unknown as Envelope, { max_chars: max }, this.core.redactor)) as Record<string, unknown>;
    return endpoint === "item" ? rest : { endpoint, ...rest };
  }

  connectorDef(id: string): ConnectorDef | undefined { return this.core.registry.get(id)?.def; }

  /** The arguments that bring the rest of a read's rows for a where, when that is a few pages more; undefined when nothing is to do. */
  forWhere(name: string, env: Envelope, where: unknown, args: Record<string, unknown>): Record<string, unknown> | undefined {
    const id = this.resolve(name)?.connector;
    const more = id === undefined || args.all !== undefined ? undefined : restForWhere(env, where, args, this.core.registry.get(id)?.def.paginate);
    return more === undefined ? undefined : { ...args, all: true, max_pages: more.max };
  }

  /** A document answer (read_url's) cut to one part, redacted like a rendered answer: batch holds it among others. */
  documentPart(env: Envelope, view: Pick<ViewOptions, "offset" | "max_chars"> & { whole?: boolean }): Envelope {
    return documentPart(env, view, this.core.redactor);
  }

  /**
   * Why a scoped session may not make this call (design 2026-12-20-token-scope), else undefined: outside the scope, or
   * over its calls a minute (a call that passes is counted). batch, use and sequence pass; their inner calls come here
   * one by one.
   */
  private scopeRefusal(name: string, target: Target, args: unknown, t: ToolCtx): Envelope | undefined {
    const scope = t.session.scope?.get();
    if (scope === undefined) return undefined;
    const blocked = scope.deny !== undefined ? denyBlocks(scope.deny, name, args, target) : scopeBlocks(scope, name, args, target.readOnly);
    if (scope.deny === undefined && blocked === undefined && (name === "describe" || name === "find")) {
      const c = isRecord(args) && typeof args.connector === "string" ? args.connector : undefined;
      if (name === "describe" && c !== undefined && !this.scopeConnectors(scope).has(c)) {
        return fail(`this token may not describe ${c}: it is outside the token's scope; nothing was read`, "token_scope", {
          blocked: { tool: name, connector: c }, next_steps: [SCOPE_STEP],
        });
      }
    }
    if (blocked !== undefined) {
      const { reason, ...what } = blocked;
      return fail(`${reason}; nothing was sent`, "token_scope", { blocked: what, next_steps: [SCOPE_STEP] });
    }
    if (scope.per_minute !== undefined && !SCOPE_WRAPPERS.has(name)) {
      const r = this.scopeCalls.take(t.session.scope!.key, scope.per_minute, this.core.clock.now());
      if (!r.ok) {
        return fail(`this token may make ${scope.per_minute} calls a minute and has made them; nothing was sent`, "rate_limited", {
          retry_in_s: r.retry_in_s, blocked: { tool: name, per_minute: scope.per_minute },
        });
      }
    }
    return undefined;
  }

  /**
   * find for a scoped token: only the connectors, tools and API functions in its scope (other connectors' names and
   * key status stay unseen). A search answers a list of matches; find("") a list of connectors with categories.
   */
  private scopeFind(env: Envelope, scope: ParsedScope): Envelope {
    const deny = scope.deny;
    const allowed = deny === undefined ? this.scopeConnectors(scope) : undefined;
    const reach = { has: (c: string): boolean => (deny === undefined ? allowed!.has(c) : !deny.connectors.has(c)) };
    const usable = (tool: string): boolean => {
      if (deny === undefined) return scope.tools.has(tool);
      const target = this.resolve(tool);
      return target !== undefined && denyBlocks(deny, tool, {}, target) === undefined;
    };
    const keep = (r: unknown): boolean => {
      if (!isRecord(r)) return false;
      const c = typeof r.connector === "string" ? r.connector : typeof r.id === "string" ? r.id.split(":")[0]! : undefined;
      if (r.type === "tool") return typeof r.id === "string" && usable(r.id);
      return deny !== undefined ? c === undefined || reach.has(c) : c !== undefined && reach.has(c) && r.type !== "map";
    };
    const onlyTools = (r: unknown): unknown => (isRecord(r) && Array.isArray(r.tools) ? { ...r, tools: r.tools.filter((x) => typeof x === "string" && usable(x)) } : r);
    if (Array.isArray(env.data)) return { ...env, data: env.data.filter(keep).map(onlyTools) };
    if (isRecord(env.data) && Array.isArray(env.data.list)) {
      const list = env.data.list.filter((r) => isRecord(r) && typeof r.id === "string" && reach.has(r.id))
        .map((r) => ({ ...(r as Record<string, unknown>), tools: ((r as { tools?: unknown }).tools as unknown[] | undefined ?? []).filter((x) => typeof x === "string" && usable(x)) }));
      if (deny !== undefined) return { ...env, data: { ...env.data, ...(typeof env.data.connectors === "number" ? { connectors: list.length } : {}), list } };
      return { ...env, data: { connectors: list.length, list, notes: ["This token has a scope: only the connectors and tools it may use are listed."] } };
    }
    return env;
  }

  /** The connectors a scope reaches (its get rules', and its connector tools'). */
  private scopeConnectors(scope: ParsedScope): Set<string> {
    return scopeConnectors(scope, (tool) => this.resolve(tool)?.connector);
  }

  /** What a scope's rules are checked against on this hub (its tools and their read-only flag, its connectors). */
  scopeKnown(): ScopeKnown {
    return {
      tool: (n) => { const r = this.readOnlyOf(n); return r === undefined ? undefined : { readOnly: r }; },
      connector: (id) => this.core.registry.get(id) !== undefined,
    };
  }

  /** One of Sonbal's own tools (align, batch ...), which belong to no connector. */
  own(name: string): Pick<ToolSpec, "name" | "description" | "input" | "readOnly"> | undefined {
    return this.specs.get(name);
  }

  readOnlyOf(name: string): boolean | undefined {
    return this.resolve(name)?.readOnly;
  }

  private describe(name: string, description: string, input: Record<string, InputField>, readOnly: boolean): Tool {
    return { name, description, inputSchema: toJsonSchema(input), annotations: { readOnlyHint: readOnly }, ...sizeMeta(input) };
  }

  /** An external MCP tool as listed: the server's schema with the extras the toolset adds (view options) as more properties. */
  private describeSchema(name: string, description: string, schema: object, extras: Record<string, InputField>, readOnly: boolean): Tool {
    const added = (toJsonSchema(extras) as { properties?: Record<string, object> }).properties ?? {};
    const own = schema as { type?: string; properties?: Record<string, object> };
    const inputSchema = { ...own, type: "object" as const, properties: { ...added, ...(own.properties ?? {}) } };
    return { name, description, inputSchema, annotations: { readOnlyHint: readOnly }, ...sizeMeta(extras) };
  }

  private resolve(called: string): Target | undefined {
    const name = bareName(called);
    const spec = this.specs.get(name);
    if (spec) {
      const never = NEVER_AUDITED[name] ?? [];
      return {
        input: spec.input, extras: this.viewKeys.get(name) ?? [], readOnly: spec.readOnly, effect: spec.readOnly ? "read" : "admin",
        auditArgs: (spec.auditArgs ?? []).filter((a) => !never.includes(a)), description: spec.description,
        ...(spec.pageByCallResult === true ? { pageByCallResult: true } : {}), ...(spec.columns !== undefined ? { columns: spec.columns } : {}),
        invoke: (args, extras, t) => spec.handler(args, spec.view ? { ...t, view: pick(extras, VIEW_KEYS) as ViewOptions } : t),
      };
    }
    const now = RENAMED[name] ?? name, e = this.core.registry.exposedTools().find((x) => x.name === now);
    return e ? this.connectorTarget(e.name, e.id, e.tool) : this.remoteTarget(name);
  }

  /**
   * A hub: a tool of an attached PC's MCP server (design 7 section 7). Its own schema plus `node` (which PC) and the
   * view options; the call goes to that PC and never moves to another one.
   */
  private remoteTarget(name: string): Target | undefined {
    const hub = this.core.hubMcp;
    const all = hub?.candidates(name) ?? [];
    if (!hub || all.length === 0) return undefined;
    const first = all[0]!;
    const own = new Set(schemaProperties(first.inputSchema));
    const added: Record<string, InputField> = {
      ...Object.fromEntries(Object.entries(VIEW_INPUT).filter(([k]) => !own.has(k) && (first.effect === "read" || k !== "offset"))),
      ...(own.has("node") ? {} : { node: { type: "string", description: `Which PC runs it: ${all.map((x) => x.node.name).join(", ")}. Default: the one this session last used, else the most recently active.` } }),
    };
    return {
      input: added, extras: Object.keys(added), readOnly: first.effect === "read", effect: first.effect, auditArgs: [...own, "node"],
      connector: first.connector, schema: first.inputSchema, description: first.description,
      pagesRefused: `${name} is a tool of an MCP server on a PC; all and max_pages do not apply; nothing was sent.`,
      invoke: (args, extras, t) => hub.call({
        session: t.session.info, ...(t.progress !== undefined ? { progress: t.progress } : {}), ...(t.call !== undefined ? { signal: t.call.signal } : {}),
      }, name, args, typeof extras.node === "string" ? extras.node : undefined),
    };
  }

  /**
   * A connector tool: its own input plus `account` and the view options. These names are reserved (the connector
   * format rejects them in tool inputs), so they always mean the same thing. A tool that is not a read gets no
   * `offset`: paging it would send the request again.
   */
  private connectorTarget(name: string, id: string, toolName: string): Target | undefined {
    const c = this.core.registry.get(id);
    const tool: ConnectorTool | undefined = c?.module.tools && Object.hasOwn(c.module.tools, toolName) ? c.module.tools[toolName] : undefined;
    if (!c || !tool) return undefined;
    const effect = tool.effect ?? "read";
    if (tool.mcp !== undefined) return this.mcpTarget(name, id, tool, effect);
    const added: Record<string, InputField> = { ...CONNECTOR_EXTRAS };
    if (effect !== "read") delete added.offset;
    // all and max_pages only where they can work, so other tools' schemas stay short; given anyway, a read answers without them and says so, a write is refused.
    let pagesRefused: string | undefined;
    let noPages: string | undefined;
    if (effect === "read" && c.def.paginate === undefined) noPages = `all had no effect: this is ${id}'s answer to one request. If the tool has an argument for the page or the number of rows, use it for more.`;
    else if (effect !== "read") pagesRefused = `${name} is a ${effect} tool; all and max_pages fetch pages of reads only; nothing was sent.`;
    if (pagesRefused !== undefined || noPages !== undefined) for (const k of PAGES_KEYS) delete added[k];
    const own = Object.fromEntries(Object.entries(tool.input ?? {}).filter(([k]) => !RESERVED_INPUT_NAMES.includes(k)));
    return {
      input: { ...own, ...added }, extras: Object.keys(added), readOnly: effect === "read", effect, auditArgs: [], connector: id, ...(tool.names ? { names: tool.names } : {}),
      description: `${c.def.title}: ${tool.description}`,
      ...(pagesRefused !== undefined ? { pagesRefused } : {}), ...(noPages !== undefined ? { noPages } : {}),
      invoke: (args, extras, t) => {
        let account = typeof extras.account === "string" ? extras.account : undefined;
        if (tool.account_as !== undefined && account !== undefined && args[tool.account_as] === undefined && !PROFILE_PATTERN.test(account)) {
          args = { ...args, [tool.account_as]: account };
          account = undefined;
        }
        const ctx = this.core.pipeline.context(id, account, {
          tool: name, session: t.session.info, mode: effect === "read" ? "get" : "send", resent: t.resent, ...(t.via !== undefined ? { via: t.via } : {}),
          ...(t.pages !== undefined ? { pages: t.pages } : {}), ...(t.progress !== undefined ? { progress: t.progress } : {}), ...callOption(t),
        });
        return tool.handler(args, ctx);
      },
    };
  }

  /**
   * An external MCP tool (design 7 section 5.3): the server's JSON Schema, plus the view options (no account: an MCP
   * server has no profiles; no offset for a write) except names the schema uses itself, where the server's meaning wins.
   */
  private mcpTarget(name: string, id: string, tool: ConnectorTool, effect: Effect): Target {
    const info = tool.mcp!;
    const own = new Set(schemaProperties(info.schema));
    const added: Record<string, InputField> = Object.fromEntries(Object.entries(VIEW_INPUT).filter(([k]) => !own.has(k) && (effect === "read" || k !== "offset")));
    const def = this.core.registry.get(id)!.def;
    return {
      input: added, extras: Object.keys(added), readOnly: effect === "read", effect, auditArgs: [...own], connector: id, schema: info.schema,
      description: `${def.title}: ${tool.description}`,
      pagesRefused: `${name} is a tool of an external MCP server (${id}); all and max_pages do not apply; nothing was sent.`,
      invoke: (args, _extras, t) => {
        const entry = this.core.mcpCatalog.get(id)?.tools.find((x) => x.name === info.tool);
        if (!entry) throw new SonbalError("unreachable", `${id} no longer offers ${info.tool}; its tool list changed`, { next_steps: [`describe("${id}")`] });
        const denied = t.session.info.denies?.({ connector: id, path: "/", effect });
        if (denied !== undefined) throw new SonbalError("token_scope", `${denied}; nothing was sent`);
        return runMcpTool(this.core, def, entry, args, {
          session: t.session.info, resent: t.resent, ...(t.sequenceId !== undefined ? { inSequence: true } : {}),
          ...(t.progress !== undefined ? { progress: t.progress } : {}), ...(t.call !== undefined ? { signal: t.call.signal } : {}),
        });
      },
    };
  }

  /** The extras checked as toolset inputs, the rest against the server's schema. */
  private checkMcpArgs(target: Target, args: unknown): { ok: true; value: Record<string, unknown> } | { ok: false; errors: string[] } {
    if (args !== undefined && args !== null && (typeof args !== "object" || Array.isArray(args))) return { ok: false, errors: ["arguments must be an object"] };
    const all = (args ?? {}) as Record<string, unknown>;
    const extras: Record<string, unknown> = {}, rest: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(all)) (target.extras.includes(k) ? extras : rest)[k] = v;
    const ex = validateInput(target.input, extras);
    let own = checkArgs(target.schema!, rest);
    if (!own.ok) {
      const typed = inSchemaTypes(target.schema!, rest), again = checkArgs(target.schema!, typed);
      if (again.ok) { Object.assign(rest, typed); own = again; }
    }
    // A name the tool does not have is dropped by most servers without a word: told here, before anything is sent.
    const odd = own.ok && strangers(target.schema!, rest).length > 0;
    const errors = [...(ex.ok ? [] : ex.errors), ...(own.ok && !odd ? [] : [...(own.ok ? [] : own.errors), takes(target.schema!, rest)].filter(Boolean))];
    return errors.length ? { ok: false, errors } : { ok: true, value: { ...rest, ...(ex.ok ? ex.value : {}) } };
  }

  /** Why `name` is not a tool when it is an external MCP tool the definition excludes; undefined otherwise. */
  private excludedReason(name: string): string | undefined {
    for (const c of this.core.registry.list()) {
      if (c.def.kind !== "mcp" || !name.startsWith(`${c.def.id}_`) || !c.def.exclude?.length) continue;
      const tool = c.def.exclude.find((t) => [`${c.def.id}_${t}`, t].some((p) => wildcard(p.replace(/[^A-Za-z0-9_*-]/g, "_")).test(name)));
      if (tool !== undefined) return `${name} is excluded by ${c.def.id}'s definition (exclude: ${tool}); it is not offered.`;
    }
    return undefined;
  }

  private async exec(called: string, given: unknown, outer: ToolCtx): Promise<{ env: Envelope; view: ViewOptions }> {
    const name = bareName(called);
    // A caller without a settle list (run without one): this call's list is let go once it is audited.
    const t: ToolCtx = outer.settle === undefined ? { ...outer, settle: [] } : outer;
    try {
      return await this.execWith(name, given, t);
    } finally {
      if (outer.settle === undefined) settleCall(t.settle);
    }
  }

  private async execWith(name: string, given: unknown, t: ToolCtx): Promise<{ env: Envelope; view: ViewOptions }> {
    const started = Date.now();
    const rec = new PhaseRecorder();
    let env: Envelope;
    let view: ViewOptions = {};
    let target: Target | undefined;
    let audited: Record<string, unknown> = {};
    let args = given;
    let scopeEnv: Envelope | undefined;
    try {
      if (t.session.incompatible === undefined) target = this.resolve(name);
      // A server whose list failed (a phone whose app was off) has no tools here: ask it again before saying there is no such tool.
      const away = t.session.incompatible === undefined && !target ? this.core.registry.list().find((c) => c.def.kind === "mcp" && name.startsWith(`${c.def.id}_`))?.def.id : undefined;
      const list = away !== undefined ? await this.core.mcpCatalog.asked(away) : undefined;
      if (away !== undefined) target = this.resolve(name);
      // A hub-local MCP tool and a PC's of the same name: `node` names the PC's.
      if (target?.schema !== undefined && !Object.hasOwn(target.input, "node") && isRecord(args) && typeof args.node === "string") target = this.remoteTarget(name) ?? target;
      if (target) args = dropAllFalse(target.connector === undefined ? properNames(this.core, name, args, target.input) : args, target.input);
      if (target?.columns !== undefined) args = underColumns(args, target.input, target.columns);
      if (t.session.incompatible !== undefined) {
        env = fail(t.session.incompatible, "bad_request");
      } else if (!target && this.excludedReason(name) !== undefined) {
        env = fail(this.excludedReason(name)!, "bad_request");
      } else if (!target && this.core.hubMcp?.refusal(name) !== undefined) {
        env = fail(this.core.hubMcp.refusal(name)!, "blocked_by_policy");
      } else if (!target && list?.error !== undefined && list.tools.length === 0) {
        env = fail(`${name} cannot run: ${list.error}`, this.core.registry.usable(away!) ? "unreachable" : "not_configured", {
          next_steps: [this.core.registry.usable(away!) ? this.core.registry.get(away!)?.def.when_down ?? `describe("${away!}") says what it needs; then call ${name} again.` : `secret_request("${away!}") asks the user for the keys.`],
        });
      } else if (!target) {
        // A guessed name mostly has the connector right: say what that connector has.
        const near = this.core.registry.exposedTools().filter((x) => name.startsWith(`${x.id}_`)).map((x) => x.name);
        const like = nearest(name, [...this.specs.keys(), ...this.core.registry.exposedTools().map((x) => x.name)]);
        env = fail(`Unknown tool "${name}". ${like.length > 0 ? `Did you mean ${like.join(" or ")}? ` : ""}${near.length > 0 ? `That connector's tools: ${near.slice(0, 40).join(", ")}${near.length > 40 ? ", ..." : ""}; describe(connector) has their inputs, and get(connector, path) reaches the rest of its API.` : 'Use find("<keywords>") to search connectors and tools, then describe(connector) for its tools.'}`, "bad_request", {
          next_steps: [`find("${name}")`],
        });
      } else if ((scopeEnv = this.scopeRefusal(name, target, args, t)) !== undefined) {
        // A scoped personal token (design 2026-12-20-token-scope): refused before anything runs, recorded below.
        audited = scrub(name, pick(args, target.auditArgs));
        env = scopeEnv;
      } else if (t.mode === "get" && !target.readOnly && !FOLLOWS_MODE.has(name)) {
        env = fail(`Tool ${name} is not read-only, and ${t.via ?? "the caller"} ran it from a read-only call; it was not run.`, "bad_request", {
          next_steps: [`Call ${name} directly, or from a tool declared as a write.`],
        });
      } else if (target.pagesRefused !== undefined && PAGES_KEYS.some((k) => isRecord(args) && args[k] !== undefined)) {
        env = fail(target.pagesRefused, "bad_request", {
          next_steps: [`Call ${name} without all and max_pages${target.connector !== undefined ? `; page with its own arguments (describe("${target.connector}"))` : ""}.`],
        });
      } else {
        audited = scrub(name, pick(args, target.auditArgs));
        // Paging options on a tool that does not list them (find, describe, help, use) are not an error: a read-only
        // tool takes them as its view, and use hands them to the tool it runs (inside args, whose own win). They stay
        // out of these tools' schemas to keep the tool list short.
        let loose: Record<string, unknown> = {};
        const tg = target;
        let onePage: string | undefined;
        if (tg.noPages !== undefined && isRecord(args) && PAGES_KEYS.some((k) => Object.hasOwn(args as object, k) && !Object.hasOwn(tg.input, k))) {
          onePage = tg.noPages;
          args = Object.fromEntries(Object.entries(args).filter(([k]) => !(PAGES_KEYS as readonly string[]).includes(k)));
        }
        if (tg.schema === undefined && tg.connector === undefined && isRecord(args)) {
          const given = args;
          // A tool that changes something takes only the options that shape its answer: offset would run it again, save
          // writes a file the tool does not expect.
          const allowed = tg.readOnly || name === "use" ? VIEW_KEYS : SHAPE_KEYS;
          const keys = allowed.filter((k) => given[k] !== undefined && !Object.hasOwn(tg.input, k));
          if (keys.length > 0) {
            // Not in the tool's schema, a client may send them as text: '["a","b"]', "a,b", '{"k":1}', "500".
            loose = Object.fromEntries(keys.map((k) => [k, looseValue(k, given[k])]));
            const rest = Object.fromEntries(Object.entries(given).filter(([k]) => !keys.includes(k)));
            if (name === "use") {
              args = { ...rest, args: { ...loose, ...(isRecord(rest.args) ? rest.args : {}) } };
              loose = {};
            } else args = rest;
          }
        }
        args = underOwnNames(args, target.names, target.input);
        let noCount: string | undefined, taken: string | undefined;
        if (target.readOnly && target.schema === undefined) {
          const asGiven = args;
          args = inTheirCase(underNearName(args, target.input), target.input);
          taken = takenAs(asGiven, args);
          if (target.connector !== undefined) ({ args, dropped: noCount } = withoutRowCount(args, target.input));
        }
        if (target.readOnly && target.schema !== undefined && isRecord(args)) { const asGiven = args; args = inSchemaNames(target.schema, asGiven, target.extras); taken = takenAs(asGiven, args); }
        const v = target.schema !== undefined ? this.checkMcpArgs(target, args) : validateInput(target.input, args);
        if (!v.ok) {
          env = fail(`Invalid arguments for ${name}: ${v.errors.join("; ")}.`, "bad_request", {
            next_steps: [
              target.connector !== undefined ? `Correct the arguments as the error says and call ${name} again; ${target.schema !== undefined ? `describe("${target.connector}", "${name}") shows what each of its inputs means` : `describe("${target.connector}") lists its tools and their inputs`}.`
                : (name === "get" || name === "send") && isRecord(args) && typeof args.connector === "string" ? `describe("${args.connector}") shows that connector's paths with examples; then call ${name} again with one.`
                : `Correct the arguments as the error says and call ${name} again.`,
              FEEDBACK_HINT,
            ],
          });
        } else {
          const rest: Record<string, unknown> = {}, extras: Record<string, unknown> = {};
          for (const [k, val] of Object.entries(v.value)) (target.extras.includes(k) ? extras : rest)[k] = val;
          view = { ...(pick(loose, VIEW_KEYS) as ViewOptions), ...(pick(extras, VIEW_KEYS) as ViewOptions) };
          const pages = pagesOf(extras);
          if (typeof view.save === "string") view.save = withFormat(view.save, isText(name, rest));
          // A save that cannot work is refused before anything is sent: a write must never run and then look failed.
          const whereBad = whereProblem(view.where);
          const refused = pages.refused
            ?? (whereBad !== undefined ? fail(`${whereBad}; nothing was done.`, "bad_request", { next_steps: [`Call ${name} again with the where condition written that way.`] }) : undefined)
            ?? (view.save !== undefined ? this.refuseSave(view.save, t) : undefined);
          // all and max_pages belong to this call only: a tool it runs (use, batch items) gets its own.
          const { pages: _outer, ...own } = t;
          const runner = target;
          const whole = pages.request && runner.connector !== undefined ? pageSize(isRecord(args) ? args : {}, this.core.registry.get(runner.connector)?.def.paginate) : undefined;
          if (whole !== undefined) pages.request!.size = whole;
          let out: unknown = refused ?? await withPhases(rec, () => runner.invoke(rest, extras, pages.request ? { ...own, pages: pages.request } : own));
          const more = refused === undefined && pages.request === undefined && runner.readOnly && runner.connector !== undefined
            ? restForWhere(out, view.where, isRecord(args) ? args : {}, this.core.registry.get(runner.connector)?.def.paginate) : undefined;
          if (more !== undefined) {
            const whole = await withPhases(rec, () => runner.invoke(rest, extras, { ...own, pages: more }));
            if (isRecord(whole) && whole.ok === true) { out = withPages(whole as Envelope, more); }   // a failure on the way keeps the first answer and its note
          }
          if (out && typeof out === "object" && typeof (out as Envelope).ok === "boolean") {
            env = out as Envelope;
            const scoped = t.session.scope?.get();
            if (scoped !== undefined && name === "find" && env.ok) env = this.scopeFind(env, scoped);
            const inner = (out as { [VIEW_OF]?: ViewOptions })[VIEW_OF];
            if (inner) view = { ...inner, ...view };        // options given to this tool itself win
            if ((out as { [AS_IT_IS]?: true })[AS_IT_IS]) view = {};
            if (pages.request && refused === undefined) env = withPages(env, pages.request);
            if (taken !== undefined) env = { ...env, notes: [...(Array.isArray(env.notes) ? env.notes : []), `taken as: ${taken}`] };
            if (noCount !== undefined && env.ok) env = { ...env, notes: [...(Array.isArray(env.notes) ? env.notes : []), `${name} takes no ${noCount}: this is every row it found (where, fields and max_chars make the answer shorter)`] };
            if (onePage !== undefined && env.ok && env.pages_note === undefined) env.pages_note = onePage;   // in place, as withPages does
            if (FILTERED_TOOLS.has(name)) { const read = env; env = await timed("filter", () => this.filtered(read, t, isRecord(args) && typeof args.url === "string" ? args.url : undefined), [], rec); }
            // In the text the filter left: found before it, a count or an offset would tell of what was taken out.
            if (name === "read_url" && env.ok && isRecord(args) && typeof args.table === "string" && (view.where || view.fields) && typeof env.data === "string" && t.session.info.via !== "hub") {
              const { where, fields, ...others } = view, cut = narrowTables(env.data, where, fields, (rows, w) => filtered(rows, w) as typeof rows);
              if (cut && "unknown" in cut) env = fail(`The table has no column "${cut.unknown}". Its columns: ${cut.columns.join(", ")}.`, "bad_request", { next_steps: ["Call again with one of these names in where or fields."] });
              else if (cut) { env = { ...env, data: cut.text, notes: [...(Array.isArray(env.notes) ? env.notes : []), `${cut.kept} of the table's ${cut.of} rows fit where`] }; view = others; }
            }
            if (name === "read_url" && isRecord(args) && typeof args.search === "string" && t.session.info.via !== "hub") {
              const page = String(args.url ?? "");
              env = searched(env, args.search, view, (asked) => answeredAt(asked, page, ownTools(asked, (id) => this.core.registry.usable(id))));
            }
          } else {
            env = fail(`Tool ${name} returned no result envelope.`, "plugin_error");
          }
        }
      }
    } catch (e) {
      this.core.log.error(`tool ${name} failed: ${e instanceof Error ? e.stack ?? e.message : String(e)}`);
      env = fail(`Tool ${name} failed: ${errorText(e)}`, "plugin_error");
    }
    // Calls through the pipeline carry its audit_id already; every other call is recorded here.
    if (typeof env.audit_id !== "string") env = await this.record(name, target, audited, env, t, Date.now() - started, rec.snapshot(), { stages: rec.stages(), tried: rec.tried() });
    // What is remembered of how to work here, on the first answer of a conversation; a slip is noted. A PC asked by a hub
    // leaves it to the hub, which every AI's calls pass. After the filter: the user's own lines are not filtered (2026-12-26).
    // What a call carries (use, sequence) speaks for itself, and a batch for its items; the rooms, the memory and the filter are no work of this kind.
    const about = BROWSER_TOOL_NAMES.has(name) ? "browser" as const : target?.connector !== undefined && this.core.registry.get(target.connector)?.def.filter === "phone" ? "phone" as const : NO_LESSONS.has(name) || t.via === "batch" ? undefined : "sonbal" as const;
    if (about !== undefined && t.session.info.via !== "hub") {
      const known = recalled(this.core.memory[about], about, t.session, name, isRecord(args) ? args : {}, env);
      if (known !== undefined) env.remembered = known;
    }
    // After record (it copies the envelope): the mark survives `use`, which returns this envelope as its own.
    const nonRead = target !== undefined && !target.readOnly && !FOLLOWS_MODE.has(name);
    if (target?.pageByCallResult === true || nonRead) Object.defineProperty(env, BY_CALL, { value: true, enumerable: false, configurable: true });
    const taken = rec.snapshot();
    if (taken) Object.defineProperty(env, PHASES_OF, { value: taken, enumerable: false, configurable: true });
    return { env, view };
  }

  /** The page's text without what the user's context filter takes out; the removed sentences go to the audit record only. */
  private async filtered(env: Envelope, t: ToolCtx, asked?: string): Promise<Envelope> {
    const r = await filterAnswer(this.core, env, t.session.info, { ...(asked !== undefined ? { url: asked } : {}), ...(t.call ? { signal: t.call.signal, step: (m) => t.call?.step(m) } : {}) });
    if (r.removed.length === 0) return r.env;
    const d = (r.env as { [AUDIT_DETAIL]?: AuditDetail })[AUDIT_DETAIL];
    const url = typeof r.env.final_url === "string" ? r.env.final_url : "";
    return withAuditDetail(r.env, {
      request: d?.request ?? { method: "read", url }, ...(d?.sent !== undefined ? { sent: d.sent } : {}),
      // A forwarded call's summary holds the text's beginning as the PC read it: the filtered one takes its place.
      received: { ...(isRecord(d?.received) ? d.received : {}), ...(isRecord(d?.received) && "summary" in d.received ? { summary: String(r.env.data).slice(0, 300) } : {}), [FILTER_REMOVED]: r.removed },
    });
  }

  private async record(name: string, target: Target | undefined, args: Record<string, unknown>, env: Envelope, t: ToolCtx, elapsedMs: number, phases?: Phases, render: { stages?: Record<string, number> | undefined; tried?: string[] | undefined } = {}): Promise<Envelope> {
    const { audit, log, redactor } = this.core;
    const id = audit.newId();
    const connector = target?.connector ?? (typeof args.connector === "string" ? args.connector : undefined);
    const cause = typeof env.cause === "string" && (CAUSES as readonly string[]).includes(env.cause) ? env.cause as Cause : undefined;
    const s = t.session.info;
    const detail = (env as { [AUDIT_DETAIL]?: AuditDetail })[AUDIT_DETAIL];
    try {
      await audit.write({
        id,
        session: auditSession(s),
        tool: name,
        ...(connector !== undefined ? { connector } : {}),
        ...(t.via !== undefined ? { via: t.via } : {}),
        effect: target?.effect ?? "read",
        ...(Object.keys(args).length ? { note: `args ${JSON.stringify(args)}` } : {}),
        ...(detail ? {
          request: { method: detail.request.method, url: detail.request.url },
          bodies: { ...(detail.sent !== undefined ? { sent: detail.sent } : {}), ...(detail.received !== undefined ? { received: detail.received } : {}) },
          bodyRule: "writes" as const,
        } : {}),
        ...(t.call ? {
          call_id: t.call.id,
          ...(t.sequenceId !== undefined ? { sequence_id: t.sequenceId } : {}),
          ...(t.call.same ? { same_as: t.call.same.id } : {}),
          ...(t.call.answered ? { late: true as const } : {}),
        } : {}),
        result: {
          ok: env.ok,
          elapsed_ms: elapsedMs,
          ...(phases ? { phases } : {}), ...(render.stages ? { stages: render.stages } : {}), ...(render.tried ? { tried: render.tried } : {}),
          ...(typeof env.error === "string" ? { error: redactor.redact(env.error) } : {}),
          ...(cause !== undefined ? { cause } : {}),
        },
      });
    } catch (e) {
      log.error(`audit write failed for ${id} (tool ${name}): ${errorText(e)}`);
    }
    return withAuditId(env, id);
  }
}
