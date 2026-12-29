// The pass-through relay (B1, design 5 6.2 and 6.4): one ClientConn per CDP client connection of a browser session.
// Browser-level commands go to emulate.ts; everything else passes through to the tab's root session or to a child
// session (OOPIF, worker) as it is, so an engine that starts using a new command needs no change here.
//
// Each client holds its own root sessionId per tab (`scope.tabSession`); child sessionIds are Chrome's. One relay per
// scope (`relayOf`) hears the backend once, keeps what a second client must be told (execution contexts, children) and
// fans every event of an attached tab out to each client under that client's own id. A user's tab is never heard.
import { drawn } from "./still-tab.js";
import { randomBytes } from "node:crypto";
import type { RawData, WebSocket } from "ws";
import { SonbalError } from "../../core/types.js";
import {
  CdpError, INTERNAL_ERROR, INVALID_PARAMS, INVALID_REQUEST, PARSE_ERROR, SERVER_ERROR, SESSION_NOT_FOUND,
  type CdpCommand, type ClientState, type SeparateSession,
} from "./cdp.js";
import { browserLevel, clearOwnedCookies, countMethod, ownedSites, type BrowserScope } from "./emulate.js";
import { registrableDomain } from "../login-hosts.js";
import { withBuiltins } from "./page-builtins.js";
import type { BackendEvent } from "./types.js";

/** `chrome.debugger` stops answering a DOM read deeper than about 90 levels (design 5 6.2): deeper ones are cut to this. */
export const DOM_DEPTH_MAX = 90;
/** What Playwright and Stagehand take as "ask a shallower tree and fill it in", answered when a clamped read was cut. */
export const CBOR_STACK_ERROR = "CBOR: stack limit exceeded";
/** A client whose unsent bytes pass this is closed (1013): one slow client must not hold the daemon's memory. */
export const CLIENT_BUFFER_MAX = 64 * 1024 * 1024;
/** The extension link carries at most a 4 MiB frame: a larger command is refused here, not cut. */
export const COMMAND_MAX_BYTES = 4 * 1024 * 1024;
/** The close code and reason a slow client gets. */
export const SLOW_CLOSE = { code: 1013, reason: "client too slow" } as const;
/** A slow client's socket is dropped this long after its close, so the buffer it holds is freed. */
export const SLOW_TERMINATE_MS = 1000;

/**
 * The stages a command passes before it reaches the backend, in this order (F29): a command refused by one stage reaches
 * no later stage, so a refused command is never recorded as a step. The relay's own session check (the client holds the
 * session, the scope owns its tab) runs before all of them.
 */
export const SEND_STAGES = ["ownership", "guards", "dialogs", "steps"] as const;
export type SendStage = (typeof SEND_STAGES)[number];

/** One command as the stages see it. */
export interface SendContext {
  /** The tab the command acts on; undefined for `Target.createTarget` (no tab yet). */
  tabId: number | undefined;
  /** The child session (OOPIF, worker) it goes to; absent for the tab's root session and the browser level. */
  child?: string;
  /** The ClientConn it came from. */
  clientId: string;
  method: string;
  /** The params as they will be sent (a clamped depth, a forced auto-attach). */
  params: Record<string, unknown>;
  /** The guards held the command this long before it went, and why (a warning pass, F4): the call's steps record it. */
  held?: { ms: number; why: string };
  /** The Fetch owner of a client's separate session on the tab (G1), where it is not the client itself. */
  fetchOwner?: string;
}
/** A hook throws (a CdpError or a SonbalError) to refuse a command; it may wait by returning a promise. */
export type SendHook = (c: SendContext) => void | Promise<void>;

/** Browser-level commands that read or write the user's browser state (permissions, windows, downloads, cookies). */
const USER_STATE_METHODS: ReadonlySet<string> = new Set(["Browser.grantPermissions", "Browser.resetPermissions", "Browser.setWindowBounds", "Browser.setDownloadBehavior"]);
const TOUCHES_USER_STATE = (method: string): boolean => USER_STATE_METHODS.has(method) || method.startsWith("Storage.");

/** The browser-level commands that act on a tab: they pass the stages too, so a step records them and a guard can refuse them. */
export const STAGED_BROWSER_METHODS: ReadonlySet<string> = new Set(["Target.createTarget", "Target.closeTarget", "Target.activateTarget"]);

