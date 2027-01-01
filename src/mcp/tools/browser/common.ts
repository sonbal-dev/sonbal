// The shared runner of the browser control tools (B2, design 5 6.3, 6.6, 6.7, 8.3 and 11): every browser tool's call
// finds its browser session by (client, session name), runs in that session's line (or at once, for the actions that
// must answer while the line is held), and answers in one envelope: the backend, the condensed events, the open
// dialogs, the hints; a failure with its cause, steps_started and events; an `ask` dialog as needs_decision at once.
import { createHash, randomBytes } from "node:crypto";
import { phases, timed } from "../../../core/phases.js";
import { BROWSER_STARTING } from "../../../node-link.js";
import type { InputField } from "../../../connectors/schema.js";
import type { Core } from "../../../core/index.js";
import { CAUSES, SonbalError, type Envelope } from "../../../core/types.js";
import { clientKey } from "../../calls/tracker.js";
import type { Session } from "../../session.js";
import { withAuditDetail, type EnvelopeImage, type ToolCtx } from "../../toolset.js";
import { SAVED_LOGIN_HINT, signInRule } from "../../../web/control/sign-in-rule.js";
import { watchNoise } from "../../../web/control/after-press.js";
import { CdpError, INVALID_PARAMS } from "../../../web/control/cdp.js";
import { probeVisibility, PROBE_MS } from "../../../web/control/diagnose.js";
import type { DialogPolicy, OpenDialog } from "../../../web/control/dialogs.js";
import { filterValue } from "../../../filter/value.js";
import { FILTER_REMOVED } from "../../../core/audit.js";
import { filterAsides } from "../../../filter/asides.js";
import { condense, hintsFor, type ControlEvent } from "../../../web/control/events.js";
import { callDetail, limitSignal, type RunningCall } from "../../../web/control/queue.js";
import { findBrowser, type FoundBrowser } from "../../../web/browser/find.js";
import { sessionId, type SessionKey } from "../../../web/control/session.js";
import type { ToolSession, ToolSessions } from "../../../web/control/tool-session.js";
import { ExtensionFailure } from "../../../web/extension/hub.js";
import { CMDS_MAX } from "../../../web/control/engines/ab-command.js";
import { RUN_ABORT_GRACE_MS } from "../../../web/control/engines/run-host.js";
import { LOGIN_LIMIT_MS, LOGIN_WAIT_MARGIN_MS, RUN_TIMEOUT_DEFAULT_S, RUN_TIMEOUT_MAX_S, WAIT_DEFAULT_S, WAIT_MAX_S } from "./limits.js";
import { ACCOUNT_AUDIT } from "../../../web/control/login.js";
import { errorText, isRecord } from "../../../core/util.js";

/** What a hub says where the user would have to see a window: its own browser has none. */
export const HUB_NO_SCREEN = "the hub's browser has no screen; turn on a PC with your browser";
export const NO_BROWSER_HERE = "this daemon has no browser to drive";
const NO_BROWSER_STEPS = [
  "Use a client on a PC with your browser, attached to the hub.",
  "browser_open shows the page to the user.",
] as const;

/** How long a "no browser installed" finding stands before the disk is looked at again. */
const FOUND_BROWSER_TTL_MS = 60_000;
const foundBrowsers = new WeakMap<object, { path: string | undefined; at: number; found: FoundBrowser | undefined }>();

/**
 * Whether the browser tools are listed: a gate runs (a local daemon, not a hub), and either an extension is paired or
 * Chrome or Edge is installed. The disk lookup is kept until web.browser.path changes (or a minute passes); the pairings
 * are read as they are, and the toolset emits `changed` (tools/list_changed) when they or the config change.
 */
export function browserAvailable(
  core: Pick<Core, "control" | "config" | "clock"> & { extension: { paired(): boolean } },
  find: (o: { configPath?: string }) => FoundBrowser | undefined = findBrowser,
): boolean {
  if (core.control === undefined) return false;
  if (core.extension.paired()) return true;
  const path = core.config.get().web.browser.path || undefined;
  const now = core.clock.now();
  let c = foundBrowsers.get(core.config);   // by config: pcCapabilities passes a fresh object each time
  if (c === undefined || c.path !== path || now - c.at >= FOUND_BROWSER_TTL_MS) {
    c = { path, at: now, found: find(path !== undefined ? { configPath: path } : {}) };
    foundBrowsers.set(core.config, c);
  }
  return c.found !== undefined;
}

/** A browser session name as the `session` argument takes it. */
export const SESSION_NAME_PATTERN = /^[A-Za-z0-9_-]{1,32}$/;
/** `timeout_ms`: the bound of each command, by default and at most. */
export const COMMAND_TIMEOUT_DEFAULT_MS = 30_000;
export const COMMAND_TIMEOUT_MAX_MS = 300_000;
/** Another connection's use of a browser session within this long makes it look shared (S10). */
export const SHARED_USE_MS = 30 * 60_000;

export const BROWSER_COMMON_INPUT: Record<string, InputField> = {
  session: {
    type: "string",
    description: "Session name (letters, digits, _ -; at most 32; default \"default\"): each has its own tabs, current tab and call line. "
      + "Sub-agents sharing one connection pass different names.",
  },
  tab: { type: "integer", description: "Tab id from this session's browser_tabs list; default its current tab." },
  on_dialog: {
    type: ["string", "object"],
    description: 'JavaScript dialogs in this call: "accept", "dismiss", {"text": "..."} (a prompt\'s answer), or "ask" '
      + "(returns needs_decision at once; answer with browser_dialog). Default: the session's policy.",
  },
  // No schema default: the audit keeps the arguments as given, and the runner applies the default.
  timeout_ms: {
    type: "integer",
    description: `Time limit per step in ms (a command or cmds line; in browser_run, each Playwright action); default ${COMMAND_TIMEOUT_DEFAULT_MS}, at most ${COMMAND_TIMEOUT_MAX_MS}.`,
  },
};

