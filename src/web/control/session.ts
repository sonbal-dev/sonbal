// One browser session (B1, design 5 6.3): the key (MCP client, session name), its gate secret, the backend chosen when it
// started (10.1), and the tabs it holds. It is the GateTarget the CDP gate hands a connection to and the BrowserScope the
// emulation and the relay work in. Ownership is written to core.kv on every change (ControlSessions does the writing),
// so the next daemon can give the same key its tabs back.
import { Eraser, READS } from "./erase.js";
import type { FilterCover } from "../../core/config.js";
import { describeExpression, pressOf, refusalText } from "../../filter/actions.js";
import type { ContextFilter, PiecesAnswer } from "../../filter/filter.js";
import type { Removed } from "../../filter/remove.js";
import { createHash, randomBytes } from "node:crypto";
import { join } from "node:path";
import type { WebSocket } from "ws";
import type { Core } from "../../core/index.js";
import { masterKeyFilePath } from "../../core/masterkey.js";
import { SonbalError, type Clock } from "../../core/types.js";
import { EventLog, type ControlEventKind } from "./events.js";
import { CERT_COMMAND_REFUSED, CERT_COMMANDS, CdpError, SERVER_ERROR, SESSION_NOT_FOUND } from "./cdp.js";
import { DialogTracker, LOOP_COUNT, LOOP_WINDOW_MS } from "./dialogs.js";
import { blockedAdminOrigins } from "../../core/admin-origin.js";
import { ADMIN_BLOCK_OWNER, adminBlockOwner, FILTER_LOCK_OWNER, filterLockOwner } from "./admin-block.js";
import { FetchMux } from "./fetch-mux.js";
import { EventThinning } from "./event-thinning.js";
import { tabAppeared, type BrowserScope, type ClientState, type PermissionGrant } from "./emulate.js";
import { dropGateSecret, gateVersion, newGateSecret, type GateTarget } from "./gate.js";
import { QUIET_ENABLE_REFUSED } from "./quiet.js";
import { pasteKeyRefused, pasteShapedEvent, SECRET_PASTE_BUSY } from "./clipboard-state.js";
import { NO_WARNING_PASS, ownHosts, REAL_FS, TabGuards, type WarningPassHook } from "./guards.js";
import { PopupSites, siteOf } from "./popups.js";
import {
  ClientConn, emulateBrowser, endRelay, forgetTab, pageCommand, relayOf, SendPipeline, tabReattached, type PageSender, type RelayHooks, type SendContext, type TraceInput,
} from "./relay.js";
import { Trace } from "./trace.js";
import { untilAborted, type AttachResult, type Backend, type BackendEvent, type TabInfo } from "./types.js";
import { isAttachable } from "../extension/protocol.js";
import { isWarningError } from "../warning-kind.js";
import { NoAnswerError } from "../extension/hub.js";
import { DEDICATED_GONE, isDedicatedBrowserId } from "./pipe-backend.js";
import { errorText, isRecord } from "../../core/util.js";

/** How long a page may take to say what is under a press the user's action rules are asked about. */
const PRESS_LOOK_MS = 2_000;
/** A session with no work for this long ends (design 5 6.3). */
export const SESSION_IDLE_MS = 30 * 60_000;
export { KV_NS } from "./types.js";
/** The longest label the extension keeps (wire.ts SESSION_LABEL_MAX). */
const LABEL_MAX = 200;
/** The net error of an HTTP authentication the user (or the policy) cancelled. */
const AUTH_CANCELLED = "net::ERR_INVALID_AUTH_CREDENTIALS";

/** A browser session's key: the MCP client (`clientKey`, "route|client") and the session's short name. */
export interface SessionKey { client: string; name: string }
export type OwnedHow = "opened" | "popup" | "taken";
/**
 * A tab the session holds. `openerTabId`: the tab that opened it (a pop-up). `popup`: a pop-up of a taken tab, held as
 * `taken` (it is the user's, as its opener is: never muted, and left open at the end), marked so lists show it as a pop-up.
 */
export interface OwnedTab { tabId: number; targetId: string; how: OwnedHow; openerTabId?: number; popup?: true }
/** The kv record of a session (`session:<id>`). */
export interface SessionRecord { client: string; name: string; windowId?: number; tabs: OwnedTab[] }
/** A tab as a listing shows it: the session holding it, if any. */
export type ListedTab = TabInfo & { owner?: { sessionId: string; label: string } };

export const recordKey = (id: string): string => `session:${id}`;
export const grantsKey = (id: string): string => `grants:${id}`;

/** The stable 12-hex id of a session's key (it also names the agent-browser session in B2). */
export function sessionId(key: SessionKey): string {
  return createHash("sha256").update(JSON.stringify([key.client, key.name])).digest("hex").slice(0, 12);
}

/**
 * Gives each granted permission back (I2): Sonbal's rule for it is taken away (`default`), so the user's own setting, or
 * the browser's default, applies exactly as before and no rule of the extension is left behind (an extension's rule
 * outranks the user's, and Chrome shows such a site as controlled by the extension). A grant another live session of the
 * same browser holds too (`shared`) stays until that session gives it back. Every grant is tried; the ones that failed
 * are answered (kept by the caller to try again).
 */
export async function restorePermissions(backend: Backend, grants: PermissionGrant[], o: { shared?: (g: PermissionGrant) => boolean } = {}): Promise<PermissionGrant[]> {
  const failed: PermissionGrant[] = [];
  for (const g of grants) {
    if (o.shared?.(g)) continue;
    try {
      await backend.setPermissions(g.origin, [g.permission], "default");
    } catch {
      failed.push(g);
    }
  }
  return failed;
}

/**
 * Whether a grant was made in the browser `browserId`. A grant recorded before grants named their browser (no id) counts
 * as any non-dedicated browser's, as before; never a dedicated browser's.
 */
export function grantOf(g: PermissionGrant, browserId: string): boolean {
  return g.browserId !== undefined ? g.browserId === browserId : !isDedicatedBrowserId(browserId);
}

/** What the sessions use of the core. */
export type ControlCore = Partial<Pick<Core, "filter">> & { extension?: { behind?: { back(): void } } } & Pick<Core, "kv" | "redactor" | "log" | "clock" | "config" | "paths" | "queue" | "selfOrigins" | "webRules">;

/** What a session needs of the others (ControlSessions). */
export interface SessionHost {
  readonly core: ControlCore;
  /** The session holding `tabId` in `backend`'s browser: a live one, else one that is ending (its tabs are still its own). */
  ownerOf(tabId: number, backend: Backend): ControlSession | undefined;
  /** The session's ownership changed: it is written to kv and pushed to its browser. */
  changed(s: ControlSession): Promise<void>;
  /** The session's grants changed: they are written to kv. */
  grantsChanged(s: ControlSession): Promise<void>;
  /** Whether another live session of the same browser holds the same grant (it is given back only by the last one). */
  sharedGrant?(s: ControlSession, g: PermissionGrant): boolean;
  /**
   * The session works on a new site: the page hook's sites are sent to its browser. (After a link-up ControlSessions
   * sends them on its own: the extension clears the registration at every welcome.)
   */
  sitesChanged(s: ControlSession): void;
  /** The session started to end: its secret opens nothing from now on. */
  ending(s: ControlSession): void;
  /**
   * The session ended: its records go and its backend is let go when nobody else uses it. `grantsLeft` are the permissions
   * that could not be put back: they stay in kv and are tried again once a browser is there.
   */
  ended(s: ControlSession, grantsLeft: PermissionGrant[]): Promise<void>;
}

/** The failure of every command while the extension's link is down (nothing is sent; Task 18). */
export const LINK_DOWN = "the browser extension is disconnected";
const sessionNotFound = (): CdpError => new CdpError(SESSION_NOT_FOUND, "Session with given id not found", { cause: "tab_not_owned" });

/** A forced take met a dialog loop in the tab (its owner's rule caught it): the tab stays with that owner. */
const dialogLoopFailure = (tabId: number, owner: { label: string }): SonbalError => new SonbalError("dialog_loop",
  `tab ${tabId} was not taken: its page keeps raising dialogs (${LOOP_COUNT} within ${LOOP_WINDOW_MS / 1000} s, a dialog loop) in the browser session "${owner.label}"`, {
    next_steps: ["Reload or close the tab (in the browser, or from the session holding it), then take it again."],
  });

/** A forced take met a dialog its old owner could not answer (the answers failed, or none came in time): the tab stays. */
const unansweredFailure = (tabId: number, owner: { label: string }): SonbalError => new SonbalError("blocked_by_dialog",
  `tab ${tabId} was not taken: a dialog stands open in it, and the browser session "${owner.label}" holding the tab could not answer it`, {
    next_steps: [`Close the dialog in the browser (browser_tabs show ${tabId} from the session holding it), or try the take again in a moment.`],
  });

/** The ids of the CDP dialogs open in the tab of a session (the ones its tracker can answer). */
const openDialogIds = (s: ControlSession, tabId: number): string[] => s.dialogs.open().filter((d) => d.tab === tabId && d.via === "cdp").map((d) => d.id);

/** The client id of Sonbal's own commands (ControlSession.command) in the session's stages. */
export const SONBAL_CLIENT = "sonbal";
/** When a tab is looked at ahead of the next command, after a call. */
const AHEAD_MS = [0, 700, 2_000];

/** A CDP event of an owned tab as a Sonbal listener hears it (`child`: the child session it came on; none for the root). */
export type TabEventListener = (method: string, params: Record<string, unknown>, child?: string) => void;

/** An address in an event is cut at this length. */
const EVENT_URL_MAX = 400;

/** The display part of a client key ("route|client" -> "client"). */
const clientName = (client: string): string => { const i = client.indexOf("|"); return i < 0 ? client : client.slice(i + 1); };

