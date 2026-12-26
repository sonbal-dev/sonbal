// A fake of what the extension's code uses of the browser: the `chrome.*` APIs (runtime, storage, alarms, and for the
// reader windows, tabs, tab groups, navigation events, script injection and downloads over a fake web of pages),
// `fetch` of the extension's own files and of the fake web, `navigator.userAgentData` and a WebSocket the test drives as
// the daemon. Installed as globals with vi.stubGlobal; vi.unstubAllGlobals() removes them. Its navigations run on
// setTimeout, so a test with fake timers moves them on with vi.advanceTimersByTimeAsync.
import { randomBytes } from "node:crypto";
import { vi } from "vitest";
import { proofOf } from "../../src/web/extension/protocol.js";
import { BUILD_FILE, DAEMON_FILE, isWorkNonce, WORK_NONCE_PARAM, workWindowTitle } from "../../src/web/extension/wire.js";

/** The handshake secret in the fakes' DAEMON_FILE (32 bytes, base64url). */
export const TEST_SECRET = "dGVzdC1zZWNyZXQtb2YtdGhlLWZha2UtZGFlbW9uLi4";

/** The extension's origin in the fakes (any id does: the code only joins it with file names). */
export const EXTENSION_BASE = "chrome-extension://abcdefghijklmnopabcdefghijklmnop/";

type Listener = (...args: any[]) => unknown;   // eslint-disable-line @typescript-eslint/no-explicit-any

export class FakeEvent {
  readonly listeners: Listener[] = [];
  addListener(f: Listener): void { this.listeners.push(f); }
  removeListener(f: Listener): void { this.listeners.splice(this.listeners.indexOf(f), 1); }
  hasListener(f: Listener): boolean { return this.listeners.includes(f); }
  /** Calls every listener with `args`; their return values. */
  emit(...args: unknown[]): unknown[] { return this.listeners.map((l) => l(...args)); }
}

/** A WebSocket the test answers as the daemon. */
export class FakeWebSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  /** Every socket made since the fakes were installed, oldest first. */
  static all: FakeWebSocket[] = [];

  readyState = FakeWebSocket.CONNECTING;
  readonly sent: string[] = [];
  onopen: ((e: unknown) => void) | null = null;
  onmessage: ((e: { data: unknown }) => void) | null = null;
  onclose: ((e: { code: number; reason: string }) => void) | null = null;
  onerror: ((e: unknown) => void) | null = null;

  constructor(readonly url: string) { FakeWebSocket.all.push(this); }

  send(data: string): void {
    if (this.readyState !== FakeWebSocket.OPEN) throw new Error("send on a socket that is not open");
    this.sent.push(data);
  }

  close(code = 1000, reason = ""): void { this.closeFromServer(code, reason); }

  // The daemon's side.

  /** The connection opens. */
  accept(): void {
    this.readyState = FakeWebSocket.OPEN;
    this.onopen?.({});
  }
  /** The daemon sends `m`. */
  receive(m: unknown): void { this.onmessage?.({ data: JSON.stringify(m) }); }
  /**
   * The daemon's side of the handshake: answers the extension's hello with a challenge whose proof is made with
   * `secret` (o.proof replaces it), lets the extension check it, and returns its prove (undefined when none came).
   */
  async handshake(secret: string = TEST_SECRET, o: { proof?: string } = {}): Promise<Record<string, unknown> | undefined> {
    const hello = this.messages().find((m) => m.op === "hello");
    if (!hello) throw new Error("the extension sent no hello");
    const nonce = randomBytes(32).toString("base64url");
    this.receive({ op: "challenge", nonce, proof: o.proof ?? proofOf(secret, "daemon", String(hello.nonce), nonce) });
    // crypto.subtle answers from another thread: wait for the prove or the close.
    const prove = (): Record<string, unknown> | undefined => this.messages().find((m) => m.op === "prove");
    for (let i = 0; i < 5000 && !prove() && this.readyState !== FakeWebSocket.CLOSED; i++) await new Promise<void>((r) => setImmediate(r));
    await settle();
    const proveMsg = prove();
    if (proveMsg && proveMsg.proof !== proofOf(secret, "extension", String(hello.nonce), nonce)) throw new Error("the extension's proof is wrong");
    return proveMsg;
  }
  /** The connection closes with `code` (1006: it could not be made at all). */
  closeFromServer(code: number, reason = ""): void {
    if (this.readyState === FakeWebSocket.CLOSED) return;
    this.readyState = FakeWebSocket.CLOSED;
    this.onclose?.({ code, reason });
  }
  /** The frames the extension sent, parsed. */
  messages(): Record<string, unknown>[] { return this.sent.map((s) => JSON.parse(s) as Record<string, unknown>); }
}

export interface UaBrand { brand: string; version: string }

export interface FakeBrowserOptions {
  /** The extension's files `fetch` can read, by name (JSON values). Default: DAEMON_FILE with port 7662 and TEST_SECRET, BUILD_FILE. */
  files?: Record<string, unknown>;
  /** navigator.userAgentData.brands. Default: Chrome 157. */
  brands?: UaBrand[];
  /** navigator.userAgent. */
  userAgent?: string;
}