type Params = Record<string, unknown>;
const isObj = (v: unknown): v is Params => typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * What a page session (a tab's root session, or one of its child sessions) may send of the methods that reach past its own
 * page (final review C1, C2). The browser route has its list in the emulation: browserLevel answers every browser-level
 * command (only the session's own tabs; an unknown one is counted in `unemulated`), and STAGED_BROWSER_METHODS pass the
 * stages first. A method a page route does not name here passes to the tab's session as it is.
 * - `pass`: sent as it is (the relay may still rewrite it: setAutoAttach, detachFromTarget);
 * - `refuse`: answered blocked_by_policy, counted in the scope's `refused`, never sent;
 * - `browser`: answered by the browser-level emulation, as on the browser session (Browser.close a no-op, the session's
 *   own windows, Storage cookies through the owned tabs and clearCookies for their sites only);
 * - `owned_cookies`: only the owned tabs' sites' cookies are deleted (Task 8 ruling: the profile's other sign-ins stay);
 * - `own_target`: only without a targetId, or for the tab's own target or one of its child sessions';
 * - `owned_site`: sent only when the origin it names (`origin`) is on a site one of the session's tabs is on.
 */
export type PageRule =
  | { kind: "pass" } | { kind: "refuse" } | { kind: "browser" } | { kind: "owned_cookies" } | { kind: "own_target" }
  | { kind: "owned_site"; origin: (p: Params) => unknown };

const PASS: PageRule = { kind: "pass" };
const REFUSE: PageRule = { kind: "refuse" };
const BROWSER: PageRule = { kind: "browser" };
const field = (v: unknown, k: string): unknown => (isObj(v) ? v[k] : undefined);
/** The origin a serialized storage key starts with ("https://a.test/" or "https://a.test/^0https://b.test"). */
const storageKeyOrigin = (key: unknown): unknown => (typeof key === "string" ? key.split("^")[0] : undefined);
const site = (origin: (p: Params) => unknown): PageRule => ({ kind: "owned_site", origin });
const byOrigin = site((p) => p.origin);
const byOwner = site((p) => p.ownerOrigin);
const byStorageKey = site((p) => storageKeyOrigin(p.storageKey));
const byDatabase = site((p) => p.securityOrigin ?? storageKeyOrigin(p.storageKey) ?? storageKeyOrigin(field(p.storageBucket, "storageKey")));
const byStorageId = site((p) => field(p.storageId, "securityOrigin") ?? storageKeyOrigin(field(p.storageId, "storageKey")));
/** A cache id is "<storage key>|<cache name>". */
const byCacheId = site((p) => (typeof p.cacheId === "string" ? storageKeyOrigin(p.cacheId.split("|")[0]) : undefined));

/** The page route's named methods; the rest of each domain in PAGE_DOMAINS, anything else passes. */
const PAGE_METHODS: Readonly<Record<string, PageRule>> = {
  // Target: what engines send on their pages (the relay rewrites the first two for the client only).
  "Target.setAutoAttach": PASS,
  "Target.detachFromTarget": PASS,
  "Target.getTargetInfo": { kind: "own_target" },
  // Cookies and storage of every site (C1).
  "Network.clearBrowserCookies": { kind: "owned_cookies" },
  "Network.clearBrowserCache": REFUSE,
  "Storage.getCookies": BROWSER,
  "Storage.setCookies": BROWSER,
  "Storage.clearCookies": BROWSER,
  "Storage.clearDataForOrigin": byOrigin,
  "Storage.clearDataForStorageKey": byStorageKey,
  "Storage.overrideQuotaForOrigin": byOrigin,
  "Storage.deleteStorageBucket": site((p) => storageKeyOrigin(field(p.bucket, "storageKey"))),
  "Storage.clearSharedStorageEntries": byOwner,
  "Storage.deleteSharedStorageEntry": byOwner,
  "Storage.setSharedStorageEntry": byOwner,
  "Storage.resetSharedStorageBudget": byOwner,
  "IndexedDB.deleteDatabase": byDatabase,
  "IndexedDB.clearObjectStore": byDatabase,
  "IndexedDB.deleteObjectStoreEntries": byDatabase,
  "DOMStorage.clear": byStorageId,
  "DOMStorage.removeDOMStorageItem": byStorageId,
  "DOMStorage.setDOMStorageItem": byStorageId,
  "CacheStorage.deleteCache": byCacheId,
  "CacheStorage.deleteEntry": byCacheId,
};
/** Storage reads and debugging switches that change no site's data. */
const STORAGE_READ = /^Storage\.(?:get|track|untrack)[A-Z]|^Storage\.set\w*Tracking$/;

/** The page route's rule of a method. `Target.*` beyond PAGE_METHODS reaches other targets (C2), `Storage.*` the profile. */
function pageMethodRule(method: string): PageRule {
  const named = PAGE_METHODS[method];
  if (named) return named;
  if (method.startsWith("Target.")) return REFUSE;
  if (method.startsWith("Browser.")) return BROWSER;
  if (method.startsWith("Storage.")) return STORAGE_READ.test(method) ? PASS : REFUSE;
  return PASS;
}

/** The rules of the two page routes (one list for both: a child session reaches no further than its tab). */
export const PAGE_SESSION_RULES: { readonly tab: (method: string) => PageRule; readonly child: (method: string) => PageRule } = {
  tab: pageMethodRule,
  child: pageMethodRule,
};

const pageRefusal = (method: string, why: string): CdpError =>
  new CdpError(SERVER_ERROR, `'${method}' is not allowed on a page session: ${why}`, { cause: "blocked_by_policy" });
const REACHES_PAST = "it reaches past the session's own tabs (other targets, other sites' data or the whole browser)";
const OTHER_SITE = "it names a site none of the session's tabs is on";

/**
 * What the session gives the relay: the dialog tracker, the steps and the guards (Tasks 13, 15, 16) plug in here. A
 * running call's steps are the commands that reach the "steps" stage (queue.ts); a refused command never does.
 */
export interface RelayHooks {
  /**
   * Runs before a command goes to the backend (and before a STAGED_BROWSER_METHODS command is emulated); a throw refuses
   * it. A session implements it with a SendPipeline.
   */
  beforeSend(c: SendContext): void | Promise<void>;
  /** Every backend event of the scope, once (a cdp event only for an owned tab), before the clients hear it. */
  onEvent(e: BackendEvent): void;
  /**
   * A root-session dialog event (Page.javascriptDialogOpening or Closed) of a tab the scope does not own: a pop-up's arm
   * can see its load dialog before the tab joins the session. No client hears it.
   */
  onUnownedDialog?(e: Extract<BackendEvent, { kind: "cdp" }>): void;
  /** Every well-formed command a client sends, before it is routed (a session counts it as work). */
  onCommand?(c: { clientId: string; method: string }): void;
  /** Whether the gate trace is on (browser.trace); off or absent, a command is not timed or measured for it. */
  tracing?(): boolean;
  /** One command of a client, answered (a result or an error): what the gate trace keeps (trace.ts). The session redacts it. */
  onTrace?(r: TraceInput): void;
  /**
   * A command that passed the stages failed in the backend: answers the error the client gets instead (or `e` itself), at
   * once or once a promise settles. The guards read "Cannot attach to this target" as a warning page here (Task 16).
   */
  onSendError?(c: SendContext, e: unknown): unknown;
  /** A command that passed the stages was answered by the browser (a result, or an error the browser itself gave). */
  onAnswered?(c: SendContext): void;
  /** Whether an event of an owned tab may reach the clients (a tab on a blocked local file shows them nothing of its page). */
  deliverable?(tabId: number, sessionId: string | undefined, method: string): boolean;
  /**
   * Whether one client hears an event the clients may see (P8: a paused request goes only to the client whose Fetch
   * pattern matched). Absent, or a throw: every client hears it.
   */
  deliverTo?(clientId: string, tabId: number, sessionId: string | undefined, method: string, params: Record<string, unknown>): boolean;
  /**
   * A Fetch.enable or Fetch.disable on a tab's root session, after the stages (P8): the session merges it with the other
   * owners' patterns instead of sending it as it is. Absent: it is sent as it is.
   */
  fetchCommand?(tabId: number, clientId: string, method: string, params: Record<string, unknown>): Promise<unknown>;
  /** The failure every call of the session gets while the user paused it, else undefined. */
  pausedError?(): Error | undefined;
  /**
   * A client's connection closed (once per client): what the session kept for it (its focus emulation) goes. Also called
   * with a separate session's Fetch owner id (`<client id>#<session id>`, G1) when that session goes.
   */
  onClientGone?(clientId: string): void;
}

/** A command as the trace sees it, before redaction: the session's Trace makes the record of it. */
export interface TraceInput {
  client: string; engine?: string; route: "browser" | "tab" | "child"; tab?: number; method: string; params: unknown; ms: number; answer_bytes: number; error?: string;
}

const isThenable = (v: unknown): v is PromiseLike<void> => typeof (v as { then?: unknown } | undefined)?.then === "function";

/** The `beforeSend` hooks of a session by stage. With synchronous hooks only, `run` is synchronous too. */
export class SendPipeline {
  private hooks: { stage: number; seq: number; hook: SendHook }[] = [];
  private seq = 0;

  /** Adds a hook to a stage (after the stage's earlier hooks); the function returned removes it. */
  add(stage: SendStage, hook: SendHook): () => void {
    const entry = { stage: SEND_STAGES.indexOf(stage), seq: this.seq++, hook };
    this.hooks = [...this.hooks, entry].sort((a, b) => a.stage - b.stage || a.seq - b.seq);
    return () => { this.hooks = this.hooks.filter((h) => h !== entry); };
  }

  run(c: SendContext): void | Promise<void> {
    const hooks = this.hooks;
    for (let i = 0; i < hooks.length; i++) {
      const r = hooks[i]!.hook(c);
      if (isThenable(r)) return (async () => { await r; for (const h of hooks.slice(i + 1)) await h.hook(c); })();
    }
  }
}


const DEPTH_METHODS = new Set(["DOM.getDocument", "DOM.describeNode", "DOM.requestChildNodes"]);
/** The DOM reads whose answer holds the tree (requestChildNodes answers {} and sends the nodes as events). */
const TREE_ANSWERS: Record<string, string> = { "DOM.getDocument": "root", "DOM.describeNode": "node" };

/** A DOM read asking for the whole subtree (-1) or more than DOM_DEPTH_MAX levels is sent with DOM_DEPTH_MAX. */
export function clampDepth(method: string, params: Params): { params: Params; clamped: boolean } {
  if (!DEPTH_METHODS.has(method)) return { params, clamped: false };
  const d = params.depth;
  if (d === -1 || (typeof d === "number" && d > DOM_DEPTH_MAX)) return { params: { ...params, depth: DOM_DEPTH_MAX }, clamped: true };
  return { params, clamped: false };
}

/**
 * True when a node `depth` levels below `node` has more children (`childNodeCount`) than the answer carries: the tree was
 * cut there. Chrome builds a pierced frame document and a shadow root at their host's own depth, so they count as that level.
 */
export function truncatedAt(node: unknown, depth: number): boolean {
  if (!isObj(node)) return false;
  const children = Array.isArray(node.children) ? node.children : [];
  if (depth <= 0) {
    const count = typeof node.childNodeCount === "number" ? node.childNodeCount : 0;
    if (count > children.length) return true;
  } else if (children.some((c) => truncatedAt(c, depth - 1))) return true;
  if (truncatedAt(node.contentDocument, depth)) return true;
  return Array.isArray(node.shadowRoots) && node.shadowRoots.some((s) => truncatedAt(s, depth));
}

/** The wire form of a refusal's cause: CDP's `data` is a string (Chrome's own type), and Sonbal's clients read `sonbal`. */
export interface WireError { code: number; message: string; data?: string; sonbal?: { cause: string } }

/**
 * The error answer of a failure: a CdpError as it is, a SonbalError with its cause, anything else without its text. The
 * cause goes in `data` as a string (CDP's type: a strict client such as agent-browser cannot read an object there,
 * Task 17's smoke) and, for Sonbal's own code, in `sonbal: {cause}` beside it.
 */
export function errorOf(e: unknown): WireError {
  const caused = (code: number, message: string, cause: string | undefined): WireError =>
    ({ code, message, ...(cause !== undefined ? { data: cause, sonbal: { cause } } : {}) });
  if (e instanceof CdpError) return caused(e.code, e.message, e.data?.cause);
  if (e instanceof SonbalError) return caused(SERVER_ERROR, e.message, e.cause);
  return { code: INTERNAL_ERROR, message: "Internal error" };
}

const sessionNotFound = (): CdpError => new CdpError(SESSION_NOT_FOUND, "Session with given id not found", { cause: "tab_not_owned" });
const tooLarge = (): CdpError => new CdpError(SERVER_ERROR, "the command is too large (over 4 MiB)");

/** The key of a session's execution contexts: the tab, and the child sessionId ("" for the root). */
const ctxKey = (tabId: number, child: string | undefined): string => `${tabId}/${child ?? ""}`;
/** The key of the contexts a client's separate session (G1) on a tab was told of. */
const separateKey = (tabId: number, sessionId: string): string => `${tabId}/@${sessionId}`;

interface Child { parent: string | undefined; params: Params }
interface TabState {
  /** Chrome's child sessions of the tab, from `Target.attachedToTarget` (`parent` undefined: the root's). */
  children: Map<string, Child>;
}

/**
 * The relay of one scope (a browser session): it hears the backend once for all the scope's clients and keeps, per tab,
 * the children and execution contexts a later client is told of. It lives until `endRelay` (the session's end).
 */
export class ScopeRelay {
  private readonly conns = new Set<ClientConn>();
  private readonly tabs = new Map<number, TabState>();
  /** Execution contexts by ctxKey, by id. */
  private readonly contexts = new Map<string, Map<number, unknown>>();
  /** Who waits for a session's `DOM.setChildNodes` (a clamped requestChildNodes), by ctxKey. */
  private readonly childNodeWatchers = new Map<string, Set<(p: Params) => void>>();
  private readonly off: () => void;

  constructor(private readonly scope: BrowserScope & RelayHooks) {
    this.off = scope.backend.on((e) => this.onBackend(e));
  }

  clients(): ClientConn[] { return [...this.conns]; }
  add(c: ClientConn): void { this.conns.add(c); }
  remove(c: ClientConn): void { this.conns.delete(c); }

  /** Stops hearing the backend and closes every client. */
  end(code: number, reason: string): void {
    this.off();
    for (const c of [...this.conns]) c.close(code, reason);
    this.tabs.clear();
    this.contexts.clear();
  }

  childOf(tabId: number, sessionId: string): Child | undefined { return this.tabs.get(tabId)?.children.get(sessionId); }
  childrenOf(tabId: number): [string, Child][] { return [...(this.tabs.get(tabId)?.children ?? [])]; }
  contextsOf(tabId: number, child: string | undefined): [number, unknown][] { return [...(this.contexts.get(ctxKey(tabId, child)) ?? [])]; }

  /** Calls `fn` with each `DOM.setChildNodes` of a session until the function returned is called. */
  watchChildNodes(tabId: number, child: string | undefined, fn: (p: Params) => void): () => void {
    const key = ctxKey(tabId, child);
    let set = this.childNodeWatchers.get(key);
    if (!set) { set = new Set(); this.childNodeWatchers.set(key, set); }
    set.add(fn);
    return () => { set.delete(fn); if (set.size === 0 && this.childNodeWatchers.get(key) === set) this.childNodeWatchers.delete(key); };
  }

  private tab(tabId: number): TabState {
    let t = this.tabs.get(tabId);
    if (!t) { t = { children: new Map() }; this.tabs.set(tabId, t); }
    return t;
  }

  private hook(e: BackendEvent): void {
    // A failing hook must not keep the clients from their events.
    try { this.scope.onEvent(e); } catch { /* the hook reports its own failures */ }
  }

  private onBackend(e: BackendEvent): void {
    if (e.kind === "cdp") {
      // A user's tab is never heard; an owned tab is tracked even while no client holds it.
      if (!this.scope.owns(e.tabId)) {
        if (e.sessionId === undefined && (e.method === "Page.javascriptDialogOpening" || e.method === "Page.javascriptDialogClosed")) {
          try { this.scope.onUnownedDialog?.(e); } catch { /* the hook reports its own failures */ }
        }
        return;
      }
      const params = isObj(e.params) ? e.params : {};
      this.track(e.tabId, e.sessionId, e.method, params);
      if (e.method === "DOM.setChildNodes") for (const w of [...(this.childNodeWatchers.get(ctxKey(e.tabId, e.sessionId)) ?? [])]) w(params);
      this.hook(e);
      // After the hook: a block the event itself set (a navigation to a protected file) already applies to it.
      let shown = true;
      try { shown = this.scope.deliverable?.(e.tabId, e.sessionId, e.method) ?? true; } catch { shown = false; }
      if (shown) {
        const json = JSON.stringify(params);
        const may = (owner: string): boolean => this.deliversTo(owner, e.tabId, e.sessionId, e.method, params);
        for (const c of [...this.conns]) c.deliver(e.tabId, e.sessionId, e.method, params, json, may);
      }
      if (e.method === "Target.detachedFromTarget" && typeof params.sessionId === "string") this.dropChild(e.tabId, params.sessionId);
      return;
    }
    this.hook(e);
    if (e.kind === "tab" && e.what === "removed") this.tabGone(e.tab.tabId, e.tab.targetId);
    else if (e.kind === "detached") {
      if (e.reason === "target_closed") this.tabGone(e.tabId, this.scope.owned().find((t) => t.tabId === e.tabId)?.targetId);
      else this.debuggerGone(e.tabId);
    }
  }

  /** Whether `owner` (a client's id, or a separate session's Fetch owner id) hears the event (P8). */
  private deliversTo(owner: string, tabId: number, child: string | undefined, method: string, p: Params): boolean {
    if (!this.scope.deliverTo) return true;
    try { return this.scope.deliverTo(owner, tabId, child, method, p); } catch { return true; }
  }

  private track(tabId: number, child: string | undefined, method: string, p: Params): void {
    const key = ctxKey(tabId, child);
    switch (method) {
      case "Runtime.executionContextCreated": {
        const c = p.context;
        if (!isObj(c) || typeof c.id !== "number") return;
        let m = this.contexts.get(key);
        if (!m) { m = new Map(); this.contexts.set(key, m); }
        m.set(c.id, c);
        return;
      }
      case "Runtime.executionContextDestroyed":
        if (typeof p.executionContextId === "number") this.contexts.get(key)?.delete(p.executionContextId);
        return;
      case "Runtime.executionContextsCleared":
        this.contexts.delete(key);
        return;
      case "Target.attachedToTarget":
        if (typeof p.sessionId === "string") this.tab(tabId).children.set(p.sessionId, { parent: child, params: p });
        return;
      case "Target.targetInfoChanged": {
        const info = p.targetInfo;
        if (!isObj(info)) return;
        for (const c of this.tab(tabId).children.values()) {
          if (isObj(c.params.targetInfo) && c.params.targetInfo.targetId === info.targetId) c.params = { ...c.params, targetInfo: info };
        }
      }
    }
  }

  private dropChild(tabId: number, sessionId: string): void {
    this.tabs.get(tabId)?.children.delete(sessionId);
    this.contexts.delete(ctxKey(tabId, sessionId));
  }

  private forgetTab(tabId: number): string[] {
    const children = [...(this.tabs.get(tabId)?.children.keys() ?? [])];
    this.tabs.delete(tabId);
    for (const k of [...this.contexts.keys()]) if (k.startsWith(`${tabId}/`)) this.contexts.delete(k);
    return children;
  }

  /**
   * The tab left the scope while it stays open (released, or taken by another session): each client is told as if it closed
   * (its root detached, the target destroyed for a discovering client), and nothing cached for it outlives the move. Call it
   * while the scope still owns the tab, so a discover-only client hears `targetDestroyed` too.
   */
  left(tabId: number, targetId: string | undefined): void { this.tabGone(tabId, targetId); }

  /**
   * The daemon detached the tab and attached it again (a warning pass's reclaim): Chrome reports no detach of its own for
   * that, so the relay is told what a lost attachment's `detached` tells it. The old attachment's child sessions and
   * contexts are gone; the roots stay.
   */
  reattached(tabId: number): void { this.debuggerGone(tabId); }

  /** The tab closed: every client's root session for it is detached. */
  private tabGone(tabId: number, targetId: string | undefined): void {
    const children = this.forgetTab(tabId);
    for (const c of [...this.conns]) c.tabGone(tabId, targetId, children, this.scope.owns(tabId));
  }

  /** The debugger let go of the tab (the user cancelled it): its children are gone; the roots stay (it attaches again). */
  private debuggerGone(tabId: number): void {
    const children = this.childrenOf(tabId);
    this.forgetTab(tabId);
    for (const c of [...this.conns]) c.childrenGone(tabId, children);
  }
}

const relays = new WeakMap<BrowserScope, ScopeRelay>();

/** The relay of a scope, made (and hearing the backend) on first use. A session may start it before any client. */
export function relayOf(scope: BrowserScope & RelayHooks): ScopeRelay {
  let r = relays.get(scope);
  if (!r) { r = new ScopeRelay(scope); relays.set(scope, r); }
  return r;
}

/** Ends a scope's relay (the session ended): it stops hearing the backend and closes its clients. */
export function endRelay(scope: BrowserScope, code = 1001, reason = "the browser session ended"): void {
  const r = relays.get(scope);
  if (!r) return;
  relays.delete(scope);
  r.end(code, reason);
}

/** The scope's tab was detached and attached again by the daemon (ScopeRelay.reattached); nothing when no relay runs. */
export function tabReattached(scope: object, tabId: number): void {
  relays.get(scope as BrowserScope)?.reattached(tabId);
}

/** A tab left a scope (released, or taken by another session): its relay tells the clients and forgets the tab. */
export function forgetTab(scope: BrowserScope, tabId: number, targetId?: string): void {
  relays.get(scope)?.left(tabId, targetId);
}

const bytesOf = (data: RawData): number =>
  Array.isArray(data) ? data.reduce((n, b) => n + b.length, 0) : data instanceof ArrayBuffer ? data.byteLength : data.length;
const textOf = (data: RawData): string =>
  Array.isArray(data) ? Buffer.concat(data).toString("utf8") : Buffer.from(data as ArrayBuffer).toString("utf8");

const HEAD_ID = /^\s*\{\s*"id"\s*:\s*(\d+)\s*[,}]/;
const TAIL_ID = /[{,]\s*"id"\s*:\s*(\d+)\s*\}\s*$/;
const HEAD_SESSION = /^\s*\{\s*(?:"id"\s*:\s*\d+\s*,\s*)?"sessionId"\s*:\s*"([^"\\]*)"\s*[,}]/;
const TAIL_SESSION = /[{,]\s*"sessionId"\s*:\s*"([^"\\]*)"\s*(?:,\s*"id"\s*:\s*\d+\s*)?\}\s*$/;
const EDGE_BYTES = 512;

/**
 * The id and sessionId of a frame too large to parse, where clients put them: first or last at the top level (Playwright
 * writes the id first and the sessionId last, Puppeteer the sessionId before a trailing id). Anything else is not taken.
 */
function edgesOf(data: RawData): { id?: number; sessionId?: string } {
  const buf = Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data as ArrayBuffer);
  const head = buf.subarray(0, EDGE_BYTES).toString("utf8");
  const tail = buf.subarray(Math.max(0, buf.length - EDGE_BYTES)).toString("utf8");
  const id = HEAD_ID.exec(head)?.[1] ?? TAIL_ID.exec(tail)?.[1];
  const sessionId = HEAD_SESSION.exec(head)?.[1] ?? TAIL_SESSION.exec(tail)?.[1];
  return { ...(id !== undefined ? { id: Number(id) } : {}), ...(sessionId !== undefined ? { sessionId } : {}) };
}

