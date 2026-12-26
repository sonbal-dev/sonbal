// The extension's control ops (B1, design 5 6.3-6.5): the tabs and windows of control sessions, mute, pop-up and
// permission settings per site, the sessions the user paused in the popup, and what happens when the daemon goes away:
// after OFFLINE_DETACH_MS without it, open dialogs are answered as the daemon's policy says and every debugger is
// detached (no infobar is left), while every tab and window stays as it is.
//
// It never brings a window to the front on its own: only `windows.update {focused: true}` from the daemon does.
//
// A control tab's downloads (Task 14, design 5 7.5) go to `<Downloads>/Sonbal/<session>/` and are reported to the daemon,
// which moves the finished file into Sonbal's file folder. A chrome.downloads item has no tab id, so it is tied to the tab
// by the tab's own Page.downloadWillBegin of the same address (F3); every other download is the user's and left alone.
import { BRAND } from "../../src/brand.js";
import {
  DANGER, isAttachable, isControlSessionId, PASS_REQUEST_MS, PASS_WHY, type AttachResult, type ControlSession, type DialogAnswers, type DownloadState, type ExtEvent, type HookDialog,
  type PassStartAnswer, type TabInfo, type WindowInfo,
} from "../../src/web/extension/wire.js";
import { BLOCKED_BY_CHROME, passableCert, type WarningKind } from "../../src/web/render-types.js";
import { BLOCK_TITLE_WAIT_MS, BLOCKED_BY_CLIENT, interstitialType, isCertError, isDefaultTitle } from "../../src/web/warning-kind.js";
import { writeClipboard } from "./clipboard.js";
import { asDialogAnswers, asSessions } from "./control-requests.js";
import { DebuggerError, type DebuggerOps } from "./debugger.js";
import { HIDDEN_ATTR, snapshot, type Snapshot } from "./page-scripts.js";
import { PageHook } from "./hook-sites.js";
import type { OpenedVia, Openers } from "./openers.js";
import { PassFlow, type PassSubject } from "./pass.js";
import { lastFocusedWindow, newWindowBounds, windowInfo } from "./window-bounds.js";

export { isAttachable };
export { DEFAULT_WINDOW_BOUNDS, NEW_WINDOW_OFFSET_PX, newWindowBounds } from "./window-bounds.js";

/** After the daemon has been gone this long, open dialogs are answered and every debugger is detached. */
export const OFFLINE_DETACH_MS = 60_000;
/**
 * A service worker the browser stopped gets no close event, so a new one does not know whether the daemon left: when it
 * has no welcome this long after it started, the OFFLINE_DETACH_MS timer starts as if the link had closed.
 */
export const STARTUP_ONLINE_MS = 10_000;
/** The dialog answers when the daemon has sent none (design 5 6.4, ruling J3). */
export const DEFAULT_ANSWERS = { alert: "accept", confirm: "accept", beforeunload: "accept", prompt: "default" } as const;
/** `chrome.storage.session`: the sessions the user paused (id -> label), kept across a service worker restart. */
export const PAUSED_KEY = "paused_sessions";
/**
 * `chrome.storage.session`: the daemon's last session list, its dialog answers and the control tabs' pop-ups, so a
 * restarted service worker still owns those tabs and answers dialogs by the daemon's policy before the daemon sends again.
 */
export const SESSIONS_KEY = "control_sessions";
/** `chrome.storage.session`: the windows control made, so a restarted service worker still keeps them from browser_open. */
export const CONTROL_WINDOWS_KEY = "control_windows";
/** `chrome.storage.local`: the pop-up patterns this extension allowed (the content settings outlive the worker). */
export const POPUP_PATTERNS_KEY = "popup_patterns";
/**
 * `chrome.storage.local`: the permission rules this extension set, per content setting and pattern (I2). Chrome clears an
 * extension's rules of a type only all at once, so a `default` clears the type and sets the others again from here.
 */
export const PERMISSION_RULES_KEY = "permission_rules";
/** The permissions `perms.set` takes, and the content setting each one is. */
export const PERMISSION_SETTINGS = {
  geolocation: "location", notifications: "notifications", audioCapture: "microphone", videoCapture: "camera", clipboardReadWrite: "clipboard",
} as const;
export type ControlPermission = keyof typeof PERMISSION_SETTINGS;
/** The navigation error of a control tab's cancelled HTTP authentication (RB4). */
export const AUTH_CANCELLED_ERROR = "net::ERR_INVALID_AUTH_CREDENTIALS";
/** What a tabs.create request made so far. */
interface Creation { gone: boolean; done: boolean; windowId?: number; tabId?: number }
/** How many finished ones are remembered, for a cancel that crossed the answer on its way. */
const CREATIONS_KEPT = 20;
/** That error's own webNavigation report, this soon after the cancel, is the same failure: it is not sent twice. */
const AUTH_ERROR_SAME_MS = 10_000;
/** At most this many paused sessions are kept. */
const PAUSED_MAX = 50;
/**
 * Control tabs' warning passes (HTTPS-First and certificate warnings), on since Task 17b set the order in which a session
 * takes its tab's attachment back after the pass (Task 1's R6: check it with one command, detach and attach only if that
 * fails; reclaimAfterPass in the daemon). While it is false, `pass.start` answers CONTROL_PASS_OFF and presses nothing.
 * A constant, not a setting (preflight 6).
 */
export const CONTROL_PASS_ENABLED: boolean = true;
/** The `why` of a pass.start while CONTROL_PASS_ENABLED is false. */
export const CONTROL_PASS_OFF = "not yet enabled for control tabs";
/** A control pass ends this long before the daemon gives its pass.start up (PASS_REQUEST_MS), so its answer still finds it. */
const PASS_ANSWER_MS = 2_000;
/** How often a blocked control tab is looked at while its warning page has not shown its own title yet. */
const TITLE_POLL_MS = 100;
/** The `detached` reason of a control tab a restarted service worker found in a pass window it closed. */
export const PASS_INTERRUPTED = "pass_interrupted";
/**
 * A chrome.downloads item and a control tab's Page.downloadWillBegin of the same address are one download when they come
 * this close (F3: which comes first was not measured, so either may wait for the other this long).
 */
export const DOWNLOAD_TIE_MS = 5_000;
/** At most this many untied reports of either side are kept for the tie. */
const DOWNLOAD_LOOSE_MAX = 50;
/** A download's file name is cut to this many characters (its extension kept). */
const DOWNLOAD_NAME_MAX = 150;
/** Device names Windows reserves, with or without an extension. */
const RESERVED_NAME = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\..*)?$/i;