/** A page of the fake web, by its address. */
export interface FakePage {
  html?: string;
  title?: string;
  /** The visible text the page's snapshot reports (default: the HTML without its tags). */
  text?: string;
  /** document.contentType (default text/html); also the content-type fetch() answers with. */
  contentType?: string;
  /** The HTTP status (default 200). */
  status?: number;
  /** The content images the page's snapshot counts (default 0). */
  images?: number;
  /** The child frames' snapshots. */
  frames?: { url: string; html: string; images?: number; /** executeScript in this frame never answers (an ad frame that never becomes ready). */ hang?: boolean; /** dialogsSeen in this frame never answers. */ hangDialogs?: boolean; dialogs?: { type: string; message: string }[] }[];
  /** executeScript in the main frame never answers (a document that never becomes ready). */
  hangMain?: boolean;
  /** The document never becomes idle: a script injected without injectImmediately never runs (a page whose DOMContentLoaded never comes). */
  neverIdle?: boolean;
  /** webNavigation.getAllFrames never answers. */
  hangFrameList?: boolean;
  /** After the navigation starts: until it commits, then until DOMContentLoaded, then until load (ms, default 10 each). */
  commitMs?: number;
  dclMs?: number;
  loadMs?: number;
  /** A server redirect to this address. */
  redirect?: string;
  /** The browser itself blocks the navigation (net::ERR_BLOCKED_BY_CLIENT, no rule of the extension): HTTPS-First, Safe Browsing. `title`: the title its warning page shows. */
  blockedByBrowser?: { title?: string; /** The title the warning page gets later (its own `<title>` applies after the error). */ later?: { title: string; afterMs: number } | { title: string; afterMs: number }[] };
  /**
   * Chrome's HTTPS-First warning (net::ERR_BLOCKED_BY_CLIENT, the tab titled with the host) until the host is passed
   * (FakeBrowser.passWarning): Chrome then remembers the host and loads the page.
   */
  httpsFirst?: boolean;
  /** A certificate warning: the navigation fails with this error and the tab is titled `certTitle` ("Privacy error"), until the host is passed. */
  certError?: string;
  certTitle?: string;
  /** Once the host was passed: Safe Browsing's warning (net::ERR_BLOCKED_BY_CLIENT) with this title shows instead of the page. */
  dangerAfterPass?: string;
  /** The navigation fails with this error ("net::ERR_NAME_NOT_RESOLVED"). */
  error?: string;
  /** The server asks for HTTP authentication (401): the browser asks the extensions' webRequest.onAuthRequired listeners; one that does not cancel leaves a dialog (FakeBrowser.authDialogs). */
  httpAuth?: boolean;
  /** The response is a download: the navigation ends with net::ERR_ABORTED and downloads.onCreated reports it. */
  download?: { mime?: string; filename?: string };
  /** What fetch() of this address gets (default: html). */
  body?: Uint8Array | string;
  /** The content-type fetch() answers with, when it differs from the page's (a GET of a POST's address). */
  fetchType?: string;
  /** fetch() of this address is redirected there (the response's url is the last address). */
  fetchRedirect?: string;
  /** Scripts cannot run in it (Chrome's PDF viewer): executeScript fails. */
  noScripts?: boolean;
  /** The dialogs its scripts show; answered (and reported by dialogsSeen) only when answerDialogs ran in it first. */
  dialogs?: { type: string; message: string }[];
  /** Set by the fake when answerDialogs ran in the page. */
  dialogsAnswered?: boolean;
  /** When it commits, the page opens a window on each of these addresses (window.open: a new tab beside it, with its opener). */
  popups?: string[];
  /** After its load, the page's script goes to `url` after `afterMs`. */
  then?: { url: string; afterMs: number };
  /** idleProbe answers this long after it is injected (default 500 ms). */
  idleMs?: number;
  /** How many large frames with an address the page has (frameProbe); its `frames` are those that are there. */
  largeFrames?: number;
  /** scrollThrough scrolls this many windows (default 0: the page fits its window)... */
  scrollSteps?: number;
  /** ...and the sections that come into view then make the page this HTML. */
  afterScroll?: string;
}

export interface FakeTab { id: number; windowId: number; url: string; active: boolean; groupId: number; doc?: string; error?: boolean; nav: number; openerTabId?: number; /** The tab's title (an error page of a blocked navigation has the one the page was given). */ title?: string; /** Set by tabs.update {muted}. */ mutedInfo?: { muted: boolean } }
export interface FakeWindow { id: number; focused: boolean; state?: string; type: "normal"; incognito: boolean; left: number; top: number; width: number; height: number }
/** The bounds a window gets when it is made without any. */
export const FAKE_WINDOW_BOUNDS = { left: 0, top: 0, width: 1280, height: 800 } as const;
/** One rule of a fake content setting: `set` adds or replaces it, `clear` removes all of them. */
export interface FakeContentRule { primaryPattern: string; setting: string }
export interface FakeDownload {
  id: number; url: string; finalUrl: string; referrer: string; mime: string; filename: string; state: string;
  /** What the onDeterminingFilename listeners suggested: null when one called suggest() with nothing; absent when none was asked. */
  suggested?: { filename: string; conflictAction?: string } | null;
  fileSize?: number;
  error?: string;
}
/** The fake profile's Downloads folder: a finished download's `filename` is under it. */
export const FAKE_DOWNLOADS_DIR = "/home/user/Downloads";

export interface FakeBrowser {
  chrome: ReturnType<typeof makeChrome>;
  /** The fake `chrome.debugger` (also `chrome.debugger`). */
  debugger: FakeDebugger;
  /** The content scripts registered now, by id. */
  contentScripts: Map<string, FakeContentScript>;
  /** The fake web: pages by address (without a fragment). */
  web: Map<string, FakePage>;
  windows: Map<number, FakeWindow>;
  tabs: Map<number, FakeTab>;
  groups: Map<number, { windowId: number; title?: string; color?: string }>;
  /** The browser's download list. */
  downloads: Map<number, FakeDownload>;
  /** fetch() calls to the fake web, with their options. */
  fetches: { url: string; init?: RequestInit }[];
  /** declarativeNetRequest session rules by id. */
  sessionRules: Map<number, chrome.declarativeNetRequest.Rule>;
  /** The rules the extension set with chrome.contentSettings, by setting name ("popups", "location", ...). */
  contentRules: Map<string, FakeContentRule[]>;
  /** The addresses whose response a tab's navigation got (a request a block rule stopped is not here). */
  served: string[];
  /** Which address a blocked navigation's net::ERR_BLOCKED_BY_CLIENT names: the one asked for, or the redirect's target (default). `workTitle`: the work page sets its nonce title (false: an older page that does not). */
  world: { blockedErrorAt: "original" | "target"; workTitle: boolean };
  /** The hosts whose warning was passed (Chrome remembers them for the profile). */
  passed: Set<string>;
  /**
   * The warning the tabs on `host` show is passed, as a press of its button does: the host is remembered and each tab
   * showing an error page there loads its address again. False when no tab showed one.
   */
  passWarning(host: string): boolean;
  /** A normal window the user works in (focused), with one tab; its id. */
  userWindow(url?: string): number;
  /** The tabs that show an HTTP authentication dialog (no extension cancelled the challenge). */
  authDialogs: number[];
  /** The browser asks the webRequest.onAuthRequired listeners about a challenge of tab `tabId` (a frame's: `frameId`); their answer. */
  askAuth(tabId: number, url?: string, frameId?: number, extra?: { type?: string; isProxy?: boolean }): Promise<{ cancel?: boolean }>;
  /** The user closes a tab or a window. */
  closeTab(id: number): void;
  closeWindow(id: number): void;
  /** A page of tab `from` opens a window on `url` (as window.open); the new tab. */
  openPopup(from: number, url: string): FakeTab;
  /** Tab `id` is selected in its window from outside the extension (the user's click, or the daemon's UI Automation). */
  selectTab(id: number): void;
  /** The user drags tab `id` into window `windowId`. */
  moveTab(id: number, windowId: number): void;
  /** The user (or a page) starts a download; it is reported by downloads.onCreated, then onDeterminingFilename. */
  startDownload(d: Partial<FakeDownload> & { url: string }): FakeDownload;
  /**
   * A download finishes: its file is under FAKE_DOWNLOADS_DIR at the name suggested (or its own), and downloads.onChanged
   * reports `complete`.
   */
  completeDownload(id: number, o?: { fileSize?: number }): FakeDownload;
  /** A download fails: downloads.onChanged reports `interrupted` with `error`. */
  interruptDownload(id: number, error: string): void;
  /** The extension's files `fetch` reads; change it to add or remove one. */
  files: Map<string, unknown>;
  /** chrome.storage.local and chrome.storage.session. */
  local: Map<string, unknown>;
  session: Map<string, unknown>;
  /** Registered alarms by name. */
  alarms: Map<string, { periodInMinutes?: number }>;
  /** Fires alarm `name` (as Chrome does when it is due). */
  fireAlarm(name: string): void;
  /** The most recent socket. */
  socket(): FakeWebSocket;
}