const INVALID_REQUEST_ERROR = { code: INVALID_REQUEST, message: "Invalid Request" } as const;

const targetIdOf = (c: Child): unknown => (isObj(c.params.targetInfo) ? c.params.targetInfo.targetId : undefined);

/**
 * Where a command goes: the browser level, or a tab's root (child undefined) or child session. `separate`: the client's
 * separate session on the tab (G1) it came on; it goes to the tab's root.
 */
type Route = { kind: "browser" } | { kind: "tab"; tabId: number; child: string | undefined; separate?: string };

const OPEN = 1;

/**
 * The browser-level emulation of one command (browserLevel), except that while the user paused the session nothing that
 * reads or writes their browser's state is emulated (I-5).
 */
export function emulateBrowser(scope: BrowserScope & RelayHooks, client: ClientState, method: string, params: Params, via?: string): Promise<unknown> {
  if (TOUCHES_USER_STATE(method)) {
    const paused = scope.pausedError?.();
    if (paused) return Promise.reject(paused);
  }
  return browserLevel(scope, client, method, params, via);
}

/**
 * A page route's command: the tab, its child session (undefined: the root), and the key its sender keeps the order by.
 * `ticket` is the sender's own mark of the command, given back to `after`. `fetchOwner`: a separate session's own Fetch
 * owner id (G1), so its Fetch.enable does not replace the patterns of the client's page session.
 */