/**
 * F4: no client measured sends a conversation id in a request's `_meta`
 * (Claude Code sends only its tool-use id and the progress token; the desktop app sends none), so the default name is
 * never made from one.
 */
export const CONVERSATION_META_KEYS: readonly string[] = [];
/**
 * F4: clients whose one connection is shared by many conversations (one claude-ai and one local-agent-mode-<server>
 * connection while many desktop conversations were open). Matched against the session's client name; an entry ending
 * in "-" matches as a prefix (the desktop app appends the server's name).
 */
export const SHARED_CONNECTION_CLIENTS: readonly string[] = ["claude-ai", "local-agent-mode-"];

const shareHint = (suggested: string): string =>
  `Other conversations or connections may share this browser session's tabs: pass a session name (session: "${suggested}").`;

/**
 * What sessionKeyOf remembers between calls: per browser session, the last MCP session (connection) that used it; per
 * connection, the conversation ids it carried; and the hints already given. Entries unused for SHARED_USE_MS go (the
 * browser session itself ends after as long idle).
 */
export class LiveUse {
  readonly metaKeys: readonly string[];
  readonly sharedClients: readonly string[];
  private readonly lastUse = new Map<string, { mcp: string; at: number }>();
  private readonly connections = new Map<string, { first?: string; multi: boolean; at: number }>();
  private readonly hinted = new Map<string, number>();

  constructor(o: { metaKeys?: readonly string[]; sharedClients?: readonly string[] } = {}) {
    this.metaKeys = o.metaKeys ?? CONVERSATION_META_KEYS;
    this.sharedClients = o.sharedClients ?? SHARED_CONNECTION_CLIENTS;
  }

  /** Whether `client` is a known shared-connection client. */
  sharedClient(client: string): boolean {
    return this.sharedClients.some((c) => (c.endsWith("-") ? client.startsWith(c) : client === c));
  }

  /** Records the conversation `conv` on connection `mcp`: whether the connection has carried two conversation ids. */
  conversation(mcp: string, conv: string | undefined, now: number): boolean {
    const c = this.connections.get(mcp) ?? { multi: false, at: now };
    c.at = now;
    if (conv !== undefined) {
      if (c.first === undefined) c.first = conv;
      else if (c.first !== conv) c.multi = true;
    }
    this.connections.set(mcp, c);
    return c.multi;
  }

  /** Records that `mcp` used the browser session `key` now: the previous user, if another connection used it within SHARED_USE_MS. */
  use(key: SessionKey, mcp: string, now: number): string | undefined {
    const id = sessionId(key);
    const prev = this.lastUse.get(id);
    this.lastUse.set(id, { mcp, at: now });
    return prev !== undefined && prev.mcp !== mcp && now - prev.at <= SHARED_USE_MS ? prev.mcp : undefined;
  }

  /** True the first time `scope` asks (within SHARED_USE_MS of its last ask). */
  once(scope: string, now: number): boolean {
    const had = this.hinted.has(scope);
    this.hinted.set(scope, now);
    return !had;
  }

  /** Drops what was not used for SHARED_USE_MS. */
  prune(now: number): void {
    for (const m of [this.lastUse, this.connections] as Map<string, { at: number }>[]) {
      for (const [k, v] of m) if (now - v.at > SHARED_USE_MS) m.delete(k);
    }
    for (const [k, at] of this.hinted) if (now - at > SHARED_USE_MS) this.hinted.delete(k);
  }
}

/** The first conversation id found in `meta` under `keys` (a non-empty string or a number). */
function conversationOf(meta: Record<string, unknown> | undefined, keys: readonly string[]): string | undefined {
  if (meta === undefined) return undefined;
  for (const k of keys) {
    const v = meta[k];
    if (typeof v === "string" && v !== "") return v;
    if (typeof v === "number" && Number.isFinite(v)) return String(v);
  }
  return undefined;
}

const sha8 = (s: string): string => createHash("sha256").update(s).digest("hex").slice(0, 8);

/**
 * The browser session a call works in (design 5 6.3, J13, J23): the client is the MCP session's clientKey; the name is
 * `name` when given, else one made from the request's conversation id (`c-<8 hex of its SHA-256>`), else `default`.
 * Without a given name, the call may share its tabs with other work: then the hint (once per conversation, or once per
 * connection) asks for a name. That is so on a connection that carried two conversation ids, for a known
 * shared-connection client, and when another connection of the same client used the same browser session within 30 min.
 */