export class ControlSession implements GateTarget, BrowserScope, RelayHooks {
  readonly id: string;
  readonly secret: string;
  readonly label: string;
  /** The window the session created with its first tab; its later tabs open in it, and it is not the session's any more once it is gone. */
  windowId?: number;
  readonly unemulated = new Map<string, number>();
  /** The page-session methods the relay refused (other sites' data, other targets, the whole browser), by name. */
  readonly refused = new Map<string, number>();
  /**
   * The `beforeSend` stages (F29): ownership, the tab guards and dialogs here, and the clients' focus emulation in "steps";
   * a running call's step recorder (queue.ts) joins "steps" while it runs.
   */
  readonly pipeline = new SendPipeline();
  /** The session's dialogs (6.4): recorded, answered by policy when nobody else does, and the tabs they block. */
  readonly dialogs: DialogTracker;
  /** What happened around the session's tabs (`report`, and the browser's events), the last EVENT_LOG_MAX. */
  readonly events: EventLog;
  /** Runs before a tab is let go (release, end): its open dialogs are answered by policy, the wait capped at the dialog timeout. */
  beforeDetach: (tabId: number) => Promise<void>;
  readonly grants: BrowserScope["grants"];
  /** Pop-up permission for the sites the session navigates to (6.5, J6), kept in kv per browser. */
  readonly popups: PopupSites;
  /**
   * Passes Chrome's HTTPS-First or a passable certificate warning in one of the session's tabs (Task 17 plugs its passer
   * in here); until then nothing is passed and every warning page blocks its tab.
   */
  warningPass: WarningPassHook = NO_WARNING_PASS;
  /** Told when a client presses a mouse button in a tab (the tool session looks for an autofilled value then, Task 9). */
  mousePressed?: (tabId: number) => void;
  /** Whether quiet mode is on for a tab (the tool session fills it in, B4 Task 7): the gate refuses Runtime.enable there for every client. */
  quietCheck?: (tabId: number) => boolean;
  /** Whether the session turned quiet mode on for every tab (the tool session fills it in). */
  quietAll?: () => boolean;
  /** A tab left the session (closed, released, replaced): the tool session lets go of a mouse button it held there. */
  tabGone?: (tabId: number) => void;
  /**
   * An owned tab's main frame committed a new address (the tab's address is already updated): the tool session applies quiet
   * mode at once when it is a quiet one (B4 I8), so a page an engine opened does not see Runtime until the next call.
   */
  topNavigated?: (tabId: number, url: string) => void;
  /** Warning pages, local files, unattachable tabs, the user's cancel and pause (Task 16): the "guards" stage. */
  private readonly guards: TabGuards;
  /**
   * The one Fetch owner of each tab root (P8): Sonbal's patterns (the PDF stop, the admin block) register here, and the
   * clients' Fetch.enable and Fetch.disable on a tab root are merged here, so the browser holds their union.
   */
  readonly fetch: FetchMux;
  /** What engines hear of a page's chatty events (FC-08). */
  private readonly thinning: EventThinning;

  private readonly held = new Map<number, { own: OwnedTab; info: TabInfo }>();
  /** The pipe's admin block per tab (the extension's is a rule of its own): the origins it was made for, and how to take it off. */
  private readonly adminFetch = new Map<number, { key: string; off: () => Promise<void> }>();
  /** Tabs whose last command got no answer from the extension in time, with the hub's text, until their next answer (Task 18). */
  private readonly silent = new Map<number, string>();
  private readonly roots = new Map<string, string>();
  private grantList: PermissionGrant[];
  private lastUsed: number;
  private state: "live" | "ending" | "ended" = "live";
  private ending: Promise<void> | undefined;
  private opening: Promise<void> = Promise.resolve();
  private checking = false;
  private checkAgain = false;
  private checkDone: Promise<void> = Promise.resolve();
  /** Whether the page hook must leave `site` out: the session is quiet as a whole, or a tab on that site is quiet now (a site rule, quiet_sites). */
  quietSite(site: string): boolean {
    if (this.quietAll?.() === true) return true;
    return this.owned().some((t) => siteOf(t.url) === site && this.quietCheck?.(t.tabId) === true);
  }
  /** Quiet mode changed for some tab: the page hook's sites are worked out again. */
  quietChanged(): void { if (this.state === "live") this.host.sitesChanged(this); }
  /** The sites (siteOf) the session's tabs went to: the page hook runs on them. */
  private readonly visitedSites = new Set<string>();
  /** The clients whose last `Emulation.setFocusEmulationEnabled` on a tab's root said `enabled: true`, by tab. */
  private readonly focusWanted = new Map<number, Set<string>>();
  /** Who hears of a tab joining the session (a running call turns focus emulation on in it). */
  private readonly adoptListeners = new Set<(tabId: number) => void>();
  /** Aborted when the session starts to end (or the daemon lets it go): a running call stops waiting on it. */
  private readonly endAbort = new AbortController();
  /** Notes for the session's next answer (the J7 launch note), given once by takeNotes. */
  private readonly notes: string[] = [];
  /** The gate trace (browser.trace): every command of a gate client, redacted, in logs/browser-trace/<id>.ndjson. */
  private readonly trace: Trace;
  /** The gate clients connected on the session's own secret (not an engine alias), by ClientConn id. */
  private readonly plainClients = new Set<string>();
  /** The gate clients connected on an engine alias, by ClientConn id: their commands are not work. */
  private readonly engineClients = new Set<string>();
  private readonly engineOf = new Map<string, string>();
  /** Sonbal's own listeners of the tabs' CDP events (`listen`), by tab. */
  private readonly tabListeners = new Map<number, Set<{ methods: ReadonlySet<string>; l: TabEventListener }>>();
  /** Sonbal as the browser-level emulation sees it: a client that discovers nothing, auto-attaches nothing, holds no root. */
  private readonly sonbalState: ClientState = { id: SONBAL_CLIENT, send: () => {}, discover: false, autoAttach: false, roots: new Map() };

  constructor(readonly key: SessionKey, readonly backend: Backend, private readonly host: SessionHost, o: { grants?: PermissionGrant[] } = {}) {
    this.id = sessionId(key);
    this.label = `${clientName(key.client)} / ${key.name}`.slice(0, LABEL_MAX);
    this.secret = newGateSecret(host.core.redactor);
    this.events = new EventLog((s) => host.core.redactor.redact(s), host.core.clock);
    this.trace = new Trace({
      dir: join(host.core.paths.logs, "browser-trace"), sessionId: this.id, now: () => host.core.clock.now(), redact: (s) => host.core.redactor.redact(s),
      enabled: () => host.core.config.get().browser.trace, warn: (m) => host.core.log.warn(`browser session ${this.id}: ${m}`),
    });
    this.lastUsed = host.core.clock.now();
    this.thinning = new EventThinning(() => host.core.clock.now(), (tabId, owner, held) => {
      if (this.state !== "live") return;
      this.report("engine.events_thinned", { tabId, engine: this.engineOf.get(owner.split("#")[0]!) ?? "engine", held });
    });
    this.grantList = [...(o.grants ?? [])];
    // P2: a grant belongs to the browser it was made in; the emulation sees and resets this backend's own only.
    const mine = (g: PermissionGrant): boolean => grantOf(g, backend.browserId);
    this.grants = {
      record: (g) => { this.grantList.push({ ...g, browserId: backend.browserId }); this.saveGrants(); },
      list: () => this.grantList.filter(mine),
      clear: () => { this.grantList = this.grantList.filter((g) => !mine(g)); this.saveGrants(); },
      shared: (g) => host.sharedGrant?.(this, g) === true,
    };
    this.dialogs = new DialogTracker(this, () => host.core.config.get().browser.dialogs, host.core.clock, (url) => {
      try { return host.core.webRules.matchBrowser(new URL(url))?.rule.browser?.dialogs; } catch { return undefined; }
    });
    this.popups = new PopupSites(host.core.kv, () => (this.state === "live" ? this.backend : undefined), () => host.core.config.get().browser);
    this.beforeDetach = (tabId) => this.dialogs.beforeDetach(tabId);
    this.fetch = new FetchMux({
      send: (tabId, method, params) => this.backend.send(tabId, undefined, method, params),
      warn: (m) => host.core.log.warn(`browser session ${this.id}: ${m}`),
    });
    const masterKeyFile = masterKeyFilePath();
    this.guards = new TabGuards({
      id: this.id, label: this.label, backend,
      howOf: (tabId) => this.held.get(tabId)?.own.how,
      targetOf: (tabId) => this.held.get(tabId)?.own.targetId,
      report: (kind, detail) => this.report(kind, detail),
      warn: (m) => host.core.log.warn(`browser session ${this.id}: ${m}`),
      browser: () => host.core.config.get().browser,
      fileRule: () => ({
        home: host.core.paths.home, workspace: host.core.paths.workspace, uploadDirs: host.core.config.get().browser.upload_dirs,
        fileUrls: host.core.config.get().browser.file_urls, networkFiles: host.core.config.get().browser.network_files, ownHosts, platform: process.platform, fs: REAL_FS,
        ...(masterKeyFile ? { masterKeyFile } : {}),
      }),
      adminOrigins: () => blockedAdminOrigins(host.core),
      passHook: () => this.warningPass,
      rearmed: (tabId, armed) => { if (this.held.has(tabId)) { this.dialogs.attached(tabId, armed); this.fetch.reattached(tabId); } },
      unattachable: (tabId, url, told) => this.unattachableTab(tabId, url, told),
    });
    // P1: a client never decides certificate errors, whatever the backend (6.2: only Sonbal passes a certificate warning).
    this.pipeline.add("ownership", (c) => { if (CERT_COMMANDS.has(c.method)) throw new CdpError(SERVER_ERROR, CERT_COMMAND_REFUSED, { cause: "blocked_by_policy" }); });
    // A command for a tab the session lost while it waited in an earlier stage is refused here (the relay checked it first).
    this.pipeline.add("ownership", (c) => { if (c.tabId !== undefined && !this.owns(c.tabId)) throw sessionNotFound(); });
    // While the extension's link is down nothing is sent: the command fails at once, not after the extension's 10 s.
    // The dedicated browser that ended says so (I1): the session's tabs went with it, and the next call opens it anew.
    this.pipeline.add("ownership", () => { if (!this.backend.connected()) throw new CdpError(SERVER_ERROR, this.backend.kind === "pipe" ? DEDICATED_GONE : LINK_DOWN, { cause: "unreachable" }); });
    // A warning page, a blocked local file, an unattachable tab, the user's pause; the first command after the user's cancel attaches again.
    this.pipeline.add("guards", (c) => this.guards.check(c));
    // Quiet mode (B4, design 5 9.3): no Runtime.enable on a quiet tab, whoever sends it (an engine, a raw client, Sonbal), and it is no step.
    this.pipeline.add("guards", (c) => {
      if (c.method === "Runtime.enable" && c.tabId !== undefined && this.quietCheck?.(c.tabId) === true) throw new CdpError(SERVER_ERROR, QUIET_ENABLE_REFUSED, { cause: "quiet_mode" });
    });
    // A secret is on the clipboard (final review I2): a paste-shaped key from any client, engine or other call is refused until
    // the clipboard is put back; only the call pasting the secret passes.
    this.pipeline.add("guards", (c) => {
      if (c.method === "Input.dispatchKeyEvent" && pasteKeyRefused() && pasteShapedEvent(c.params)) throw new CdpError(SERVER_ERROR, SECRET_PASTE_BUSY, { cause: "bad_request" });
    });
    // A command to a tab a dialog blocks fails at once; a client's dialog answer is noted.
    this.pipeline.add("dialogs", (c) => this.dialogs.check(c));
    // A client's own focus emulation (Playwright turns it on for its pages): a call's end leaves those tabs as they are.
    this.pipeline.add("steps", (c) => this.noteFocus(c));
    // A client's answer to a paused request it was given (P8): it holds it no more.
    this.pipeline.add("steps", (c) => { if (c.tabId !== undefined && c.child === undefined) this.fetch.answered(c.tabId, c.fetchOwner ?? c.clientId, c.method, c.params); });
    // A navigation a client starts on a tab's root is the daemon's: its warnings may be passed (Task 17).
    this.pipeline.add("steps", (c) => {
      if (c.method === "Page.navigate" && c.tabId !== undefined && c.child === undefined && typeof c.params.url === "string") this.warningPass.navigated?.(c.tabId, c.params.url);
    });
    // The user's action rules (design 2026-12-22): a press that fits one is held back before it reaches the page.
    this.pipeline.add("steps", (c) => this.checkPress(c));
    // A client's command that reads the page waits until what the user's rules take out is gone from it (erase.ts).
    this.pipeline.add("steps", (c) => (c.tabId !== undefined && c.clientId !== SONBAL_CLIENT && READS.has(c.method) ? this.erase(c.tabId) : undefined));
    // A client's mouse press may have revealed an autofilled value (F2): the tool session probes shortly after.
    this.pipeline.add("steps", (c) => {
      if (c.method === "Input.dispatchMouseEvent" && c.params.type === "mousePressed" && c.tabId !== undefined) this.mousePressed?.(c.tabId);
    });
    // The relay hears the backend from the start: tab events reach the session even while no client is connected.
    relayOf(this);
  }