export interface PageRoute { tabId: number; child: string | undefined; key: string; ticket?: Ticket; fetchOwner?: string }

/** What a client's command is known by on its way back: the place its answer took among the client's messages, if any. */
export interface Ticket { slot?: Slot; replied?: true }

/**
 * A backend answer that arrived for a client's command and is not out yet (Task 27, ruling F9). A backend's promise
 * settles some turns after the browser's answer is read, while an event read in the same chunk is told at once: without
 * a slot the event overtook the answer, and Playwright, which listens to a page's contexts only once it has its frame
 * tree, dropped a pop-up's main context and waited for ever on its evaluate. The client's later messages wait behind
 * the slot until its reply fills it, or for one turn at most (a reply that waits, a guard's onSendError, goes out later).
 */
interface Slot { texts: string[]; ready: boolean; released: boolean }

/**
 * Who sends a page-route command (pageCommand): a client connection, or Sonbal itself (ControlSession.command). The
 * rules and rewrites are the same for both; what differs is what the sender was told of and what follows an answer.
 */
export interface PageSender {
  readonly scope: BrowserScope & RelayHooks;
  readonly relay: ScopeRelay;
  /** The SendContext's client id ("sonbal" for Sonbal's own commands). */
  readonly clientId: string;
  /** Whether the sender knows the tab's child session `sid` (a client: one it was told of; Sonbal: any the relay tracks). */
  knows(sid: string): boolean;
  /** The browser-level emulation, for a method the rules answer as the browser session would (`browser`). */
  browserCommand(method: string, params: Params): Promise<unknown>;
  /** Runs the session's stages for `c`, then `go` (a client keeps each session's order by `key`). */
  staged(key: string, c: SendContext, go: () => Promise<unknown>): Promise<unknown>;
  /** `Target.detachFromTarget` of a child: it is let go for this sender only, never in Chrome. */
  detachChild(tabId: number, params: Params): unknown;
  /** After a command passed and was answered (a client's replays of what Chrome told the first client only). */
  after?(r: PageRoute, method: string): void;
}