const isWeb = (url: string): boolean => /^https?:/i.test(url);
const hostOf = (url: string): string => { try { return new URL(url).hostname; } catch { return ""; } };
const noFragment = (url: string): string => url.replace(/#.*$/, "");

/** The last segment of an address's path, decoded (undefined when it has none). */
function urlName(url: string): string | undefined {
  try {
    const seg = new URL(url).pathname.split("/").filter(Boolean).at(-1);
    return seg === undefined ? undefined : decodeURIComponent(seg);
  } catch { return undefined; }
}

/**
 * A control tab's download's file name, from the first of `candidates` (a path, a suggested name, an address) that leaves
 * one: its last segment, with control and Windows-invalid characters replaced, no leading or trailing dots and spaces, a
 * reserved device name prefixed with "_", at most DOWNLOAD_NAME_MAX characters. Never empty.
 */
export function downloadName(...candidates: (string | undefined)[]): string {
  for (const c of candidates) {
    if (!c) continue;
    let name = (c.split(/[\\/]/).pop() ?? "").replace(/[\u0000-\u001f\u007f<>:"|?*]/g, "_").replace(/^[. ]+|[. ]+$/g, "").trim();
    if (name === "") continue;
    if (RESERVED_NAME.test(name)) name = `_${name}`;
    if (name.length > DOWNLOAD_NAME_MAX) {
      const dot = name.lastIndexOf(".");
      const ext = dot > 0 && name.length - dot <= 11 ? name.slice(dot) : "";
      name = name.slice(0, DOWNLOAD_NAME_MAX - ext.length).replace(/[. ]+$/, "") + ext;
    }
    return name;
  }
  return "download";
}

/** The addresses a download item is known by (its first and its last), without a fragment. */
const itemUrls = (item: { url?: string; finalUrl?: string }): string[] =>
  [item.url, item.finalUrl].filter((u): u is string => typeof u === "string" && u !== "").map(noFragment);

/** A download item's file name as Chrome has it so far (its last path segment; empty before Chrome chose one). */
const itemName = (item: { filename?: string }): string => (item.filename ?? "").split(/[\\/]/).pop() ?? "";

/**
 * Whether a download item that came after a control tab's Page.downloadWillBegin is that download: one of its addresses
 * is the event's. The name is not compared: Chrome may change it after the event's suggestedFilename (an extension from
 * the mime type, Windows' sanitizing, a cut, the localized default name). A chrome.downloads item has no guid (F3); the
 * time window is the caller's (DOWNLOAD_TIE_MS).
 */
function downloadFits(b: { url: string }, item: { url?: string; finalUrl?: string }): boolean {
  return itemUrls(item).includes(b.url);
}

/**
 * Whether an item that came before a control tab's Page.downloadWillBegin (the late tie, not seen on Chrome 158) may be
 * that download: its address is the event's and its file name is exactly the event's suggestedFilename, both known. A
 * user's item of the same address with another name, or one whose name is not known yet, is never taken this way.
 */
function lateFits(b: { url: string; name: string }, item: { url?: string; finalUrl?: string; filename?: string }): boolean {
  const name = itemName(item);
  return downloadFits(b, item) && b.name !== "" && name === b.name;
}

/** A control tab's download, tied to its tab, and the session that tab was listed in then: by its chrome.downloads id. */
interface OwnDownload { tabId: number; sessionId?: string; url: string; name: string; mime?: string; started: boolean }

/** Why a control pass stopped before its end (its waits reject with it). */
class PassStop extends Error { constructor(readonly why: string) { super(why); } }

/**
 * A control tab as its warning pass sees it (PassSubject): the navigation counters the extension's webNavigation
 * handling fills (ControlOps), and, while a pass.start runs, that request's id, end and failure. The navigation it
 * reports is the one that started last outside a pass, whoever started it; its server redirects are the hosts it reached
 * meanwhile. The daemon passes only a navigation it started itself (WarningPasser): a page's own is otherSite.
 */
class ControlNav implements PassSubject {
  id = "";
  endsAt = 0;
  failure: unknown;
  navigations = 0;
  navError: string | undefined;
  passTried = false;
  passing = false;
  passHost: string | undefined;
  passStartNav = 0;
  passCommitted = false;
  askNav: number | undefined;
  blockShown = false;
  blockNav = -1;
  expectBlock = false;
  ownBlockNav = -1;
  passMs = 0;
  readonly redirectHosts = new Set<string>();
  /** Where the tab's navigation started (without a fragment). */
  navUrl: string | undefined;
  /** The warning the extension reported for the navigation (ev warning): its address and the tab's title then. */
  warning: { url: string; title: string } | undefined;
  /** A pass.start of the tab runs now. */
  running = false;
  readonly cancelledWhy = "the pass was cancelled";
  readonly keepsTab = true as const;
  private back: number | undefined;
  private stop = new AbortController();
  private readonly watchers = new Set<() => void>();

  constructor(public tabId: number | undefined) {}

  get signal(): AbortSignal { return this.stop.signal; }

  /** A pass.start begins: its request id, its end, and the window the tab goes back to. */
  begin(id: string, endsAt: number, back: number | undefined): void {
    this.id = id;
    this.endsAt = endsAt;
    this.back = back;
    this.failure = undefined;
    this.stop = new AbortController();
    this.running = true;
  }

  end(): void { this.running = false; }

  /** The tab's own server redirect reached `url`: its host counts (never during a pass, whose navigations are its own). */
  reached(url: string): void {
    if (this.passing || this.navUrl === undefined) return;
    const h = hostOf(url);
    if (h !== "" && h !== hostOf(this.navUrl)) this.redirectHosts.add(h);
  }

  fail(why: string): void {
    if (!this.running || this.failure) return;
    this.failure = new PassStop(why);
    this.stop.abort();
    this.poke();
  }

  poke(): void { for (const w of [...this.watchers]) w(); }

  until(test: () => boolean, ms: number): Promise<boolean> {
    return new Promise((resolve, reject) => {
      const done = (): void => { clearTimeout(timer); this.watchers.delete(check); };
      const check = (): void => {
        if (this.failure) { done(); reject(this.failure); } else if (test()) { done(); resolve(true); }
      };
      const timer = setTimeout(() => { done(); if (this.failure) reject(this.failure); else resolve(test()); }, Math.max(0, ms));
      this.watchers.add(check);
      check();
    });
  }

  async sleep(ms: number): Promise<void> { await this.until(() => false, ms); }

  race<T>(p: Promise<T>): Promise<T> {
    if (this.failure) return Promise.reject(this.failure);
    const signal = this.stop.signal;
    return new Promise((resolve, reject) => {
      const onStop = (): void => reject(this.failure);
      signal.addEventListener("abort", onStop, { once: true });
      p.then(
        (v) => { signal.removeEventListener("abort", onStop); resolve(v); },
        (e) => { signal.removeEventListener("abort", onStop); reject(this.failure ?? e); },
      );
    });
  }

  /** A control tab's pop-ups are the session's: the pass never closes them. */
  passPopups(): number[] { return []; }
  blockedPopup(): boolean { return false; }
  returnWindow(): number | undefined { return this.back; }
  tabGone(): unknown { return this.failure ?? new PassStop("the tab was closed"); }
}

/**
 * The tabs and windows another part of the extension owns (the Reader's work and pass windows): never control's.
 * `tookDownload`: the Reader took this chrome.downloads item as a read's (it is not kept for a later download tie).
 */
export interface OtherTabs { owns(tabId: number): boolean; ownsWindow(windowId: number): boolean; tookDownload?(id: number): boolean }
/** What the Reader asks of control (Reader.answerAuth, userWindow, syncRules). */
export interface ControlTabs {
  owns(tabId: number): boolean;
  ownsWindow(windowId: number): boolean;
  /** A tab of a session the user paused: the user's for now (its HTTP authentication is not answered). */
  isPaused(tabId: number): boolean;
  /** A control tab's top document asked for HTTP authentication and the extension cancelled it. */
  authCancelled(d: { tabId: number; frameId: number; url: string }): void;
  /** The admin origins control tabs may not request now (browser.block_admin); none while it is off. */
  adminBlocked(): readonly string[];
  /** Every control tab now (a tab of a session, a tab or pop-up control opened, a tab attached): what the admin rule lists. */
  tabIds(): number[];
  /** `l` is called when the admin origins or the control tabs change while the origins are not empty. */
  onAdminChange(l: () => void): void;
  /** A control tab began this download (its Page.downloadWillBegin of the same address): never a read's. */
  claimsDownload?(item: chrome.downloads.DownloadItem): boolean;
}
/** A session as the popup shows it. */
export interface PopupSession { sessionId: string; label: string; tabs: number; paused: boolean }
type Link = { sendLarge(m: unknown): boolean };
type Bounds = Pick<WindowInfo, "left" | "top" | "width" | "height">;
/** A dialog open in a tab (or in one of its child sessions), from the relayed CDP events. */
interface OpenDialog { tabId: number; sessionId?: string; type: keyof DialogAnswers; defaultPrompt: string }

const isInt = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v);
const bad = (message: string): DebuggerError => new DebuggerError("bad_request", message);

/** An http or https origin as a URL, or a bad_request. */
function webOrigin(origin: string): URL {
  let u: URL;
  try { u = new URL(origin); } catch { throw bad(`not an origin: ${origin}`); }
  if ((u.protocol !== "http:" && u.protocol !== "https:") || u.origin === "null") throw bad(`only http and https origins take permissions (got ${origin})`);
  return u;
}

/** The content setting a permission name is. */
function permissionSetting(p: string): (typeof PERMISSION_SETTINGS)[ControlPermission] {
  if (!Object.hasOwn(PERMISSION_SETTINGS, p)) throw bad(`unknown permission ${p} (known: ${Object.keys(PERMISSION_SETTINGS).join(", ")})`);
  return PERMISSION_SETTINGS[p as ControlPermission];
}

/** An address a content-settings pattern covers ("*://*.example.com/*": https://www.example.com/), to ask what holds there; none for every site. */
function addressIn(pattern: string): string | undefined {
  const m = /^(\*|https?):\/\/(\*\.)?([^/*]+)\/\*$/.exec(pattern);
  return m ? `${m[1] === "*" ? "https" : m[1]}://${m[2] ? "www." : ""}${m[3]}/` : undefined;
}

function tabInfo(t: chrome.tabs.Tab, targetId?: string): TabInfo {
  const url = t.pendingUrl || t.url || "";
  return {
    tabId: t.id ?? -1, windowId: t.windowId, ...(targetId !== undefined ? { targetId } : {}), url, title: t.title ?? "",
    ...(t.openerTabId !== undefined ? { openerTabId: t.openerTabId } : {}), muted: t.mutedInfo?.muted === true, active: t.active === true, attachable: isAttachable(url),
  };
}

export class ControlOps implements ControlTabs {
  /** The sessions as the daemon last listed them, by id. */
  private readonly sessionList = new Map<string, { label: string; tabs: number[] }>();
  /** Each control tab's session: the listed tabs, and the pop-ups they opened (until a list names them). */
  private readonly tabSession = new Map<number, string>();
  /** Tabs tabs.create made, and pop-ups of control tabs: control's even before a session list names them. */
  private readonly created = new Set<number>();
  private readonly popups = new Set<number>();
  /** The windows tabs.create made (never the user's: Reader.userWindow leaves them out). */
  private readonly windows = new Set<number>();
  /** The sessions the user paused (id -> label), and the tabs refused because of them now. */
  private readonly paused = new Map<string, string>();
  private refusedTabs = new Set<number>();
  /** The dialogs open now, by "tab/session". */
  private readonly dialogs = new Map<string, OpenDialog>();
  /** The daemon's dialog answers (control.sessions); DEFAULT_ANSWERS until it sends some. */
  private answers: DialogAnswers | undefined;
  /** The last tab info sent for a control tab (its removal is reported with it). */
  private readonly known = new Map<number, TabInfo>();
  /** A control tab's top document whose HTTP authentication was cancelled, and when. */
  private readonly authCancels = new Map<number, number>();
  /** Tabs a debugger was attached to when this worker started: maybe this extension's, from before. */
  private readonly leftovers = new Set<number>();
  /** The admin origins control tabs may not request (browser.block_admin, `admin.block`); the daemon sends them again at each welcome. */
  private adminOrigins: string[] = [];
  private adminListener: (() => void) | undefined;
  private isOnline = false;
  /** A session list came from the daemon in this worker (it is newer than the one kept in SESSIONS_KEY). */
  private listed = false;
  private offlineTimer: ReturnType<typeof setTimeout> | undefined;
  private startupTimer: ReturnType<typeof setTimeout> | undefined;
  /** The pop-up patterns allowed, as kept in POPUP_PATTERNS_KEY (read once). */
  private popupPatterns: Promise<Set<string>> | undefined;
  private popupWrite: Promise<void> = Promise.resolve();
  private permWrite: Promise<void> = Promise.resolve();
  private readonly hook: PageHook;
  private restored: Promise<void> = Promise.resolve();
  /** The extension's warning passes (shared with the Reader: one turn and one guard, F8). */
  readonly passes: PassFlow;
  private readonly passEnabled: boolean;
  /** Each control tab's navigation as its warning pass needs it, and the running pass.starts by request id. */
  private readonly navs = new Map<number, ControlNav>();
  private readonly passRuns = new Map<string, ControlNav>();
  /** The daemon's latest tabs.create requests: what each made, and whether the daemon still waits for it. */
  private readonly creations = new Map<string, Creation>();
  /** Control tabs' Page.downloadWillBegin not tied to a chrome.downloads item yet (DOWNLOAD_TIE_MS at most). */
  private readonly begun: { tabId: number; url: string; name: string; at: number }[] = [];
  /** chrome.downloads items no control tab's download was tied to yet (DOWNLOAD_TIE_MS at most): a Page.downloadWillBegin may come after them. */
  private readonly loose = new Map<number, { item: chrome.downloads.DownloadItem; at: number }>();
  /** The control tabs' downloads, by chrome.downloads id, until they end. */
  private readonly ownDownloads = new Map<number, OwnDownload>();
  /** The guids of the last Page.downloadWillBegin events (one download is tied once). */
  private readonly guids: string[] = [];

  /**
   * Registers its browser event listeners: make it at the service worker's top level. `other`: the tabs and windows of
   * the Reader (evaluated when needed, so it may name a Reader made after this).
   */
  constructor(private readonly link: Link, private readonly dbg: DebuggerOps, private readonly openers: Openers, private readonly other?: OtherTabs, o: { passes?: PassFlow; /** Tests only: CONTROL_PASS_ENABLED overridden. */ passEnabled?: boolean } = {}) {
    this.passes = o.passes ?? new PassFlow({ send: (m) => link.sendLarge(m) });
    this.passEnabled = o.passEnabled ?? CONTROL_PASS_ENABLED;
    // A restarted worker closed a pass window with a control tab in it: the tab was let go there, and is attached again.
    this.passes.onInterrupted((tabId) => this.send({ op: "ev", kind: "detached", tabId, reason: PASS_INTERRUPTED }));
    this.hook = new PageHook({ send: (e) => this.send(e), attached: () => this.dbg.attached(), owns: (t) => this.owns(t), isPaused: (t) => this.refusedTabs.has(t) });
    openers.onOpened((tabId, openerTabId, url, via, again) => { if (!again) { this.hook.opened(tabId, openerTabId); this.onOpened(tabId, openerTabId, url, via); } });
    chrome.debugger.onEvent.addListener((source, method, params) => this.onCdpEvent(source, method, params));
    chrome.debugger.onDetach.addListener((source) => { if (source.tabId !== undefined) this.forgetDialogs(source.tabId); });
    chrome.webNavigation.onBeforeNavigate.addListener((d) => this.onBeforeNavigate(d));
    chrome.webNavigation.onCommitted.addListener((d) => this.onCommitted(d));
    chrome.webNavigation.onErrorOccurred.addListener((d) => this.onNavError(d));
    chrome.tabs.onRemoved.addListener((tabId, info) => this.onTabRemoved(tabId, info.windowId));
    chrome.windows.onRemoved.addListener((id) => { if (this.windows.delete(id)) void this.saveWindows(); });
    chrome.downloads.onDeterminingFilename.addListener((item, suggest) => this.onDeterminingFilename(item, suggest));
    chrome.downloads.onChanged.addListener((delta) => this.onDownloadChanged(delta));
  }

  /**
   * At service worker start: takes the paused sessions and the control windows back, and starts the offline timer when a debugger is still
   * attached from before (the worker the browser stopped had no chance to say the daemon left), or when no welcome comes
   * within STARTUP_ONLINE_MS.
   */
  start(): Promise<void> {
    this.startupTimer = setTimeout(() => { this.startupTimer = undefined; if (!this.isOnline) this.offline(); }, STARTUP_ONLINE_MS);
    this.restored = (async () => {
      try {
        const got = (await chrome.storage.session.get(PAUSED_KEY))[PAUSED_KEY];
        if (typeof got === "object" && got !== null) {
          for (const [id, label] of Object.entries(got as Record<string, unknown>)) if (isControlSessionId(id) && typeof label === "string") this.paused.set(id, label);
        }
      } catch { /* none paused */ }
      try {
        const got = (await chrome.storage.session.get(SESSIONS_KEY))[SESSIONS_KEY] as { sessions?: unknown; answers?: unknown; popups?: unknown } | undefined;
        const list = asSessions(got?.sessions ?? []);
        // A list the daemon sent meanwhile is newer.
        if (!this.listed && typeof list !== "string") {
          for (const s of list) {
            this.sessionList.set(s.sessionId, { label: s.label, tabs: [...s.tabs] });
            for (const tab of s.tabs) this.tabSession.set(tab, s.sessionId);
          }
          for (const entry of Array.isArray(got?.popups) ? got.popups as unknown[] : []) {
            const [tab, session] = Array.isArray(entry) ? entry as unknown[] : [];
            if (!isInt(tab)) continue;
            this.popups.add(tab);
            if (isControlSessionId(session) && !this.tabSession.has(tab)) this.tabSession.set(tab, session);
          }
          this.answers ??= asDialogAnswers(got?.answers);
        }
      } catch { /* nothing kept */ }
      this.applyPauses();
      try {
        const got = (await chrome.storage.session.get(CONTROL_WINDOWS_KEY))[CONTROL_WINDOWS_KEY];
        for (const id of Array.isArray(got) ? got : []) {
          if (isInt(id) && (await chrome.windows.get(id).then(() => true, () => false))) this.windows.add(id);
        }
        await this.saveWindows();
      } catch { /* none kept */ }
      try {
        for (const t of await chrome.debugger.getTargets()) if (t.attached && t.type === "page" && t.tabId !== undefined) this.leftovers.add(t.tabId);
      } catch { /* nothing known */ }
      if (this.leftovers.size > 0 && !this.isOnline) this.offline();
      // A session list that came before the targets were listed did not see these leftovers.
      if (this.isOnline && this.listed) this.sweepLeftovers();
    })();
    return this.restored;
  }

  // Tabs.

  /** Every tab of the profile but the Reader's: `all: false` leaves out the ones no extension may attach to. */
  async tabsList(o: { all: boolean }): Promise<TabInfo[]> {
    const [tabs, targets] = await Promise.all([chrome.tabs.query({}), chrome.debugger.getTargets().catch(() => [] as chrome.debugger.TargetInfo[])]);
    const ids = new Map(targets.filter((t) => t.type === "page" && t.tabId !== undefined).map((t) => [t.tabId!, t.id]));
    // A control tab in a pass window (its pass runs) is still listed: the window is the Reader's, the tab is not.
    return tabs
      .filter((t) => t.id !== undefined && !this.other?.owns(t.id) && (this.owns(t.id) || !this.other?.ownsWindow(t.windowId)))
      .map((t) => tabInfo(t, ids.get(t.id!)))
      .filter((t) => o.all || t.attachable);
  }

  /**
   * Opens a control tab: in a new unfocused window (`newWindow`, also when no `windowId` is given) or in `windowId`,
   * not active. It is made blank, attached and armed, and only then sent to `url`, so nothing in the page runs before
   * the debugger is there. The window's first tab is the work tab: no blank placeholder is left. When the attach fails,
   * the tab (or the window) is closed again.
   */
  async tabsCreate(o: { url: string; windowId?: number; newWindow?: { focused: false }; attach: false }, made?: Creation): Promise<TabInfo>;
  async tabsCreate(o: { url: string; windowId?: number; newWindow?: { focused: false }; attach?: true }, made?: Creation): Promise<TabInfo & { armed: AttachResult }>;
  async tabsCreate(o: { url: string; windowId?: number; newWindow?: { focused: false }; attach?: boolean }, made?: Creation): Promise<TabInfo | (TabInfo & { armed: AttachResult })> {
    let tabId: number;
    let madeWindow: number | undefined;
    if (o.windowId !== undefined && !o.newWindow) {
      const t = await chrome.tabs.create({ windowId: o.windowId, url: "about:blank", active: false });
      if (t.id === undefined) throw new DebuggerError("upstream_error", "the browser did not open the tab");
      tabId = t.id;
      if (made !== undefined) made.tabId = tabId;
    } else {
      const bounds = newWindowBounds(await lastFocusedWindow());
      const w = await chrome.windows.create({ url: "about:blank", focused: false, ...bounds });
      if (made !== undefined && w?.id !== undefined) made.windowId = w.id;
      const first = w?.tabs?.[0]?.id;
      if (w?.id !== undefined && first === undefined) await chrome.windows.remove(w.id).catch(() => {});
      if (w?.id === undefined || first === undefined) throw new DebuggerError("upstream_error", "the browser did not open the window");
      madeWindow = w.id;
      this.windows.add(w.id);
      void this.saveWindows();
      tabId = first;
    }
    if (made?.gone === true) throw new DebuggerError("unreachable", "the daemon gave the request up");
    this.created.add(tabId);
    this.adminTabsChanged();
    if (o.attach === false) {
      // The quiet-mode comparison: no debugger, ever (a tab read by tab.snapshot only); its page opens at once.
      const t = await chrome.tabs.update(tabId, { url: o.url });
      const info = { ...tabInfo(t ?? (await chrome.tabs.get(tabId))), url: o.url };
      this.known.set(tabId, info);
      return info;
    }
    let armed: AttachResult;
    try {
      armed = await this.dbg.attach(tabId);
    } catch (e) {
      this.created.delete(tabId);
      this.adminTabsChanged();
      if (madeWindow !== undefined) await chrome.windows.remove(madeWindow).catch(() => {});
      else await chrome.tabs.remove(tabId).catch(() => {});
      throw e;
    }
    const t = await chrome.tabs.update(tabId, { url: o.url });
    const info = { ...tabInfo(t ?? (await chrome.tabs.get(tabId)), armed.targetId), url: o.url };
    this.known.set(tabId, info);
    return { ...info, armed };
  }

  /** Changes a tab. A navigation first attaches and arms the tab, so its `beforeunload` reaches CDP (spike 3). */
  async tabsUpdate(tabId: number, o: { url?: string; active?: boolean; muted?: boolean }): Promise<TabInfo> {
    if (o.url !== undefined) await this.armFirst(tabId);
    const t = await chrome.tabs.update(tabId, { ...(o.url !== undefined ? { url: o.url } : {}), ...(o.active !== undefined ? { active: o.active } : {}), ...(o.muted !== undefined ? { muted: o.muted } : {}) });
    const info = tabInfo(t ?? (await chrome.tabs.get(tabId)));
    const out = o.url !== undefined ? { ...info, url: o.url } : info;
    if (this.owns(tabId)) this.known.set(tabId, out);
    return out;
  }

  /** Closes a tab, attached and armed first: a `beforeunload` of a tab no debugger watches would hang tabs.remove. */
  async tabsClose(tabId: number): Promise<void> {
    await this.armFirst(tabId);
    await chrome.tabs.remove(tabId);
  }

  /** Reloads a tab, attached and armed first (a reload asks `beforeunload` too). */
  async tabsReload(tabId: number): Promise<void> {
    await this.armFirst(tabId);
    await chrome.tabs.reload(tabId);
  }

  /**
   * The page of an owned tab as `snapshot` sees it, in every frame (chrome.scripting.executeScript with allFrames, no
   * CDP): `{main, frames}`. The debugger and the daemon's gate are not in this path, so it refuses a tab no control
   * session holds (or one the user paused) and drops the frames on file: addresses unless the daemon allows them (J15:
   * with file access on, the extension could read a home file the gate would have blocked).
   */
  async tabSnapshot(tabId: number, allowFile: boolean): Promise<{ main: Snapshot; frames: Snapshot[] }> {
    if (!this.owns(tabId)) throw bad(`tab ${tabId} is not a control session's tab`);
    if (this.refusedTabs.has(tabId)) throw bad(`tab ${tabId} belongs to a session the user paused`);
    const results = await chrome.scripting.executeScript({ target: { tabId, allFrames: true }, injectImmediately: true, func: snapshot, args: [HIDDEN_ATTR] });
    let main: Snapshot | undefined;
    const frames: Snapshot[] = [];
    for (const r of results ?? []) {
      const v = r.result as Snapshot | undefined;
      if (!v || typeof v.url !== "string" || typeof v.html !== "string") continue;
      if (!allowFile && /^file:/i.test(v.url)) continue;
      if (r.frameId === 0) main = v; else frames.push(v);
    }
    if (!main) throw new DebuggerError("upstream_error", "scripts cannot run in the tab's page (a browser page, a viewer, or a file the extension may not read)");
    return { main, frames };
  }

  // Windows.

  /** A window's bounds and state; undefined when it is gone. */
  async windowsGet(windowId: number): Promise<WindowInfo | undefined> {
    const w = await chrome.windows.get(windowId).catch(() => undefined);
    return w ? windowInfo(w) : undefined;
  }

  /** Moves, sizes or restores a window; it takes the focus only when `focused: true` says so; `attention` flashes its taskbar button. */
  async windowsUpdate(windowId: number, o: Partial<Bounds> & { focused?: boolean; attention?: boolean; state?: "normal" }): Promise<WindowInfo> {
    const upd: chrome.windows.UpdateInfo = {};
    for (const k of ["left", "top", "width", "height"] as const) if (o[k] !== undefined) upd[k] = o[k];
    if (o.focused !== undefined) upd.focused = o.focused;
    if (o.attention === true) upd.drawAttention = true;
    if (o.state !== undefined) upd.state = o.state;
    return windowInfo(await chrome.windows.update(windowId, upd));
  }

  // Site settings.

  /**
   * Lets these sites open pop-ups (`<all_urls>`: every site). Only what is not allowed yet is written: Chrome keeps the
   * rules, and tells every open tab of each one written. The whole list comes at every start of the daemon; writing it
   * anew kept a browser with 40 tabs busy for 7 s (446 rules), with 100 tabs for 16 s. Asking takes 0.1 s.
   */
  async popupsAllow(patterns: string[]): Promise<void> {
    await this.editPopups(async (allowed) => {
      for (const p of patterns) {
        const at = addressIn(p);
        const now = at === undefined ? undefined : await chrome.contentSettings.popups.get({ primaryUrl: at }).catch(() => undefined);
        if (now?.setting !== "allow") await chrome.contentSettings.popups.set({ primaryPattern: p, setting: "allow" });
        allowed.add(p);
      }
    });
  }

  /**
   * Gives these sites' pop-ups back to Chrome's own setting. Chrome clears only all of an extension's rules at once,
   * so the others are set again after the clear. `all` (the daemon's `browser popups reset`) gives back every pattern
   * this extension ever set, named or not; a setting the user made is not the extension's and is never touched.
   */
  async popupsClear(patterns: string[], o: { all?: boolean } = {}): Promise<void> {
    await this.editPopups(async (allowed) => {
      if (o.all) allowed.clear();
      for (const p of patterns) allowed.delete(p);
      await chrome.contentSettings.popups.clear({});
      for (const p of allowed) await chrome.contentSettings.popups.set({ primaryPattern: p, setting: "allow" });
    });
  }

  /**
   * Sets permissions (geolocation, notifications, audioCapture, videoCapture, clipboardReadWrite) for an origin as a rule
   * of this extension, recorded. `default` (I2: a grant given back) removes this extension's rule for the origin instead:
   * the type's rules are cleared and the extension's others set again, so the user's own setting (or Chrome's default)
   * applies there as before, and the site does not show as controlled by the extension.
   */
  async permsSet(origin: string, permissions: string[], setting: "allow" | "block" | "ask" | "default"): Promise<void> {
    const u = webOrigin(origin);
    if (!["allow", "block", "ask", "default"].includes(setting)) throw bad(`a permission setting is allow, block, ask or default (got ${String(setting)})`);
    const names = permissions.map(permissionSetting);
    const primaryPattern = `${u.protocol}//${u.host}/*`;
    await this.editPerms(async (rules) => {
      for (const name of [...new Set(names)]) {
        const cs = chrome.contentSettings[name] as chrome.contentSettings.ContentSetting<string>;
        const own = rules[name] ?? {};
        if (setting === "default") {
          delete own[primaryPattern];
          await cs.clear({});
          for (const [pattern, value] of Object.entries(own)) await cs.set({ primaryPattern: pattern, setting: value });
        } else {
          own[primaryPattern] = setting;
          await cs.set({ primaryPattern, setting });
        }
        if (Object.keys(own).length > 0) rules[name] = own; else delete rules[name];
      }
    });
  }

  /** The content setting in force for an origin, per permission ("ask" when no rule says otherwise). */
  async permsGet(origin: string, permissions: string[]): Promise<Record<string, string>> {
    const u = webOrigin(origin);
    const names = permissions.map(permissionSetting);
    const out: Record<string, string> = {};
    for (const [i, name] of names.entries()) {
      const got = await (chrome.contentSettings[name] as chrome.contentSettings.ContentSetting<string>).get({ primaryUrl: `${u.origin}/` });
      out[permissions[i]!] = got.setting;
    }
    return out;
  }

  // The page hook (hook-sites.ts).

  /** Registers the page hook for these sites (none: removes it). */
  hookSites(sites: string[]): Promise<void> { return this.hook.sites(sites); }

  /** A message of the page hook's bridge; see PageHook.message. */
  onHookMessage(msg: unknown, sender: { id?: string; url?: string; origin?: string; tab?: { id?: number } }): boolean { return this.hook.message(msg, sender); }

  /** How many page-hook dialog records are held now. */
  hookRecords(): number { return this.hook.size(); }

  /** The last dialog the page hook saw in the tab within HOOK_DIALOG_MS, for DebuggerOps. */
  hookDialog(tabId: number): HookDialog | undefined { return this.hook.dialog(tabId); }

  // Sessions.

  /**
   * The daemon's whole list of control sessions, and its dialog answers. The tabs of a paused session (and their pop-ups)
   * are refused at once, also the ones a newer list adds; a tab that left a paused session is allowed again.
   */
  sessions(list: ControlSession[], answers?: DialogAnswers): void {
    this.listed = true;
    this.sessionList.clear();
    for (const [tab] of [...this.tabSession]) if (!this.popups.has(tab)) this.tabSession.delete(tab);
    for (const s of list) {
      this.sessionList.set(s.sessionId, { label: s.label, tabs: [...s.tabs] });
      for (const tab of s.tabs) this.tabSession.set(tab, s.sessionId);
    }
    if (answers) this.answers = { ...answers };
    this.applyPauses();
    void this.saveSessions();
    if (this.isOnline) this.sweepLeftovers();
    this.adminTabsChanged();
  }

  /** The ids of the paused sessions. */
  pausedSessions(): string[] { return [...this.paused.keys()]; }

  /** The sessions for the popup: the listed ones, and paused ones no list names now (so they can be resumed). */
  popupSessions(): PopupSession[] {
    const out: PopupSession[] = [...this.sessionList].map(([sessionId, s]) => ({ sessionId, label: s.label, tabs: this.tabsOf(sessionId).length, paused: this.paused.has(sessionId) }));
    for (const [sessionId, label] of this.paused) if (!this.sessionList.has(sessionId)) out.push({ sessionId, label, tabs: 0, paused: true });
    return out;
  }

  /** The user paused a session in the popup: its tabs are detached and refused (`paused_by_user`) until resume. */
  async pause(sessionId: string): Promise<boolean> {
    await this.restored;
    const label = this.sessionList.get(sessionId)?.label ?? this.paused.get(sessionId);
    if (label === undefined) return false;
    this.paused.delete(sessionId);   // the newest pause goes last
    this.paused.set(sessionId, label);
    const evicted: [string, string][] = [];
    while (this.paused.size > PAUSED_MAX) {
      const [oldest, oldLabel] = this.paused.entries().next().value!;
      this.paused.delete(oldest);
      evicted.push([oldest, oldLabel]);
    }
    this.applyPauses();
    this.send({ op: "ev", kind: "paused", sessionId, label });
    // The oldest pause beyond PAUSED_MAX is let go: the daemon hears of it as a resume.
    for (const [id, old] of evicted) this.send({ op: "ev", kind: "resumed", sessionId: id, label: this.sessionList.get(id)?.label ?? old });
    await this.savePaused();
    return true;
  }

  async resume(sessionId: string): Promise<boolean> {
    await this.restored;
    const label = this.paused.get(sessionId);
    if (label === undefined) return false;
    this.paused.delete(sessionId);
    this.applyPauses();
    this.send({ op: "ev", kind: "resumed", sessionId, label: this.sessionList.get(sessionId)?.label ?? label });
    await this.savePaused();
    return true;
  }

  // The daemon's link.

  /** The link closed (or no welcome came): OFFLINE_DETACH_MS from now, dialogs are answered and debuggers detached. */
  offline(): void {
    this.isOnline = false;
    if (this.offlineTimer !== undefined) return;   // the first trigger counts
    this.offlineTimer = setTimeout(() => { this.offlineTimer = undefined; void this.expire().catch(() => {}); }, OFFLINE_DETACH_MS);
  }

  /**
   * A welcome came: nothing is detached. The page hook's registration is removed: the daemon sends the sites of its live
   * sessions behind the welcome (after this clear), and a daemon whose last session ended meanwhile sends none.
   */
  online(): void {
    this.isOnline = true;
    void this.hook.sites([]).catch(() => undefined);
    this.adminBlock([]);
    clearTimeout(this.offlineTimer);
    this.offlineTimer = undefined;
    clearTimeout(this.startupTimer);
    this.startupTimer = undefined;
  }

  // Warning passes (Task 17).

  /**
   * `pass.start {tabId, kind, host}`: passes the warning the tab reported (ev warning) with the extension's pass flow
   * (pass.ts), the tab's own window as where it goes back. Off while CONTROL_PASS_ENABLED (or the tests' override) is false (nothing is pressed).
   */
  /** `clipboard.write {text}`: the offscreen document copies it (clipboard.ts). */
  clipboardWrite(text: string): Promise<void> { return writeClipboard(text); }

  async passStart(id: string, tabId: number, kind: WarningKind, host: string): Promise<PassStartAnswer> {
    if (!this.owns(tabId) || this.refusedTabs.has(tabId)) return { passed: false, why: "the tab is not a control session's" };
    if (!this.passEnabled) return { passed: false, why: CONTROL_PASS_OFF, off: true };
    const nav = this.navs.get(tabId);
    const warning = nav?.warning;
    if (!nav || !warning) return { passed: false, why: "the tab reported no warning to pass" };
    if (nav.running) return { passed: false, why: PASS_WHY.again };
    if (hostOf(warning.url).toLowerCase() !== host.toLowerCase()) return { passed: false, why: PASS_WHY.otherSite };
    const tab = await chrome.tabs.get(tabId).catch(() => undefined);
    if (!tab) return { passed: false, why: "the tab was closed" };
    nav.begin(id, Date.now() + PASS_REQUEST_MS - PASS_ANSWER_MS, tab.windowId);
    this.passRuns.set(id, nav);
    let got: { ok: boolean; why?: string; blockedAgain?: boolean; pressed?: true };
    try {
      got = await this.passes.passAndLoad(nav, kind, warning.title || hostOf(warning.url), warning.url);
    } catch (e) {
      got = { ok: false, why: nav.failure instanceof PassStop ? nav.failure.why : e instanceof Error ? e.message : String(e) };
    } finally {
      nav.end();
      this.passRuns.delete(id);
    }
    if (got.ok) return { passed: true };
    if (got.blockedAgain) return { passed: false, why: BLOCKED_BY_CHROME };
    return { passed: false, why: got.why ?? PASS_WHY.noAnswer, ...(got.pressed ? { pressed: true as const } : {}) };
  }

  /**
   * The daemon gave request `target` up (its timeout, a cancel): a pass stops, and what a tabs.create made is closed, now
   * or as soon as the browser has made it. Nobody owns it, and a blank window would stay for good.
   */
  cancel(target: unknown): void {
    if (typeof target !== "string") return;
    this.passRuns.get(target)?.fail("the pass was cancelled");
    const c = this.creations.get(target);
    if (c !== undefined) { c.gone = true; if (c.done) void this.closeCreation(target); }
  }

  /** Opens the tab request `id` asks for; one the daemon does not wait for any more is closed again. */
  async tabsCreateFor(id: string, o: { url: string; windowId?: number; newWindow?: { focused: false }; attach?: false }): Promise<TabInfo> {
    const c: Creation = { gone: false, done: false };
    this.creations.set(id, c);
    for (const old of this.creations.keys()) { if (this.creations.size <= CREATIONS_KEPT) break; if (this.creations.get(old)!.done) this.creations.delete(old); }
    try {
      const { attach, ...at } = o;
      return attach === false ? await this.tabsCreate({ ...at, attach }, c) : await this.tabsCreate(at, c);
    } catch (e) {
      // It failed and closed what it had made.
      if (!c.gone) this.creations.delete(id);
      throw e;
    } finally {
      c.done = true;
      if (c.gone) await this.closeCreation(id);
    }
  }

  private async closeCreation(id: string): Promise<void> {
    const c = this.creations.get(id);
    this.creations.delete(id);
    if (c?.windowId !== undefined) await chrome.windows.remove(c.windowId).catch(() => {});
    else if (c?.tabId !== undefined) await chrome.tabs.remove(c.tabId).catch(() => {});
  }

  /** The link closed: every pass stops, and a tab still being opened is closed (their answers would reach nobody). */
  stopPasses(): void {
    for (const c of this.creations.values()) if (!c.done) c.gone = true;
    for (const nav of [...this.passRuns.values()]) nav.fail("the link to the daemon closed");
  }

  // What the Reader asks.

  /** A tab of a control session, a tab control opened or a pop-up of one, or a tab attached now; never the Reader's. */
  owns(tabId: number): boolean {
    if (this.other?.owns(tabId)) return false;
    return this.tabSession.has(tabId) || this.created.has(tabId) || this.popups.has(tabId) || this.dbg.attached().includes(tabId);
  }

  /** A window control made for a session. */
  ownsWindow(windowId: number): boolean { return this.windows.has(windowId); }

  isPaused(tabId: number): boolean { return this.refusedTabs.has(tabId); }

  // browser.block_admin (9.4): the Reader writes the rule (reader.ts syncRules: one writer of the session rules, P10).

  adminBlocked(): readonly string[] { return this.adminOrigins; }

  tabIds(): number[] {
    const ids = new Set<number>([...this.tabSession.keys(), ...this.created, ...this.popups, ...this.dbg.attached()]);
    return [...ids].filter((id) => this.owns(id)).sort((a, b) => a - b);
  }

  onAdminChange(l: () => void): void { this.adminListener = l; }

  /** `admin.block`: the origins to block for control tabs (none: off). */
  adminBlock(origins: string[]): void {
    const next = [...new Set(origins)].sort();
    if (JSON.stringify(next) === JSON.stringify(this.adminOrigins)) return;
    this.adminOrigins = next;
    this.adminListener?.();
  }

  /** The control tabs changed: the admin rule follows them (nothing to write while the block is off). */
  private adminTabsChanged(): void {
    if (this.adminOrigins.length > 0) this.adminListener?.();
  }

  authCancelled(d: { tabId: number; frameId: number; url: string }): void {
    if (this.refusedTabs.has(d.tabId)) return;   // a paused tab's events are not the daemon's
    this.authCancels.set(d.tabId, Date.now());
    this.send({ op: "ev", kind: "nav_error", tabId: d.tabId, frameId: d.frameId, url: d.url, error: AUTH_CANCELLED_ERROR });
  }

  // Downloads (Task 14, design 5 7.5).

  /**
   * Whether a control tab began this download: a Page.downloadWillBegin it fits (downloadFits) came within DOWNLOAD_TIE_MS,
   * or it is tied already. Only looks (the tie is made when Chrome asks for the file's place): the Reader asks it before it
   * takes a download, so a control tab's is never a read's.
   */
  claimsDownload(item: chrome.downloads.DownloadItem): boolean {
    if (this.ownDownloads.has(item.id)) return true;
    this.pruneDownloads();
    return this.begun.some((b) => downloadFits(b, item));
  }

  /** A download's tab and the session the tab is listed in now (it stays the download's: the file goes to its folder). */
  private ownerOf(tabId: number): { tabId: number; sessionId?: string } {
    const sessionId = this.tabSession.get(tabId);
    return { tabId, ...(sessionId !== undefined ? { sessionId } : {}) };
  }

  /**
   * Chrome asks where a download goes. Only a download a control tab's own Page.downloadWillBegin ties to it is a session's
   * (F3; there is no other rule, so a download the user starts in their own tab, on any page, is never taken). It goes to
   * `Sonbal/<session id>/<name>` under the Downloads folder (an extension cannot send it further; `Sonbal/<name>` for a tab
   * no session list named yet), uniquified on a clash, and is reported started. Every other one is answered at once with no
   * suggestion, so the user's downloads go where the user's browser puts them; `suggest` is called whatever happens.
   */
  private onDeterminingFilename(item: chrome.downloads.DownloadItem, suggest: (s?: chrome.downloads.FilenameSuggestion) => void): void {
    let own: OwnDownload | undefined;
    let suggestion: chrome.downloads.FilenameSuggestion | undefined;
    try {
      own = this.tieBegun(item);
      if (!own) {
        if (!this.other?.tookDownload?.(item.id)) this.keepLoose(item);
        return;
      }
      own.name = downloadName(item.filename, own.name, urlName(item.finalUrl || item.url));
      if (item.mime) own.mime = item.mime;
      suggestion = { filename: `${BRAND.product}/${own.sessionId !== undefined ? `${own.sessionId}/` : ""}${own.name}`, conflictAction: "uniquify" };
    } finally {
      suggest(suggestion);
    }
    this.reportStarted(item.id, own);
  }

  /** Ties `item` to the oldest fitting Page.downloadWillBegin of a control tab (each one ties one item); the download, if it did. */
  private tieBegun(item: chrome.downloads.DownloadItem): OwnDownload | undefined {
    const known = this.ownDownloads.get(item.id);
    if (known) return known;
    this.pruneDownloads();
    const i = this.begun.findIndex((b) => downloadFits(b, item));
    if (i < 0) return undefined;
    const [b] = this.begun.splice(i, 1);
    const own: OwnDownload = { ...this.ownerOf(b!.tabId), url: item.url, name: b!.name, ...(item.mime ? { mime: item.mime } : {}), started: false };
    this.ownDownloads.set(item.id, own);
    return own;
  }

  /**
   * A control tab's session saw a download begin (Page.downloadWillBegin). The item normally follows (Chrome 158: in the same
   * millisecond) and is tied by its address when Chrome asks for its place. An item that came first is tied only when
   * exactly one untied item fits what the event gave (its address and exactly its file name, within DOWNLOAD_TIE_MS,
   * lateFits): a user's item of another name, or two that cannot be told apart, are left alone. The same guid twice is one
   * download.
   */
  private downloadBegan(tabId: number, params: object | undefined): void {
    if (!this.owns(tabId) || this.refusedTabs.has(tabId)) return;
    const p = (params ?? {}) as { url?: unknown; suggestedFilename?: unknown; guid?: unknown };
    if (typeof p.url !== "string" || p.url === "") return;
    const guid = typeof p.guid === "string" ? p.guid : "";
    if (guid !== "" && this.guids.includes(guid)) return;
    if (guid !== "") { this.guids.push(guid); if (this.guids.length > DOWNLOAD_LOOSE_MAX) this.guids.shift(); }
    const b = { tabId, url: noFragment(p.url), name: typeof p.suggestedFilename === "string" ? p.suggestedFilename : "", at: Date.now() };
    this.pruneDownloads();
    const fits = [...this.loose].filter(([, x]) => lateFits(b, x.item));
    if (fits.length === 1) {
      const [id, x] = fits[0]!;
      // The item came first: its place was chosen already (the user's Downloads folder); it is reported all the same.
      this.loose.delete(id);
      const own: OwnDownload = { ...this.ownerOf(tabId), url: x.item.url, name: downloadName(x.item.filename, b.name, urlName(b.url)), ...(x.item.mime ? { mime: x.item.mime } : {}), started: false };
      this.ownDownloads.set(id, own);
      this.reportStarted(id, own);
      return;
    }
    this.begun.push(b);
    if (this.begun.length > DOWNLOAD_LOOSE_MAX) this.begun.shift();
  }

  private keepLoose(item: chrome.downloads.DownloadItem): void {
    this.loose.set(item.id, { item: { ...item }, at: Date.now() });
    if (this.loose.size > DOWNLOAD_LOOSE_MAX) this.loose.delete(this.loose.keys().next().value!);
  }

  /** Drops the untied reports older than DOWNLOAD_TIE_MS. */
  private pruneDownloads(): void {
    const old = Date.now() - DOWNLOAD_TIE_MS;
    while (this.begun.length > 0 && this.begun[0]!.at < old) this.begun.shift();
    for (const [id, x] of [...this.loose]) if (x.at < old) this.loose.delete(id);
  }

  private reportStarted(id: number, d: OwnDownload | undefined): void {
    if (!d || d.started) return;
    d.started = true;
    this.sendDownload(id, d, "started", {});
  }

  private sendDownload(id: number, d: OwnDownload, state: DownloadState, extra: { size?: number; path?: string; error?: string }): void {
    this.send({ op: "ev", kind: "download", tabId: d.tabId, id: String(id), ...(d.sessionId !== undefined ? { sessionId: d.sessionId } : {}), state, url: d.url, name: d.name || downloadName(urlName(d.url)), ...(d.mime ? { mime: d.mime } : {}), ...extra });
  }

  /** A control tab's download ended: `done` with its file's absolute path (or `failed`), then its history entry is erased (not the file). */
  private onDownloadChanged(delta: chrome.downloads.DownloadDelta): void {
    const d = this.ownDownloads.get(delta.id);
    const state = delta.state?.current;
    if (!d || (state !== "complete" && state !== "interrupted")) return;
    this.ownDownloads.delete(delta.id);
    void this.downloadEnded(delta.id, d, state === "complete", delta.error?.current).catch(() => undefined);
  }

  private async downloadEnded(id: number, d: OwnDownload, complete: boolean, error: string | undefined): Promise<void> {
    const [item] = await chrome.downloads.search({ id }).catch(() => [] as chrome.downloads.DownloadItem[]);
    if (item?.mime) d.mime = item.mime;
    // Chrome may skip onDeterminingFilename (a tie made only now): the start is told first.
    this.reportStarted(id, d);
    if (complete && item?.filename) {
      const size = Number.isSafeInteger(item.fileSize) && item.fileSize >= 0 ? item.fileSize : Number.isSafeInteger(item.totalBytes) && item.totalBytes >= 0 ? item.totalBytes : undefined;
      this.sendDownload(id, d, "done", { ...(size !== undefined ? { size } : {}), path: item.filename });
    } else {
      this.sendDownload(id, d, "failed", { error: complete ? "the browser did not name the finished file" : error ?? item?.error ?? "interrupted" });
    }
    await chrome.downloads.erase({ id }).catch(() => undefined);
  }

  // Inside.

  private send(e: ExtEvent): void { this.link.sendLarge(e); }

  /** Attaches and arms a tab before an op that may ask `beforeunload`; a paused tab fails, any other failure goes on. */
  private async armFirst(tabId: number): Promise<void> {
    try {
      await this.dbg.attach(tabId);
    } catch (e) {
      if (e instanceof DebuggerError && e.cause === "paused_by_user") throw e;
      // An unattachable page (chrome://, another debugger) is still closed or moved as asked.
    }
  }

  private tabsOf(sessionId: string): number[] {
    return [...this.tabSession].filter(([, s]) => s === sessionId).map(([t]) => t);
  }

  /** Refuses exactly the tabs of paused sessions now. */
  private applyPauses(): void {
    const want = new Set([...this.tabSession].filter(([, s]) => this.paused.has(s)).map(([t]) => t));
    const free = [...this.refusedTabs].filter((t) => !want.has(t));
    const refuse = [...want].filter((t) => !this.refusedTabs.has(t));
    if (free.length > 0) this.dbg.allow(free);
    if (refuse.length > 0) this.dbg.refuse(refuse, "paused_by_user");
    this.refusedTabs = want;
  }

  private async saveSessions(): Promise<void> {
    const sessions: ControlSession[] = [...this.sessionList].map(([sessionId, x]) => ({ sessionId, label: x.label, tabs: [...x.tabs] }));
    const popups = [...this.popups].map((tab) => [tab, this.tabSession.get(tab) ?? null]);
    await chrome.storage.session.set({ [SESSIONS_KEY]: { sessions, popups, ...(this.answers ? { answers: this.answers } : {}) } }).catch(() => {});
  }

  /**
   * Once online with a session list: lets go of the attachments left from before this worker that no session names and
   * this worker did not take again (the daemon did not reclaim them), so no infobar stays for them. A leftover a session
   * names stays in the set: a later list that drops it, or an offline expiry, still detaches it.
   */
  private sweepLeftovers(): void {
    if (this.leftovers.size === 0) return;
    const attached = new Set(this.dbg.attached());
    for (const tab of [...this.leftovers]) {
      if (attached.has(tab)) { this.leftovers.delete(tab); continue; }   // this worker holds it again: an expiry detaches it as its own
      if (this.tabSession.has(tab)) continue;   // a session names it: kept, so an expiry still detaches it if nobody attaches it again
      this.leftovers.delete(tab);
      void this.dbg.detach(tab).catch(() => undefined);
    }
  }

  private async saveWindows(): Promise<void> {
    await chrome.storage.session.set({ [CONTROL_WINDOWS_KEY]: [...this.windows] }).catch(() => {});
  }

  private async savePaused(): Promise<void> {
    await chrome.storage.session.set({ [PAUSED_KEY]: Object.fromEntries(this.paused) }).catch(() => {});
  }

  /** Runs `f` on the recorded permission rules (one edit at a time) and stores them after it, also when it failed. */
  private editPerms(f: (rules: Record<string, Record<string, string>>) => Promise<void>): Promise<void> {
    const run = this.permWrite.then(async () => {
      const got = await chrome.storage.local.get(PERMISSION_RULES_KEY).catch(() => ({} as Record<string, unknown>));
      const rules: Record<string, Record<string, string>> = {};
      const raw = got[PERMISSION_RULES_KEY];
      if (typeof raw === "object" && raw !== null && !Array.isArray(raw)) {
        for (const [name, patterns] of Object.entries(raw as Record<string, unknown>)) {
          if (typeof patterns !== "object" || patterns === null || Array.isArray(patterns)) continue;
          const kept = Object.fromEntries(Object.entries(patterns as Record<string, unknown>).filter((e): e is [string, string] => typeof e[1] === "string"));
          if (Object.keys(kept).length > 0) rules[name] = kept;
        }
      }
      try {
        await f(rules);
      } finally {
        await chrome.storage.local.set({ [PERMISSION_RULES_KEY]: rules }).catch(() => {});
      }
    });
    this.permWrite = run.catch(() => {});
    return run;
  }

  private editPopups(f: (allowed: Set<string>) => Promise<void>): Promise<void> {
    this.popupPatterns ??= chrome.storage.local.get(POPUP_PATTERNS_KEY).then(
      (got) => new Set(Array.isArray(got[POPUP_PATTERNS_KEY]) ? (got[POPUP_PATTERNS_KEY] as unknown[]).filter((p): p is string => typeof p === "string") : []),
      () => new Set<string>(),
    );
    const run = this.popupWrite.then(async () => {
      const allowed = await this.popupPatterns!;
      try {
        await f(allowed);
      } finally {
        await chrome.storage.local.set({ [POPUP_PATTERNS_KEY]: [...allowed] }).catch(() => {});
      }
    });
    this.popupWrite = run.catch(() => {});
    return run;
  }

  /**
   * A tab another tab opened. The Reader's (a read tab's pop-up) are not control's business. One whose opener control
   * owns becomes control's and is attached and armed at once (before its first script runs), then reported; any other
   * is reported, not armed.
   */
  private onOpened(tabId: number, openerTabId: number, url: string | undefined, via: OpenedVia): void {
    if (this.other?.owns(openerTabId) || this.other?.owns(tabId)) return;
    const ownsOpener = this.owns(openerTabId);
    const session = this.tabSession.get(openerTabId);
    if (ownsOpener) {
      void this.openers.focus.giveBack(tabId, openerTabId);
      this.popups.add(tabId);
      if (session !== undefined) this.tabSession.set(tabId, session);
      void this.saveSessions();
      this.adminTabsChanged();
    }
    const paused = session !== undefined && this.paused.has(session);
    if (paused) this.applyPauses();   // a paused session's pop-up is refused too
    const started = Date.now();
    const arming: Promise<AttachResult | undefined> = ownsOpener && !paused ? this.dbg.attach(tabId).catch(() => undefined) : Promise.resolve(undefined);
    void arming.then(async (armed) => {
      const armedInMs = Date.now() - started;
      const t = await chrome.tabs.get(tabId).catch(() => undefined);
      const tab: TabInfo = t
        ? tabInfo(t, armed?.targetId)
        : { tabId, windowId: -1, url: url ?? "", title: "", openerTabId, muted: false, active: false, attachable: isAttachable(url) };
      if (tab.openerTabId === undefined) tab.openerTabId = openerTabId;
      if (tab.url === "" && url !== undefined) tab.url = url;
      if (ownsOpener) this.known.set(tabId, tab);
      this.send({ op: "ev", kind: "tab", what: "created", tab, via, ...(armed ? { armed, armedInMs } : {}) });
    });
  }

  private onCdpEvent(source: chrome.debugger.DebuggerSession, method: string, params?: object): void {
    const tabId = source.tabId;
    if (tabId === undefined) return;
    const key = `${tabId}/${source.sessionId ?? ""}`;
    if (method === "Page.javascriptDialogOpening") {
      const p = (params ?? {}) as { type?: unknown; defaultPrompt?: unknown };
      const type = p.type === "alert" || p.type === "confirm" || p.type === "prompt" || p.type === "beforeunload" ? p.type : "alert";
      this.dialogs.set(key, { tabId, ...(source.sessionId ? { sessionId: source.sessionId } : {}), type, defaultPrompt: typeof p.defaultPrompt === "string" ? p.defaultPrompt : "" });
    } else if (method === "Page.javascriptDialogClosed") {
      this.dialogs.delete(key);
    } else if (method === "Page.downloadWillBegin") {
      this.downloadBegan(tabId, params);
    }
  }

  private forgetDialogs(tabId: number): void {
    for (const [key, d] of [...this.dialogs]) if (d.tabId === tabId) this.dialogs.delete(key);
  }

  /** A control tab's main-frame navigation, as its warning pass counts it. */
  private navOf(d: { tabId: number; frameId: number; url: string }): ControlNav | undefined {
    if (d.frameId !== 0 || !isWeb(d.url) || !this.owns(d.tabId) || this.refusedTabs.has(d.tabId)) return undefined;
    let nav = this.navs.get(d.tabId);
    if (!nav) { nav = new ControlNav(d.tabId); this.navs.set(d.tabId, nav); }
    return nav;
  }

  private onBeforeNavigate(d: { tabId: number; frameId: number; url: string }): void {
    const nav = this.navOf(d);
    if (!nav) return;
    nav.navigations++;
    nav.navError = undefined;
    // A navigation outside a pass is the tab's own: its address and its server redirects start over.
    if (!nav.passing) {
      nav.navUrl = noFragment(d.url);
      nav.redirectHosts.clear();
      nav.passTried = false;
      nav.warning = undefined;
    }
    nav.poke();
  }

  private onCommitted(d: { tabId: number; frameId: number; url: string }): void {
    const nav = this.navOf(d);
    if (!nav) return;
    nav.reached(d.url);
    nav.blockShown = false;
    if (nav.passing && hostOf(d.url) === nav.passHost) nav.passCommitted = true;
    nav.poke();
  }

  /**
   * A control tab's main frame failed. During its pass the navigations are the pass's (no nav_error goes to the daemon):
   * the pass's own reload that shows the warning again is told apart by its title as a read's is (Safe Browsing's ends
   * the pass as DANGER, another title as blocked by Chrome), and any other block ends it (final). Outside a pass, an
   * HTTPS-First or passable certificate warning is reported (ev warning) once its page has its title.
   */
  private onMainNavError(d: { tabId: number; frameId: number; url: string; error: string }): boolean {
    const nav = this.navOf(d);
    if (!nav) return false;
    if (nav.passing) {
      if (d.error === BLOCKED_BY_CLIENT) {
        nav.blockShown = true;
        nav.blockNav = nav.navigations;
        if (nav.expectBlock && hostOf(d.url) === nav.passHost) {
          nav.expectBlock = false;
          const at = nav.navigations;
          void this.titleOf(d.tabId, [d.url]).then((tab) => {
            const type = interstitialType({ error: d.error, title: tab?.title ?? "", url: d.url, urls: [d.url, tab?.pendingUrl, tab?.url].filter((u): u is string => !!u) });
            if (type === "safe_browsing") nav.fail(DANGER);
            else if (type !== "https_first") nav.fail(BLOCKED_BY_CHROME);
            else { nav.ownBlockNav = at; nav.poke(); }
          });
        } else nav.fail(BLOCKED_BY_CHROME);
      } else {
        nav.navError = d.error;
        nav.poke();
      }
      return true;
    }
    nav.reached(d.url);
    if (d.error === BLOCKED_BY_CLIENT) { nav.blockShown = true; nav.blockNav = nav.navigations; }
    else nav.navError = d.error;
    if (d.error === BLOCKED_BY_CLIENT || isCertError(d.error)) void this.reportWarning(nav, d);
    nav.poke();
    return false;
  }

  /** The tab once its warning page has a title other than the address's (BLOCK_TITLE_WAIT_MS at most). */
  private async titleOf(tabId: number, urls: string[]): Promise<chrome.tabs.Tab | undefined> {
    let tab = await chrome.tabs.get(tabId).catch(() => undefined);
    for (let waited = 0; tab && isDefaultTitle(tab.title, [...urls, tab.url, tab.pendingUrl]) && tab.status !== "complete" && waited < BLOCK_TITLE_WAIT_MS; waited += TITLE_POLL_MS) {
      await new Promise<void>((r) => setTimeout(r, TITLE_POLL_MS));
      tab = await chrome.tabs.get(tabId).catch(() => undefined);
    }
    return tab;
  }

  /** Sends `ev warning` for HTTPS-First's or a passable certificate warning, by the shared classifier, once per navigation. */
  private async reportWarning(nav: ControlNav, d: { tabId: number; url: string; error: string }): Promise<void> {
    const at = nav.navigations;
    const tab = await this.titleOf(d.tabId, [d.url]);
    if (!tab || nav.navigations !== at || nav.warning || nav.passing || !this.owns(d.tabId) || this.refusedTabs.has(d.tabId)) return;
    const title = (tab.title ?? "").trim();
    const type = interstitialType({ error: d.error, title, url: d.url, urls: [d.url, tab.pendingUrl, tab.url].filter((u): u is string => !!u) });
    const cert = type === "certificate" ? passableCert(d.error) : undefined;
    if (type !== "https_first" && cert === undefined) return;   // Safe Browsing's and every other one: nav_error only
    nav.warning = { url: d.url, title };
    this.send({
      op: "ev", kind: "warning", tabId: d.tabId, type: type === "https_first" ? "https_first" : "certificate", ...(cert !== undefined ? { cert } : {}),
      host: hostOf(d.url), title, url: nav.navUrl ?? noFragment(d.url), redirects: [...nav.redirectHosts],
    });
  }

  private onNavError(d: { tabId: number; frameId: number; url: string; error: string }): void {
    if (!this.owns(d.tabId) || this.refusedTabs.has(d.tabId)) return;
    // The pass's own navigations are not the daemon's business (the pass decides).
    if (d.frameId === 0 && this.onMainNavError(d)) return;
    if (d.frameId === 0 && d.error === AUTH_CANCELLED_ERROR) {
      const at = this.authCancels.get(d.tabId);
      this.authCancels.delete(d.tabId);
      if (at !== undefined && Date.now() - at <= AUTH_ERROR_SAME_MS) return;   // authCancelled reported it
    }
    this.send({ op: "ev", kind: "nav_error", tabId: d.tabId, frameId: d.frameId, url: d.url, error: d.error });
  }

  private onTabRemoved(tabId: number, windowId: number): void {
    if (this.owns(tabId)) {
      const tab = this.known.get(tabId) ?? { tabId, windowId, url: "", title: "", muted: false, active: false, attachable: true };
      this.send({ op: "ev", kind: "tab", what: "removed", tab });
    }
    const kept = this.popups.has(tabId) || this.tabSession.has(tabId);
    this.created.delete(tabId);
    this.popups.delete(tabId);
    this.known.delete(tabId);
    this.authCancels.delete(tabId);
    this.leftovers.delete(tabId);
    this.forgetDialogs(tabId);
    this.hook.removed(tabId);
    if (this.refusedTabs.delete(tabId)) this.dbg.allow([tabId]);
    this.tabSession.delete(tabId);   // tab ids are not used again in a browser session
    this.adminTabsChanged();
    const nav = this.navs.get(tabId);
    if (nav) { this.navs.delete(tabId); nav.tabId = undefined; nav.fail("the tab was closed"); }
    if (kept) void this.saveSessions();
  }

  /** The daemon stayed away OFFLINE_DETACH_MS: answers every open dialog as its policy says, then detaches everything. */
  private async expire(): Promise<void> {
    if (this.isOnline) return;
    // The daemon is gone: the page hook stops running in the user's tabs too (it comes back with the daemon's next hook.sites).
    void this.hook.sites([]).catch(() => undefined);
    // And so does the admin rule: nothing is left to guard (the admin page is the daemon's); the next welcome brings it back.
    this.adminBlock([]);
    const answers = this.answers ?? DEFAULT_ANSWERS;
    const attached = new Set(this.dbg.attached());
    await Promise.all([...this.dialogs.values()].filter((d) => attached.has(d.tabId)).map((d) => {
      const answer = answers[d.type];
      // A prompt that is accepted (accept or default) keeps the page's default text, as OK on the prompt does.
      const params = answer === "dismiss" ? { accept: false } : d.type === "prompt" ? { accept: true, promptText: d.defaultPrompt } : { accept: true };
      return this.dbg.send(d.tabId, d.sessionId, "Page.handleJavaScriptDialog", params).catch(() => undefined);
    }));
    if (this.isOnline) return;   // the daemon came back meanwhile: it keeps its tabs
    const tabs = new Set([...this.dbg.attached(), ...this.leftovers]);
    this.leftovers.clear();
    await Promise.all([...tabs].map((t) => this.dbg.detach(t).catch(() => undefined)));
  }
}