  /** Adds a note for the session's next answer (said once; the same note twice is kept once). */
  addNote(note: string): void { if (!this.notes.includes(note)) this.notes.push(note); }
  /** The notes for this answer, given once: the next answer has none until a new one is added. */
  takeNotes(): string[] { return this.notes.splice(0); }

  /** The session's work: the last time it was used (a tool call, a command of a client that is not an engine). */
  touch(): void { this.lastUsed = this.host.core.clock.now(); }
  /**
   * Since when the session has had no work (m3): undefined while a gate client on the session's own secret is connected
   * (the user's own `browser cdp` script: it is in use however quiet it is), else the later of its clients' last command
   * and the last tool call. Engines on an engine alias never count (Sonbal's tool calls touch the session instead).
   */
  idleSince(): number | undefined { return this.plainClients.size > 0 ? undefined : this.lastUsed; }
  get live(): boolean { return this.state === "live"; }
  /** The daemon log (what the dialog tracker reports goes there by kind and tab only). */
  get log(): ControlCore["log"] { return this.host.core.log; }
  /** Its tabs are being checked against the browser after a link-up: its list is pushed once they are. */
  get verifying(): boolean { return this.checking; }
  /** The clock of the daemon (calls time their steps with it). */
  get clock(): Clock { return this.host.core.clock; }
  /** Aborted once the session starts to end. */
  get endSignal(): AbortSignal { return this.endAbort.signal; }
  /** The sites the session's tabs went to (registrable domains, or origins of loopback and IP hosts): the page hook's. */
  sites(): string[] { return [...this.visitedSites]; }
  /** The user paused the session in the extension's popup: every call fails paused_by_user until they resume it. */
  get paused(): boolean { return this.guards.paused; }
  /** The failure a command to the tab would get now from its guards (a pause, a warning page, a blocked file), if any. */
  guardError(tabId: number): SonbalError | undefined { return this.guards.errorFor(tabId); }
  /** The blocked_by_policy failure (with next steps) for a local path handed to a page's file input, if it may not be. */
  uploadFailure(path: unknown): SonbalError | undefined { return this.guards.uploadFailure(path); }
  /** paused_by_user while the user paused the session, else undefined. */
  pausedError(): SonbalError | undefined { return this.guards.paused ? this.guards.failure(undefined, { kind: "paused_by_user" }) : undefined; }

  private assertLive(): void {
    if (this.state !== "live") throw new SonbalError("bad_request", `the browser session "${this.label}" has ended`);
  }

  /** A session operation (open, take) on the user's behalf: refused while the user paused the session. */
  private assertUsable(): void {
    this.assertLive();
    this.guards.assertNotPaused();
  }

  // GateTarget

  version(): { product: string; userAgent: string; revision: string } { return gateVersion(this.backend.version()); }
  targets(): TabInfo[] { return this.owned(); }
  connect(ws: WebSocket, o: { engine?: string } = {}): void {
    if (this.state !== "live") { ws.close(1001, "the browser session ended"); return; }
    const c = new ClientConn(this, ws, o.engine);
    if (o.engine !== undefined) { this.engineClients.add(c.id); this.engineOf.set(c.id, o.engine); return; }
    this.touch();
    this.plainClients.add(c.id);
  }

  // BrowserScope

  owns(tabId: number): boolean { return this.held.has(tabId); }
  /** The label of another session that holds the tab, if one does (none: the user's, or this session's own). */
  holderOf(tabId: number): string | undefined {
    const o = this.host.ownerOf(tabId, this.backend);
    return o !== undefined && o !== this ? o.label : undefined;
  }
  owned(): TabInfo[] { return [...this.held.values()].map((t) => ({ ...t.info })); }
  ownedTabs(): OwnedTab[] { return [...this.held.values()].map((t) => ({ ...t.own })); }
  sessionWindows(): number[] { return this.windowId === undefined ? [] : [this.windowId]; }

  tabSession(clientId: string, tabId: number): string {
    const k = `${clientId}/${tabId}`;
    let id = this.roots.get(k);
    if (id === undefined) { id = randomBytes(16).toString("hex").toUpperCase(); this.roots.set(k, id); }
    return id;
  }

  /**
   * A command of Sonbal's own (screenshots, navigation, probes) to an owned tab's root session or one of its child sessions,
   * sent as the client "sonbal" (P1): the page-route rules the relay applies to a client's command apply here the same way
   * (one function, pageCommand), then the session's stages (ownership, guards, dialogs, steps, so a running call records
   * its steps) and the backend. `o.timeoutMs` bounds the answer (P20): past it only this command fails, and the tab is not
   * marked unresponsive by it.
   */
  command(tabId: number, method: string, params: Record<string, unknown> = {}, o: { child?: string; timeoutMs?: number } = {}): Promise<unknown> {
    try {
      this.assertLive();
      if (!this.owns(tabId)) throw this.notHeld(tabId);
      const relay = relayOf(this);
      if (o.child !== undefined && !relay.childOf(tabId, o.child)) {
        throw new SonbalError("tab_not_owned", `tab ${tabId} has no child session ${o.child} in the browser session "${this.label}"`);
      }
      return pageCommand(this.sonbalSender(relay), { tabId, child: o.child, key: o.child ?? `${SONBAL_CLIENT}/${tabId}` }, method, params,
        o.timeoutMs !== undefined ? { timeoutMs: o.timeoutMs } : {});
    } catch (e) {
      return Promise.reject(e);
    }
  }

  /**
   * A raw backend operation of Sonbal's own on an owned tab (not a CDP command: the tab snapshot), run through the
   * session's stages as a `method` command would be (ownership, guards, dialogs), so what is refused for a command is
   * refused for it.
   */
  runStaged<T>(tabId: number, method: string, go: () => Promise<T>): Promise<T> {
    try {
      this.assertLive();
      if (!this.owns(tabId)) throw this.notHeld(tabId);
      const relay = relayOf(this);
      return this.sonbalSender(relay).staged(`${SONBAL_CLIENT}/${tabId}`, { tabId, clientId: SONBAL_CLIENT, method, params: {} }, go) as Promise<T>;
    } catch (e) {
      return Promise.reject(e);
    }
  }

  /** The tabs whose certificate warning was passed in this session (kept apart from the event log, which forgets). */
  private readonly certPassed = new Set<number>();

  /** Whether a certificate warning was passed in the tab: what is typed there went over a connection that was not verified (spec 6.2). */
  certificatePassed(tabId: number): boolean { return this.certPassed.has(tabId); }

  /** The frames a tab's commands can reach: its root (no `child`) and each child session the relay knows, with the child's address. */
  frames(tabId: number): { child?: string; url?: string; targetId?: string }[] {
    const kids = relayOf(this).childrenOf(tabId).map(([child, c]) => {
      const info = c.params.targetInfo as { url?: unknown; targetId?: unknown } | undefined;
      return { child, ...(typeof info?.url === "string" ? { url: info.url } : {}), ...(typeof info?.targetId === "string" ? { targetId: info.targetId } : {}) };
    });
    return [{}, ...kids];
  }

  /** local_file_blocked for a page on `url` that J15 keeps from being read (browser.file_urls and the protected files); undefined when it may be. */
  fileBlockedFailure(tabId: number, url: string): SonbalError | undefined {
    return this.guards.fileBlocked(url) ? this.guards.fileFailure(tabId, url) : undefined;
  }

  /** Whether browser.file_urls lets file: pages be read at all (`deny` does not). */
  get fileUrlsAllowed(): boolean { return this.host.core.config.get().browser.file_urls !== "deny"; }