/**
 * What pageCommand passes to the backend: `timeoutMs` bounds the answer, `onAnswer` hears it arrive (SendOptions).
 * `onWait`: the answer arrived but its reply waits for more (a guard's onSendError promise).
 */
export interface PageCommandOptions { timeoutMs?: number; onAnswer?: () => void; onWait?: () => void }

const pageRefuse = (scope: BrowserScope, method: string, why: string): Promise<never> => {
  if (scope.refused) countMethod(scope.refused, method);
  return Promise.reject(pageRefusal(method, why));
};

/** A Browser method from a page session names its own tab's target where the browser session would name none. */
function ownTargetDefault(scope: BrowserScope, tabId: number, method: string, params: Params): Params {
  if (method !== "Browser.getWindowForTarget" || params.targetId !== undefined) return params;
  const targetId = scope.owned().find((t) => t.tabId === tabId)?.targetId;
  return targetId === undefined ? params : { ...params, targetId };
}

/** No targetId (the session's own), the tab's target, or a child session of the tab the sender knows. */
function ownTarget(s: PageSender, tabId: number, targetId: unknown): boolean {
  if (targetId === undefined || targetId === "") return true;
  if (typeof targetId !== "string") return false;
  if (s.scope.owned().find((t) => t.tabId === tabId)?.targetId === targetId) return true;
  return s.relay.childrenOf(tabId).some(([sid, c]) => s.knows(sid) && targetIdOf(c) === targetId);
}

/** Whether an origin a storage command names is on one of the session's tabs' sites (registrable domains). */
function ownedSite(scope: BrowserScope, origin: unknown): boolean {
  if (typeof origin !== "string") return false;
  let u: URL;
  try { u = new URL(origin); } catch { return false; }
  if (u.protocol !== "http:" && u.protocol !== "https:") return false;
  return ownedSites(scope).has(registrableDomain(u.hostname));
}

/**
 * One command on a page route (a tab's root or child session), for a client and for Sonbal alike (P1): the page-route
 * rules (PAGE_SESSION_RULES: refuse, own_target, owned_site, owned_cookies, browser), the kept arming (Page.disable,
 * Target.setAutoAttach), the child detach for the sender only, Page.bringToFront as tab activation and the DOM depth
 * clamp; then the session's stages and the backend. `o.timeoutMs` bounds the backend's answer (Sonbal's own commands);
 * `o.onAnswer` is told when the backend's answer arrives (a client keeps its order of answers and events with it).
 * The route was checked by the caller: the tab is owned and the child is one the sender knows.
 */
export function pageCommand(s: PageSender, r: PageRoute, method: string, params: Params, o: PageCommandOptions = {}): Promise<unknown> {
  const { scope } = s;
  const { tabId, child } = r;
  const ctx = (p: Params): SendContext => ({ tabId, ...(child !== undefined ? { child } : {}), clientId: s.clientId, method, params: p, ...(r.fetchOwner !== undefined ? { fetchOwner: r.fetchOwner } : {}) });
  const rule = PAGE_SESSION_RULES[child === undefined ? "tab" : "child"](method);
  switch (rule.kind) {
    case "refuse": return pageRefuse(scope, method, REACHES_PAST);
    case "browser": return s.browserCommand(method, ownTargetDefault(scope, tabId, method, params));
    case "own_target":
      if (!ownTarget(s, tabId, params.targetId)) return pageRefuse(scope, method, REACHES_PAST);
      break;
    case "owned_site":
      if (!ownedSite(scope, rule.origin(params))) return pageRefuse(scope, method, OTHER_SITE);
      break;
    case "owned_cookies":
      return s.staged(r.key, ctx(params), () => clearOwnedCookies(scope, tabId));
  }
  // Kept arming (6.4): the gate's Page domain and waiting auto-attach stay on whatever a client asks.
  if (method === "Page.disable") return Promise.resolve({});
  // The child is shared with the other clients: it is let go for this sender only, never in Chrome.
  if (method === "Target.detachFromTarget") {
    try { return Promise.resolve(s.detachChild(tabId, params)); } catch (e) { return Promise.reject(e); }
  }
  let p = params;
  let clamped = false;
  // Never forwarded: Chrome would raise the window. The tab becomes the active one of its window, nothing more (J7, 6.3).
  if (method === "Page.bringToFront") return s.staged(r.key, ctx(params), () => scope.backend.updateTab(tabId, { active: true }).then(() => ({})));
  if (method === "Target.setAutoAttach") {
    if (params.autoAttach !== true) return Promise.resolve({});
    // As at the browser level: the extension's debugger carries flattened sessions only.
    if (params.flatten === false) return Promise.reject(new CdpError(INVALID_PARAMS, "Only flatten sessions are supported"));
    p = { ...params, waitForDebuggerOnStart: true, flatten: true };
  } else ({ params: p, clamped } = clampDepth(method, params));
  // A clamped requestChildNodes answers {}: its nodes come in DOM.setChildNodes on the session before the answer.
  let cut = false;
  const unwatch = clamped && method === "DOM.requestChildNodes"
    ? s.relay.watchChildNodes(tabId, child, (ev) => {
      if (Array.isArray(ev.nodes) && ev.nodes.some((n) => truncatedAt(n, DOM_DEPTH_MAX - 1))) cut = true;
    })
    : undefined;
  const c = ctx(p);
  // P8: one Fetch owner per tab root merges this sender's patterns with the others' (the session sends the union).
  const fetchOwner = child === undefined && (method === "Fetch.enable" || method === "Fetch.disable") ? scope.fetchCommand?.bind(scope) : undefined;
  // The fifth argument only when there is a bound or a listener: a backend's send is otherwise called exactly as before.
  const go = (): Promise<unknown> => {
    if (fetchOwner) return fetchOwner(tabId, r.fetchOwner ?? s.clientId, method, p);
    if (o.timeoutMs === undefined && o.onAnswer === undefined) return scope.backend.send(tabId, child, method, p);
    return scope.backend.send(tabId, child, method, p, { ...(o.timeoutMs !== undefined ? { timeoutMs: o.timeoutMs } : {}), ...(o.onAnswer ? { onAnswer: o.onAnswer } : {}) });
  };
  let sent: Promise<unknown>;
  try { sent = s.staged(r.key, c, () => drawn(scope.backend, tabId, method, go)); } catch (e) { unwatch?.(); throw e; }
  return sent.then(
    (result) => {
      unwatch?.();
      scope.onAnswered?.(c);
      if (cut) throw new CdpError(SERVER_ERROR, CBOR_STACK_ERROR);
      s.after?.(r, method);
      if (clamped && TREE_ANSWERS[method] !== undefined && isObj(result) && truncatedAt(result[TREE_ANSWERS[method]], DOM_DEPTH_MAX)) {
        throw new CdpError(SERVER_ERROR, CBOR_STACK_ERROR);
      }
      return result;
    },
    (e: unknown) => {
      unwatch?.();
      const instead = scope.onSendError ? scope.onSendError(c, e) : e;
      if (isThenable(instead)) {
        o.onWait?.();
        return Promise.resolve(instead).then((x) => { throw x; });
      }
      throw instead;
    },
  );
}

/** One CDP client connection of a browser session. */
/** What a traced command carries from its start to its answer. */
interface TraceSeen { at: number; route: "browser" | "tab" | "child"; tab?: number }