/** A fake `chrome.contentSettings.<name>`: its rules live in `rules` under `name`. */
function fakeContentSetting(rules: Map<string, FakeContentRule[]>, name: string) {
  return {
    set: vi.fn(async (d: { primaryPattern: string; setting: string }) => {
      const list = (rules.get(name) ?? []).filter((r) => r.primaryPattern !== d.primaryPattern);
      list.push({ primaryPattern: d.primaryPattern, setting: d.setting });
      rules.set(name, list);
    }),
    get: vi.fn(async (d: { primaryUrl: string }) => {
      const u = new URL(d.primaryUrl);
      const covers = (p: string): boolean => {
        const m = /^(\*|https?):\/\/(\*\.)?([^/]+)\/\*$/.exec(p);
        return p === "<all_urls>" || (m !== null && (m[1] === "*" || `${m[1]}:` === u.protocol) && (m[3] === u.host || (m[2] !== undefined && u.host.endsWith(`.${m[3]}`))));
      };
      const rule = (rules.get(name) ?? []).find((r) => covers(r.primaryPattern));
      return { setting: rule?.setting ?? "ask" };
    }),
    clear: vi.fn(async (_d: { scope?: string }) => { rules.delete(name); }),
  };
}

function fakeStorage(map: Map<string, unknown>) {
  return {
    get: vi.fn(async (keys?: string | string[] | null) => {
      const list = keys === undefined || keys === null ? [...map.keys()] : typeof keys === "string" ? [keys] : keys;
      return Object.fromEntries(list.filter((k) => map.has(k)).map((k) => [k, map.get(k)]));
    }),
    set: vi.fn(async (items: Record<string, unknown>) => { for (const [k, v] of Object.entries(items)) map.set(k, v); }),
    remove: vi.fn(async (keys: string | string[]) => { for (const k of typeof keys === "string" ? [keys] : keys) map.delete(k); }),
  };
}