  /** Sonbal as pageCommand's sender: it knows every child the relay tracks, and nothing of it is replayed. */
  private sonbalSender(relay: ReturnType<typeof relayOf>): PageSender {
    return {
      scope: this, relay, clientId: SONBAL_CLIENT,
      knows: () => true,
      browserCommand: (method, params) => emulateBrowser(this, this.sonbalState, method, params),
      // Sonbal awaits its own commands: no per-session order is kept for it.
      staged: (_key, c, go) => { const h = this.beforeSend(c); return h ? Promise.resolve(h).then(go) : go(); },
      // Sonbal holds no child of its own: there is nothing to let go.
      detachChild: () => ({}),
    };
  }

  /**
   * Hears the CDP events `methods` of an owned tab and its child sessions until the function returned is called. They are
   * delivered as the clients get them: a tab (or child) on a blocked local file delivers nothing of its page (J15).
   */
  listen(tabId: number, methods: readonly string[], l: TabEventListener): () => void {
    this.assertLive();
    if (!this.owns(tabId)) throw this.notHeld(tabId);
    const entry = { methods: new Set(methods), l };
    let set = this.tabListeners.get(tabId);
    if (!set) { set = new Set(); this.tabListeners.set(tabId, set); }
    set.add(entry);
    return () => {
      const now = this.tabListeners.get(tabId);
      if (!now) return;
      now.delete(entry);
      if (now.size === 0 && this.tabListeners.get(tabId) === now) this.tabListeners.delete(tabId);
    };
  }

  /** A cdp event of an owned tab to Sonbal's listeners, after the guards heard it (a block the event set applies to it). */
  private tellListeners(e: Extract<BackendEvent, { kind: "cdp" }>): void {
    const set = this.tabListeners.get(e.tabId);
    if (!set || !this.held.has(e.tabId)) return;
    let shown: boolean;
    try { shown = this.deliverable(e.tabId, e.sessionId, e.method); } catch { shown = false; }
    if (!shown) return;
    const params = isRecord(e.params) ? e.params : {};
    for (const x of [...set]) {
      if (!x.methods.has(e.method)) continue;
      try { x.l(e.method, params, e.sessionId); } catch (err) { this.host.core.log.warn(`browser session ${this.id}: a tab event listener failed: ${errorText(err)}`); }
    }
  }

  /** tab_not_owned for a tab the session does not hold. */
  private notHeld(tabId: number): SonbalError {
    return new SonbalError("tab_not_owned", `tab ${tabId} is not held by the browser session "${this.label}"`);
  }

  /**
   * Closes the gate clients that came on an engine alias named in `engines` (a tool session's close: its engines' sockets
   * do not outlive it); the user's own clients on the session's secret stay. Their count.
   */
  closeEngineClients(engines: ReadonlySet<string>, reason: string): number {
    if (this.state !== "live") return 0;
    const all = relayOf(this).clients().filter((c) => c.engine !== undefined && engines.has(c.engine));
    for (const c of all) c.close(1001, reason);
    return all.length;
  }

  /**
   * Announces the tab's child sessions again to the gate clients that came on an engine alias named in `engines`
   * (ClientConn.announceChildren): after an engine connected, so it learns of the frames of a page that was loaded before.
   * The number of announcements sent.
   */
  announceChildren(tabId: number, engines: ReadonlySet<string>): number {
    if (this.state !== "live") return 0;
    let n = 0;
    for (const c of relayOf(this).clients()) if (c.engine !== undefined && engines.has(c.engine)) n += c.announceChildren(tabId);
    return n;
  }

  /**
   * Opens a tab for the session: the first in a new window that does not take focus (6.3: the user's work is not
   * interrupted), later ones in that window; a window the user closed is replaced by a new one. The tab is muted.
   */
  async openTab(url: string): Promise<TabInfo & { armed?: AttachResult }> {
    this.assertUsable();
    if (this.guards.fileBlocked(url)) throw this.guards.fileFailure(undefined, url);
    if (this.guards.adminBlocked(url)) throw this.guards.adminFailure(undefined, url);
    this.touch();
    // One tab is made at a time: two first opens at once must not each create a window.
    const made = this.opening.then(() => this.makeTab(url));
    this.opening = made.then(() => {}, () => {});
    const tab = await made;
    const { armed, ...info } = tab;
    this.adopt(info, "opened", armed?.targetId);
    // The tab's first navigation is the daemon's (openTab, Target.createTarget).
    this.warningPass.navigated?.(info.tabId, url);
    if (armed) this.dialogs.attached(info.tabId, armed);
    await this.mute(info.tabId);
    await this.host.changed(this);
    await this.announce(info, armed);
    return tab;
  }

  /** Creates the tab in the session's window (a new unfocused one when there is none or it is gone) and keeps that window. */
  private async makeTab(url: string): Promise<TabInfo & { armed: AttachResult }> {
    this.assertLive();
    let w = this.windowId;
    // Gone only when the browser says so: a probe that fails (link down, timeout) answers the call and changes nothing.
    if (w !== undefined && (await this.backend.window(w)) === undefined) {
      this.assertLive();
      if (this.windowId === w) this.windowId = undefined;
      w = this.windowId;
    }
    const tab = await this.backend.createTab(w === undefined ? { url, newWindow: { focused: false } } : { url, windowId: w });
    if (this.state !== "live") {
      // The session ended while the tab was being made: it is not left behind.
      await this.backend.closeTab(tab.tabId).catch(() => {});
      this.assertLive();
    }
    if (this.windowId === undefined) this.windowId = tab.windowId;
    return tab;
  }

  /**
   * Mutes a tab the session opened (or a pop-up of one): the work stays quiet while the user is at the browser. Only when
   * the browser can mute; a failure is logged and never fails the work. Taken tabs (and their pop-ups) are the user's and
   * are never muted.
   */
  private async mute(tabId: number): Promise<void> {
    const t = this.held.get(tabId);
    // A paused session sends the browser nothing: muting never attaches, so the extension would not refuse it.
    if (!t || t.own.how === "taken" || !this.backend.caps.mute || this.paused) return;
    try {
      const now = await this.backend.updateTab(tabId, { muted: true });
      const h = this.held.get(tabId);
      if (h) h.info = { ...h.info, muted: now.muted };
    } catch (e) {
      this.host.core.log.warn(`browser session ${this.id}: muting tab ${tabId} failed: ${errorText(e)}`);
    }
  }

  /**
   * Records an event in the session's log (a `tabId` in `detail` becomes the event's tab). The daemon log gets one line with
   * the kind and the tab only: what the page said (addresses, messages) stays in the event log, which redacts it, and is
   * never written to the durable log.
   */
  report(kind: ControlEventKind, detail: Record<string, unknown>): void {
    const { tabId, ...fields } = detail;
    const tab = typeof tabId === "number" ? tabId : undefined;
    this.events.add(kind, tab, fields);
    if (kind === "certificate_warning_passed" && tab !== undefined) this.certPassed.add(tab);
    this.host.core.log.info(`browser session ${this.id}: ${kind}${tab !== undefined ? ` (tab ${tab})` : ""}`);
  }

  /** Judges what a mouse press or an Enter/Space would activate; throws when the user's filter rules hold it back. */
  private checkPress(c: SendContext): void | Promise<void> {
    const filter = this.host.core.filter;
    if (filter === undefined || c.tabId === undefined) return;
    const p = c.params;
    let at: { x: number; y: number } | "focus";
    if (c.method === "Input.dispatchMouseEvent" && p.type === "mousePressed" && (p.button === undefined || p.button === "left") && typeof p.x === "number" && typeof p.y === "number") at = { x: p.x, y: p.y };
    else if (c.method === "Input.dispatchKeyEvent" && (p.type === "keyDown" || p.type === "rawKeyDown") && (p.key === "Enter" || p.key === " ")) at = "focus";
    else return;
    if (!filter.guards) return;
    return this.judgePress(filter, c, c.tabId, at);
  }

  private async judgePress(filter: ContextFilter, c: SendContext, tab: number, at: { x: number; y: number } | "focus"): Promise<void> {
    let seen: unknown;
    try {
      const r = await this.backend.send(tab, c.child, "Runtime.evaluate", { expression: describeExpression(at), returnByValue: true }, { timeoutMs: PRESS_LOOK_MS }) as { result?: { value?: unknown } } | undefined;
      seen = r?.result?.value;
    } catch { return; }   // a page that does not answer cannot be looked at: the press meets the same trouble
    const press = pressOf(seen);
    if (press === undefined) return;
    const v = await filter.press(press, { id: this.id, client: this.key.client, route: "local", capabilities: {} });
    if (v.verdict === "pass") return;
    const message = refusalText(v);
    this.report("press.held", { tabId: tab, message });
    throw new CdpError(SERVER_ERROR, message, { cause: v.verdict === "deny" ? "blocked_by_policy" : "needs_approval" });
  }

  /** How far the user's context filter goes. */
  get filterCover(): FilterCover | undefined { return this.host.core.filter?.cover; }
  /** Whether the AI's own code may not run on the tab: the user switched it off where a rule holds for this client. */
  codeBlocked(tabId: number): boolean { return this.host.core.filter?.cover.scripts === "block" && this.ruled(tabId); }

  /** Whether a text rule holds for this client on the tab's page. */
  private ruled(tabId: number): boolean {
    const f = this.host.core.filter;
    if (f === undefined) return false;
    const url = this.owned().find((t) => t.tabId === tabId)?.url ?? "";
    return f.textRules(url, { client: this.key.client, route: "local", ...(f.pc !== undefined ? { pc: f.pc } : {}) }).length > 0;
  }

  private readonly eraser = new Eraser(this);
  /** Empties what the user's rules take out in the tab's page, before the AI looks at it (filters.cover.page). */
  async erase(tabId: number): Promise<void> {
    // A hub of an older version does not name the setting: it is on, as here.
    if (this.filterCover === undefined || this.filterCover.page === false || !this.owns(tabId) || this.quietCheck?.(tabId) === true || !this.ruled(tabId)) return;
    if (openDialogIds(this, tabId).length > 0) return;   // a page a dialog holds answers nothing
    const judge = this.textFilter(tabId);
    if (judge !== undefined) await this.eraser.ready(tabId, judge, { pictures: this.filterCover.screenshots });
  }