export class ClientConn implements ClientState {
  readonly id = randomBytes(6).toString("hex");
  discover = false;
  autoAttach = false;
  readonly roots = new Map<number, string>();
  /** The client's separate sessions on tabs it holds (G1), by sessionId. */
  readonly separate = new Map<string, SeparateSession>();
  /** The child sessions this client was told of. */
  private readonly known = new Set<string>();
  /** The execution context ids this client was told of, by ctxKey. */
  private readonly seen = new Map<string, Set<number>>();
  /** The tail of each session's commands still in their hooks: a later command of the session waits for it (CDP keeps a session's order). */
  private readonly inHooks = new Map<string, Promise<void>>();
  /** The client's messages behind an answer that arrived and is not out yet, in the order they came (Slot). */
  private readonly outbox: Slot[] = [];
  /** A releaseSoon is scheduled. */
  private releasing = false;
  private closed = false;
  private gone = false;
  private readonly relay: ScopeRelay;
  /** This client as pageCommand sees it. */
  private readonly sender: PageSender;

  /**
   * `engine`: the engine Sonbal runs that this connection belongs to (it came on an engine alias, S4); undefined for any
   * other client (the user's own script on the session's secret).
   */
  constructor(private readonly scope: BrowserScope & RelayHooks, private readonly ws: WebSocket, readonly engine?: string) {
    this.relay = relayOf(scope);
    this.relay.add(this);
    this.sender = {
      scope, relay: this.relay, clientId: this.id,
      knows: (sid) => this.known.has(sid),
      browserCommand: (method, params) => this.browserCommand(method, params),
      staged: (key, c, go) => this.staged(key, c, go),
      detachChild: (tabId, params) => this.detachChild(tabId, params),
      after: (r, method) => this.after(r.tabId, r.child, r.key, method, r.ticket),
    };
    ws.on("message", (data: RawData) => this.onMessage(data));
    ws.on("close", () => this.dispose());
    ws.on("error", () => this.dispose());
  }

  private get browserSession(): string { return `browser-${this.id}`; }

  close(code: number, reason: string): void {
    if (this.closed) return;
    this.dispose();
    try { this.ws.close(code, reason); } catch { /* already closing */ }
  }

  private dispose(): void {
    this.closed = true;
    this.outbox.length = 0;
    this.relay.remove(this);
    if (this.gone) return;
    this.gone = true;
    for (const sid of [...this.separate.keys()]) this.separateGone(sid);
    this.separate.clear();
    try { this.scope.onClientGone?.(this.id); } catch { /* the session reports its own failures */ }
  }

  /** A separate session's Fetch owner id: its Fetch patterns are its own, never the page session's (P8). */
  private fetchOwnerOf(sessionId: string): string { return `${this.id}#${sessionId}`; }

  /** A separate session went away (ClientState.separateGone): its contexts and its Fetch patterns go. */
  separateGone(sessionId: string): void {
    for (const k of [...this.seen.keys()]) if (k.endsWith(`/@${sessionId}`)) this.seen.delete(k);
    try { this.scope.onClientGone?.(this.fetchOwnerOf(sessionId)); } catch { /* the session reports its own failures */ }
  }

  /** Sends a protocol message (an event or an answer). */
  send(m: unknown): void { this.sendText(JSON.stringify(m)); }

  private sendText(text: string): void {
    if (this.closed || this.ws.readyState !== OPEN) return;
    // Behind an answer that arrived first, it waits its turn (Slot): for one turn at most.
    if (this.outbox.length > 0) {
      this.outbox.push({ texts: [text], ready: true, released: false });
      this.releaseSoon();
      return;
    }
    this.write(text);
  }

  /**
   * After this turn, every slot still empty lets the messages behind it go (its reply comes in turn later). A reply that
   * waits for something (a guard's onSendError) says so at once (`wait`); this is the bound for anything else. Only a
   * message queued behind a slot starts it, so commands alone start no timer (F31).
   */
  private releaseSoon(): void {
    if (this.releasing || this.outbox[0]?.ready !== false) return;
    this.releasing = true;
    setImmediate(() => {
      this.releasing = false;
      for (const slot of this.outbox) if (!slot.ready) { slot.ready = true; slot.released = true; }
      this.flush();
    });
  }

  /** The ticket's reply waits for more than its answer: the messages behind its slot go now. */
  private wait(ticket: Ticket): void {
    const slot = ticket.slot;
    if (!slot || slot.ready) return;
    slot.ready = true;
    slot.released = true;
    this.flush();
  }

  private write(text: string): void {
    if (this.closed || this.ws.readyState !== OPEN) return;
    // The backlog from before this message decides: one large answer (up to 256 MB) to a client that reads is not slow.
    if (this.ws.bufferedAmount > CLIENT_BUFFER_MAX) { this.closeSlow(); return; }
    this.ws.send(text);
  }

  /** The backend's answer to the ticket's command arrived: its reply takes this place among the client's messages. */
  private arrive(ticket: Ticket): void {
    // A late answer (the command already failed by its own bound) takes no place.
    if (ticket.slot || ticket.replied || this.closed) return;
    const slot: Slot = { texts: [], ready: false, released: false };
    ticket.slot = slot;
    this.outbox.push(slot);
  }

  /** A message of the ticket's command: in its slot while that holds its place, else in turn. */
  private toTicket(ticket: Ticket | undefined, text: string, last: boolean): void {
    const slot = ticket?.slot;
    if (!slot || slot.released || this.closed) { this.sendText(text); return; }
    slot.texts.push(text);
    if (last) { slot.ready = true; this.flush(); }
  }

  private flush(): void {
    while (this.outbox.length > 0 && this.outbox[0]!.ready) {
      for (const text of this.outbox.shift()!.texts) this.write(text);
    }
  }

  /** Closes a client that stopped reading, and drops its socket soon after: its close frame waits behind what it did not read. */
  private closeSlow(): void {
    this.close(SLOW_CLOSE.code, SLOW_CLOSE.reason);
    const t = setTimeout(() => { try { this.ws.terminate(); } catch { /* already gone */ } }, SLOW_TERMINATE_MS);
    (t as { unref?: () => void }).unref?.();
  }

  private seenOf(key: string): Set<number> {
    let s = this.seen.get(key);
    if (!s) { s = new Set(); this.seen.set(key, s); }
    return s;
  }

  /**
   * An event of an owned tab: sent under this client's root id, or the child's own, when this client holds them; a root
   * event also under each of the client's separate sessions on the tab that enabled its domain (G1). `may(owner)`: whether
   * that owner (this client's id, or a separate session's Fetch owner id) hears it (P8).
   */
  deliver(tabId: number, child: string | undefined, method: string, p: Params, json: string, may: (owner: string) => boolean = () => true): void {
    const root = this.roots.get(tabId);
    if (root === undefined || this.closed) return;
    if (may(this.id)) this.deliverOwn(tabId, child, root, method, p, json);
    if (child === undefined && this.separate.size > 0) this.deliverSeparate(tabId, method, p, json, may);
  }

  private deliverSeparate(tabId: number, method: string, p: Params, json: string, may: (owner: string) => boolean): void {
    const domain = method.slice(0, method.indexOf("."));
    for (const [sid, s] of this.separate) {
      if (s.tabId !== tabId || !s.domains.has(domain) || !may(this.fetchOwnerOf(sid))) continue;
      const key = separateKey(tabId, sid);
      switch (method) {
        case "Runtime.executionContextCreated": if (isObj(p.context) && typeof p.context.id === "number") this.seenOf(key).add(p.context.id); break;
        case "Runtime.executionContextDestroyed": if (typeof p.executionContextId === "number") this.seen.get(key)?.delete(p.executionContextId); break;
        case "Runtime.executionContextsCleared": this.seen.delete(key); break;
      }
      this.sendText(`{"method":${JSON.stringify(method)},"params":${json},"sessionId":${JSON.stringify(sid)}}`);
    }
  }