const noFragment = (url: string): string => url.replace(/#.*$/, "");
const stripTags = (html: string): string => html.replace(/<script[\s\S]*?<\/script>/gi, "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
const isWeb = (url: string): boolean => /^https?:/i.test(url);

/** The fake tabs, windows, navigations, scripts and downloads over `web`. */
function makeWorld(web: Map<string, FakePage>) {
  const windows = new Map<number, FakeWindow>();
  const tabs = new Map<number, FakeTab>();
  const groups = new Map<number, { windowId: number; title?: string; color?: string }>();
  const downloads = new Map<number, FakeDownload>();
  const sessionRules = new Map<number, chrome.declarativeNetRequest.Rule>();
  const served: string[] = [];
  const passed = new Set<string>();
  const contentRules = new Map<string, FakeContentRule[]>();
  const hostOf = (url: string): string => { try { return new URL(url).hostname; } catch { return ""; } };
  const options = { blockedErrorAt: "target" as "original" | "target", workTitle: true };
  let nextId = 100;
  /** Whether a session rule blocks a main-frame request of tab `tabId` to `url`. */
  const blocked = (tabId: number, url: string): boolean => {
    let u: URL;
    try { u = new URL(url); } catch { return false; }
    return [...sessionRules.values()].some((r) => {
      const c = r.condition;
      if (r.action.type !== "block" || !c.tabIds?.includes(tabId) || !c.resourceTypes?.includes("main_frame")) return false;
      if (c.requestDomains?.some((d) => u.hostname === d || u.hostname.endsWith(`.${d}`))) return true;
      return c.urlFilter !== undefined && c.urlFilter.startsWith("|") && url.toLowerCase().startsWith(c.urlFilter.slice(1).toLowerCase());
    });
  };
  const ev = {
    tabsCreated: new FakeEvent(), tabsAttached: new FakeEvent(), createdTarget: new FakeEvent(), tabsRemoved: new FakeEvent(), windowsRemoved: new FakeEvent(), windowsFocus: new FakeEvent(),
    tabsActivated: new FakeEvent(),
    beforeNavigate: new FakeEvent(), committed: new FakeEvent(), domContentLoaded: new FakeEvent(), completed: new FakeEvent(), errorOccurred: new FakeEvent(),
    downloadCreated: new FakeEvent(), downloadDetermining: new FakeEvent(), downloadChanged: new FakeEvent(), authRequired: new FakeEvent(), requestBegan: new FakeEvent(), requestDone: new FakeEvent(), requestFailed: new FakeEvent(),
  };
  /** Set by installFakeBrowser: a tab's download is about to begin (the debugger of an attached tab reports Page.downloadWillBegin). */
  const hooks: { downloadWillBegin?: (tabId: number, url: string, name: string) => void } = {};
  const authDialogs: number[] = [];
  /** The listeners are asked as Chrome asks an asyncBlocking one: (details, callback). */
  const askAuth = (tabId: number, url = "https://auth.example.com/", frameId = 0, extra: { type?: string; isProxy?: boolean } = {}): Promise<{ cancel?: boolean }> => {
    const answers: Promise<{ cancel?: boolean }>[] = ev.authRequired.listeners.map((l) => new Promise((ok) => {
      l({ tabId, frameId, url, isProxy: false, scheme: "basic", requestId: "r1", method: "GET", type: frameId === 0 ? "main_frame" : "sub_frame", ...extra }, (r?: { cancel?: boolean }) => ok(r ?? {}));
    }));
    return Promise.all(answers).then((rs) => {
      const answer = rs.some((r) => r.cancel) ? { cancel: true } : {};
      if (!answer.cancel) authDialogs.push(tabId);
      return answer;
    });
  };
  const winInfo = (w: FakeWindow) => ({ ...w, tabs: [...tabs.values()].filter((t) => t.windowId === w.id).map((t) => ({ ...t })) });
  const focus = (id: number): void => { for (const w of windows.values()) w.focused = w.id === id; ev.windowsFocus.emit(-1); ev.windowsFocus.emit(id); };

  /** Makes `t` its window's active tab, as Chrome does (tabs.onActivated), when it is not already. */
  function activate(t: FakeTab): void {
    if (t.active && [...tabs.values()].every((o) => o.windowId !== t.windowId || o.id === t.id || !o.active)) return;
    for (const o of tabs.values()) if (o.windowId === t.windowId) o.active = o.id === t.id;
    ev.tabsActivated.emit({ tabId: t.id, windowId: t.windowId });
  }
  function removeTab(t: FakeTab, isWindowClosing: boolean): void {
    if (!tabs.delete(t.id)) return;
    ev.tabsRemoved.emit(t.id, { windowId: t.windowId, isWindowClosing });
    // Closing the active tab makes another one of its window active: its opener when it is still there, else the last one.
    if (t.active && !isWindowClosing) {
      const rest = [...tabs.values()].filter((o) => o.windowId === t.windowId);
      const next = rest.find((o) => o.id === t.openerTabId) ?? rest.at(-1);
      if (next) activate(next);
    }
    if (t.groupId !== -1 && ![...tabs.values()].some((o) => o.groupId === t.groupId)) groups.delete(t.groupId);
    if (!isWindowClosing && ![...tabs.values()].some((o) => o.windowId === t.windowId)) {
      windows.delete(t.windowId);
      ev.windowsRemoved.emit(t.windowId);
    }
  }
  function removeWindow(id: number): void {
    if (!windows.has(id)) return;
    for (const t of [...tabs.values()].filter((o) => o.windowId === id)) removeTab(t, true);
    windows.delete(id);
    ev.windowsRemoved.emit(id);
  }
  function newTab(windowId: number, url: string, active: boolean): FakeTab {
    const t: FakeTab = { id: nextId++, windowId, url: "about:blank", active: false, groupId: -1, nav: 0 };
    tabs.set(t.id, t);
    if (active) activate(t);
    if (isWeb(url)) navigate(t, url);
    else if (url.startsWith(EXTENSION_BASE)) showExtensionPage(t, url);
    return t;
  }
  /** The extension's own page: the work page takes the pass's nonce from its address into its title (work.ts). */
  function showExtensionPage(t: FakeTab, url: string): void {
    t.url = url; t.doc = undefined; t.error = false;
    const nonce = new URL(url).searchParams.get(WORK_NONCE_PARAM);
    if (options.workTitle && isWorkNonce(nonce)) t.title = workWindowTitle(nonce); else delete t.title;
  }
  /** A tab's info as the tabs API gives it: with its index in its window. */
  const tabInfo = (t: FakeTab) => ({ ...t, index: [...tabs.values()].filter((o) => o.windowId === t.windowId).indexOf(t) });
  /** A page of `source` opens a window: a tab beside it with `source` as its opener, reported as Chrome does. */
  function openPopup(source: FakeTab, url: string): FakeTab {
    const t: FakeTab = { id: nextId++, windowId: source.windowId, url: "about:blank", active: false, groupId: -1, nav: 0, openerTabId: source.id };
    tabs.set(t.id, t);
    activate(t);
    ev.tabsCreated.emit({ ...t, pendingUrl: url });
    ev.createdTarget.emit({ sourceTabId: source.id, sourceFrameId: 0, tabId: t.id, url, timeStamp: Date.now() });
    if (isWeb(url)) navigate(t, url);
    return t;
  }
  function createWindow(o: { focused?: boolean; state?: string; url?: string; left?: number; top?: number; width?: number; height?: number }): FakeWindow {
    const w: FakeWindow = {
      id: nextId++, focused: false, ...(o.state ? { state: o.state } : {}), type: "normal", incognito: false,
      left: o.left ?? FAKE_WINDOW_BOUNDS.left, top: o.top ?? FAKE_WINDOW_BOUNDS.top, width: o.width ?? FAKE_WINDOW_BOUNDS.width, height: o.height ?? FAKE_WINDOW_BOUNDS.height,
    };
    windows.set(w.id, w);
    if (o.focused) focus(w.id);
    newTab(w.id, o.url ?? "about:blank", true);
    return w;
  }
  function startDownload(d: Partial<FakeDownload> & { url: string }): FakeDownload {
    const item: FakeDownload = { id: nextId++, finalUrl: d.url, referrer: "", mime: "", filename: "", state: "in_progress", ...d };
    downloads.set(item.id, item);
    ev.downloadCreated.emit({ ...item });
    // As Chrome: every onDeterminingFilename listener is asked, with the item and its suggest callback.
    for (const l of [...ev.downloadDetermining.listeners]) {
      l({ ...item }, (s?: { filename: string; conflictAction?: string }) => { item.suggested = s ? { ...s } : null; });
    }
    return item;
  }
  function completeDownload(id: number, o: { fileSize?: number } = {}): FakeDownload {
    const item = downloads.get(id);
    if (!item) throw new Error(`no download ${id}`);
    const name = item.suggested?.filename ?? (item.filename || "download");
    Object.assign(item, { state: "complete", filename: `${FAKE_DOWNLOADS_DIR}/${name}`, fileSize: o.fileSize ?? 0 });
    ev.downloadChanged.emit({ id, state: { previous: "in_progress", current: "complete" }, filename: { current: item.filename } });
    return item;
  }
  function interruptDownload(id: number, error: string): void {
    const item = downloads.get(id);
    if (!item) throw new Error(`no download ${id}`);
    Object.assign(item, { state: "interrupted", error });
    ev.downloadChanged.emit({ id, state: { previous: "in_progress", current: "interrupted" }, error: { current: error } });
  }
  /** A main-frame navigation of `t` to `url`, event by event as Chrome reports it. */
  function navigate(t: FakeTab, url: string): void {
    const nav = ++t.nav;
    const alive = (): boolean => tabs.get(t.id) === t && t.nav === nav;
    const emit = (e: FakeEvent, at: string, extra: Record<string, unknown> = {}): void => {
      e.emit({ tabId: t.id, frameId: 0, url: at, timeStamp: Date.now(), ...extra });
    };
    setTimeout(() => {
      if (!alive()) return;
      emit(ev.beforeNavigate, url);
      if (url === "about:blank") {   // an empty document: no error page, no title
        t.url = url; t.doc = undefined; t.error = false; delete t.title;
        emit(ev.committed, url);
        emit(ev.completed, url);
        return;
      }
      let at = url;
      let page = web.get(noFragment(url));
      setTimeout(() => {
        if (!alive()) return;
        const block = (shown: FakePage["blockedByBrowser"] = page?.blockedByBrowser): void => {
          t.url = at; t.doc = at; t.error = true;   // the tab shows the blocked address's error page
          const title = shown?.title;
          if (title !== undefined) t.title = title; else delete t.title;
          const later = shown?.later;
          for (const l of later === undefined ? [] : Array.isArray(later) ? later : [later]) setTimeout(() => { if (alive()) t.title = l.title; }, l.afterMs);
          emit(ev.errorOccurred, options.blockedErrorAt === "original" ? url : at, { error: "net::ERR_BLOCKED_BY_CLIENT" });
        };
        if (blocked(t.id, at) || page?.blockedByBrowser) { block(); return; }
        for (let hops = 0; page?.redirect && hops < 10; hops++) {
          served.push(noFragment(at));
          at = page.redirect;
          if (blocked(t.id, at)) { block(); return; }
          page = web.get(noFragment(at));
        }
        // Chrome's own warnings, for the address the navigation (and its server redirects) reached.
        const wasPassed = passed.has(hostOf(at));
        if (page?.httpsFirst && !wasPassed) { block({ title: hostOf(at) }); return; }
        if (page?.dangerAfterPass && wasPassed) { block({ title: page.dangerAfterPass }); return; }
        if (page?.certError && !wasPassed) {
          t.url = at; t.doc = at; t.error = true; t.title = page.certTitle ?? "Privacy error";
          emit(ev.errorOccurred, at, { error: page.certError });
          return;
        }
        if (page?.httpAuth) {
          t.url = at; t.doc = at;
          void askAuth(t.id, at).then((r) => { if (r.cancel && alive()) { t.error = true; emit(ev.errorOccurred, at, { error: "net::ERR_INVALID_AUTH_CREDENTIALS" }); } });
          return;   // without a cancel the dialog stays and the navigation never ends
        }
        if (page && !page.error) served.push(noFragment(at));
        if (!page || page.error) {
          emit(ev.errorOccurred, url, { error: page?.error ?? "net::ERR_NAME_NOT_RESOLVED" });
          t.url = url; t.doc = url; t.error = true;
          return;
        }
        if (page.download) {
          emit(ev.errorOccurred, url, { error: "net::ERR_ABORTED" });
          hooks.downloadWillBegin?.(t.id, url, page.download.filename ?? "");
          startDownload({ url, finalUrl: at, referrer: t.doc ?? "", mime: page.download.mime ?? "", filename: page.download.filename ?? "" });
          return;
        }
        const p = page;
        t.url = at; t.doc = at; t.error = false;
        emit(ev.committed, at);
        for (const u of p.popups ?? []) openPopup(t, u);
        setTimeout(() => {
          if (!alive()) return;
          emit(ev.domContentLoaded, at);
          setTimeout(() => {
            if (!alive()) return;
            emit(ev.completed, at);
            if (p.then) { const next = p.then.url; setTimeout(() => { if (alive()) navigate(t, next); }, p.then.afterMs); }
          }, p.loadMs ?? 10);
        }, p.dclMs ?? 10);
      }, page?.commitMs ?? 10);
    }, 0);
  }
  function snapshotOf(t: FakeTab) {
    const url = t.doc ?? "about:blank";
    const page = web.get(noFragment(url)) ?? {};
    const html = page.html ?? (t.doc ? "" : "<html><head></head><body></body></html>");
    return { url, html, title: page.title ?? "", contentType: page.contentType ?? "text/html", text: page.text ?? stripTags(html), status: page.status ?? (t.doc ? 200 : 0), images: page.images ?? 0 };
  }

  const api = {
    windows: {
      create: vi.fn(async (o: { focused?: boolean; state?: string; url?: string; type?: string; left?: number; top?: number; width?: number; height?: number } = {}) => winInfo(createWindow(o))),
      get: vi.fn(async (id: number) => {
        const w = windows.get(id);
        if (!w) throw new Error(`No window with id: ${id}.`);
        return winInfo(w);
      }),
      getAll: vi.fn(async () => [...windows.values()].map(winInfo)),
      getLastFocused: vi.fn(async () => {
        const w = [...windows.values()].find((x) => x.focused) ?? [...windows.values()].at(-1);
        if (!w) throw new Error("No last-focused window");
        return winInfo(w);
      }),
      update: vi.fn(async (id: number, o: { focused?: boolean; state?: string; left?: number; top?: number; width?: number; height?: number }) => {
        const w = windows.get(id);
        if (!w) throw new Error(`No window with id: ${id}.`);
        if (o.focused) focus(id);
        if (o.state !== undefined) w.state = o.state;
        for (const k of ["left", "top", "width", "height"] as const) if (o[k] !== undefined) w[k] = o[k];
        return winInfo(w);
      }),
      remove: vi.fn(async (id: number) => {
        if (!windows.has(id)) throw new Error(`No window with id: ${id}.`);
        removeWindow(id);
      }),
      onRemoved: ev.windowsRemoved, onFocusChanged: ev.windowsFocus,
    },
    tabs: {
      create: vi.fn(async (o: { windowId?: number; url?: string; active?: boolean }) => {
        const windowId = o.windowId ?? [...windows.values()].find((w) => w.focused)?.id;
        if (windowId === undefined || !windows.has(windowId)) throw new Error(`No window with id: ${o.windowId}.`);
        return { ...newTab(windowId, o.url ?? "about:blank", o.active ?? true) };
      }),
      update: vi.fn(async (id: number, o: { url?: string; active?: boolean; muted?: boolean }) => {
        const t = tabs.get(id);
        if (!t) throw new Error(`No tab with id: ${id}.`);
        if (o.active) activate(t);
        if (o.muted !== undefined) t.mutedInfo = { muted: o.muted };
        if (o.url !== undefined && o.url.startsWith(EXTENSION_BASE)) showExtensionPage(t, o.url);
        else if (o.url !== undefined) navigate(t, o.url);
        return { ...t };
      }),
      get: vi.fn(async (id: number) => {
        const t = tabs.get(id);
        if (!t) throw new Error(`No tab with id: ${id}.`);
        return tabInfo(t);
      }),
      move: vi.fn(async (id: number, o: { windowId?: number; index: number }) => {
        const t = tabs.get(id);
        if (!t) throw new Error(`No tab with id: ${id}.`);
        const to = o.windowId ?? t.windowId;
        if (!windows.has(to)) throw new Error(`No window with id: ${to}.`);
        if (to === t.windowId) return tabInfo(t);
        const from = t.windowId;
        const wasActive = t.active;
        // Re-inserted last (the tab map's order is the tab strip's), in the other window, where it is not active.
        tabs.delete(id);
        t.windowId = to; t.active = false;
        tabs.set(id, t);
        ev.tabsAttached.emit(id, { newWindowId: to, newPosition: 0 });
        const rest = [...tabs.values()].filter((x) => x.windowId === from);
        if (wasActive && rest.length > 0) activate(rest.at(-1)!);
        if (rest.length === 0) { windows.delete(from); ev.windowsRemoved.emit(from); }
        return tabInfo(t);
      }),
      reload: vi.fn(async (id: number) => {
        const t = tabs.get(id);
        if (!t) throw new Error(`No tab with id: ${id}.`);
        navigate(t, t.url);
      }),
      query: vi.fn(async (q: { windowId?: number } = {}) => [...tabs.values()].filter((t) => q.windowId === undefined || t.windowId === q.windowId).map((t) => ({ ...t }))),
      remove: vi.fn(async (id: number) => {
        const t = tabs.get(id);
        if (!t) throw new Error(`No tab with id: ${id}.`);
        removeTab(t, false);
      }),
      group: vi.fn(async (o: { tabIds: number | number[]; groupId?: number; createProperties?: { windowId?: number } }) => {
        const ids = typeof o.tabIds === "number" ? [o.tabIds] : o.tabIds;
        let gid = o.groupId;
        if (gid !== undefined) {
          if (!groups.has(gid)) throw new Error(`No group with id: ${gid}.`);
        } else {
          gid = nextId++;
          groups.set(gid, { windowId: o.createProperties?.windowId ?? tabs.get(ids[0]!)!.windowId });
        }
        for (const id of ids) {
          const t = tabs.get(id);
          if (!t) throw new Error(`No tab with id: ${id}.`);
          t.groupId = gid;
        }
        return gid;
      }),
      onRemoved: ev.tabsRemoved, onCreated: ev.tabsCreated, onAttached: ev.tabsAttached, onActivated: ev.tabsActivated,
    },
    tabGroups: {
      update: vi.fn(async (id: number, o: { title?: string; color?: string }) => {
        const g = groups.get(id);
        if (!g) throw new Error(`No group with id: ${id}.`);
        Object.assign(g, o);
        return { id, ...g };
      }),
    },
    webNavigation: {
      getAllFrames: vi.fn(async (o: { tabId: number }) => {
        const t = tabs.get(o.tabId);
        if (!t) throw new Error(`No tab with id: ${o.tabId}`);
        const page = t.doc ? web.get(noFragment(t.doc)) : undefined;
        if (page?.hangFrameList) return new Promise(() => {});
        return [{ frameId: 0, parentFrameId: -1, url: t.doc ?? "about:blank" }, ...(page?.frames ?? []).map((f, i) => ({ frameId: i + 1, parentFrameId: 0, url: f.url }))];
      }),
      onCreatedNavigationTarget: ev.createdTarget,
      onBeforeNavigate: ev.beforeNavigate, onCommitted: ev.committed, onDOMContentLoaded: ev.domContentLoaded,
      onCompleted: ev.completed, onErrorOccurred: ev.errorOccurred,
    },
    scripting: {
      executeScript: vi.fn(async (o: { target: { tabId: number; allFrames?: boolean; frameIds?: number[] }; injectImmediately?: boolean; func: (...a: any[]) => unknown; args?: unknown[] }) => {   // eslint-disable-line @typescript-eslint/no-explicit-any
        const t = tabs.get(o.target.tabId);
        if (!t) throw new Error(`No tab with id: ${o.target.tabId}`);
        if (t.error) throw new Error("Frame with ID 0 is showing error page");
        const page = t.doc ? web.get(noFragment(t.doc)) : undefined;
        if (page?.noScripts) throw new Error("Cannot access contents of the page.");
        if (page?.neverIdle && !o.injectImmediately) return new Promise(() => {});
        if (o.func.name === "idleProbe") {
          const [, maxMs] = (o.args ?? []) as number[];
          const ms = Math.min(page?.idleMs ?? 500, maxMs ?? Infinity);
          await new Promise((r) => setTimeout(r, ms));
          return [{ frameId: 0, documentId: "d0", result: ms === (page?.idleMs ?? 500) }];
        }
        if (o.func.name === "scrollThrough") {
          const steps = page?.scrollSteps ?? 0;
          await new Promise((r) => setTimeout(r, steps * ((o.args?.[0] as { stepMs: number } | undefined)?.stepMs ?? 0)));
          if (page && page.afterScroll !== undefined) page.html = page.afterScroll;
          return [{ frameId: 0, documentId: "d0", result: steps }];
        }
        if (o.func.name === "answerDialogs") {
          if (page) page.dialogsAnswered = true;
          return [{ frameId: o.target.frameIds?.[0] ?? 0, documentId: "d0", result: undefined }];
        }
        if (o.func.name === "dialogsSeen") {
          const out = [];
          for (const id of o.target.frameIds ?? [0]) {
            if (id === 0) { out.push({ frameId: 0, documentId: "d0", result: page?.dialogsAnswered ? page.dialogs ?? [] : [] }); continue; }
            const fr = page?.frames?.[id - 1];
            if (!fr) throw new Error(`No frame with id: ${id}`);
            if (fr.hangDialogs) return new Promise(() => {});
            out.push({ frameId: id, documentId: `d${id}`, result: fr.dialogs ?? [] });
          }
          return out;
        }
        if (o.func.name === "frameProbe") {
          const said = (h: string): boolean => stripTags(h).trim().length >= 20;
          return [{ frameId: 0, documentId: "d0", result: { top: true, large: page?.largeFrames ?? 0, width: 1280, height: 800, said: true } },
            ...(page?.frames ?? []).map((f, i) => ({ frameId: i + 1, documentId: `d${i + 1}`, result: { top: false, large: 0, width: 1000, height: 1000, said: said(f.html) } }))];
        }
        if (o.func.name !== "snapshot") throw new Error(`the fake cannot run ${o.func.name}`);
        const main = { frameId: 0, documentId: "d0", result: snapshotOf(t) };
        const frames = (page?.frames ?? []).map((f, i) => ({
          frameId: i + 1, documentId: `d${i + 1}`, result: { url: f.url, html: f.html, title: "", contentType: "text/html", text: stripTags(f.html), status: 0, images: f.images ?? 0 },
        }));
        const never = (): Promise<never> => new Promise(() => {});
        // As Chrome: without injectImmediately a frame that is not ready holds the call back, and allFrames waits for every frame.
        if (o.target.allFrames) {
          if (page?.hangMain || page?.frames?.some((f) => f.hang)) return never();
          return [main, ...frames];
        }
        const ids = o.target.frameIds ?? [0];
        const out = [];
        for (const id of ids) {
          if (id === 0) { if (page?.hangMain) return never(); out.push(main); continue; }
          const f = frames[id - 1];
          if (!f) throw new Error(`No frame with id: ${id}`);
          if (page?.frames?.[id - 1]?.hang) return never();
          out.push(f);
        }
        return out;
      }),
    },
    declarativeNetRequest: {
      getSessionRules: vi.fn(async () => [...sessionRules.values()].map((r) => structuredClone(r))),
      updateSessionRules: vi.fn(async (o: { removeRuleIds?: number[]; addRules?: chrome.declarativeNetRequest.Rule[] }) => {
        const next = new Map(sessionRules);
        for (const id of o.removeRuleIds ?? []) next.delete(id);
        for (const r of o.addRules ?? []) {
          // As Chrome: unique ids, and a list condition is never empty.
          if (next.has(r.id)) throw new Error(`Rule with id ${r.id} does not have a unique ID.`);
          for (const k of ["tabIds", "requestDomains", "resourceTypes"] as const) {
            const v = r.condition[k];
            if (v !== undefined && v.length === 0) throw new Error(`Rule with id ${r.id} must not provide an empty list for ${k}.`);
          }
          next.set(r.id, structuredClone(r));
        }
        sessionRules.clear();
        for (const [id, r] of next) sessionRules.set(id, r);
      }),
    },
    webRequest: { onAuthRequired: ev.authRequired, onBeforeRequest: ev.requestBegan, onCompleted: ev.requestDone, onErrorOccurred: ev.requestFailed },
    contentSettings: Object.fromEntries((["popups", "location", "notifications", "microphone", "camera", "clipboard"] as const).map((name) => [name, fakeContentSetting(contentRules, name)])) as Record<"popups" | "location" | "notifications" | "microphone" | "camera" | "clipboard", ReturnType<typeof fakeContentSetting>>,
    downloads: {
      cancel: vi.fn(async (id: number) => { const d = downloads.get(id); if (d) d.state = "interrupted"; }),
      erase: vi.fn(async (q: { id?: number }) => {
        if (q.id === undefined || !downloads.delete(q.id)) return [];
        return [q.id];
      }),
      search: vi.fn(async (q: { id?: number }) => [...downloads.values()].filter((d) => q.id === undefined || d.id === q.id).map((d) => ({ ...d }))),
      onCreated: ev.downloadCreated,
      onDeterminingFilename: ev.downloadDetermining,
      onChanged: ev.downloadChanged,
    },
  };
  function passWarning(host: string): boolean {
    passed.add(host);
    const showing = [...tabs.values()].filter((t) => t.error && hostOf(t.url) === host);
    for (const t of showing) navigate(t, t.url);
    return showing.length > 0;
  }
  return { api, authDialogs, askAuth, windows, tabs, groups, downloads, sessionRules, served, options, passed, passWarning, removeTab, removeWindow, createWindow, startDownload, completeDownload, interruptDownload, openPopup, activate, contentRules, hooks };
}

/** One call to the fake `chrome.debugger`. */
export interface DebuggerCall { fn: "attach" | "detach" | "send" | "getTargets"; tabId?: number; sessionId?: string; method?: string; params?: unknown }

/**
 * A fake `chrome.debugger`: attach and detach with Chrome's own failure messages, `sendCommand` that fails for a tab
 * that is not attached, and events the test drives. `sendHandler` answers the commands (default `{}`); `attachFailures`
 * are the messages the next attaches fail with.
 */
export class FakeDebugger {
  readonly attachedTabs = new Set<number>();
  readonly log: DebuggerCall[] = [];
  readonly onEvent = new FakeEvent();
  readonly onDetach = new FakeEvent();
  attachFailures: string[] = [];
  sendHandler: (target: { tabId?: number; sessionId?: string }, method: string, params?: unknown) => unknown = () => ({});
  /** The calls of kind `fn`, as "tab/session method" lines. */
  calls(fn: DebuggerCall["fn"]): string[] {
    return this.log.filter((c) => c.fn === fn).map((c) => `${c.tabId}${c.sessionId ? "/" + c.sessionId : ""}${c.method ? " " + c.method : ""}`);
  }
  attach = vi.fn(async (target: { tabId: number }, version: string): Promise<void> => {
    this.log.push({ fn: "attach", tabId: target.tabId, params: version });
    const failure = this.attachFailures.shift();
    if (failure !== undefined) throw new Error(failure);
    if (this.attachedTabs.has(target.tabId)) throw new Error(`Another debugger is already attached to the tab with id: ${target.tabId}.`);
    this.attachedTabs.add(target.tabId);
  });
  detach = vi.fn(async (target: { tabId: number }): Promise<void> => {
    this.log.push({ fn: "detach", tabId: target.tabId });
    if (!this.attachedTabs.delete(target.tabId)) throw new Error(`Debugger is not attached to the tab with id: ${target.tabId}.`);
    for (const reject of this.pending.get(target.tabId) ?? []) reject(new Error(`Detached while handling command.`));
  });
  /** The rejections of the commands waiting for an answer, by tab: a detach rejects them, as Chrome does. */
  private readonly pending = new Map<number, Set<(e: Error) => void>>();
  /** The tabs that have a page target (attached or not). */
  knownTabs = new Set<number>(Array.from({ length: 20 }, (_, i) => i + 1));
  /** `getTargets` fails with this message. */
  targetsFailure: string | undefined;
  sendCommand = vi.fn(async (target: { tabId: number; sessionId?: string }, method: string, params?: unknown): Promise<unknown> => {
    this.log.push({ fn: "send", tabId: target.tabId, ...(target.sessionId ? { sessionId: target.sessionId } : {}), method, params });
    if (!this.attachedTabs.has(target.tabId)) throw new Error(`Debugger is not attached to the tab with id: ${target.tabId}.`);
    let reject: (e: Error) => void = () => {};
    const gone = new Promise<never>((_, rej) => { reject = rej; });
    const set = this.pending.get(target.tabId) ?? new Set();
    this.pending.set(target.tabId, set);
    set.add(reject);
    try {
      return await Promise.race([Promise.resolve().then(() => this.sendHandler(target, method, params)), gone]);
    } finally {
      set.delete(reject);
    }
  });
  getTargets = vi.fn(async () => {
    if (this.targetsFailure !== undefined) throw new Error(this.targetsFailure);
    return [...new Set([...this.knownTabs, ...this.attachedTabs])].map((tabId) => ({ type: "page", id: `TARGET-${tabId}`, tabId, attached: this.attachedTabs.has(tabId), title: "", url: "" }));
  });
  /** The page sends a CDP event (`sessionId`: from a child session). */
  emit(tabId: number, method: string, params: unknown, sessionId?: string): void {
    this.onEvent.emit({ tabId, ...(sessionId ? { sessionId } : {}) }, method, params);
  }
  /** Chrome ends the attachment (the user's infobar Cancel, the tab closed, DevTools opened). */
  detachByBrowser(tabId: number, reason: string): void {
    this.attachedTabs.delete(tabId);
    for (const reject of this.pending.get(tabId) ?? []) reject(new Error(`Detached while handling command.`));
    this.onDetach.emit({ tabId }, reason);
  }
}

/** The content scripts registered with chrome.scripting, by id (registerContentScripts and its relatives). */
export type FakeContentScript = chrome.scripting.RegisteredContentScript;

function makeChrome(local: Map<string, unknown>, session: Map<string, unknown>, alarms: Map<string, { periodInMinutes?: number }>, world: ReturnType<typeof makeWorld>["api"], dbg: FakeDebugger, scripts: Map<string, FakeContentScript>) {
  return {
    ...world,
    scripting: {
      ...world.scripting,
      registerContentScripts: vi.fn(async (list: FakeContentScript[]) => {
        for (const s of list) if (scripts.has(s.id)) throw new Error(`Duplicate script ID '${s.id}'`);
        for (const s of list) scripts.set(s.id, structuredClone(s));
      }),
      updateContentScripts: vi.fn(async (list: FakeContentScript[]) => {
        for (const s of list) if (!scripts.has(s.id)) throw new Error(`Content script with ID '${s.id}' does not exist or is not fully registered`);
        for (const s of list) scripts.set(s.id, { ...scripts.get(s.id)!, ...structuredClone(s) });
      }),
      unregisterContentScripts: vi.fn(async (f?: { ids?: string[] }) => {
        for (const id of f?.ids ?? [...scripts.keys()]) {
          if (!scripts.has(id)) throw new Error(`Nonexistent script ID '${id}'`);
          scripts.delete(id);
        }
      }),
      getRegisteredContentScripts: vi.fn(async (f?: { ids?: string[] }) => [...scripts.values()].filter((s) => !f?.ids || f.ids.includes(s.id)).map((s) => structuredClone(s))),
    },
    debugger: dbg,
    runtime: {
      id: "abcdefghijklmnopabcdefghijklmnop",
      getURL: (path: string) => EXTENSION_BASE + path.replace(/^\//, ""),
      getManifest: () => ({ version: "0.0.0" }),
      reload: vi.fn(),
      sendMessage: vi.fn(),
      onStartup: new FakeEvent(),
      onInstalled: new FakeEvent(),
      onMessage: new FakeEvent(),
    },
    storage: { local: fakeStorage(local), session: fakeStorage(session) },
    alarms: {
      create: vi.fn(async (name: string, info: { periodInMinutes?: number }) => { alarms.set(name, info); }),
      get: vi.fn(async (name: string) => (alarms.has(name) ? { name, scheduledTime: 0, ...alarms.get(name) } : undefined)),
      clear: vi.fn(async (name: string) => alarms.delete(name)),
      onAlarm: new FakeEvent(),
    },
  };
}

/** Installs the fakes as globals. */
export function installFakeBrowser(o: FakeBrowserOptions = {}): FakeBrowser {
  const files = new Map(Object.entries(o.files ?? { [DAEMON_FILE]: { port: 7662, secret: TEST_SECRET }, [BUILD_FILE]: { build: "0.1.0+test" } }));
  const local = new Map<string, unknown>(), session = new Map<string, unknown>();
  const alarms = new Map<string, { periodInMinutes?: number }>();
  const web = new Map<string, FakePage>();
  const world = makeWorld(web);
  const fetches: { url: string; init?: RequestInit }[] = [];
  const dbg = new FakeDebugger();
  const contentScripts = new Map<string, FakeContentScript>();
  const chrome = makeChrome(local, session, alarms, world.api, dbg, contentScripts);
  // As Chrome: a closed tab's debugger attachment ends (before any listener the extension adds sees the removal).
  world.api.tabs.onRemoved.addListener((tabId: number) => { if (dbg.attachedTabs.has(tabId)) dbg.detachByBrowser(tabId, "target_closed"); });
  // As Chrome (F3): an attached tab's session gets Page.downloadWillBegin (frameId = the tab's targetId) before the item exists.
  let guids = 0;
  world.hooks.downloadWillBegin = (tabId, url, name) => {
    if (dbg.attachedTabs.has(tabId)) dbg.emit(tabId, "Page.downloadWillBegin", { frameId: `TARGET-${tabId}`, guid: `GUID-${++guids}`, url, suggestedFilename: name });
  };
  FakeWebSocket.all = [];
  vi.stubGlobal("chrome", chrome);
  vi.stubGlobal("WebSocket", FakeWebSocket);
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    if (!url.startsWith(EXTENSION_BASE)) {
      let at = url;
      let page = web.get(noFragment(at));
      fetches.push({ url: at, ...(init ? { init } : {}) });
      for (let hops = 0; page?.fetchRedirect && hops < 10; hops++) {
        at = page.fetchRedirect;
        page = web.get(noFragment(at));
        fetches.push({ url: at, ...(init ? { init } : {}) });
      }
      if (!page || page.error) throw new TypeError("Failed to fetch");
      const body = page.body ?? page.html ?? "";
      const type = page.fetchType || page.download?.mime || page.contentType || "text/html";
      const res = new Response(typeof body === "string" ? body : new Uint8Array(body), { status: page.status ?? 200, headers: { "content-type": type } });
      if (at !== url) Object.defineProperty(res, "url", { value: at });
      return res;
    }
    const name = url.slice(EXTENSION_BASE.length);
    // Chrome rejects a fetch of a missing extension file (net::ERR_FILE_NOT_FOUND).
    if (!files.has(name)) throw new TypeError("Failed to fetch");
    return new Response(JSON.stringify(files.get(name)), { headers: { "content-type": "application/json" } });
  }));
  vi.stubGlobal("navigator", {
    userAgent: o.userAgent ?? "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/157.0.0.0 Safari/537.36",
    userAgentData: { brands: o.brands ?? [{ brand: "Google Chrome", version: "157" }, { brand: "Chromium", version: "157" }, { brand: "Not=A?Brand", version: "24" }] },
  });
  return {
    chrome, debugger: dbg, contentScripts, files, local, session, alarms, web, fetches, authDialogs: world.authDialogs, askAuth: world.askAuth,
    windows: world.windows, tabs: world.tabs, groups: world.groups, downloads: world.downloads,
    sessionRules: world.sessionRules, contentRules: world.contentRules, served: world.served, world: world.options, passed: world.passed, passWarning: world.passWarning,
    userWindow: (url = "https://user.example.net/") => {
      const w = world.createWindow({ focused: true, state: "normal" });
      const t = [...world.tabs.values()].find((x) => x.windowId === w.id)!;
      t.url = url; t.doc = url;
      return w.id;
    },
    closeTab: (id) => { const t = world.tabs.get(id); if (t) world.removeTab(t, false); },
    closeWindow: (id) => world.removeWindow(id),
    startDownload: world.startDownload,
    completeDownload: world.completeDownload,
    interruptDownload: world.interruptDownload,
    moveTab: (id, windowId) => { const t = world.tabs.get(id); if (!t) throw new Error(`No tab with id: ${id}`); const old = t.windowId; t.windowId = windowId; chrome.tabs.onAttached.emit(id, { newWindowId: windowId, newPosition: 0 }); void old; },
    openPopup: (from, url) => { const t = world.tabs.get(from); if (!t) throw new Error(`No tab with id: ${from}`); return world.openPopup(t, url); },
    selectTab: (id) => { const t = world.tabs.get(id); if (!t) throw new Error(`No tab with id: ${id}`); world.activate(t); },
    fireAlarm: (name) => { chrome.alarms.onAlarm.emit({ name, scheduledTime: 0 }); },
    socket: () => {
      const s = FakeWebSocket.all.at(-1);
      if (!s) throw new Error("no socket was made");
      return s;
    },
  };
}

/** Lets pending promise callbacks run (the code awaits storage and fetch between steps). */
export async function settle(): Promise<void> {
  for (let i = 0; i < 20; i++) await new Promise<void>((r) => setImmediate(r));
}