export function sessionKeyOf(s: Session, name: unknown, meta: Record<string, unknown> | undefined, live: LiveUse, now = Date.now(), forced?: SessionKey): { key: SessionKey; hint?: string } {
  // B5: a hub's call names its PC-side session itself; the hub has already given any shared-connection hint.
  if (forced !== undefined) return { key: forced };
  live.prune(now);
  const mcp = s.info.id;
  const conv = conversationOf(meta, live.metaKeys);
  const given = typeof name === "string" && name !== "" ? name : undefined;
  const key: SessionKey = { client: clientKey(s.info), name: given ?? (conv !== undefined ? `c-${sha8(conv)}` : "default") };
  const multi = live.conversation(mcp, conv, now);
  const other = live.use(key, mcp, now);
  if (given !== undefined) return { key };
  if (!multi && !live.sharedClient(s.info.client) && other === undefined) return { key };
  const scope = conv !== undefined ? `conversation ${conv}` : `connection ${mcp}`;
  if (!live.once(`${scope}|${sessionId(key)}`, now)) return { key };
  return { key, hint: shareHint(`w-${randomBytes(3).toString("hex")}`) };
}

/** One LiveUse per daemon core: the browser tools share it. */
const LIVE = new WeakMap<object, LiveUse>();
export function liveUseOf(core: Core): LiveUse {
  let l = LIVE.get(core);
  if (!l) { l = new LiveUse(); LIVE.set(core, l); }
  return l;
}

/** The hosts whose site-rule tips a browser session was told, per session (once per session and host). */
const TOLD = new WeakMap<object, Set<string>>();

/**
 * The tip of the site rule for the host the call's tab is on (7.1.1): `Tips for <host>: <recipes>`, the first time this
 * session's call finds its tab there. Nothing when the tab has no web address or no rule gives recipes.
 */
function recipeHint(core: Core, ts: ToolSession, tab: number | undefined): string | undefined {
  const id = tab ?? ts.current();
  const url = id === undefined ? undefined : ts.session.owned().find((x) => x.tabId === id)?.url;
  if (url === undefined) return undefined;
  let u: URL;
  try { u = new URL(url); } catch { return undefined; }
  if (u.protocol !== "http:" && u.protocol !== "https:") return undefined;
  const recipes = core.webRules.matchBrowser(u)?.rule.browser?.recipes;
  if (recipes === undefined || recipes === "") return undefined;
  let told = TOLD.get(ts.session);
  if (told === undefined) { told = new Set(); TOLD.set(ts.session, told); }
  const host = u.hostname.toLowerCase();
  if (told.has(host)) return undefined;
  told.add(host);
  return `Tips for ${host}: ${recipes}`;
}

/** The calls that answered needs_decision and wait for a dialog's answer, per tool session: dialog id to call id. */
const ASKED = new WeakMap<ToolSession, Map<string, string>>();
function rememberAsk(ts: ToolSession, dialogId: string, callId: string): void {
  let m = ASKED.get(ts);
  if (m === undefined) { m = new Map(); ASKED.set(ts, m); }
  m.set(dialogId, callId);
}
/** The call (the top-level one, for a step of a sequence) that answered needs_decision for this dialog and waits on its answer. */
export function askingCall(ts: ToolSession, dialogId: string): string | undefined {
  return ASKED.get(ts)?.get(dialogId);
}

export interface BrowserCallCtx {
  ts: ToolSession;
  /** The tab the call acts on: the resolved one (needsTab), else the `tab` given, if any. */
  tab?: number;
  running: RunningCall;
  /** When the call's limit (limitMs) is spent, on the session's clock (epoch ms). */
  deadline: number;
  t: ToolCtx;
  /** on_dialog "code" was given (browser_run only, P14): the code answers dialogs itself; no call policy is set. */
  onDialogCode?: true;
}

export interface BrowserResult {
  data: unknown;
  images?: EnvelopeImage[];
  hints?: string[];
  /** Steps the answer suggests (status: check before sending again). */
  next_steps?: string[];
  note?: string;
  /**
   * `data` is a text paged like a document (read_url's character paging, page.next_offset); these envelope fields go
   * before it (browser: the command it is the output of).
   */
  doc?: Record<string, unknown>;
  /** What the audit record keeps instead of the defaults (the tab's address, the arguments as given, a summary of data). */
  audit?: { url?: string; sent?: unknown; received?: unknown };
}

export interface BrowserCallOptions {
  /** What the line and status show for the call (the tool's name, or "browser: <command>"); also the audit's method. */
  label: string;
  /** true: in the session's line; false: at once (status, events, list, end, reset, dialog answers). */
  line: boolean;
  /** The call acts on one tab: it is resolved (the session's current tab when none is given) before `fn` runs. */
  needsTab: boolean;
  /** With needsTab: the call opens a page itself, so a session without a tab gets an empty one. */
  opensPage?: () => boolean;
  /** The call names an address: opens it in a new tab (now current) that the call then acts on; needs no session beforehand. */
  openFirst?: (x: BrowserCallCtx) => Promise<{ tab: number; hint?: string }>;
  /** The call's whole limit (status shows it); `timeout_ms` when not given. A tool of n commands passes n × timeout_ms. */
  limitMs?: number;
  /** on_dialog "code" is accepted (browser_run, P14); refused with bad_request elsewhere. */
  dialogCode?: boolean;
  /**
   * The call needs a session that exists (browser_tabs end, status, events, list, reset and the tab actions, browser_shot,
   * browser_dialog): without one nothing is opened, so no browser is started, and the call answers with this result (or
   * the error it throws, noSessionError) instead of running `fn`.
   */
  whenMissing?: () => BrowserResult;
  /**
   * The tool's own arguments, checked before anything is opened or waited for (I1): what it throws (bad_request) is the
   * answer, with no session opened and no browser started, so "nothing was done" holds.
   */
  check?: () => void;
}