  private deliverOwn(tabId: number, child: string | undefined, root: string, method: string, p: Params, json: string): void {
    if (child !== undefined && !this.known.has(child)) return;
    const key = ctxKey(tabId, child);
    switch (method) {
      case "Target.attachedToTarget": if (typeof p.sessionId === "string") this.known.add(p.sessionId); break;
      case "Target.detachedFromTarget":
        if (typeof p.sessionId === "string") {
          // A child this client let go of (or never heard of) is not detached for it a second time.
          if (!this.known.delete(p.sessionId)) return;
          this.seen.delete(ctxKey(tabId, p.sessionId));
        }
        break;
      case "Runtime.executionContextCreated": if (isObj(p.context) && typeof p.context.id === "number") this.seenOf(key).add(p.context.id); break;
      case "Runtime.executionContextDestroyed": if (typeof p.executionContextId === "number") this.seen.get(key)?.delete(p.executionContextId); break;
      case "Runtime.executionContextsCleared": this.seen.delete(key); break;
    }
    // The params are serialized once for all clients; only the sessionId differs.
    this.sendText(`{"method":${JSON.stringify(method)},"params":${json},"sessionId":${JSON.stringify(child ?? root)}}`);
  }

  /** The tab closed: its root session is detached (and the target destroyed for a discovering client). */
  tabGone(tabId: number, targetId: string | undefined, children: string[], owned: boolean): void {
    for (const c of children) this.known.delete(c);
    for (const k of [...this.seen.keys()]) if (k.startsWith(`${tabId}/`)) this.seen.delete(k);
    // The tab's separate sessions are detached on the session each was attached from, before the root.
    for (const [sid, s] of [...this.separate]) {
      if (s.tabId !== tabId) continue;
      this.separate.delete(sid);
      this.separateGone(sid);
      this.send({ method: "Target.detachedFromTarget", params: { sessionId: sid, ...(targetId !== undefined ? { targetId } : {}) }, ...(s.via !== undefined ? { sessionId: s.via } : {}) });
    }
    const root = this.roots.get(tabId);
    if (root !== undefined) {
      this.roots.delete(tabId);
      this.send({ method: "Target.detachedFromTarget", params: { sessionId: root, ...(targetId !== undefined ? { targetId } : {}) } });
    }
    if (this.discover && targetId !== undefined && (root !== undefined || owned)) this.send({ method: "Target.targetDestroyed", params: { targetId } });
  }

  /**
   * Tells this client again of the tab's child sessions (out-of-process iframes, workers), each under its parent, parents
   * first, as running ones. For an engine that hears no event until it has attached: agent-browser turns auto-attach on
   * before it listens, so the children of a page that was already loaded are announced to nobody and its snapshot leaves
   * their frames empty. A child the client heard of already comes again (agent-browser keeps one session per frame, so a
   * repeat replaces it with itself). The number announced; none when the client holds no root session on the tab.
   */
  announceChildren(tabId: number): number {
    const root = this.roots.get(tabId);
    if (root === undefined || this.closed) return 0;
    const told = new Set<string>();
    let n = 0;
    for (const [sid, c] of this.relay.childrenOf(tabId)) {
      // The relay keeps the children in attach order: a parent comes before its own children.
      if (c.parent !== undefined && !told.has(c.parent)) continue;
      told.add(sid);
      this.known.add(sid);
      this.send({ method: "Target.attachedToTarget", params: { ...c.params, waitingForDebugger: false }, sessionId: c.parent ?? root });
      n++;
    }
    return n;
  }

  /** The tab's child sessions are gone: each one this client knew is detached under its parent. */
  childrenGone(tabId: number, children: [string, Child][]): void {
    const root = this.roots.get(tabId);
    // The root's contexts, and its separate sessions' (G1), stay: only the children are gone.
    for (const k of [...this.seen.keys()]) if (k.startsWith(`${tabId}/`) && k !== ctxKey(tabId, undefined) && !k.startsWith(`${tabId}/@`)) this.seen.delete(k);
    for (const [sid, c] of children.reverse()) {
      if (!this.known.delete(sid) || root === undefined) continue;
      const parent = c.parent === undefined ? root : c.parent;
      const targetId = isObj(c.params.targetInfo) ? c.params.targetInfo.targetId : undefined;
      this.send({ method: "Target.detachedFromTarget", params: { sessionId: sid, ...(typeof targetId === "string" ? { targetId } : {}) }, sessionId: parent });
    }
  }

  /** Nothing in a frame may throw out of the WebSocket's listener: that would take the daemon down. */
  private onMessage(data: RawData): void {
    try { this.handle(data); } catch {
      try { this.send({ error: errorOf(undefined) }); } catch { /* the socket cannot take anything more */ }
    }
  }

  /** Answers command `id` (absent: a frame whose id is unknown), under its sessionId; in its ticket's slot when it has one. */
  private reply(id: number | undefined, sessionId: string | undefined, body: { result: unknown } | { error: unknown }, ticket?: Ticket): void {
    const m = { ...(id !== undefined ? { id } : {}), ...body, ...(sessionId !== undefined ? { sessionId } : {}) };
    // An answer that cannot be serialized is an internal error, never an unhandled rejection.
    let text: string;
    try { text = JSON.stringify(m); } catch {
      try { text = JSON.stringify({ ...(id !== undefined ? { id } : {}), error: errorOf(undefined), ...(sessionId !== undefined ? { sessionId } : {}) }); } catch { return; }
    }
    if (ticket) ticket.replied = true;
    this.toTicket(ticket, text, true);
  }

  private handle(data: RawData): void {
    if (this.closed) return;
    // Measured on the raw frame, before parsing it: a frame over the extension's 4 MiB is never parsed or forwarded.
    if (bytesOf(data) > COMMAND_MAX_BYTES) {
      const { id, sessionId } = edgesOf(data);
      this.reply(id, sessionId, { error: errorOf(tooLarge()) });
      return;
    }
    let m: unknown;
    try { m = JSON.parse(textOf(data)); } catch {
      this.send({ error: { code: PARSE_ERROR, message: "Message must be a valid JSON" } });
      return;
    }
    if (!isObj(m) || typeof m.id !== "number" || !Number.isInteger(m.id)) { this.send({ error: INVALID_REQUEST_ERROR }); return; }
    const id = m.id;
    if (typeof m.method !== "string" || (m.sessionId !== undefined && typeof m.sessionId !== "string")) {
      this.reply(id, undefined, { error: INVALID_REQUEST_ERROR });
      return;
    }
    const cmd: CdpCommand = { id, method: m.method, params: isObj(m.params) ? m.params : {}, ...(m.sessionId !== undefined ? { sessionId: m.sessionId } : {}) };
    const ticket: Ticket = {};
    // Only while the gate trace is on: when the command began, and where it went (command() fills in the route).
    const seen: TraceSeen | undefined = this.scope.tracing?.() === true ? { at: Date.now(), route: cmd.sessionId === undefined ? "browser" : "tab" } : undefined;
    let run: Promise<unknown>;
    try { run = this.command(cmd, ticket, seen); } catch (e) { run = Promise.reject(e); }
    run.then((result) => {
      this.traced(cmd, seen, result ?? {}, undefined);
      this.reply(id, cmd.sessionId, { result: result ?? {} }, ticket);
    }, (e: unknown) => {
      const error = errorOf(e);
      this.traced(cmd, seen, error, error.message);
      this.reply(id, cmd.sessionId, { error }, ticket);
    });
  }

  /** Hands one answered command to the scope's trace (a failing hook never changes the answer). */
  private traced(cmd: CdpCommand, seen: TraceSeen | undefined, answer: unknown, error: string | undefined): void {
    if (!seen) return;
    try {
      this.scope.onTrace?.({
        client: this.id, ...(this.engine !== undefined ? { engine: this.engine } : {}), route: seen.route, ...(seen.tab !== undefined ? { tab: seen.tab } : {}),
        method: cmd.method, params: cmd.params ?? {}, ms: Date.now() - seen.at, answer_bytes: Buffer.byteLength(JSON.stringify(answer) ?? ""), ...(error !== undefined ? { error } : {}),
      });
    } catch { /* a trace that cannot be kept must not change the answer */ }
  }