  private readonly ahead = new Map<number, NodeJS.Timeout[]>();
  private eraseStop(tabId: number): void { for (const t of this.ahead.get(tabId) ?? []) clearTimeout(t); this.ahead.delete(tabId); }
  /**
   * After a call: a tab this session opened is looked at while the AI thinks, so its next command finds the work done. Again
   * a little later, for what the page brings by itself; a page that did not change costs nothing. The user's own tabs are
   * looked at only when a command reads them.
   */
  eraseAhead(tabId: number): void {
    this.eraseStop(tabId);
    if (this.held.get(tabId)?.own.how === "taken" || this.filterCover === undefined || this.filterCover.page === false || !this.ruled(tabId)) return;
    this.ahead.set(tabId, AHEAD_MS.map((ms) => {
      const t = setTimeout(() => { if (this.state === "live" && this.owns(tabId)) this.erase(tabId).catch(() => undefined); }, ms);
      t.unref?.();
      return t;
    }));
  }

  /** Whether what the context filter cannot judge is kept from the AI. */
  get filterHides(): boolean { return this.host.core.filter?.hides ?? false; }

  private filtered: Removed[] = [];
  /** What the context filter took out of this session's screens since the last call, for the audit record. */
  takeFiltered(): Removed[] { const r = this.filtered; this.filtered = []; return r; }

  /** Judges texts of the tab's page by the user's context filter; undefined where no text rule holds. */
  textFilter(tabId: number, signal?: AbortSignal): ((texts: string[]) => Promise<PiecesAnswer>) | undefined {
    return this.filterAt(this.owned().find((t) => t.tabId === tabId)?.url ?? "", signal);
  }

  /** The same for texts of the page at an address, which need not be this session's (the titles of the user's own tabs). */
  filterAt(url: string, signal?: AbortSignal): ((texts: string[]) => Promise<PiecesAnswer>) | undefined {
    const filter = this.host.core.filter;
    if (filter === undefined || filter.textRules(url).length === 0) return undefined;
    return async (texts) => {
      // A text with a stored secret in it never leaves for a model; the answer masks it anyway.
      const ask = texts.filter((t) => this.host.core.redactor.redact(t) === t);
      const r = ask.length === 0 ? { cuts: [] } : await filter.pieces({ texts: ask, url, session: { id: this.id, client: this.key.client, route: "local", capabilities: {} }, ...(signal ? { signal } : {}) });
      const by = new Map(ask.map((t, i) => [t, r.cuts[i] ?? []]));
      for (const [t, cuts] of by) for (const c of cuts) if (c.rule !== "" && this.filtered.length < 200) this.filtered.push({ rule: c.rule, text: t.slice(c.start, c.end).trim(), ...(c.p !== undefined ? { p: c.p } : {}) });
      return { ...r, cuts: texts.map((t) => by.get(t) ?? []) };
    };
  }

  // RelayHooks

  beforeSend(c: SendContext): void | Promise<void> {
    if (this.state !== "live") throw new CdpError(SERVER_ERROR, "the browser session is ending");
    if (!this.engineClients.has(c.clientId)) this.touch();
    return this.pipeline.run(c);
  }

  /** Whether an event of an owned tab may reach the clients (the guards hide a tab on a blocked file). */
  deliverable(tabId: number, sessionId: string | undefined, method: string): boolean { return this.guards.deliverable(tabId, sessionId, method); }

  /** A paused request reaches only the client it was given to (P8). */
  deliverTo(clientId: string, tabId: number, sessionId: string | undefined, method: string, params: Record<string, unknown>): boolean {
    if (!this.fetch.deliverTo(clientId, tabId, sessionId, method, params)) return false;
    return !this.engineClients.has(clientId.split("#")[0]!) || this.thinning.allow(clientId, tabId, method);
  }

  /** A Fetch.enable or Fetch.disable on a tab root joins the tab's union (P8). */
  fetchCommand(tabId: number, clientId: string, method: string, params: Record<string, unknown>): Promise<unknown> {
    return this.fetch.clientCommand(tabId, clientId, method, params);
  }

  /**
   * A command failed in the backend: the guards may name a warning page instead (Cannot attach to this target). An
   * extension that did not answer in time fails that tab's command only (the hub's own text, `unreachable`) and marks the
   * tab unresponsive until its next answer; the link and the other tabs are not touched.
   */
  onSendError(c: SendContext, e: unknown): unknown {
    if (this.state !== "live") return e;
    if (e instanceof NoAnswerError) {
      const tab = c.tabId ?? e.tabId;
      if (tab !== undefined && this.held.has(tab)) this.silent.set(tab, e.message);
      return new CdpError(SERVER_ERROR, e.message, { cause: "unreachable" });
    }
    // Any other failure still came from a browser that answered (it said no): the tab is not silent.
    if (c.tabId !== undefined && !(e instanceof SonbalError && e.cause === "unreachable")) this.silent.delete(c.tabId);
    // The tab's attachment was gone and a dialog stands open in it now: the tracker records the block (and pre_attach).
    if (c.tabId !== undefined && e instanceof SonbalError && e.cause === "blocked_by_dialog" && this.held.has(c.tabId)) this.dialogs.sendBlocked(c.tabId);
    return this.guards.onSendError(c, e);
  }

  /** A command that passed the stages was answered: the tab is not unresponsive any more. */
  onAnswered(c: SendContext): void { if (c.tabId !== undefined) this.silent.delete(c.tabId); }

  /** Why the tab is unresponsive (the hub's text for the command nobody answered), until its next answer; undefined otherwise. */
  unresponsiveCause(tabId: number): string | undefined { return this.silent.get(tabId); }
  /** A command to the tab got no answer in time (a probe that came back late): it is unresponsive until its next answer. */
  markUnresponsive(tabId: number, cause: string): void { if (this.state === "live" && this.held.has(tabId)) this.silent.set(tabId, cause); }
  /** The tab answered (a probe): it is not unresponsive any more. */
  answered(tabId: number): void { this.silent.delete(tabId); }

  /**
   * The daemon detached the tab and attached it again (a warning pass's reclaim): the old attachment's child sessions are
   * gone. The relay tells the clients (and drops its contexts), and the guards forget those children (a blocked frame of
   * the old attachment refuses nothing any more).
   */
  reattached(tabId: number): void {
    tabReattached(this, tabId);
    this.guards.reattached(tabId);
    this.fetch.reattached(tabId);
  }

  /** Closes every client of the gate (`browser restart --relay`); the session, its secret, its tabs and its events stay. Their count. */
  closeClients(reason: string): number {
    const all = relayOf(this).clients();
    for (const c of all) c.close(1012, reason);
    return all.length;
  }

  /** Resolves once the check of the tabs after a link-up (rearm) is done; at once when none runs. */
  async checked(): Promise<void> {
    while (this.checking && this.state === "live") await this.checkDone;
  }

  /** A command of a client is work (the idle clock starts again), unless the client is an engine on an engine alias. */
  tracing(): boolean { return this.trace.on; }
  onTrace(r: TraceInput): void { this.trace.record(r); }
  onCommand(c: { clientId: string }): void { if (this.state === "live" && !this.engineClients.has(c.clientId)) this.touch(); }

  /**
   * A client went away: what it asked of the tabs' focus emulation goes with it, and its root session ids (m1). The user's
   * own script leaving is the session's last use: its idle time counts from there.
   */
  onClientGone(clientId: string): void {
    this.thinning.clientGone(clientId);
    this.engineClients.delete(clientId);
    this.engineOf.delete(clientId);
    this.fetch.clientGone(clientId);
    if (this.plainClients.delete(clientId) && this.state === "live") this.touch();
    for (const [tab, set] of this.focusWanted) { set.delete(clientId); if (set.size === 0) this.focusWanted.delete(tab); }
    for (const k of [...this.roots.keys()]) if (k.startsWith(`${clientId}/`)) this.roots.delete(k);
  }

  /** Calls `l` with each tab that joins the session (opened, a pop-up, taken, reclaimed) until the function returned is called. */
  onTabAdopted(l: (tabId: number) => void): () => void {
    this.adoptListeners.add(l);
    return () => { this.adoptListeners.delete(l); };
  }

  /** Whether a client of the session has focus emulation on in the tab (its last word on the tab's root was `enabled: true`). */
  clientWantsFocus(tabId: number): boolean { return (this.focusWanted.get(tabId)?.size ?? 0) > 0; }

  private noteFocus(c: SendContext): void {
    if (c.method !== "Emulation.setFocusEmulationEnabled" || c.tabId === undefined || c.child !== undefined) return;
    let set = this.focusWanted.get(c.tabId);
    if (c.params.enabled === true) {
      if (!set) { set = new Set(); this.focusWanted.set(c.tabId, set); }
      set.add(c.clientId);
    } else if (set) {
      set.delete(c.clientId);
      if (set.size === 0) this.focusWanted.delete(c.tabId);
    }
  }

  onUnownedDialog(e: Extract<BackendEvent, { kind: "cdp" }>): void {
    if (this.state !== "live") return;
    try { this.dialogs.unownedDialog(e); } catch (x) { this.host.core.log.warn(`browser session ${this.id}: keeping an early dialog event failed: ${errorText(x)}`); }
  }