/** What a call that needs a session says when there is none: the step that starts one. */
export const NO_SESSION_STEP = "browser_tabs new <url> opens a tab and starts the session.";
/** The failure of a call that needs a session when there is none (nothing is opened, no browser started). */
export function noSessionError(what: string): SonbalError {
  return new SonbalError("bad_request", `there is no browser session yet (none was started, or it ended), so ${what} has nothing to work on; nothing was done.`, {
    next_steps: [NO_SESSION_STEP],
  });
}

/**
 * A mistyped session name reads as "no session": the same app's open ones are named, so the call goes on in the right one.
 * Only the caller's own, and only those given a name: one made for another conversation (c-…) is that conversation's.
 */
function namingOpen(e: unknown, key: SessionKey, tools: ToolSessions): unknown {
  if (!(e instanceof SonbalError) || !e.message.startsWith("there is no browser session yet")) return e;
  const names = tools.list().map((ts) => ts.session.key).filter((k) => k.client === key.client && k.name !== key.name && !/^c-[0-9a-f]{8}$/.test(k.name)).map((k) => k.name).slice(0, 5);
  if (names.length === 0) return e;
  return new SonbalError("bad_request", `there is no browser session "${key.name}"; nothing was done. Open now: ${names.map((n) => `"${n}"`).join(", ")}.`, {
    next_steps: [`If you meant one of those, call again with session: "${names[0]!}".`, NO_SESSION_STEP],
  });
}

/**
 * The limit of a browser call as its tool computes it, from the tool's name and arguments alone (the hub's job deadline
 * is this plus the grace). A value the tool would refuse falls back to the default: the PC refuses the call itself.
 */
export function callLimitMs(tool: string, args: Record<string, unknown>): number {
  const whole = (v: unknown, min: number, max: number): number | undefined => (typeof v === "number" && Number.isInteger(v) && v >= min && v <= max ? v : undefined);
  const most = (v: unknown, max: number): number | undefined => { const n = whole(v, 1, Number.MAX_SAFE_INTEGER); return n === undefined ? undefined : Math.min(n, max); };
  const per = most(args.timeout_ms, COMMAND_TIMEOUT_MAX_MS) ?? COMMAND_TIMEOUT_DEFAULT_MS;
  const more = Array.isArray(args.then) ? Math.min(args.then.length, 8) : 0;   // THEN_MAX of then.ts
  if (tool === "browser") {
    const n = Array.isArray(args.cmds) ? Math.min(Math.max(args.cmds.length, 1), CMDS_MAX) : args.cmd === undefined && more > 0 ? 0 : 1;
    return (n + more) * per;
  }
  if (tool === "browser_run") return (most(args.timeout_s, RUN_TIMEOUT_MAX_S) ?? RUN_TIMEOUT_DEFAULT_S) * 1000 + RUN_ABORT_GRACE_MS;
  if (tool === "browser_login") {
    if (args.wait === true) {
      const s = typeof args.timeout_s === "number" && Number.isFinite(args.timeout_s) && args.timeout_s >= 1 && args.timeout_s <= WAIT_MAX_S ? args.timeout_s : WAIT_DEFAULT_S;
      return s * 1000 + LOGIN_WAIT_MARGIN_MS;
    }
    return whole(args.timeout_ms, 1, COMMAND_TIMEOUT_MAX_MS) ?? LOGIN_LIMIT_MS;
  }
  return (1 + more) * per;
}

/**
 * A browser tool's arguments as its audit record keeps them: `browser_login`'s account is held as a secret, so it is
 * recorded as given, never as typed. The local tool and the hub's forwarded call both audit this.
 */
export function auditArgsOf(tool: string, a: Record<string, unknown>): Record<string, unknown> {
  return tool === "browser_login" && a.account !== undefined ? { ...a, account: ACCOUNT_AUDIT } : a;
}

/** The common arguments, checked: the name, the tab, the call's dialog policy and the command bound. */
interface CommonArgs { session?: string; tab?: number; onDialog?: DialogPolicy; onDialogCode?: true; timeoutMs: number; hint?: string }

const bad = (message: string, next?: string[]): SonbalError => new SonbalError("bad_request", `${message}; nothing was done.`, next ? { next_steps: next } : {});

function commonArgs(a: Record<string, unknown>, o: BrowserCallOptions): CommonArgs {
  const out: CommonArgs = { timeoutMs: COMMAND_TIMEOUT_DEFAULT_MS };
  if (a.session !== undefined) {
    if (typeof a.session !== "string" || !SESSION_NAME_PATTERN.test(a.session)) {
      throw bad(`session must be 1 to 32 letters, digits, _ or - (got ${JSON.stringify(a.session)})`);
    }
    out.session = a.session;
  }
  if (a.tab !== undefined) {
    if (typeof a.tab !== "number" || !Number.isInteger(a.tab) || a.tab < 0) throw bad(`tab must be a tab number (got ${JSON.stringify(a.tab)})`, ["browser_tabs list shows the session's tabs."]);
    out.tab = a.tab;
  }
  const d = a.on_dialog;
  if (d !== undefined) {
    if (d === "accept" || d === "dismiss" || d === "ask") out.onDialog = d;
    else if (d === "code") {
      if (o.dialogCode !== true) throw bad('on_dialog "code" works with browser_run only (its code answers the dialogs)', ['Pass "accept", "dismiss", "ask" or {"text": "..."}.']);
      out.onDialogCode = true;
    } else if (isRecord(d) && typeof d.text === "string" && Object.keys(d).length === 1) out.onDialog = { text: d.text };
    else throw bad(`on_dialog must be "accept", "dismiss", "ask" or {"text": "..."} (got ${JSON.stringify(d)})`);
  }
  if (a.timeout_ms !== undefined) {
    const t = a.timeout_ms;
    if (typeof t !== "number" || !Number.isInteger(t) || t < 1) {
      throw bad(`timeout_ms must be a whole number of ms from 1 to ${COMMAND_TIMEOUT_MAX_MS} (got ${JSON.stringify(t)})`);
    }
    out.timeoutMs = Math.min(t, COMMAND_TIMEOUT_MAX_MS);
    if (t > COMMAND_TIMEOUT_MAX_MS) out.hint = `timeout_ms ${t} was taken as ${COMMAND_TIMEOUT_MAX_MS}, the most a step gets`;
  }
  return out;
}