  /** Which session a command names; a session this client does not hold is refused before anything else runs. */
  private route(sessionId: string | undefined): Route {
    if (sessionId === undefined || sessionId === this.browserSession) return { kind: "browser" };
    for (const [tabId, root] of this.roots) {
      if (root !== sessionId) continue;
      if (!this.scope.owns(tabId)) throw sessionNotFound();
      return { kind: "tab", tabId, child: undefined };
    }
    for (const tabId of this.roots.keys()) {
      // A child this client was told of (live or replayed), as the event filter has it.
      if (this.known.has(sessionId) && this.relay.childOf(tabId, sessionId) && this.scope.owns(tabId)) return { kind: "tab", tabId, child: sessionId };
    }
    const sep = this.separate.get(sessionId);
    if (sep && this.roots.has(sep.tabId) && this.scope.owns(sep.tabId)) return { kind: "tab", tabId: sep.tabId, child: undefined, separate: sessionId };
    throw sessionNotFound();
  }

  private command(cmd: CdpCommand, ticket: Ticket, seen?: TraceSeen): Promise<unknown> {
    this.scope.onCommand?.({ clientId: this.id, method: cmd.method });
    const route = this.route(cmd.sessionId);
    if (seen) {
      seen.route = route.kind === "browser" ? "browser" : route.child !== undefined ? "child" : "tab";
      if (route.kind === "tab") seen.tab = route.tabId;
    }
    const params = withBuiltins(cmd.method, cmd.params ?? {});
    if (route.kind === "browser") return this.browserCommand(cmd.method, params, cmd.sessionId);
    const o: PageCommandOptions = { onAnswer: () => this.arrive(ticket), onWait: () => this.wait(ticket) };
    if (route.separate !== undefined) return this.separateCommand(route.separate, route.tabId, cmd.method, params, ticket, o);
    // The session id is the order key: a session's commands reach the backend in the order they came.
    return pageCommand(this.sender, { tabId: route.tabId, child: route.child, key: cmd.sessionId!, ticket }, cmd.method, params, o);
  }

  /**
   * A command on a separate session (G1): to the tab's root, as any page-route command, with its own order and Fetch
   * owner. `<Domain>.enable` makes it hear that domain's events (from before the command goes: the events it brings come
   * before its answer); `<Domain>.disable` is answered here and never sent, since the page's own session keeps the domain.
   * Fetch.disable goes on to the Fetch owner, which takes this session's patterns away only.
   */
  private separateCommand(sid: string, tabId: number, method: string, params: Params, ticket: Ticket, o: PageCommandOptions): Promise<unknown> {
    const s = this.separate.get(sid)!;
    const dot = method.indexOf(".");
    const domain = method.slice(0, dot);
    const verb = method.slice(dot + 1);
    if (verb === "disable") {
      s.domains.delete(domain);
      if (domain !== "Fetch") return Promise.resolve({});
    }
    const added = verb === "enable" && !s.domains.has(domain);
    if (added) s.domains.add(domain);
    const run = pageCommand(this.sender, { tabId, child: undefined, key: sid, ticket, fetchOwner: this.fetchOwnerOf(sid) }, method, params, o);
    return added ? run.catch((e: unknown) => { s.domains.delete(domain); throw e; }) : run;
  }

  /**
   * A browser-level command: emulated; the ones that act on a tab pass the stages first (an unowned target fails before
   * them). `via`: the session it came on (the client's browser-target session), undefined for the browser level.
   */
  private browserCommand(method: string, params: Params, via?: string): Promise<unknown> {
    const emulate = (): Promise<unknown> => emulateBrowser(this.scope, this, method, params, via);
    if (!STAGED_BROWSER_METHODS.has(method)) return emulate();
    let tabId: number | undefined;
    if (method !== "Target.createTarget") {
      const targetId = params.targetId;
      const t = typeof targetId === "string" && targetId !== "" ? this.scope.owned().find((x) => x.targetId === targetId) : undefined;
      if (!t || !this.scope.owns(t.tabId)) return emulate();
      tabId = t.tabId;
    }
    return this.staged(this.browserSession, { tabId, clientId: this.id, method, params }, emulate);
  }

  /** `Target.detachFromTarget` on a tab or child session: the child (and its own children) leave this client only. */
  private detachChild(tabId: number, params: Params): unknown {
    const children = this.relay.childrenOf(tabId);
    const sid = typeof params.sessionId === "string"
      ? params.sessionId
      : typeof params.targetId === "string" ? children.find(([, c]) => targetIdOf(c) === params.targetId)?.[0] : undefined;
    const root = this.roots.get(tabId);
    if (sid === undefined || root === undefined || !this.known.has(sid) || !children.some(([s]) => s === sid)) {
      throw new CdpError(SESSION_NOT_FOUND, "No session with given id");
    }
    const drop = (s: string, c: Child): void => {
      this.known.delete(s);
      this.seen.delete(ctxKey(tabId, s));
      for (const [g, gc] of children) if (gc.parent === s && this.known.has(g)) drop(g, gc);
      const targetId = targetIdOf(c);
      this.send({ method: "Target.detachedFromTarget", params: { sessionId: s, ...(typeof targetId === "string" ? { targetId } : {}) }, sessionId: c.parent ?? root });
    };
    drop(sid, children.find(([s]) => s === sid)![1]);
    return {};
  }

  /**
   * Runs the session's stages, then `go`. A session's commands reach `go` in the order they came, even when a hook waits;
   * with synchronous hooks nothing waits at all (no timer, no extra turn).
   */
  private staged(session: string, c: SendContext, go: () => Promise<unknown>): Promise<unknown> {
    let sent: Promise<unknown> | undefined;
    const run = (): void => { sent = go(); };
    const region = (): void | Promise<void> => {
      const h = this.scope.beforeSend(c);
      if (isThenable(h)) return Promise.resolve(h).then(run);
      run();
    };
    const prev = this.inHooks.get(session);
    const r = prev ? prev.then(region) : region();
    if (!isThenable(r)) return sent!;
    const tail = Promise.resolve(r).then(() => {}, () => {});
    this.inHooks.set(session, tail);
    void tail.then(() => { if (this.inHooks.get(session) === tail) this.inHooks.delete(session); });
    return Promise.resolve(r).then(() => sent!);
  }

  /** What follows an answer: the replays a second client needs. */
  private after(tabId: number, child: string | undefined, session: string, method: string, ticket?: Ticket): void {
    if (method === "Runtime.enable") {
      // Chrome reports the existing contexts to the first Runtime.enable of the shared session only: a later client (or a
      // client's separate session, G1) is told of those it has not heard of, before the answer, as Chrome tells its own.
      const seen = this.seenOf(child === undefined && this.separate.has(session) ? separateKey(tabId, session) : ctxKey(tabId, child));
      for (const [id, context] of this.relay.contextsOf(tabId, child)) {
        if (seen.has(id)) continue;
        seen.add(id);
        this.toTicket(ticket, JSON.stringify({ method: "Runtime.executionContextCreated", params: { context }, sessionId: session }), false);
      }
    } else if (method === "Target.setAutoAttach") {
      // The shared session auto-attached its children long ago: a later client gets the existing ones. They already run.
      for (const [sid, c] of this.relay.childrenOf(tabId)) {
        if (c.parent !== child || this.known.has(sid)) continue;
        this.known.add(sid);
        this.toTicket(ticket, JSON.stringify({ method: "Target.attachedToTarget", params: { ...c.params, waitingForDebugger: false }, sessionId: session }), false);
      }
    }
  }
}