  onEvent(e: BackendEvent): void {
    if (this.state === "ended") return;
    // Dialogs are heard while the session ends too: a beforeunload of a tab it closes is answered by policy (F22). A failure
    // there must not keep the session's own bookkeeping below from running.
    try { this.dialogs.onEvent(e); } catch (x) { this.host.core.log.warn(`browser session ${this.id}: tracking a dialog event failed: ${errorText(x)}`); }
    if (this.state !== "live") return;
    try { this.guards.onEvent(e); } catch (x) { this.host.core.log.warn(`browser session ${this.id}: a tab guard failed on a browser event: ${errorText(x)}`); }
    if (e.kind === "cdp" && this.held.has(e.tabId)) {
      // A paused request is given to its owner before any client hears it (P8).
      try { this.fetch.onEvent(e.tabId, e.sessionId, e.method, isRecord(e.params) ? e.params : {}); } catch (x) { this.host.core.log.warn(`browser session ${this.id}: routing a paused request failed: ${errorText(x)}`); }
    } else if (e.kind === "detached") this.fetch.detached(e.tabId);
    if (e.kind === "cdp") this.tellListeners(e);
    switch (e.kind) {
      case "tab": {
        if (e.what === "created") {
          void this.popupOpened(e.tab, e).catch((x: unknown) => this.host.core.log.warn(`browser session ${this.id}: following tab ${e.tab.tabId} failed: ${errorText(x)}`));
          return;
        }
        const t = this.held.get(e.tab.tabId);
        if (!t) return;
        // The relay tells the clients after this hook; ownership goes after them, so a discover-only client still
        // hears targetDestroyed for an owned tab.
        if (e.what === "removed") queueMicrotask(() => this.tabClosed(e.tab.tabId));
        else if (e.what === "updated") t.info = { ...t.info, url: e.tab.url, title: e.tab.title, windowId: e.tab.windowId };
        return;
      }
      case "detached":
        // The debugger let go: the tab closed, or it went to a page no extension may attach to (it stays the session's).
        if (e.reason === "target_closed" && this.held.has(e.tabId)) void this.debuggerClosed(e.tabId);
        return;
      case "cdp": {
        // The address of an owned tab follows its main frame (origins for permissions and cookies come from it).
        if (e.sessionId !== undefined || !isRecord(e.params)) return;
        // A page that changes its own address without a navigation (a shop's or an editor's app) is at the new one.
        if (e.method === "Page.navigatedWithinDocument") {
          const t = this.held.get(e.tabId);
          if (t && typeof e.params.url === "string" && e.params.frameId === t.own.targetId) t.info = { ...t.info, url: e.params.url };
          return;
        }
        if (e.method !== "Page.frameNavigated") return;
        const frame = e.params.frame;
        const t = this.held.get(e.tabId);
        if (t && isRecord(frame) && frame.parentId === undefined && typeof frame.url === "string") {
          t.info = { ...t.info, url: frame.url };
          this.navigated(frame.url);
          this.armFilterLock(e.tabId, frame.url);
          try { this.topNavigated?.(e.tabId, frame.url); } catch (x) { this.host.core.log.warn(`browser session ${this.id}: quiet mode after a navigation failed: ${errorText(x)}`); }
        }
        return;
      }
      case "hook": {
        // What a page hook said in an owned tab. Only the tab and the frame's address are the browser's: the rest is the
        // page's word, so a blocked pop-up is logged (and hinted) and never allows anything.
        if (!this.held.has(e.tabId)) return;
        if (e.what === "popup.blocked") this.report("popup.blocked", { tabId: e.tabId, url: e.url, frameUrl: e.frameUrl, userGesture: e.userGesture });
        else this.dialogs.noteHook(e.tabId, e.dialog);
        return;
      }
      case "nav_error": {
        // F2: an ordinary failure (DNS, ERR_ABORTED) is a navigation with its error; a cancelled HTTP authentication is its own kind.
        if (!this.held.has(e.tabId)) return;
        // A main frame's warning error is the guards' (an interstitial event once its page is told apart).
        if (e.frameId === 0 && isWarningError(e.error)) return;
        if (e.error === AUTH_CANCELLED) this.report("auth.cancelled", { tabId: e.tabId, url: e.url });
        // A page that clears an empty frame of its own (an advert's) "aborts" about:blank: nobody asked for that.
        // Nor is a frame's address that its own page took back for another; an address can be a whole script (jsSrcBase64=...).
        else if (!(e.error === "net::ERR_ABORTED" && (e.frameId !== 0 || e.url.startsWith("about:")))) this.report("navigation", { tabId: e.tabId, url: e.url.length > EVENT_URL_MAX ? `${e.url.slice(0, EVENT_URL_MAX)}...` : e.url, error: e.error });
        return;
      }
      case "warning":
        // The extension's report of a warning in an owned tab: the pass hook decides with it (Task 17, RB2).
        if (this.held.has(e.tabId)) {
          try { this.warningPass.onWarning?.(e); } catch (x) { this.host.core.log.warn(`browser session ${this.id}: a warning report failed: ${errorText(x)}`); }
        }
        return;
      case "link":
        // F27: the extension came back (a reload, a restarted worker): the attachments are gone, so each owned tab is
        // attached and armed again. ExtensionBackend pushes the sessions again on its own.
        if (e.up) void this.rearm();
        return;
    }
  }

  // Ownership

  /**
   * Takes a tab into the session (a user's tab, or with `force` another session's, which logs tab.taken). `signal` (the
   * running call's) ends the wait on the old owner's dialogs: the take fails with its reason and the tab stays where it was.
   */
  async take(tabId: number, o: { force?: boolean; signal?: AbortSignal } = {}): Promise<void> {
    this.assertUsable();
    this.touch();
    if (this.owns(tabId)) return;
    this.refuseOwned(tabId, o.force === true);
    const info = (await this.backend.tabs({ all: true })).find((t) => t.tabId === tabId);
    if (!info) throw new SonbalError("bad_request", `there is no tab ${tabId} in ${this.backend.label}`);
    // A user's tab on a blocked local file is not taken (it is the user's to keep showing; J15).
    if (this.guards.fileBlocked(info.url)) throw this.guards.fileFailure(tabId, info.url);
    // Nor one on the admin page while browser.block_admin is on: the guard would send the user's tab to about:blank.
    if (this.guards.adminBlocked(info.url)) throw this.guards.adminFailure(tabId, info.url);
    // Attached before anything moves: a tab that cannot be attached stays where it was.
    const armed = await this.backend.attach(tabId);
    let other: ControlSession | undefined;
    let adopted = false;
    try {
      this.assertLive();
      if (this.owns(tabId)) return;
      other = this.refuseOwned(tabId, o.force === true);
      // A dialog open in the tab was seen by its owner only (Chrome does not report it again): the owner answers it by its
      // own policy first, since it held the tab when the dialog opened. After each wait the owner is read again (another
      // forced take may have moved the tab meanwhile), and a dialog that opened during the wait is answered as well, round
      // after round until none stands open (P6). The rounds end with the take's signal, the session's end, or the old
      // owner's dialog-loop rule: a page that raises dialogs without end fails the take with dialog_loop. A round that
      // answered nothing (the answers failed, or none came within the dialog timeout) fails it with blocked_by_dialog.
      const loopsBefore = new Map<ControlSession, number>();
      for (let from = other; from; from = other) {
        o.signal?.throwIfAborted();
        if (!loopsBefore.has(from)) loopsBefore.set(from, from.dialogs.loopsIn(tabId));
        const owner = from;
        const openBefore = openDialogIds(owner, tabId);
        await owner.dialogs.beforeDetach(tabId).catch((e: unknown) => this.host.core.log.warn(`browser session ${owner.id}: answering the dialogs of tab ${tabId} before it was taken failed: ${errorText(e)}`));
        // Each round gives the event loop a turn, so answers that fail at once cannot spin it.
        await new Promise<void>((resolve) => { setImmediate(resolve); });
        o.signal?.throwIfAborted();
        this.assertLive();
        if (this.owns(tabId)) return;
        other = this.refuseOwned(tabId, true);
        if (other === undefined) break;
        if (other.dialogs.inLoop(tabId) || other.dialogs.loopsIn(tabId) > (loopsBefore.get(other) ?? other.dialogs.loopsIn(tabId))) throw dialogLoopFailure(tabId, other);
        if (other !== owner) continue;
        if (!owner.dialogs.hasOpen(tabId)) break;
        const openAfter = new Set(openDialogIds(owner, tabId));
        if (owner.dialogs.blockSource(tabId) === "answer-failed" || (openBefore.length > 0 && openBefore.every((id) => openAfter.has(id)))) throw unansweredFailure(tabId, owner);
      }
      other?.lose(tabId, this);
      this.adopt(info, "taken", armed.targetId);
      adopted = true;
    } finally {
      // The session ended, another one took the tab, or the rounds failed, while it was being attached or its old owner's
      // dialogs answered: a tab nobody holds is let go (the first try's attach is not left behind).
      if (!adopted && !this.host.ownerOf(tabId, this.backend)) await this.backend.detach(tabId).catch(() => {});
    }
    this.dialogs.attached(tabId, armed);
    await Promise.all([this.host.changed(this), other ? this.host.changed(other) : undefined]);
    // Another forced take may have moved the tab on while ownership was written: this take lost it, and says so.
    const held = this.held.get(tabId);
    if (!held) throw this.lostMeanwhile(tabId);
    await this.announce(held.info, armed);
  }

  /** The failure of a take whose tab another session took (or the tab left) while ownership was being written. */
  private lostMeanwhile(tabId: number): SonbalError {
    if (!this.live) return new SonbalError("bad_request", `the browser session "${this.label}" ended while tab ${tabId} was being taken`);
    const now = this.host.ownerOf(tabId, this.backend);
    if (now && now !== this) {
      return new SonbalError("tab_not_owned", `tab ${tabId} was taken by session "${now.label}" meanwhile`, {
        next_steps: ["Take it again with force: true to move it to this session (the other session is told), or use a tab of this session."],
      });
    }
    return new SonbalError("tab_not_owned", `tab ${tabId} left the browser session "${this.label}" while it was being taken (it closed, or was given back)`, {
      next_steps: ["List the tabs (browser_tabs list all) and take the one you need again."],
    });
  }

  /** How another session came to hold the tab; undefined when none does. */
  heldElsewhere(tabId: number): OwnedHow | undefined {
    const other = this.host.ownerOf(tabId, this.backend);
    return other === undefined || other === this ? undefined : other.held.get(tabId)?.own.how;
  }

  /** The other session holding the tab, when `force` lets it go; without `force`, or while it ends, that is tab_not_owned. */
  private refuseOwned(tabId: number, force: boolean): ControlSession | undefined {
    const other = this.host.ownerOf(tabId, this.backend);
    if (!other || other === this) return undefined;
    if (!other.live) {
      throw new SonbalError("tab_not_owned", `tab ${tabId} belongs to the browser session "${other.label}", which is ending`, {
        next_steps: ["Try again in a moment: a tab the session opened closes with it, a taken tab is given back to the user."],
      });
    }
    if (!force) {
      throw new SonbalError("tab_not_owned", `tab ${tabId} belongs to the browser session "${other.label}"`, {
        next_steps: ["Take it with force: true to move it to this session (the other session is told), or use a tab of this session."],
      });
    }
    return other;
  }