/** An open dialog as the answers show it. */
export function dialogOf(d: OpenDialog): Record<string, unknown> {
  return { dialog_id: d.id, tab: d.tab, type: d.type, message: d.message, frame: d.frameUrl };
}

/** The R2 sentence (design 5 R2): what a hidden window does to code that left focus emulation. */
export const HIDDEN_NOTE = "the window is covered or minimized (visibilityState: hidden); if your code turned focus emulation off or opened its own CDP session, clicks and hovers can stall there";

/** An address the browser refused as one (Page.navigate's "Cannot navigate to invalid URL"). */
const INVALID_URL = /invalid url/i;
/** A target, session or tab the browser no longer has. */
const GONE = /no (?:target|session|tab|page) with (?:the )?given id|session with given id not found|target closed|not attached|no tab with id/i;
const ADDRESS_STEP = "Check the address: a full URL with its scheme (https://...), then call again.";
const STATUS_STEP = "browser_tabs status shows the session's tabs and the link to the browser.";

/**
 * A browser's own error answer to a command (code and text), when `e` is one: a CdpError without a cause (the dedicated
 * window), or the extension's cdp_error, whose text is the protocol's error as JSON ({"code":-32000,"message":"..."}) or
 * the message alone. The pipe and the extension answer the same through it (I4).
 */
function browserAnswerOf(e: unknown): { code?: number; message: string } | undefined {
  if (e instanceof CdpError) return e.data?.cause === undefined ? { code: e.code, message: e.message } : undefined;
  if (!(e instanceof ExtensionFailure) || e.extensionCause !== "cdp_error") return undefined;
  try {
    const j: unknown = JSON.parse(e.message);
    if (isRecord(j) && typeof j.message === "string") return { ...(typeof j.code === "number" ? { code: j.code } : {}), message: j.message };
  } catch { /* the text is the message itself */ }
  return { message: e.message };
}

/**
 * The error a browser tool answers with (P3, I4), as a SonbalError: a SonbalError as it is; a CdpError with data.cause
 * with that cause; the browser's own answer to a command of Sonbal's (no engine ran) by its meaning: an invalid address or
 * parameters bad_request, a gone target tab_not_owned (the session no longer holds `tab`) or unreachable, anything else
 * upstream_error; and only what is none of these (an engine's failure) engine_failed. `ts` and `tab` tell a tab the
 * session let go of from one that went away.
 */
export function toolError(e: unknown, ts?: ToolSession, tab?: number): SonbalError {
  const answer = browserAnswerOf(e);
  if (answer !== undefined) {
    const { code, message } = answer;
    if (INVALID_URL.test(message)) return new SonbalError("bad_request", message, { next_steps: [ADDRESS_STEP] });
    if (GONE.test(message)) {
      if (ts !== undefined && tab !== undefined && !ts.session.owns(tab)) {
        return new SonbalError("tab_not_owned", message, { next_steps: [`tab ${tab} is no longer this session's: browser_tabs list shows the session's tabs.`] });
      }
      return new SonbalError("unreachable", message, { next_steps: [STATUS_STEP] });
    }
    if (code === INVALID_PARAMS) return new SonbalError("bad_request", message, { next_steps: ["Check the call's arguments, then call again."] });
    return new SonbalError("upstream_error", message, { next_steps: [STATUS_STEP] });
  }
  if (e instanceof SonbalError) return e;
  if (e instanceof CdpError && e.data?.cause !== undefined && (CAUSES as readonly string[]).includes(e.data.cause)) return new SonbalError(e.data.cause, e.message);
  return new SonbalError("engine_failed", errorText(e));
}

const hostOfTab = (ts: ToolSession, tab: number): string => {
  try { return new URL(ts.session.owned().find((x) => x.tabId === tab)?.url ?? "").hostname; } catch { return ""; }
};

/** The audit's short form of an answer: the error, or the start of the data. Redacted before it is cut: half a value no longer matches. */
const SUMMARY_CHARS = 300;
function summaryOf(core: Core, env: Envelope): string {
  if (!env.ok) return core.redactor.redact(`${String(env.cause)}: ${String(env.error ?? "")}`).slice(0, SUMMARY_CHARS);
  let text: string;
  try { text = typeof env.data === "string" ? env.data : JSON.stringify(env.data) ?? ""; } catch { text = String(env.data); }
  return core.redactor.redact(text).slice(0, SUMMARY_CHARS);
}

/**
 * The session `open` gives, unless it is still opening at `startBy` (B5 M4, a hub job's start limit): then the call fails
 * not_executed and the open goes on (the next call finds the session, or the open's own failure).
 */