  /** Another session took the tab with force: the clients are told, and the tab leaves this session (still attached). */
  private lose(tabId: number, by: ControlSession): void {
    const t = this.held.get(tabId);
    if (!t) return;
    forgetTab(this, tabId, t.info.targetId);
    // The tab stays attached for its new owner, who knows nothing of this session's Fetch patterns: they go off.
    this.fetch.forget(tabId, { attached: true });
    this.drop(tabId);
    this.windowGoneWithLastTab();
    this.report("tab.taken", { tabId, by: by.label });
  }

  /**
   * Gives a tab back to the user: its dialogs are answered, the clients told, and the debugger let go. The tab stays open.
   * `signal` (the running call's) ends the wait on the tab's dialogs: the release fails with its reason and the tab stays.
   */
  async release(tabId: number, o: { signal?: AbortSignal } = {}): Promise<void> {
    this.assertLive();
    this.touch();
    const t = this.held.get(tabId);
    if (!t) throw new SonbalError("tab_not_owned", `tab ${tabId} is not held by the browser session "${this.label}"`);
    await untilAborted(this.beforeDetach(tabId), o.signal);
    if (!this.held.has(tabId)) return;
    forgetTab(this, tabId, t.info.targetId);
    this.drop(tabId);
    await this.backend.detach(tabId).catch((e: unknown) => this.host.core.log.warn(`browser session ${this.id}: letting go of tab ${tabId} failed: ${errorText(e)}`));
    await this.host.changed(this);
  }

  /**
   * Ends the session (F22): open dialogs are answered by policy, the tabs it opened are closed while still attached (a
   * beforeunload is answered by policy, not left as a native dialog), the taken tabs are let go and left open, and its own
   * window closes with its last tab. Then the clients are closed, the permissions it granted restored and its secret dropped.
   */
  end(): Promise<void> {
    if (this.ending) return this.ending;
    this.ending = this.finish();
    return this.ending;
  }

  private async finish(): Promise<void> {
    this.state = "ending";
    this.endAbort.abort(new SonbalError("unreachable", `the browser session "${this.label}" is ending`));
    this.host.ending(this);
    const log = this.host.core.log;
    const warn = (what: string) => (e: unknown): void => log.warn(`browser session ${this.id}: ${what} failed: ${errorText(e)}`);
    let grantsLeft = [...this.grantList];
    try {
      const tabs = this.ownedTabs();
      // A tab another session holds by now is not this session's to close or let go.
      const mine = (tabId: number): boolean => { const o = this.host.ownerOf(tabId, this.backend); return o === undefined || o === this; };
      // Step 1 for every tab at once (each capped at the dialog timeout), then steps 2 and 3 in order.
      await Promise.all(tabs.map((t) => this.beforeDetach(t.tabId).catch(warn(`answering the dialogs of tab ${t.tabId}`))));
      for (const t of tabs.filter((x) => x.how !== "taken")) if (mine(t.tabId)) await this.backend.closeTab(t.tabId).catch(warn(`closing tab ${t.tabId}`));
      for (const t of tabs.filter((x) => x.how === "taken")) if (mine(t.tabId)) await this.backend.detach(t.tabId).catch(warn(`letting go of tab ${t.tabId}`));
      grantsLeft = await this.restoreGrants();
      if (grantsLeft.length > 0) log.warn(`browser session ${this.id}: ${grantsLeft.length} permission(s) it granted could not be put back yet; they are tried again once the browser answers`);
    } finally {
      this.dialogs.dispose();
      this.fetch.dispose();
      this.tabListeners.clear();
      for (const t of this.held.keys()) this.guards.forget(t);
      this.held.clear();
      this.roots.clear();
      this.windowId = undefined;
      endRelay(this);
      this.thinning.clear();
      this.state = "ended";
      dropGateSecret(this.host.core.redactor, this.secret);
      await this.host.ended(this, grantsLeft);
    }
  }

  /** Every grant the session keeps, every browser's (what is written to kv: N1); the emulation sees `grants`, this browser's only. */
  allGrants(): PermissionGrant[] { return this.grantList.map((g) => ({ ...g })); }

  /**
   * Puts back every permission the session granted in its own browser, as the user had it before; answers the ones left
   * (failed, or another browser's, kept for that browser). P2: a grant of a dedicated browser that has ended is dropped
   * (that profile is Sonbal's own; nothing of the user's is to be put back), and none is ever put back in another browser.
   */
  async restoreGrants(): Promise<PermissionGrant[]> {
    const all = this.grantList;
    this.grantList = [];
    const mine = all.filter((g) => grantOf(g, this.backend.browserId));
    const others = all.filter((g) => !grantOf(g, this.backend.browserId));
    const ended = (this.backend as { ended?: boolean }).ended === true;
    const left = ended ? [] : await restorePermissions(this.backend, mine, { shared: (g) => this.host.sharedGrant?.(this, g) === true });
    return [...left, ...others];
  }

  /** Closes the session's clients and drops its secret without touching a tab (the daemon stops; ownership stays in kv). */
  detachFromDaemon(): void {
    if (this.state !== "live") return;
    this.state = "ended";
    this.ending = Promise.resolve();
    this.thinning.clear();
    this.endAbort.abort(new SonbalError("unreachable", "the daemon stopped"));
    this.dialogs.dispose();
    // The tabs stay attached while nobody answers their paused requests: Fetch goes off in them (best effort).
    this.fetch.dispose({ attached: true });
    this.tabListeners.clear();
    for (const t of this.held.keys()) this.guards.forget(t);
    endRelay(this, 1001, "the daemon stopped");
    dropGateSecret(this.host.core.redactor, this.secret);
  }

  /**
   * After a daemon restart: takes back each recorded tab whose target is the same (a browser restart gives tab ids to new
   * tabs), unless another session holds it now, and attaches it again. A tab that is gone or replaced is reported.
   */
  async reclaim(r: SessionRecord): Promise<void> {
    const want = r.tabs.filter((o) => !this.host.ownerOf(o.tabId, this.backend));
    if (want.length === 0) return;
    await this.verify(want, (o, t, armed) => {
      if (this.host.ownerOf(o.tabId, this.backend)) return;
      this.adopt(t, o.how, armed?.targetId, o);
      // The page hook comes back on the sites the reclaimed tabs are on (the browser's own addresses for them).
      this.noteSite(t.url);
    }, () => {});
    if (r.windowId !== undefined && [...this.held.values()].some((t) => t.own.how !== "taken" && t.info.windowId === r.windowId)) this.windowId = r.windowId;
  }

  /**
   * Checks tabs against the browser before they are held again: a tab whose id now names another target (before or after
   * the attach), or that is gone, is not kept attached and is reported (`tab.replaced`, `tab.gone`); the others are attached
   * and armed and passed to `ok`. Review Focus 3: a browser restart gives the old ids to the user's new tabs. A tab of a
   * session the user paused is passed to `ok` unattached (`armed` undefined): the extension attaches it once they resume.
   */
  private async verify(
    tabs: OwnedTab[], ok: (o: OwnedTab, t: TabInfo, armed: AttachResult | undefined) => void | Promise<void>, lost: (o: OwnedTab) => void,
  ): Promise<void> {
    const now = await this.backend.tabs({ all: true });
    for (const o of tabs) {
      if (this.state !== "live") return;
      const t = now.find((x) => x.tabId === o.tabId);
      if (!t || t.targetId !== o.targetId) {
        this.report(t ? "tab.replaced" : "tab.gone", { tabId: o.tabId });
        lost(o);
        continue;
      }
      let armed: AttachResult;
      try { armed = await this.backend.attach(o.tabId); } catch (e) {
        // A tab of a session the user paused is not attached until they resume it: it stays the session's, quietly.
        if (e instanceof SonbalError && e.cause === "paused_by_user") { await ok(o, t, undefined); continue; }
        this.report("target.unattachable", { tabId: o.tabId, cause: e instanceof SonbalError ? e.cause : "unattachable" });
        continue;
      }
      if (armed.targetId !== o.targetId) {
        await this.backend.detach(o.tabId).catch(() => {});
        this.report("tab.replaced", { tabId: o.tabId });
        lost(o);
        continue;
      }
      await ok(o, t, armed);
      // After `ok`: a reclaimed tab is the session's only from there (a blocked one is reported, and its commands fail at once).
      this.dialogs.attached(o.tabId, armed);
      this.fetch.reattached(o.tabId);
    }
  }

  record(): SessionRecord {
    return { client: this.key.client, name: this.key.name, ...(this.windowId !== undefined ? { windowId: this.windowId } : {}), tabs: this.ownedTabs() };
  }

  /** Every tab of the browser with the session holding it (none: the user's), or only this session's. */
  /** The address and title of an owned tab as the browser has them now (a title changes without any event). */
  async refreshed(tabId: number): Promise<TabInfo | undefined> {
    const now = await this.backend.tabs({ all: true }).then((all) => all.find((t) => t.tabId === tabId), () => undefined);
    const t = this.held.get(tabId);
    if (t && now) t.info = { ...t.info, url: now.url, title: now.title };
    return t?.info;
  }
  async tabs(o: { all?: boolean } = {}): Promise<ListedTab[]> {
    if (!o.all) return this.owned().map((t) => ({ ...t, owner: { sessionId: this.id, label: this.label } }));
    return (await this.backend.tabs({ all: true })).map((t) => {
      const s = this.host.ownerOf(t.tabId, this.backend);
      return s ? { ...t, owner: { sessionId: s.id, label: s.label } } : t;
    });
  }

  private adopt(info: TabInfo, how: OwnedHow, armedTarget?: string, rel: Pick<OwnedTab, "openerTabId" | "popup"> = {}): void {
    const targetId = info.targetId ?? armedTarget ?? "";
    this.held.set(info.tabId, {
      own: { tabId: info.tabId, targetId, how, ...(rel.openerTabId !== undefined ? { openerTabId: rel.openerTabId } : {}), ...(rel.popup ? { popup: true as const } : {}) },
      info: { ...info, ...(targetId !== "" ? { targetId } : {}) },
    });
    this.guards.adopted(info.tabId, info.url);
    this.armAdmin(info.tabId);
    this.armFilterLock(info.tabId, info.url);
    for (const l of [...this.adoptListeners]) {
      try { l(info.tabId); } catch (e) { this.host.core.log.warn(`browser session ${this.id}: a tab listener failed: ${errorText(e)}`); }
    }
  }

  /**
   * browser.block_admin on a pipe backend (9.4): the tab's requests to the admin origin are failed through the tab's Fetch
   * owner while the setting is on, and the block is taken off when it is off. The extension's is a rule it holds itself.
   */
  private armAdmin(tabId: number): void {
    if (this.backend.kind !== "pipe" || this.state !== "live" || !this.held.has(tabId)) return;
    const origins = [...blockedAdminOrigins(this.host.core)].sort();
    const key = JSON.stringify(origins);
    const was = this.adminFetch.get(tabId);
    if ((was?.key ?? "[]") === key) return;
    const warn = (what: string) => (e: unknown): void => this.host.core.log.warn(`browser session ${this.id}: ${what} for tab ${tabId} failed: ${errorText(e)}`);
    if (origins.length === 0) {
      this.adminFetch.delete(tabId);
      void was?.off().catch(warn("turning the admin block off"));
      return;
    }
    const entry = { key, off: async (): Promise<void> => {} };
    this.adminFetch.set(tabId, entry);
    this.fetch.register(tabId, ADMIN_BLOCK_OWNER, adminBlockOwner(origins)).then((off) => {
      // Taken off (or replaced) while the browser was being told: this registration goes at once.
      if (this.adminFetch.get(tabId) === entry) entry.off = off; else void off().catch(warn("turning the admin block off"));
    }, (e: unknown) => {
      if (this.adminFetch.get(tabId) === entry) this.adminFetch.delete(tabId);
      warn("turning the admin block on")(e);
    });
  }

  /** A settings page of this daemon or its hub in the tab: its "open the filter's lock" is not for whoever drives this tab. */
  private armFilterLock(tabId: number, url: string): void {
    let u: URL;
    try { u = new URL(url); } catch { return; }
    const c = this.host.core;
    let hub = "";
    try { hub = c.config.get().hub.url ? new URL(c.config.get().hub.url!).origin : ""; } catch { /* no usable address */ }
    if (!/^https?:$/.test(u.protocol) || !(c.selfOrigins?.has(u.origin) === true || u.origin === hub || u.pathname === "/filter")) return;
    this.fetch.register(tabId, FILTER_LOCK_OWNER, filterLockOwner()).catch((e: unknown) => c.log.warn(`browser session ${this.id}: guarding the filter's lock in tab ${tabId} failed: ${errorText(e)}`));
  }

  /** browser.block_admin changed (or a backend came back): every tab of the session gets what the setting says now. */
  syncAdmin(): void {
    for (const tabId of [...this.held.keys()]) this.armAdmin(tabId);
  }

  private drop(tabId: number): void {
    try { this.tabGone?.(tabId); } catch { /* a hook that fails does not stop the drop */ }
    this.held.delete(tabId);
    this.fetch.forget(tabId);
    this.adminFetch.delete(tabId);
    this.tabListeners.delete(tabId);
    this.guards.forget(tabId);
    this.warningPass.forget?.(tabId);
    this.focusWanted.delete(tabId);
    this.silent.delete(tabId);
    this.dialogs.forget(tabId);
    for (const k of [...this.roots.keys()]) if (k.endsWith(`/${tabId}`)) this.roots.delete(k);
  }

  /** An owned tab closed (after the relay told the clients). The session's window went with its last tab. */
  private tabClosed(tabId: number): void {
    if (this.state !== "live" || !this.held.has(tabId)) return;
    this.drop(tabId);
    this.eraser.forget(tabId);
    this.eraseStop(tabId);
    this.windowGoneWithLastTab();
    this.changedLater();
  }

  /**
   * The debugger let go of an owned tab with target_closed (after the relay told the clients): a tab that is gone closed;
   * one still there on a page no extension may attach to (chrome://, the Web Store) stays the session's, unattachable.
   */
  private async debuggerClosed(tabId: number): Promise<void> {
    const now = await this.backend.tabs({ all: true }).then((all) => all.find((t) => t.tabId === tabId), () => undefined);
    const h = this.held.get(tabId);
    if (this.state !== "live" || !h) return;
    if (now && (!now.attachable || !isAttachable(now.url)) && (now.targetId === undefined || now.targetId === h.own.targetId)) {
      this.guards.unattachable(tabId, now.url, true);
      return;
    }
    this.tabClosed(tabId);
  }

  /**
   * An owned tab is on a page no extension may attach to: it is not listed any more (its clients are told it is gone,
   * unless `told`), it stays the session's, and its commands fail unattachable (the guards).
   */
  private unattachableTab(tabId: number, url: string, told: boolean): void {
    const t = this.held.get(tabId);
    if (!t) return;
    const was = t.info.attachable;
    if (!told && was) forgetTab(this, tabId, t.info.targetId);
    t.info = { ...t.info, url, attachable: false };
    this.report("target.unattachable", { tabId, url });
  }

  /** The session's window closes with its last opened tab: it is not the session's any more. */
  private windowGoneWithLastTab(): void {
    if (this.windowId !== undefined && ![...this.held.values()].some((t) => t.own.how !== "taken" && t.info.windowId === this.windowId)) this.windowId = undefined;
  }

  private changedLater(): void {
    void this.host.changed(this).catch((e: unknown) => this.host.core.log.warn(`browser session ${this.id}: recording its tabs failed: ${errorText(e)}`));
  }

  /**
   * A tab another tab opened (the extension's report; it armed the tab at once when it saw the opener is a session's). A
   * pop-up of one of the session's tabs joins the session, logged as target.created and announced: targetCreated with
   * openerId, and a root for an auto-attaching client. A pop-up of a tab the session opened is its own (`how: "popup"`,
   * muted, closed at the end). A pop-up of a taken tab is the user's, as its opener is (m4: a compose window the user opened
   * there must not vanish): `how: "taken"` with `popup: true`, never muted, left open and let go at the end. A pop-up of a
   * user's tab is not taken.
   */
  private async popupOpened(tab: TabInfo, e: { via?: string; armed?: AttachResult; armedInMs?: number }): Promise<void> {
    const opener = tab.openerTabId;
    const from = opener === undefined ? undefined : this.held.get(opener);
    if (this.state !== "live" || opener === undefined || !from || this.host.ownerOf(tab.tabId, this.backend)) return;
    this.host.core.extension?.behind?.back();
    const { armed } = e;
    const taken = from.own.how === "taken";
    this.adopt(tab, taken ? "taken" : "popup", armed?.targetId, { openerTabId: opener, ...(taken ? { popup: true as const } : {}) });
    if (armed) this.dialogs.attached(tab.tabId, armed, { popup: true });
    this.report("target.created", {
      tabId: tab.tabId, url: tab.url, opener,
      ...(e.via !== undefined ? { via: e.via } : {}), ...(e.armedInMs !== undefined ? { armedInMs: e.armedInMs } : {}),
    });
    // Its requested address is not a navigation yet: the pop-up's site counts once its root frame commits there.
    await this.mute(tab.tabId);
    const held = this.held.get(tab.tabId);
    if (held) await this.announce(held.info, armed);
    // Written after the clients heard of it: a store that fails must not keep them from the tab.
    await this.host.changed(this).catch((x: unknown) => this.host.core.log.warn(`browser session ${this.id}: recording pop-up ${tab.tabId} failed: ${errorText(x)}`));
  }

  /**
   * A committed top-level navigation of an owned tab as the browser reported it (CDP Page.frameNavigated of the root frame
   * in the root session): its site may open pop-ups (browser.popups) and carries the page hook. Never called with what a
   * page said, a pop-up's requested address or the extension's tab report.
   */
  private navigated(url: string): void {
    if (this.state !== "live") return;
    void this.popups.visited(url).catch((x: unknown) => this.host.core.log.warn(`browser session ${this.id}: allowing pop-ups on a site failed: ${errorText(x)}`));
    this.noteSite(url);
  }

  /** Adds the site of `url` to the session's sites; a new one is sent to the page hook. */
  private noteSite(url: string): void {
    const site = siteOf(url);
    if (site === undefined || this.visitedSites.has(site)) return;
    this.visitedSites.add(site);
    this.host.sitesChanged(this);
  }

  /** Tells every client of the session of a tab that joined it (targetCreated, and a root for an auto-attaching one). */
  private async announce(info: TabInfo, armed?: AttachResult): Promise<void> {
    // An ended session has no relay, and none may be made again (it would hear the backend for good).
    if (this.state !== "live") return;
    for (const c of relayOf(this).clients()) await tabAppeared(this, c, info, armed ? { armed } : {});
  }

  /**
   * F27, after a link-up: each owned tab is checked against the browser and attached and armed again; one whose id now
   * names another target, or that is gone, leaves the session (its clients are told). The list is pushed after the check.
   */
  private async rearm(): Promise<void> {
    // A link-up during a check (the link flapped) checks again once this one is done.
    if (this.checking) { this.checkAgain = true; return; }
    this.checking = true;
    let finished!: () => void;
    this.checkDone = new Promise<void>((resolve) => { finished = resolve; });
    try {
      do {
        this.checkAgain = false;
        try {
          // Chrome unmuted the tabs when the extension reloaded: the verified ones are muted again.
          await this.verify(this.ownedTabs(), (o) => this.mute(o.tabId), (o) => {
            const t = this.held.get(o.tabId);
            if (!t || t.own.targetId !== o.targetId) return;
            forgetTab(this, o.tabId, t.info.targetId);
            this.drop(o.tabId);
            this.windowGoneWithLastTab();
          });
        } catch (e) {
          this.host.core.log.warn(`browser session ${this.id}: checking its tabs after the browser came back failed: ${errorText(e)}`);
        }
      } while (this.checkAgain && this.state === "live");
    } finally {
      this.checking = false;
      finished();
    }
    if (this.state === "live") this.changedLater();
  }

  private saveGrants(): void {
    void this.host.grantsChanged(this).catch((e: unknown) => this.host.core.log.warn(`browser session ${this.id}: saving its permission grants failed: ${errorText(e)}`));
  }
}