async function openBy(open: Promise<ToolSession>, startBy: number | undefined): Promise<ToolSession> {
  if (startBy === undefined) return open;
  const began = Date.now();
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      // Still opening in the background: a failure of it is the next call's, never unhandled.
      open.catch(() => undefined);
      reject(new SonbalError("not_executed", `${BROWSER_STARTING} after ${Math.max(1, Math.round((Date.now() - began) / 1000))} s, so the call did not start; nothing was done.`, {
        next_steps: ["It keeps starting: send the call again in a moment."],
      }));
    }, Math.max(0, startBy - began));
  });
  try { return await Promise.race([open, late]); } finally { clearTimeout(timer); }
}

/**
 * Runs one browser tool call (see the file head). It opens the tool session (starting the user's browser reports its
 * progress on the call), touches it (engine traffic never does), and runs `fn` in the session's line (`line: true`) or
 * at once. Every engine_failed carries the tab's visibility, probed inside the call while it still holds the line. The
 * answer carries an audit detail: the tab's address, the arguments as given, a summary and the events.
 */
export async function runBrowserCall(core: Core, t: ToolCtx, a: Record<string, unknown>, o: BrowserCallOptions, fn: (x: BrowserCallCtx) => Promise<BrowserResult>): Promise<Envelope> {
  let ts: ToolSession | undefined;
  let tab: number | undefined;
  let result: BrowserResult | undefined;
  let startSeq = 0;
  let ran = false;
  let visibility: { state: string; tab?: number } | undefined;
  const lead: string[] = [];
  let env: Envelope;
  // Taken now: the session's line may run this call's work from the previous call's async context.
  const rec = phases();
  let queuedAt: number | undefined;
  /** A call without a settle list (no toolset around it): the session's values are let go when this runner returns. */
  let unpinLater: (() => void) | undefined;
  // As the page's words stand in an answer: without the command line's quoting.
  const asked = [a.cmd, ...(Array.isArray(a.cmds) ? a.cmds : [])].filter((c): c is string => typeof c === "string").join("\n");
  const clean = (e: Envelope): Promise<void> => filterBeside(core, ts, tab, e, o.label === "browser_run" || /\beval\b/.test(asked), asked);
  try {
    const args = commonArgs(a, o);
    o.check?.();
    const tools = core.browserTools;
    // A hub routes a session's call to an attached PC before it gets here (B5); only its own browser runs through this runner.
    if (!tools) throw new SonbalError("no_browser", NO_BROWSER_HERE, { next_steps: [...NO_BROWSER_STEPS] });
    const { key, hint } = sessionKeyOf(t.session, args.session, t.meta, liveUseOf(core), Date.now(), t.browserKey);
    // A session kept from before a daemon restart is not missing: the call opens it, which takes its tabs back (FC-15).
    if (o.whenMissing !== undefined && o.openFirst === undefined && o.opensPage?.() !== true && tools.get(key) === undefined && !tools.kept(key)) {
      try { result = o.whenMissing(); } catch (e) { throw namingOpen(e, key, tools); }
      const missing: Envelope = {
        ok: true, data: result.data, hints: [...(result.hints ?? [])],
        ...(result.note !== undefined ? { note: result.note } : {}),
        ...(result.next_steps !== undefined ? { next_steps: result.next_steps } : {}),
      };
      return withAuditDetail(missing, {
        request: { method: o.label, url: "" }, sent: a, received: { summary: summaryOf(core, missing), browser_events: [] },
      });
    }
    const opened = await timed("browser_start", () => openBy(tools.open(key, t.call), t.startBy), [], rec);
    ts = opened;
    // B3 M6: the session's masked values last until this call's answer is rendered, even if the session ends meanwhile.
    const unpin = opened.secrets.pin();
    if (t.settle !== undefined) t.settle.push(unpin);
    else unpinLater = unpin;
    const s = opened.session;
    s.touch();
    lead.push(...s.takeNotes());
    if (hint !== undefined) lead.push(hint);
    if (args.hint !== undefined) lead.push(args.hint);
    startSeq = s.events.last;
    const limitMs = o.limitMs ?? args.timeoutMs;
    // The last guard (Gap 15): what the page autofilled is held before the answer is rendered, within the call's limit.
    const guardAutofill = (running: RunningCall, deadline: number): Promise<void> =>
      opened.autofill.probeWithin(tab ?? opened.current(), { signal: running.signal, leftMs: deadline - s.clock.now() });
    const work = async (running: RunningCall): Promise<BrowserResult> => {
      ran = true;
      if (queuedAt !== undefined) rec.add("session_wait", performance.now() - queuedAt);
      const deadline = s.clock.now() + limitMs;
      try {
        // Quiet mode (B4): a tab that is quiet now (an engine's navigation into a quiet site, a changed config) is entered before the call acts.
        await opened.quiet.sweep();
        if (o.openFirst !== undefined) {
          const first = await o.openFirst({ ts: opened, running, deadline, t });
          tab = first.tab;
          if (first.hint !== undefined) lead.push(first.hint);
        } else if (o.needsTab) {
          // Code that opens its own page needs no tab beforehand.
          if (o.opensPage?.() === true && args.tab === undefined && s.ownedTabs().length === 0) opened.use((await s.openTab("about:blank")).tabId);
          const r = opened.resolveTab(args.tab);
          tab = r.tab;
          if (r.hint !== undefined) lead.push(r.hint);
        } else tab = args.tab;
        // What the user's rules take out is gone from the page before the call looks at it.
        if (tab !== undefined) await timed("filter", () => s.erase(tab!), [], rec);
        const done = await timed(o.label === "browser_run" ? "code" : "engine",
          () => fn({ ts: opened, ...(tab !== undefined ? { tab } : {}), running, deadline, t, ...(args.onDialogCode ? { onDialogCode: true as const } : {}) }), [], rec);
        // The last guard (Gap 15): what the page autofilled is held before the answer is rendered.
        await guardAutofill(running, deadline);
        const at = tab ?? opened.current(), host = o.label === "browser_login" || at === undefined ? "" : hostOfTab(opened, at);
        // Until the next call: what the page changes by itself is no answer to the press that comes then.
        if (at !== undefined && core.config.get().browser.tell_changes && !opened.quiet.isQuiet(at) && s.live) void watchNoise(opened, at);
        if (at !== undefined && host !== "" && signInRule(core, host) !== "never" && await opened.autofill.signInWaits(at, host)) lead.push(SAVED_LOGIN_HINT);
        return done;
      } catch (e) {
        // Mapped while the tab's ownership is as the failure left it (I4).
        const err = toolError(e, opened, tab);
        // In the call, so focus emulation is still on as the line set it (P4: code that turned it off reads hidden).
        if (err.cause === "engine_failed") {
          const probed = tab ?? opened.current();
          visibility = { state: await visibilityOf(opened, probed), ...(probed !== undefined ? { tab: probed } : {}) };
        }
        // A failure's text may quote what the page autofilled (a script that threw a field's value): held before it renders.
        await guardAutofill(running, deadline);
        throw err;
      }
    };
    if (o.line) {
      queuedAt = performance.now();
      const outcome = await opened.queue.run(t.call, {
        label: o.label, ...(args.tab !== undefined ? { tab: args.tab } : {}), ...(args.onDialog !== undefined ? { onDialog: args.onDialog } : {}), limitMs,
      }, work);
      if (outcome.state === "needs_decision") {
        const d = outcome.dialog;
        const asked: Envelope = {
          ok: false, cause: "needs_decision",
          error: `a ${d.type} dialog in tab ${d.tab} waits for your answer; the call goes on once it is answered`,
          dialog: dialogOf(d), browser_events: condense(outcome.events),
          ask_timeout_s: Math.round(core.config.get().browser.dialogs.ask_timeout_ms / 1000),
          next_steps: ["browser_dialog answer {dialog_id, accept}"],
        };
        await clean(asked);
        // Without a call handle (the CLI) the question is the answer; the work goes on in the line (P3).
        if (t.answerNow === undefined) env = asked;
        else {
          if (t.answerNow(asked) && t.call !== undefined) rememberAsk(opened, d.id, t.call.id);
          result = await outcome.pending;
          env = success(core, t, opened, result, lead, s.events.since(startSeq), s.dialogs.open(), tab);
        }
      } else {
        result = outcome.value;
        env = success(core, t, opened, result, lead, outcome.events, outcome.open_dialogs, tab);
      }
    } else {
      // At once too, the call's limit ends its waits (m1).
      const limit = limitSignal(limitMs);
      const running: RunningCall = {
        id: t.call?.id ?? `run_${randomBytes(6).toString("hex")}`,
        ...(args.tab !== undefined ? { tab: args.tab } : {}),
        signal: AbortSignal.any([...(t.call ? [t.call.signal] : []), s.endSignal, limit.signal]),
        step: (text) => { try { t.call?.step(text); } catch { /* the tracker reports its own failures */ } },
      };
      try {
        result = await work(running);
      } finally {
        limit.clear();
      }
      env = success(core, t, opened, result, lead, s.events.since(startSeq), s.dialogs.open(), tab);
    }
  } catch (e) {
    env = failure(e, { ts, ran, startSeq, ...(visibility !== undefined ? { visibility } : {}), lead });
  }
  const at = tab ?? ts?.current();
  await clean(env);
  const url = result?.audit?.url ?? (tab !== undefined ? ts?.session.owned().find((x) => x.tabId === tab)?.url : undefined) ?? "";
  // While the AI thinks about its next command, the page is judged already.
  const now = ts?.session.live === true ? ts.current() ?? tab : undefined;
  if (now !== undefined) ts!.session.eraseAhead(now);
  if (unpinLater !== undefined) queueMicrotask(unpinLater);
  const removed = ts?.session.takeFiltered() ?? [];
  return withAuditDetail(env, {
    request: { method: o.label, url },
    sent: result?.audit?.sent ?? a,
    received: { summary: result?.audit?.received ?? summaryOf(core, env), browser_events: Array.isArray(env.browser_events) ? env.browser_events : [], ...(removed.length > 0 ? { [FILTER_REMOVED]: removed } : {}) },
  });
}

/** What a command or script read from the tab's page, without what the user's context filter takes out. */
export async function filterRead(x: BrowserCallCtx, tab: number | undefined, value: unknown): Promise<{ value: unknown; failed?: string }> {
  const run = tab === undefined ? undefined : x.ts.session.textFilter(tab, x.running.signal);
  if (run === undefined) return { value };
  x.running.step("applying the context filter");
  return filterValue(value, run, { links: x.ts.session.filterCover?.links === true });
}

/** The refusal of the AI's own code on a page the user's context filter holds for (filters.cover.scripts: block). */
export function refuseCode(x: BrowserCallCtx, tab: number | undefined): void {
  if (tab === undefined || !x.ts.session.codeBlocked(tab)) return;
  throw new SonbalError("blocked_by_policy", "the user switched code of your own (eval, browser_run, wait --fn) off on this page; nothing was run.", {
    next_steps: ["Use the browser tool's commands instead: snapshot -i, get text <selector>, find, click, fill, scroll. browser_read gives the page as text."],
  });
}

/** Tab titles, dialog texts and the page's words in a failure, without what the user's context filter takes out. */
async function filterBeside(core: Core, ts: ToolSession | undefined, tab: number | undefined, env: Envelope, code: boolean, asked: string): Promise<void> {
  if (ts === undefined || core.filter === undefined) return;
  const s = ts.session;
  const url = s.owned().find((t) => t.tabId === (tab ?? ts.current()))?.url ?? "";
  const failed = await filterAsides(env, url, (at) => {
    const run = s.filterAt(at);
    return run === undefined ? undefined : { key: core.filter.textRules(at).map((r) => r.name).join("\n"), run };
  }, { code, asked });
  if (failed !== undefined) env.hints = [...(Array.isArray(env.hints) ? env.hints as unknown[] : []), failed];
}

/** The answer of a call that did its work. */
function success(core: Core, t: ToolCtx, ts: ToolSession, r: BrowserResult, lead: string[], events: ControlEvent[], dialogs: OpenDialog[], tab: number | undefined): Envelope {
  const browserEvents = condense(events);
  const hints = [
    ...lead, ...hintsFor(events, core.config.get().browser),
    ...(t.call?.same !== undefined ? [t.call.same.hint] : []),
    ...(r.hints ?? []),
    // The site rule's tips come after the tool's own (P30).
    ...[recipeHint(core, ts, tab)].filter((h): h is string => h !== undefined),
  ];
  return {
    ok: true, ...(r.doc !== undefined ? { ...r.doc, paging: "chars" } : {}), data: r.data, browser: ts.session.backend.label,
    ...(browserEvents.length > 0 ? { browser_events: browserEvents } : {}),
    ...(dialogs.length > 0 ? { open_dialogs: dialogs.map(dialogOf) } : {}),
    hints,
    ...(r.note !== undefined ? { note: r.note } : {}),
    ...(r.next_steps !== undefined && r.next_steps.length > 0 ? { next_steps: r.next_steps } : {}),
    ...(r.images !== undefined && r.images.length > 0 ? { _images: r.images } : {}),
  };
}

/**
 * The answer of a call that failed (design 5 11): its cause (P3), error and next steps, what it had done
 * (steps_started) and the session's events since it began. A call the session's end took out of the line before it began
 * is not_executed (P11). Every engine_failed carries the tab's visibility and whether retrying may help.
 */
function failure(e: unknown, c: { ts?: ToolSession; ran: boolean; startSeq: number; visibility?: { state: string; tab?: number }; lead: string[] }): Envelope {
  const detail = callDetail(e);
  const events = detail?.browser_events ?? (c.ts !== undefined ? condense(c.ts.session.events.since(c.startSeq)) : []);
  const steps = { browser_events: events, steps_started: detail?.steps_started ?? [], ...(detail?.steps_more !== undefined ? { steps_more: detail.steps_more } : {}) };
  const hints = [...c.lead];
  if (!c.ran && c.ts !== undefined && c.ts.session.endSignal.aborted) {
    return {
      ok: false, cause: "not_executed", error: `browser session ${c.ts.session.key.name} ended before the call started; nothing was done.`,
      next_steps: ["It is safe to send this call again: it opens the session anew."], ...steps, ...(hints.length > 0 ? { hints } : {}),
    };
  }
  const err = toolError(e, c.ts);
  const cause = err.cause;
  const extra: Record<string, unknown> = { ...err.extra };
  const next = Array.isArray(extra.next_steps) ? [...extra.next_steps as string[]] : [];
  delete extra.next_steps;
  // A failure may carry hints of its own (the commands of a cmds list before the failed one): after the lead ones.
  if (Array.isArray(extra.hints)) hints.push(...(extra.hints as unknown[]).filter((h): h is string => typeof h === "string"));
  delete extra.hints;
  if (cause === "engine_failed") {
    const state = c.visibility?.state ?? "unknown";
    extra.visibility_state = state;
    extra.retry = typeof extra.retry === "boolean" ? extra.retry : true;
    next.push("browser_tabs reset restarts this session's engines; the tabs stay.", "browser_tabs status shows the session's line, tabs and engines.");
    if (state === "hidden") {
      if (c.visibility?.tab !== undefined) next.push(`Send the call again; only if the tab is hidden again: browser_tabs show ${c.visibility.tab} (it comes in front of what the user is doing).`);
      hints.push(HIDDEN_NOTE);
    }
  }
  return {
    ok: false, error: err.message, cause, ...extra, next_steps: next, ...steps, ...(hints.length > 0 ? { hints } : {}),
  };
}

/**
 * The tab's document.visibilityState for an engine_failed (S3), probed for at most PROBE_MS; "unknown" without a tab,
 * with no answer, or where probing would wait on a dialog or touch a guarded page.
 */
async function visibilityOf(ts: ToolSession, tab: number | undefined): Promise<string> {
  const s = ts.session;
  if (tab === undefined || !s.live || !s.owns(tab) || s.dialogs.blockFor(tab) !== undefined || s.guardError(tab) !== undefined) return "unknown";
  try {
    const p = await probeVisibility(s, tab, PROBE_MS);
    return "state" in p && p.state !== undefined ? p.state : "unknown";
  } catch {
    return "unknown";
  }
}
