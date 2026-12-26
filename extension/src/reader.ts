// The extension's reads and opens (design 4, 5.3 and 5.5). A read runs in a tab of the extension's own work window (a
// normal, unfocused window, never minimized, whose first tab shows a page naming it), at most `welcome.tabs` tabs at once
// (one read of a host at a time is the daemon's line: it sends the next read of a host after the first answered). The
// tab waits for the page as `wait` says, waits out a bot check (never clicks it), and hands back the HTML of every
// frame, or the file the tab shows or the page downloads, fetched again with the user's cookies and sent in chunks. A work tab never goes to the admin page or an excluded host: session
// rules of declarativeNetRequest, scoped to the work tabs, block those requests (a server redirect too), and every
// navigation is checked again. Only the work tabs' own downloads are taken: the user's downloads are not touched.
import { BRAND } from "../../src/brand.js";
import { isBotCheckText, isStaticDenyText } from "../../src/web/bot-check.js";
import { FRAME_MIN, frameProbe, waitForFrames, type FrameState } from "../../src/web/frame-wait.js";
import { scrollThrough } from "../../src/web/page-scroll.js";
import { AFTER_LOAD_MS, SCROLL_STEP_MS, SCROLL_STEPS, THIN_WAIT_MS, Asking, grewSince, textSettled, waitForText } from "../../src/web/thin-page.js";
import {
  CHUNK_MAX_BYTES, DANGER, INLINE_ANSWER_MAX_BYTES, isDialogToken, isExcludedHost, PASS_ADVICE, PASS_WHY, type Answer, type FileHeader, type HtmlChunks, type ReadReq,
} from "../../src/web/extension/wire.js";
import type { DaemonRequest, LinkWelcome } from "./connection.js";
import type { ControlTabs } from "./control.js";
import { Openers } from "./openers.js";
import { PassFlow, within, WORK_PAGE, type PassSubject } from "./pass.js";
import {
  BLOCKED_BY_CHROME, CERT_TEXT, DIALOGS_MAX, FRAME_CONTENT_MS, FRAME_LIST_NOTE, frameNote, LOAD_GRACE_MS, passableCert, STAGES_SEP,
  StageLog, stagesText, type CertKind, type StageTiming, type WarningPassed,
} from "../../src/web/render-types.js";
import { BLOCK_TITLE_WAIT_MS, blockedPageKind, isDefaultTitle, isSafeBrowsingTitle } from "../../src/web/warning-kind.js";
import { answerDialogs, DIALOG_KEY, DIALOG_TOKEN, dialogsSeen, HIDDEN_ATTR, idleProbe, snapshot, type DialogSeen, type Snapshot } from "./page-scripts.js";

/** The work window closes after this long without a read. */
export const WORK_IDLE_MS = 120_000;
/** A bot check is waited out this long at most (design 3, 6.5), and read again once a second. */
export const CHALLENGE_WAIT_MS = 30_000;
const CHALLENGE_POLL_MS = 1_000;
/** networkidle: this long without a request finishing. */
export const NETWORK_IDLE_MS = 500;
/** After the load: how long a redirect or download started by the page's scripts gets to begin. */
const SETTLE_MS = 300;
/** After a navigation ended without a document: how long its download gets to be reported. */
const DOWNLOAD_START_MS = 2_000;
/** How many of the downloads taken as reads' are remembered (tookDownload). */
const TAKEN_DOWNLOADS_MAX = 50;
/** The load wait after a bot check cleared. */
const CLEARED_LOAD_MS = 10_000;
/** A read ends at timeout_ms + extra_ms + the bot-check wait + this (the daemon gives up 5 s later). */
const DEADLINE_MARGIN_MS = 5_000;
/** A read with a deadline_ms from the daemon ends this long before it, so its answer (and its stages) get there in time. */
const DEADLINE_ANSWER_MS = 2_000;
/**
 * A read's new tab waits for a running warning pass (a new active tab would take the place of the tab the daemon's UI
 * Automation looks for), but this long at most, so a pass that runs on never holds the other reads.
 */
export const PASS_HOLD_MAX_MS = 30_000;
/** The tab pool when the welcome does not say (it always does). */
const DEFAULT_TABS = 4;
/** `chrome.storage.session`: the work window's id, so a restarted service worker still closes it. */
export const WORK_WINDOW_KEY = "work_window";
/** `chrome.storage.session`: the id of the work window's first tab (the extension's, kept open between reads). */
export const WORK_TAB_KEY = "work_tab";
export { DIALOG_KEY, DIALOG_TOKEN };
// The pass flow moved to pass.ts (B1 Task 17a) and its texts to wire.ts (F9); they are still the Reader's to name.
export {
  ASSIST_WAIT_MS, CERT_SHOW_MS, DIALOG_SHOW_MS, PASS_CLOSE_MAX_MS, PASS_MIN_LEFT_MS, PASS_NAV_MS, PASS_WINDOWS_KEY, WORK_PAGE,
} from "./pass.js";
export { PASS_ADVICE, PASS_WHY };


/** The texts of the reader's failures. */
export const TEXT = {
  tabClosed: "the read tab was closed",
  pageTooLarge: "the page is larger than web.max_bytes",
  blocked: "the page went to an address this browser blocked (another extension or a browser policy)",
  httpsFirst: "Chrome's HTTPS-First mode warned about this http site",
  dangerous: `Chrome's Safe Browsing marked this site as dangerous; ${BRAND.product} does not pass this warning`,
  blockedByChrome: BLOCKED_BY_CHROME,
  fileTooLarge: "the file is larger than web.max_bytes",
  noRefetch: "the browser started a download that cannot be fetched again",
  nothing: "the page ended with nothing to read",
  cancelled: "the read was cancelled",
  /** The daemon matches ERR_INVALID_AUTH_CREDENTIALS in a failure's message (HTTP authentication). */
  httpAuth: "the page did not load (net::ERR_INVALID_AUTH_CREDENTIALS)",
  proxyAuth: `the page needs proxy authentication (${BRAND.product} does not answer it)`,
} as const;

/** The failure of a read whose warning was not passed: the warning, why, and what the user can do. */
export const notPassed = (warning: string, why: string): string => `${warning}; it was not passed (${why}); ${PASS_ADVICE}`;
/** A certificate warning Chrome showed (the warning part of the failure). */
export const certWarned = (k: CertKind): string => `${CERT_TEXT[k]} (Chrome warned)`;

/**
 * What the reader shares with the rest of the extension. `openers`: the one listener of opened tabs (one is made when
 * none is given). `control`: the control sessions' tabs and windows, which are never a read's. `passes`: the warning
 * passes, shared with the control tabs' (their one turn and guard, F8).
 */
export interface ReaderOptions { openers?: Openers; control?: ControlTabs; /** The extension's one pass flow (one is made when none is given). */ passes?: PassFlow }

/** What the reader uses of the link to the daemon. */
export interface ReaderLink {
  readonly welcome: LinkWelcome | undefined;
  answer(a: Answer): boolean;
  send(m: unknown): boolean;
}

type Challenge = "none" | "waited" | "unresolved";
type Until = NonNullable<ReadReq["wait"]>["until"];
type DownloadItem = chrome.downloads.DownloadItem;

/** The tabs a block rule set is made for: each work tab with its read's exclude list and admin origins. */
export interface RuleTab { tabId: number; exclude: readonly string[]; admin: readonly string[] }

/** `entry` of web.browser.exclude as a requestDomains entry (lowercase, punycode), or undefined when it is not a host. */
function requestDomain(entry: string): string | undefined {
  const e = entry.trim().toLowerCase().replace(/^\[(.*)\]$/, "$1").replace(/\.+$/, "");
  if (e === "" || /[/\s*?#@]/.test(e)) return undefined;
  try {
    return new URL(`http://${e.includes(":") ? `[${e}]` : e}/`).hostname.replace(/^\[(.*)\]$/, "$1");
  } catch { return undefined; }
}

/**
 * The session rules that block, in the given work tabs only, main-frame and frame requests to the excluded hosts
 * (requestDomains covers their subdomains) and to the admin origins (a urlFilter anchored at scheme://host:port/).
 */
export function blockRules(tabs: readonly RuleTab[]): chrome.declarativeNetRequest.Rule[] {
  const resourceTypes: chrome.declarativeNetRequest.RuleCondition["resourceTypes"] = ["main_frame", "sub_frame"];
  const rules: chrome.declarativeNetRequest.Rule[] = [];
  const add = (tabIds: number[], more: Partial<chrome.declarativeNetRequest.RuleCondition>): void => {
    rules.push({ id: rules.length + 1, priority: 1, action: { type: "block" }, condition: { tabIds, resourceTypes, ...more } });
  };
  const byOrigin = new Map<string, number[]>();
  for (const t of tabs) {
    for (const o of t.admin) {
      let origin: string;
      try { origin = new URL(o).origin; } catch { continue; }
      if (origin === "null") continue;
      const ids = byOrigin.get(origin) ?? [];
      if (!ids.includes(t.tabId)) ids.push(t.tabId);
      byOrigin.set(origin, ids);
    }
  }
  for (const [origin, ids] of byOrigin) add(ids, { urlFilter: `|${origin}/`, isUrlFilterCaseSensitive: false });
  const byList = new Map<string, { domains: string[]; ids: number[] }>();
  for (const t of tabs) {
    const domains = [...new Set(t.exclude.map(requestDomain).filter((d): d is string => d !== undefined))].sort();
    if (domains.length === 0) continue;
    const key = domains.join(" ");
    const g = byList.get(key) ?? { domains, ids: [] };
    g.ids.push(t.tabId);
    byList.set(key, g);
  }
  for (const g of byList.values()) add(g.ids, { requestDomains: g.domains });
  return rules;
}

/**
 * The rule that marks the responses of the reading work tabs with this install's dialog `token` (a Server-Timing
 * metric), for the dialogs content script; none when no tab reads or the files were not installed (no token in the
 * slot). A block rule of the same tab wins over it (block comes before modifyHeaders).
 */
export function readMarkRule(tabIds: readonly number[], id: number, token: string = DIALOG_TOKEN): chrome.declarativeNetRequest.Rule[] {
  if (tabIds.length === 0 || !isDialogToken(token)) return [];
  return [{
    id, priority: 1,
    action: { type: "modifyHeaders", responseHeaders: [{ header: "Server-Timing", operation: "append", value: token }] },
    condition: { tabIds: [...tabIds], resourceTypes: ["main_frame", "sub_frame"] },
  }];
}

/** A failure answered as `{cause: reason, message}`. */
class ReadFailure extends Error {
  /** `stages`: the read's stage timings so far, for a read that was stopped at its deadline. `final`: no other renderer may give the page (FailureExtra.final). */
  constructor(readonly reason: string, message: string, readonly stages: readonly StageTiming[] = [], readonly final = false) { super(message); }
}

/** After ERR_BLOCKED_BY_CLIENT: how long the tab gets to show the warning page's own title (the shared classifier's). */
export { BLOCK_TITLE_WAIT_MS };
const BLOCK_TITLE_POLL_MS = 100;

const errorText = (e: unknown): string => (e instanceof Error ? e.message : String(e));
/** What a bounded wait gives when its time ran out. */
const TIMED_OUT: unique symbol = Symbol("timed out");
/** A snapshot an injected `snapshot` returned, or undefined for anything else. */
const asSnapshot = (v: unknown): Snapshot | undefined => {
  const s = v as Snapshot | undefined;
  return s && typeof s.url === "string" && typeof s.html === "string" ? s : undefined;
};
const isWeb = (url: string): boolean => /^https?:/i.test(url);
const hostOf = (url: string): string => { try { return new URL(url).hostname; } catch { return ""; } };
const noFragment = (url: string): string => url.replace(/#.*$/, "");
const isHtmlType = (t: string): boolean => /^(text\/html|application\/xhtml\+xml)\b/i.test(t.trim());
const secs = (ms: number): string => `${Math.round(ms / 1000)} s`;

/** `v` as a read request, or the reason it is not one. */
function asReadReq(v: unknown): ReadReq | string {
  if (typeof v !== "object" || v === null) return "the read request has no req";
  const r = v as Record<string, unknown>;
  if (typeof r.url !== "string") return "the read request has no url";
  let url: URL;
  try { url = new URL(r.url); } catch { return "not a web address"; }
  if (url.protocol !== "http:" && url.protocol !== "https:") return `only http and https addresses are read in the browser (got ${url.protocol})`;
  const positive = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n) && n > 0;
  if (!positive(r.timeout_ms) || !positive(r.max_bytes)) return "the read request needs timeout_ms and max_bytes";
  const out: ReadReq = { url: url.href, timeout_ms: r.timeout_ms, max_bytes: r.max_bytes, exclude: [] };
  // The daemon's deadline (an older daemon sends none; a value that is not a positive number is as good as none).
  if (positive(r.deadline_ms)) out.deadline_ms = r.deadline_ms;
  // Only "skip" changes anything (an older daemon sends no field: the warning may be passed).
  if (r.warning_pass === "skip" || r.warning_pass === "allow") out.warning_pass = r.warning_pass;
  if (Array.isArray(r.exclude)) out.exclude = r.exclude.filter((e): e is string => typeof e === "string");
  if (r.wait !== undefined) {
    const w = r.wait as Record<string, unknown>;
    if (typeof w !== "object" || w === null || !["load", "domcontentloaded", "networkidle"].includes(w.until as string)) return "the read request has a bad wait";
    const extra = typeof w.extra_ms === "number" && Number.isFinite(w.extra_ms) && w.extra_ms > 0 ? w.extra_ms : undefined;
    out.wait = { until: w.until as Until, ...(extra !== undefined ? { extra_ms: extra } : {}) };
  }
  return out;
}

/** `bytes` as base64. */
function base64(bytes: Uint8Array): string {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

/** The file name a Content-Disposition header gives, if any. */
function dispositionName(header: string | null): string | undefined {
  if (!header) return undefined;
  const star = /filename\*\s*=\s*(?:UTF-8|utf-8)''([^;]+)/.exec(header);
  if (star) { try { return decodeURIComponent(star[1]!.trim().replace(/^"|"$/g, "")); } catch { /* the plain name */ } }
  const plain = /filename\s*=\s*("([^"]*)"|[^;]+)/i.exec(header);
  const name = (plain?.[2] ?? plain?.[1])?.trim();
  return name ? name : undefined;
}

/** The last segment of `url`'s path, or undefined. */
function urlName(url: string): string | undefined {
  try {
    const seg = new URL(url).pathname.split("/").filter(Boolean).at(-1);
    return seg ? decodeURIComponent(seg) : undefined;
  } catch { return undefined; }
}

/** A file name without its folders. */
const baseName = (path: string): string | undefined => path.split(/[\\/]/).filter(Boolean).at(-1);

/** The most windows a page may keep open during a read; any beyond is closed at once (and still counted). */
export const POPUPS_OPEN_MAX = 20;

/** What a read's pass asks of the Reader: the read's own popups, and the window its tab goes back to. */
interface JobLinks { passPopups(job: Job): number[]; blockedPopup(job: Job): boolean; returnWindow(): number | undefined }

/** One read: its request, its tab and what the tab's navigation events said. It is the PassSubject of its warning pass. */
class Job implements PassSubject {
  readonly stop = new AbortController();
  failure: ReadFailure | undefined;
  /** No answer goes back (the daemon cancelled it, or the link closed). */
  silent = false;
  /** It holds a tab of the pool. */
  started = false;
  tabId: number | undefined;
  /** Main-frame navigations so far. */
  navigations = 0;
  /** Where the main frame is going and has not arrived (the request's address, then each new navigation's), without a fragment. */
  pending: string | undefined;
  /** The address of the document the tab shows (a committed navigation of this read). */
  current: string | undefined;
  /** The current navigation's progress. */
  committed = false;
  dcl = false;
  loaded = false;
  /** It ended without a document (net::ERR_ABORTED: a download, or a stop). */
  aborted = false;
  navError: string | undefined;
  /** The browser blocked a navigation and onBlocked is still reading the warning's title (or passing HTTPS-First's): the read must not end on its own first. */
  blockPending = false;
  /** A certificate warning is being passed: the load wait waits for it (the deadline then fails plainly, not closed). */
  assisting = false;
  /** The read asked for its one warning pass. */
  passTried = false;
  /** The warning that was passed for the page. */
  warningPassed: WarningPassed | undefined;
  /** How long the pass took: the navigation's own limit moves on by this much (the read's deadline does not). */
  passMs = 0;
  /** When the read ends at the latest (Date.now()). */
  endsAt = Infinity;
  /** The request's host, and the hosts its main navigation reached through server redirects: the only ones a warning is passed for. */
  readonly requestHost: string;
  readonly redirectHosts = new Set<string>();
  /** A navigation the read did not start (the page's script, a refresh) happened: its hosts are not redirect hosts. */
  pageNavigated = false;
  /** A warning is being passed for `passHost`: the navigations meanwhile are the pass's (a reload, the proceed). */
  passing = false;
  passHost: string | undefined;
  /** The navigation count when the pass started, and whether a document of passHost committed since (the pass took). */
  passStartNav = 0;
  passCommitted = false;
  /** The navigation count when the pass's last ask was sent. */
  askNav: number | undefined;
  /** The browser blocked the tab's page and the tab still shows that block (not parked at PARK_URL for its pass). */
  blockShown = false;
  /** The navigation count at the latest ERR_BLOCKED_BY_CLIENT (-1: none). */
  blockNav = -1;
  /** The pass loads the read's tab again (HTTPS-First's dialog did not come back): its block is expected, and its navigation count. */
  expectBlock = false;
  ownBlockNav = -1;
  /** The host whose HTTPS-First warning was passed. */
  passedHost: string | undefined;
  download: DownloadItem | undefined;
  /** How long each part of the read took. */
  readonly stages = new StageLog();
  /** DOMContentLoaded of the current navigation, when it came (Date.now()); the load wait ends LOAD_GRACE_MS after it. */
  dclAt: number | undefined;
  /** The last snapshotAll: the child frames that answered (by id), and how many did not answer within FRAME_CONTENT_MS. */
  frameIds: number[] = [];
  silentFrames = 0;
  /** The last snapshotAll could not list the frames (getAllFrames failed or took over FRAME_CONTENT_MS). */
  framesUnlisted = false;
  /** The page is a static refusal (an edge server's "Access Denied"): no wait would clear it. */
  refused = false;
  /** Every window or tab the page opened during the read (and the windows those opened): closed with the read, never read. */
  readonly popups = new Set<number>();
  private readonly watchers = new Set<() => void>();

  readonly cancelledWhy = TEXT.cancelled;

  constructor(readonly id: string, readonly req: ReadReq, readonly admin: readonly string[], private readonly links: JobLinks) {
    this.pending = noFragment(req.url);
    this.requestHost = hostOf(req.url);
  }

  get signal(): AbortSignal { return this.stop.signal; }
  tabGone(): unknown { return this.failure ?? new ReadFailure("upstream_error", TEXT.tabClosed); }
  passPopups(): number[] { return this.links.passPopups(this); }
  blockedPopup(): boolean { return this.links.blockedPopup(this); }
  returnWindow(): number | undefined { return this.links.returnWindow(); }

  /** A host the main navigation reached before the page navigated by itself: one it went to through server redirects. */
  reached(url: string): void {
    const h = hostOf(url);
    if (!this.pageNavigated && h !== "" && h !== this.requestHost) this.redirectHosts.add(h);
  }

  /** Whether a warning for `url` may be passed: it is the request's host or a server redirect's (W6 Task 20 ruling). */
  mayPass(url: string): boolean {
    const h = hostOf(url);
    return h !== "" && (h === this.requestHost || this.redirectHosts.has(h));
  }

  fail(f: ReadFailure): void {
    if (this.failure) return;
    this.failure = f;
    this.stop.abort(f);
    this.poke();
  }

  /** Something changed: the waits test again. */
  poke(): void { for (const w of [...this.watchers]) w(); }

  /** True once `test` holds, false after `ms`; rejects with the read's failure. */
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

  /** `p`, or the read's failure when that comes first. */
  race<T>(p: Promise<T>): Promise<T> {
    if (this.failure) return Promise.reject(this.failure);
    return new Promise((resolve, reject) => {
      const onStop = (): void => reject(this.failure);
      this.stop.signal.addEventListener("abort", onStop, { once: true });
      p.then(
        (v) => { this.stop.signal.removeEventListener("abort", onStop); resolve(v); },
        (e) => { this.stop.signal.removeEventListener("abort", onStop); reject(this.failure ?? e); },
      );
    });
  }
}

export class Reader {
  private windowId: number | undefined;
  /** The work window's first tab: it keeps the window open between reads. */
  private placeholder: number | undefined;
  private making: Promise<number> | undefined;
  private restoring: Promise<void> = Promise.resolve();
  private idle: ReturnType<typeof setTimeout> | undefined;
  private readonly jobs = new Map<string, Job>();
  private readonly byTab = new Map<number, Job>();
  /** The tabs a work tab's page opened that are still open, by the read they belong to. */
  private readonly popupOwner = new Map<number, Job>();
  private running = 0;
  private readonly queue: { job: Job; go: () => void }[] = [];
  /** The warning passes (pass.ts): one at a time in the extension, reads' and control tabs' alike. */
  readonly passes: PassFlow;
  /** Popups whose main frame the browser blocked (being closed), by the read they belong to. */
  private readonly blockedPopups = new Map<number, Job>();
  /** The session rules are written one update after another. */
  private rulesWrite: Promise<void> = Promise.resolve();
  /** The downloads taken as reads' (the last TAKEN_DOWNLOADS_MAX ids). */
  private readonly takenDownloads: number[] = [];

  private readonly control: ControlTabs | undefined;
  private readonly openers: Openers;

  /** Registers the browser event listeners: make it at the service worker's top level. */
  constructor(private readonly link: ReaderLink, o: ReaderOptions = {}) {
    this.control = o.control;
    this.control?.onAdminChange(() => { void this.syncRules(); });
    this.passes = o.passes ?? new PassFlow(link);
    // A read tab's pop-ups come through the extension's one Openers, which reports each tab once (ControlOps takes the
    // control tabs' pop-ups from it).
    this.openers = o.openers ?? new Openers();
    this.openers.onOpened((tabId, openerTabId, url) => this.onOpened(tabId, openerTabId, url));
    chrome.webNavigation.onBeforeNavigate.addListener((d) => this.onBeforeNavigate(d));
    chrome.webNavigation.onCommitted.addListener((d) => this.onCommitted(d));
    chrome.webNavigation.onDOMContentLoaded.addListener((d) => this.onProgress(d, "dcl"));
    chrome.webNavigation.onCompleted.addListener((d) => this.onProgress(d, "loaded"));
    chrome.webNavigation.onErrorOccurred.addListener((d) => this.onNavError(d));
    chrome.tabs.onRemoved.addListener((tabId) => this.onTabRemoved(tabId));
    chrome.tabs.onAttached.addListener((tabId, info) => this.onTabAttached(tabId, info.newWindowId));
    chrome.windows.onRemoved.addListener((id) => this.onWindowRemoved(id));
    chrome.downloads.onCreated.addListener((item) => this.onDownload(item));
    // A background read never shows the browser's user name and password dialog: the challenge is cancelled, for a work
    // tab and its popups, and for a control tab (RB4), only (the user's own tabs keep their dialogs).
    chrome.webRequest.onAuthRequired.addListener((d, answer) => {
      // The callback is always answered: a request left without an answer would hang.
      void this.answerAuth(d).catch((): { cancel?: boolean } => ({})).then((r) => { answer?.(r); });
    }, { urls: ["<all_urls>"] }, ["asyncBlocking"]);
  }

  /**
   * The answer to an HTTP authentication challenge: cancelled for a read's tab or popup and for a tab of the work window
   * that no read owns (left by a service worker that restarted); nothing for any other tab (the user's dialogs stay).
   * Only the read tab's top document fails the read: a frame or a sub-resource is cancelled and the page goes on. A
   * control tab's challenge is cancelled too, and its top document's is reported to the daemon as a navigation error.
   */
  private async answerAuth(d: { tabId: number; frameId: number; url?: string; type?: string; isProxy?: boolean }): Promise<{ cancel?: boolean }> {
    const own = this.byTab.get(d.tabId);
    if (own) {
      if (d.frameId === 0 && d.type === "main_frame") {
        own.fail(new ReadFailure("upstream_error", d.isProxy ? TEXT.proxyAuth : TEXT.httpAuth));
      }
      return { cancel: true };
    }
    if (this.popupOwner.has(d.tabId)) return { cancel: true };
    // A paused session's tab is the user's for now: its dialog stays (below).
    if (d.tabId >= 0 && this.control?.owns(d.tabId) && !this.control.isPaused(d.tabId)) {
      if (d.frameId === 0 && d.type === "main_frame") this.control.authCancelled({ tabId: d.tabId, frameId: 0, url: d.url ?? "" });
      return { cancel: true };
    }
    const win = this.windowId;
    if (win === undefined || d.tabId < 0) return {};
    const tab = await chrome.tabs.get(d.tabId).catch(() => undefined);
    return tab?.windowId === win ? { cancel: true } : {};
  }

  /** After a service worker restart: takes the work window back (so it still closes when idle). */
  restore(): Promise<void> {
    this.restoring = (async () => {
      await this.syncRules();   // rules a stopped service worker left for tabs that are gone
      // Pass windows a stopped service worker left: their pass ended with it.
      await this.passes.restore();
      try {
        const got = await chrome.storage.session.get([WORK_WINDOW_KEY, WORK_TAB_KEY]);
        const id = got[WORK_WINDOW_KEY];
        if (typeof id !== "number" || this.windowId !== undefined) return;
        if (!(await chrome.windows.get(id).then(() => true, () => false))) {
          await chrome.storage.session.remove([WORK_WINDOW_KEY, WORK_TAB_KEY]);
          return;
        }
        this.windowId = id;
        const tab = got[WORK_TAB_KEY];
        if (typeof tab === "number") this.placeholder = tab;
        this.rest();
      } catch { /* a new window is made when needed */ }
    })();
    return this.restoring;
  }

  /** A request from the daemon, or its answer to an assist. */
  handle(req: DaemonRequest): void {
    if (req.op === "assist_done") { this.passes.assistDone(req); return; }
    if (req.op === "read") void this.read(req.id, req.req);
    else if (req.op === "open") void this.open(req.id, req.url);
    else if (req.op === "cancel") this.cancel(req.target);
    else this.link.answer({ id: req.id, ok: false, error: { cause: "bad_request", message: `the extension does not know the request ${String(req.op)}` } });
  }

  /** A tab of the reader's: a read's tab or pop-up, or the work window's first tab (never a control tab). */
  owns(tabId: number): boolean {
    return this.byTab.has(tabId) || this.popupOwner.has(tabId) || this.blockedPopups.has(tabId) || (tabId === this.placeholder && this.placeholder !== undefined);
  }

  /** The work window or a pass window. */
  ownsWindow(windowId: number): boolean {
    return windowId === this.windowId || this.passes.ownsWindow(windowId);
  }

  /** The addresses being read now (the popup shows them). */
  reading(): string[] {
    return [...this.jobs.values()].filter((j) => j.started).map((j) => j.req.url);
  }

  /**
   * Closes the work window; reads in it fail, and the next read makes a new one. Tabs the user opened in it stay: then
   * only the extension's own tabs are closed and the window is left to the user.
   */
  async closeWindow(): Promise<void> {
    await this.restoring;   // a work window of before the service worker slept
    const id = this.windowId;
    if (id === undefined) return;
    const reading = new Set(this.byTab.keys());
    const placeholder = this.placeholder;
    this.forgetWindow();
    const tabs = await chrome.tabs.query({ windowId: id }).catch(() => undefined);
    // The first tab is the extension's only while it still shows its page: the user may have typed an address into it.
    const work = chrome.runtime.getURL(WORK_PAGE);
    const blank = (u: string | undefined): boolean => u === undefined || u === "" || u === "about:blank" || u === work || u.startsWith(`${work}?`);
    const own = (tabs ?? [])
      .filter((t) => t.id !== undefined && (reading.has(t.id) || (t.id === placeholder && blank(t.url) && blank(t.pendingUrl))))
      .map((t) => t.id!);
    if (tabs !== undefined && own.length < tabs.length) {
      await Promise.all(own.map((t) => chrome.tabs.remove(t).catch(() => {})));
      return;
    }
    await chrome.windows.remove(id).catch(() => {});
  }

  /** The link closed: every read stops without an answer and its tab closes. */
  stopAll(): void {
    for (const job of this.jobs.values()) this.end(job, new ReadFailure("unreachable", TEXT.cancelled), true);
  }

  // Reads.

  private async read(id: string, raw: unknown): Promise<void> {
    const req = asReadReq(raw);
    if (typeof req === "string") { this.link.answer({ id, ok: false, error: { cause: "bad_request", message: req } }); return; }
    if (this.jobs.has(id)) return;
    const job = new Job(id, req, this.link.welcome?.admin_origins ?? [], {
      passPopups: (j) => [...j.popups].filter((t) => this.popupOwner.get(t) === j || this.blockedPopups.get(t) === j),
      blockedPopup: (j) => [...this.blockedPopups.values()].includes(j),
      returnWindow: () => this.windowId,
    });
    this.jobs.set(id, job);
    this.wake();
    let limit = req.timeout_ms + (req.wait?.extra_ms ?? 0) + CHALLENGE_WAIT_MS + AFTER_LOAD_MS + DEADLINE_MARGIN_MS;
    // The daemon's own end of the browser step comes first when it is sooner (real time: Date.now()).
    if (req.deadline_ms !== undefined) limit = Math.max(0, Math.min(limit, req.deadline_ms - DEADLINE_ANSWER_MS - Date.now()));
    job.endsAt = Date.now() + limit;
    const deadline = setTimeout(() => {
      const stages = job.stages.list();
      // A block that is being told apart is not given another way: out of time, the read fails closed.
      if (job.blockPending) { this.end(job, new ReadFailure("blocked_by_policy", TEXT.blockedByChrome, stages, true)); return; }
      this.end(job, new ReadFailure("unreachable", `the read did not finish within ${secs(limit)}${stages.length > 0 ? `${STAGES_SEP}${stagesText(stages)}` : ""}`, stages));
    }, limit);
    let answer: Answer;
    try {
      answer = { id, ok: true, result: await this.run(job) };
    } catch (e) {
      const f = e instanceof ReadFailure ? e : new ReadFailure("upstream_error", `the extension's read failed (${errorText(e)})`);
      answer = { id, ok: false, error: { cause: f.reason, message: f.message, ...(f.stages.length > 0 ? { stages: [...f.stages] } : {}), ...(f.final ? { final: true as const } : {}) } };
    } finally {
      clearTimeout(deadline);
      this.closeTab(job);
      this.jobs.delete(id);
      this.rest();
    }
    if (!job.silent) this.link.answer(answer);
  }

  private async run(job: Job): Promise<unknown> {
    const refused = this.refusal(job, job.req.url);
    if (refused) throw refused;
    try {
      await this.slot(job);
      try {
        return await this.inTab(job);
      } finally {
        this.freeSlot();
      }
    } finally {
      this.closePopups(job);
    }
  }

  private async inTab(job: Job): Promise<unknown> {
    const tabId = await this.openTab(job);
    job.tabId = tabId;
    this.byTab.set(tabId, job);
    if (job.failure) throw job.failure;
    // The tab's block rules are in place before its first request.
    await job.race(this.syncRules());
    const asking = this.asking(job, tabId);
    try { return await this.inOpenTab(job, tabId, () => asking.any); } finally { asking.stop(); }
  }

  /** The page's requests for data without an answer yet. Heard for this tab only, and while it is read: the user's own tabs never wake the extension for it. */
  private asking(job: Job, tabId: number): { readonly any: boolean; stop(): void } {
    const open = new Asking(() => hostOf(job.current ?? job.req.url)), of = { urls: ["<all_urls>"], types: ["xmlhttprequest" as const], tabId };
    const begin = (d: { requestId: string; url: string; frameId: number }): undefined => { if (d.frameId === 0) open.begin(d.requestId, d.url); };
    const end = (d: { requestId: string }): void => { open.end(d.requestId); };
    chrome.webRequest.onBeforeRequest.addListener(begin, of);
    chrome.webRequest.onCompleted.addListener(end, of);
    chrome.webRequest.onErrorOccurred.addListener(end, of);
    return { get any() { return open.any; }, stop() { chrome.webRequest.onBeforeRequest.removeListener(begin); chrome.webRequest.onCompleted.removeListener(end); chrome.webRequest.onErrorOccurred.removeListener(end); } };
  }

  private async inOpenTab(job: Job, tabId: number, asking: () => boolean): Promise<unknown> {
    const req = job.req;
    await job.race(chrome.tabs.update(tabId, { url: req.url }));

    const until: Until = req.wait?.until ?? "load";
    const arrived = (): boolean => (until === "domcontentloaded" ? job.dcl : job.loaded);
    const navEnd = Date.now() + req.timeout_ms;
    job.stages.begin("load");
    await this.waitLoad(job, arrived, navEnd, true, until !== "domcontentloaded");
    if (!job.download) {
      if (until === "networkidle") {
        const left = Math.max(0, navEnd - Date.now());
        await job.race(chrome.scripting.executeScript({ target: { tabId, frameIds: [0] }, injectImmediately: true, func: idleProbe, args: [NETWORK_IDLE_MS, left] }).catch(() => undefined));
      }
      if (req.wait?.extra_ms) await job.until(() => job.download !== undefined, req.wait.extra_ms);
      // A script that redirects or starts a download right after the load gets to begin, and that load is waited for.
      const before = job.navigations;
      await job.until(() => job.download !== undefined || job.navigations !== before, SETTLE_MS);
      if (!job.download && job.navigations !== before) await this.waitLoad(job, arrived, navEnd, false, until !== "domcontentloaded");
    }
    if (job.download) return this.takeDownload(job);

    let doc = await this.snapshotAll(job);
    if (doc.main === undefined || !isHtmlType(doc.main.contentType)) return this.fileOfTab(job, doc.main);
    job.stages.begin("bot_wait");

    // A bot check: wait for it to clear by itself, reading the page once a second. Never click.
    let challenge: Challenge = "none";
    if (isBotCheckText(doc.main.text, doc.main.title, doc.main.url)) {
      challenge = "unresolved";
      // A static refusal page (an edge server's "Access Denied") never resolves: no wait.
      job.refused = isStaticDenyText(doc.main.text, doc.main.title);
      const end = Date.now() + (job.refused ? 0 : CHALLENGE_WAIT_MS);
      while (Date.now() < end && !job.download) {
        await job.until(() => job.download !== undefined, Math.min(CHALLENGE_POLL_MS, end - Date.now()));
        if (job.download) break;
        const s = await this.snapshotMain(job);   // undefined mid-navigation
        if (s && !isBotCheckText(s.text, s.title, s.url)) { challenge = "waited"; break; }
      }
      if (job.download) return this.takeDownload(job);
      if (challenge === "waited") {
        await job.until(() => job.dcl || job.download !== undefined, CLEARED_LOAD_MS);
        if (job.download) return this.takeDownload(job);
        if (req.wait?.extra_ms) await job.sleep(req.wait.extra_ms);
        doc = await this.snapshotAll(job);
        if (doc.main === undefined || !isHtmlType(doc.main.contentType)) return this.fileOfTab(job, doc.main);
      } else {
        doc = await this.snapshotAll(job);
        if (doc.main === undefined) throw new ReadFailure("upstream_error", TEXT.nothing);
      }
    }

    // Sections that load as they come into view are brought in by scrolling the page through once; then a page its
    // scripts fill in after the load (thin, or still fetching its data) is waited for (not a bot check that did not
    // clear). The frames are read again only when the page was.
    if (challenge !== "unresolved") {
      const noDownload = (): boolean => job.download !== undefined;
      let read = false, now = doc.main!;
      for (let pass = 0; pass < 2; pass++) {
        job.stages.begin("scroll");
        const scrolled = await job.race(chrome.scripting.executeScript({ target: { tabId, frameIds: [0] }, injectImmediately: true, func: scrollThrough, args: [{ steps: SCROLL_STEPS, stepMs: SCROLL_STEP_MS }] })
          .then((r) => Number(r?.[0]?.result ?? 0) || 0).catch(() => 0));
        if (job.download) return this.takeDownload(job);
        const first = scrolled > 0 ? (await this.snapshotMain(job)) ?? now : now;
        job.stages.begin("wait_text");
        const { waited, snap: last } = await waitForText(first, () => this.snapshotMain(job), async (ms) => { await job.until(noDownload, ms); }, { stop: noDownload, asking, ...(pass > 0 ? { waitMs: THIN_WAIT_MS } : {}) });
        job.stages.chars(last.text.length);
        if (job.download) return this.takeDownload(job);
        if (waited || scrolled > 0) read = true;
        now = last;
        if (!grewSince(first, last)) break;
      }
      const ask = (): Promise<Array<FrameState | undefined>> => job.race(this.bounded(chrome.scripting.executeScript({ target: { tabId, allFrames: true }, injectImmediately: true, func: frameProbe, args: [{ ...FRAME_MIN, asked: req.url }] }), FRAME_CONTENT_MS))
        .then((r) => (typeof r === "symbol" ? [] : r.map((x) => x.result as FrameState | undefined)));
      if (await waitForFrames(ask, async (ms) => { await job.until(noDownload, ms); }, noDownload)) read = true;
      if (job.download) return this.takeDownload(job);
      if (read) {
        job.stages.begin("collect");
        doc = await this.snapshotAll(job);
        if (doc.main === undefined || !isHtmlType(doc.main.contentType)) return this.fileOfTab(job, doc.main);
      }
    }

    job.stages.begin("collect");
    const main = doc.main!;
    const sent = doc.frames.filter((f) => isWeb(f.url) && this.refusal(job, f.url) === undefined);
    const frames = sent.map((f) => ({ url: f.url, html: f.html }));
    const enc = new TextEncoder();
    let size = enc.encode(main.html).length;
    for (const f of frames) size += enc.encode(f.html).length;
    if (size > req.max_bytes) throw new ReadFailure("bad_request", TEXT.pageTooLarge);
    const dialogs = await this.dialogsOf(job);
    // Content images over the page and the frames that are sent (an older daemon ignores the field).
    const meaningfulImages = [main, ...sent].reduce((n, f) => n + (Number(f.images) || 0), 0);
    const head = {
      final_url: main.url, status: main.status, ...(main.title ? { title: main.title } : {}), challenge, kind: "html" as const, meaningfulImages,
      ...(dialogs.length > 0 ? { dialogs } : {}),
      ...(job.popups.size > 0 ? { popups: job.popups.size } : {}),
      ...(job.silentFrames > 0 || job.framesUnlisted ? { notes: [...(job.framesUnlisted ? [FRAME_LIST_NOTE] : []), ...(job.silentFrames > 0 ? [frameNote(job.silentFrames)] : [])] } : {}),
      ...(job.refused ? { refused: true } : {}),
      ...(job.warningPassed ? { warningPassed: job.warningPassed } : {}),
      stages: job.stages.end(),
    };
    const inline = { ...head, html: main.html, ...(frames.length > 0 ? { frames } : {}) };
    // A large page does not fit one frame of the link (4 MiB): its HTML goes as chunks, like a file's bytes.
    if (enc.encode(JSON.stringify({ id: job.id, ok: true, result: inline })).length <= INLINE_ANSWER_MAX_BYTES) return inline;
    return { ...head, ...this.sendHtml(job, main.html, frames) };
  }

  /** Sends the UTF-8 bytes of `html`, then of each frame's, as chunks of at most 1 MiB (one run of seq numbers). */
  private sendHtml(job: Job, html: string, frames: { url: string; html: string }[]): HtmlChunks {
    const enc = new TextEncoder();
    let seq = 0;
    const send = (text: string): number => {
      const bytes = enc.encode(text);
      let n = 0;
      for (let off = 0; off < bytes.length; off += CHUNK_MAX_BYTES, n++) {
        if (!this.link.send({ id: job.id, op: "chunk", seq: seq++, data: base64(bytes.subarray(off, off + CHUNK_MAX_BYTES)) })) {
          throw new ReadFailure("unreachable", "the link to the daemon closed");
        }
      }
      return n;
    };
    const out: HtmlChunks = { html_chunks: send(html) };
    if (frames.length > 0) out.frames = frames.map((f) => ({ url: f.url, html_chunks: send(f.html) }));
    return out;
  }

  /**
   * Waits for the current navigation to arrive (`arrived`), a download, or an error. A navigation that ended without a
   * document gets DOWNLOAD_START_MS for its download; a newer navigation is waited for in turn. At `navEnd` a shown
   * document is kept (a page that never settled); `first`: without one, the read fails.
   */
  private async waitLoad(job: Job, arrived: () => boolean, navEnd: number, first: boolean, grace: boolean): Promise<void> {
    // A warning's pass moves the navigation's own end on by the time it took.
    const end = (): number => navEnd + job.passMs;
    for (;;) {
      const nav = job.navigations;
      const over = (): boolean => arrived() || job.download !== undefined || job.navError !== undefined || job.aborted || job.navigations !== nav;
      // A page whose load never fires (a request that never ends) is read LOAD_GRACE_MS after DOMContentLoaded.
      await job.until(() => over() || (grace && job.dcl), Math.max(0, end() - Date.now()));
      if (grace && job.dcl && !over() && job.dclAt !== undefined) {
        const graceEnd = Math.min(end(), job.dclAt + LOAD_GRACE_MS);
        const left = (): number => Math.max(0, graceEnd - Date.now());
        // A read that asks for no wait of its own goes on as soon as the page's text is there.
        if (job.req.wait === undefined) {
          await textSettled(() => this.snapshotMain(job), async (ms) => { await job.until(over, Math.min(ms, left())); }, () => over() || left() === 0);
        } else {
          await job.until(over, left());
        }
        if (!over() && job.navigations === nav) return;   // the document it has
      }
      // A block being told apart, or a warning being passed: onBlocked and onCertWarning end the read or let it go on
      // (a pass loads the page again, a new navigation); the read's deadline ends this wait otherwise.
      if (job.blockPending || job.assisting) await job.until(() => !job.blockPending && !job.assisting, Math.max(0, job.endsAt - Date.now()));
      if (job.download || arrived()) return;
      if (job.navError !== undefined) {
        // A passable certificate warning here is one that showed again after its pass (the pass is made once per read).
        const cert = passableCert(job.navError);
        throw cert ? new ReadFailure("upstream_error", notPassed(certWarned(cert), PASS_WHY.again)) : new ReadFailure("unreachable", `the page did not load (${job.navError})`);
      }
      if (job.aborted) {
        const at = job.navigations;
        await job.until(() => job.download !== undefined || job.navigations !== at, DOWNLOAD_START_MS);
        if (job.download) return;
        if (job.navigations !== at) continue;
        // Its download was not seen: a later download of that address is not this read's (it may be the user's).
        job.pending = undefined;
        if (job.current !== undefined) return;   // the document shown before stays
        throw new ReadFailure("upstream_error", TEXT.nothing);
      }
      if (job.navigations !== nav) continue;
      if (Date.now() >= end()) {
        if (job.current !== undefined || !first) return;
        throw new ReadFailure("unreachable", `the page did not load within ${secs(job.req.timeout_ms)}`);
      }
    }
  }

  /**
   * The main frame's snapshot and each child frame's. The main frame goes first (injected at once, bounded only by the
   * read's deadline: it fails there when it never answers); the child frames then go in parallel, each bounded by
   * FRAME_CONTENT_MS, because one frame that never becomes ready (an ad) held back a single all-frames call for the whole
   * read. A frame that does not answer is left out and counted in `job.silentFrames`. `main` is undefined when scripts
   * cannot run in the tab's document (a built-in viewer).
   */
  private async snapshotAll(job: Job): Promise<{ main?: Snapshot; frames: Snapshot[] }> {
    const tabId = job.tabId!;
    job.frameIds = [];
    job.silentFrames = 0;
    job.framesUnlisted = false;
    const results = await job.race(chrome.scripting.executeScript({ target: { tabId, frameIds: [0] }, injectImmediately: true, func: snapshot, args: [HIDDEN_ATTR] }).catch(() => undefined));
    const main = asSnapshot(results?.[0]?.result);
    if (!main) return { frames: [] };
    const listed = await job.race(this.bounded(chrome.webNavigation.getAllFrames({ tabId }).catch(() => undefined), FRAME_CONTENT_MS));
    if (!Array.isArray(listed)) job.framesUnlisted = true;
    const children = (Array.isArray(listed) ? listed : []).filter((f) => f.frameId !== 0 && isWeb(f.url) && !f.errorOccurred && this.refusal(job, f.url) === undefined);
    const got = await Promise.all(children.map(async (f) => {
      const r = await job.race(this.bounded(chrome.scripting.executeScript({ target: { tabId, frameIds: [f.frameId] }, injectImmediately: true, func: snapshot, args: [HIDDEN_ATTR] })
        .then((x) => asSnapshot(x?.[0]?.result), () => undefined), FRAME_CONTENT_MS));
      return { id: f.frameId, r };
    }));
    const frames: Snapshot[] = [];
    for (const { id, r } of got) {
      if (typeof r === "symbol") job.silentFrames++;
      else if (r) { frames.push(r); job.frameIds.push(id); }
    }
    return { main, frames };
  }

  /** `p`, or TIMED_OUT after `ms` (its late answer is dropped). */
  private bounded<T>(p: Promise<T>, ms: number): Promise<T | typeof TIMED_OUT> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    return Promise.race<T | typeof TIMED_OUT>([p, new Promise<typeof TIMED_OUT>((ok) => { timer = setTimeout(() => ok(TIMED_OUT), ms); })]).finally(() => clearTimeout(timer));
  }

  /** The main frame's snapshot, or undefined (mid-navigation). */
  private async snapshotMain(job: Job): Promise<Snapshot | undefined> {
    const results = await job.race(chrome.scripting.executeScript({ target: { tabId: job.tabId!, frameIds: [0] }, injectImmediately: true, func: snapshot, args: [null] }).catch(() => undefined));
    const s = results?.[0]?.result as Snapshot | undefined;
    return s && typeof s.url === "string" ? s : undefined;
  }

  /** The tab shows a file (a PDF viewer, an image, text) or a document scripts cannot run in: fetch it again. */
  private fileOfTab(job: Job, main: Snapshot | undefined): Promise<unknown> {
    const url = main?.url ?? job.current;
    if (url === undefined || !isWeb(url)) throw new ReadFailure("upstream_error", TEXT.nothing);
    const refused = this.refusal(job, url);
    if (refused) throw refused;
    return this.fetchFile(job, url, { ...(main ? { mime: main.contentType } : {}) });
  }

  /** The read's download (already cancelled and erased): fetch it again. */
  private takeDownload(job: Job): Promise<unknown> {
    const item = job.download!;
    const url = item.finalUrl || item.url;
    if (!/^(https?|data):/i.test(url)) throw new ReadFailure("upstream_error", TEXT.noRefetch);
    // The refetch carries the user's cookies: never to the admin page or an excluded host.
    for (const u of [item.url, item.finalUrl]) {
      const refused = u ? this.refusal(job, u) : undefined;
      if (refused) throw refused;
    }
    const name = baseName(item.filename ?? "");
    return this.fetchFile(job, url, { ...(name ? { name } : {}), ...(item.mime ? { mime: item.mime } : {}), download: true });
  }

  /** Fetches `url` with the user's cookies and sends its bytes as chunks of at most 1 MiB; the read result naming them. */
  private async fetchFile(job: Job, url: string, hint: { name?: string; mime?: string; download?: boolean }): Promise<unknown> {
    const max = job.req.max_bytes;
    const tooLarge = (): ReadFailure => new ReadFailure("bad_request", TEXT.fileTooLarge);
    let res: Response;
    try {
      res = await job.race(fetch(url, { credentials: "include", signal: job.stop.signal }));
    } catch (e) {
      if (job.failure) throw job.failure;
      throw hint.download ? new ReadFailure("upstream_error", TEXT.noRefetch) : new ReadFailure("unreachable", `fetching the file again failed (${errorText(e)})`);
    }
    const finalUrl = res.url || url;
    // A redirect of the refetch: its answer is not read from the admin page or an excluded host.
    const refused = this.refusal(job, finalUrl);
    if (refused) { void res.body?.cancel().catch(() => {}); throw refused; }
    if (!res.ok) {
      void res.body?.cancel().catch(() => {});
      throw hint.download ? new ReadFailure("upstream_error", TEXT.noRefetch) : new ReadFailure("upstream_error", `the file answered ${res.status} when fetched again`);
    }
    const length = Number(res.headers.get("content-length") ?? NaN);
    if (length > max) { void res.body?.cancel().catch(() => {}); throw tooLarge(); }
    const typeOf = (t: string | null | undefined): string => (t ?? "").split(";")[0]!.trim().toLowerCase();
    const got = typeOf(res.headers.get("content-type"));
    const expected = typeOf(hint.mime);
    // A download that was the answer to a POST: a GET of its address gives something else (often the form's page or a
    // sign-in page). That answer is not handed back as the file: an HTML answer for a download the browser did not see
    // as HTML (whatever its type, octet-stream or none included), or another type than a known one.
    const changed = isHtmlType(got) ? !isHtmlType(expected) : expected !== "" && expected !== "application/octet-stream" && got !== "" && got !== expected;
    if (hint.download && changed) {
      void res.body?.cancel().catch(() => {});
      throw new ReadFailure("upstream_error", TEXT.noRefetch);
    }
    const mime = got || expected || "application/octet-stream";
    const name = dispositionName(res.headers.get("content-disposition")) ?? hint.name ?? urlName(finalUrl) ?? "download";

    const buf = new Uint8Array(CHUNK_MAX_BYTES);
    let fill = 0, seq = 0, size = 0;
    const flush = (): void => {
      if (fill === 0) return;
      if (!this.link.send({ id: job.id, op: "chunk", seq, data: base64(buf.subarray(0, fill)) })) throw new ReadFailure("unreachable", "the link to the daemon closed");
      seq++;
      fill = 0;
    };
    const body = res.body?.getReader();
    try {
      for (;;) {
        const part = body ? await job.race(body.read()) : { done: true as const, value: undefined };
        if (part.done) break;
        const value = part.value;
        size += value.length;
        if (size > max) throw tooLarge();
        for (let off = 0; off < value.length;) {
          const n = Math.min(value.length - off, CHUNK_MAX_BYTES - fill);
          buf.set(value.subarray(off, off + n), fill);
          fill += n;
          off += n;
          if (fill === CHUNK_MAX_BYTES) flush();
        }
      }
      flush();
    } catch (e) {
      void body?.cancel().catch(() => {});
      throw e;
    }
    const file: FileHeader = { name, mime, size, chunks: seq };
    return { final_url: finalUrl, status: res.status, challenge: "none", kind: "file", file, ...(job.warningPassed ? { warningPassed: job.warningPassed } : {}) };
  }

  /** The refusal of `url` for this read: the admin page, or an excluded host. */
  private refusal(job: Job, url: string): ReadFailure | undefined {
    let u: URL;
    try { u = new URL(url); } catch { return undefined; }
    if (job.admin.includes(u.origin)) return new ReadFailure("blocked_by_policy", `${u.origin} is this computer's ${BRAND.product} admin page; the extension does not read it`);
    if (isExcludedHost(u.hostname, job.req.exclude)) return new ReadFailure("blocked_by_policy", `${u.hostname} is in web.browser.exclude; the extension does not read it`);
    return undefined;
  }

  /** Ends `job` with `failure` and closes its tab; `silent`: no answer goes back. */
  private end(job: Job, failure: ReadFailure, silent = false): void {
    if (silent) job.silent = true;
    job.fail(failure);
    this.closeTab(job);
  }

  private cancel(target: unknown): void {
    const job = typeof target === "string" ? this.jobs.get(target) : undefined;
    if (job) this.end(job, new ReadFailure("unreachable", TEXT.cancelled), true);
  }

  // Turns: at most welcome.tabs tabs (a read of a host waits in the daemon's line before it is sent).

  private size(): number { return this.link.welcome?.tabs ?? DEFAULT_TABS; }

  private async slot(job: Job): Promise<void> {
    if (job.failure) throw job.failure;
    if (this.running < this.size() && this.queue.length === 0) {
      this.running++;
    } else {
      await new Promise<void>((ok, no) => {
        const onStop = (): void => { const i = this.queue.indexOf(waiter); if (i >= 0) this.queue.splice(i, 1); no(job.failure); };
        const waiter = { job, go: () => { job.stop.signal.removeEventListener("abort", onStop); ok(); } };
        this.queue.push(waiter);
        job.stop.signal.addEventListener("abort", onStop, { once: true });
      });
    }
    job.started = true;
  }

  private freeSlot(): void {
    this.running--;
    while (this.running < this.size() && this.queue.length > 0) {
      this.running++;
      this.queue.shift()!.go();
    }
  }

  // The work window and its tabs.

  /**
   * A new active tab in the work window for `job`. The tab is made while holding the work window's tab lock, which a
   * warning pass holds from its mark to its last ask (a new active tab would take the place of the tab the daemon's UI
   * Automation looks for), but the lock is waited for PASS_HOLD_MAX_MS at most, so a pass that runs on never holds the
   * reads (its guard then puts its own tab back). A wait behind a pass is the read's pass_hold stage; navigate follows it.
   */
  private async openTab(job: Job): Promise<number> {
    const held = this.passes.running > 0;
    job.stages.begin(held ? "pass_hold" : "navigate");
    const turn = this.passes.tabLock.take();
    try {
      await job.race(within(turn.ready, PASS_HOLD_MAX_MS));
      if (held) job.stages.begin("navigate");
      for (let attempt = 1; ; attempt++) {
        const windowId = await this.ensureWindow();
        try {
          const tab = await chrome.tabs.create({ windowId, url: "about:blank", active: true });
          if (tab.id === undefined) throw new Error("the new tab has no id");
          return tab.id;
        } catch (e) {
          // The user closed the work window just now: make a new one, once.
          if (this.windowId === windowId) this.forgetWindow();
          if (attempt >= 2) throw new ReadFailure("upstream_error", `the browser did not open a tab for the read (${errorText(e)})`);
        }
      }
    } finally {
      turn.release();
    }
  }

  private async ensureWindow(): Promise<number> {
    await this.restoring;
    const id = this.windowId;
    if (id !== undefined) {
      if (await chrome.windows.get(id).then(() => true, () => false)) return id;
      if (this.windowId === id) this.forgetWindow();
    }
    this.making ??= this.makeWindow().finally(() => { this.making = undefined; });
    return this.making;
  }

  /** A normal window that does not take the focus (never minimized: a minimized window does not render). */
  private async makeWindow(): Promise<number> {
    const w = await chrome.windows.create({ focused: false, state: "normal", url: chrome.runtime.getURL(WORK_PAGE) });
    if (w?.id === undefined) throw new ReadFailure("upstream_error", "the browser did not open the work window");
    this.windowId = w.id;
    // Its first tab stays (closing a window's last tab closes the window) and says what the window is. No tab group:
    // Chrome saves every tab group (and syncs it to the account), so each work window left one more "Sonbal" group.
    const first = w.tabs?.[0]?.id;
    this.placeholder = first;
    void chrome.storage.session.set({ [WORK_WINDOW_KEY]: w.id, ...(first !== undefined ? { [WORK_TAB_KEY]: first } : {}) }).catch(() => {});
    return w.id;
  }

  private closeTab(job: Job): void {
    const id = job.tabId;
    if (id === undefined) return;
    job.tabId = undefined;
    this.byTab.delete(id);
    void this.syncRules();
    void this.closeWorkTab(id);
    this.closePopups(job);
  }

  /**
   * Closes a tab of the work window. While a pass runs, a tab that is the active one there (a popup that just opened) is
   * first put back behind the pass's own tab: Chrome would make a neighbour active, maybe another read's warning, which
   * the daemon's UI Automation would then see in the pass's place.
   */
  private async closeWorkTab(id: number): Promise<void> {
    await this.passes.beforeClose(id);
    await chrome.tabs.remove(id).catch(() => {});
  }

  /** Closes the windows the read's page opened that are still open (one the page closed already is ignored); their content is never read. */
  private closePopups(job: Job): void {
    for (const id of [...job.popups]) {
      if (this.popupOwner.get(id) !== job) continue;
      this.popupOwner.delete(id);
      void this.closeWorkTab(id);
    }
    void this.syncRules();
  }

  /** The read a tab opened by `openerTabId` belongs to: the one reading in the opener, or the one whose popup opened it. */
  private ownerOfOpener(openerTabId: number | undefined): Job | undefined {
    if (openerTabId === undefined) return undefined;
    return this.byTab.get(openerTabId) ?? this.popupOwner.get(openerTabId);
  }

  /** A window of a work tab's page: recorded for the read, and refused when it goes to the admin page or an excluded host. */
  private takePopup(job: Job, tabId: number, url: string | undefined): void {
    if (this.byTab.has(tabId) || tabId === this.placeholder) return;   // another read's tab, or the window's own first tab
    if (this.control?.owns(tabId)) return;   // a control tab is never a read's
    if (job.popups.has(tabId)) {   // both browser events report the same tab: the second only checks the address
      const again = url !== undefined && isWeb(url) ? this.refusal(job, url) : undefined;
      if (again) this.end(job, again);
      return;
    }
    // Recorded even after the read failed: closeTab (or the read's finally) closes what is still open.
    const open = [...job.popups].filter((id) => this.popupOwner.get(id) === job).length;
    job.popups.add(tabId);
    const refused = url !== undefined && isWeb(url) ? this.refusal(job, url) : undefined;
    if (open >= POPUPS_OPEN_MAX) {   // counted, not kept open; its address is still checked
      void this.closeWorkTab(tabId);
      if (refused) this.end(job, refused);
      return;
    }
    this.popupOwner.set(tabId, job);
    void this.syncRules();   // its requests to the admin page or an excluded host are blocked before they leave, as the work tab's
    if (refused) this.end(job, refused);
  }

  /** A popup the user dragged into another window is theirs: it leaves the read and is never closed by it. */
  private onTabAttached(tabId: number, windowId: number): void {
    if (windowId !== this.windowId && this.popupOwner.delete(tabId)) void this.syncRules();
  }

  /** A tab another tab opened (openers.ts): a read's pop-up when its opener is a read's tab or pop-up. */
  private onOpened(tabId: number, openerTabId: number, url: string | undefined): void {
    const job = this.ownerOfOpener(openerTabId);
    if (job) { void this.openers.focus.giveBack(tabId, openerTabId); this.takePopup(job, tabId, url); }
  }

  /** A popup's own navigations: the admin page and excluded hosts stop the read as they do in its work tab. */
  private checkPopupNav(d: { tabId: number; frameId: number; url: string }): void {
    const job = this.popupOwner.get(d.tabId);
    if (!job || d.frameId !== 0 || !isWeb(d.url)) return;
    const refused = this.refusal(job, d.url);
    if (refused) this.end(job, refused);
  }

  /**
   * Writes the block rules for the work tabs reading now and the windows their pages opened, and the mark of the reading
   * tabs' responses (none when no tab reads). A control tab is listed only for the admin page, and only while browser.block_admin
   * is on: control may open it otherwise (J9).
   */
  private syncRules(): Promise<void> {
    this.rulesWrite = this.rulesWrite.then(async () => {
      const tabs = [...this.byTab.entries(), ...this.popupOwner.entries()]
        .filter(([tabId]) => !this.control?.owns(tabId))
        .map(([tabId, job]) => ({ tabId, exclude: job.req.exclude, admin: job.admin }));
      // browser.block_admin (9.4): the control tabs may not request the admin origins either. One writer for every session
      // rule, so a read never erases it (P10).
      const adminOrigins = this.control?.adminBlocked() ?? [];
      if (adminOrigins.length > 0) for (const tabId of this.control?.tabIds() ?? []) tabs.push({ tabId, exclude: [], admin: [...adminOrigins] });
      const blocks = blockRules(tabs);
      const old = (await chrome.declarativeNetRequest.getSessionRules()).map((r) => r.id);
      await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: old, addRules: [...blocks, ...readMarkRule([...this.byTab.keys()].filter((id) => !this.control?.owns(id)), blocks.length + 1)] });
    }).catch((e: unknown) => {
      // The navigation checks still stop a read that goes there (after the request was made).
      console.warn(`the extension could not set its block rules: ${errorText(e)}`);
    });
    return this.rulesWrite;
  }

  private forgetWindow(): void {
    this.windowId = undefined;
    this.placeholder = undefined;
    clearTimeout(this.idle);
    this.idle = undefined;
    void this.syncRules();
    void chrome.storage.session.remove([WORK_WINDOW_KEY, WORK_TAB_KEY]).catch(() => {});
  }

  /** A read starts: the window stays. */
  private wake(): void {
    clearTimeout(this.idle);
    this.idle = undefined;
  }

  /** No read left: the window closes after WORK_IDLE_MS. */
  private rest(): void {
    if (this.jobs.size > 0 || this.windowId === undefined) return;
    clearTimeout(this.idle);
    this.idle = setTimeout(() => {
      this.idle = undefined;
      if (this.jobs.size === 0) void this.closeWindow();
    }, WORK_IDLE_MS);
  }

  // Browser events.

  /** The read whose tab's main frame `d` is about; only work tabs are watched. */
  private jobOf(d: { tabId: number; frameId: number }): Job | undefined {
    return d.frameId === 0 ? this.byTab.get(d.tabId) : undefined;
  }

  private onBeforeNavigate(d: { tabId: number; frameId: number; url: string }): void {
    this.checkPopupNav(d);
    const job = this.jobOf(d);
    if (!job || !isWeb(d.url)) return;
    const refused = this.refusal(job, d.url);
    if (refused) { this.end(job, refused); return; }
    job.navigations++;
    // The read starts the first navigation and the one after a pass; any other is the page's own.
    if (job.navigations > 1 && !job.passing) job.pageNavigated = true;
    job.pending = noFragment(d.url);
    job.committed = job.dcl = job.loaded = job.aborted = false;
    job.dclAt = undefined;
    job.navError = undefined;
    job.poke();
  }

  private onCommitted(d: { tabId: number; frameId: number; url: string }): void {
    this.checkPopupNav(d);
    if (d.frameId !== 0) {
      if (this.byTab.has(d.tabId) && isWeb(d.url)) this.answerDialogs(d.tabId, d.frameId);
      return;
    }
    const job = this.jobOf(d);
    if (!job || !isWeb(d.url)) return;
    // A server redirect is first seen here: its page is not read.
    const refused = this.refusal(job, d.url);
    if (refused) { this.end(job, refused); return; }
    job.reached(d.url);
    job.blockShown = false;
    if (job.passing && hostOf(d.url) === job.passHost) job.passCommitted = true;
    job.pending = undefined;
    job.current = d.url;
    job.committed = true;
    this.answerDialogs(d.tabId, 0);
    job.poke();
  }

  /**
   * Has the frame's dialogs answered (page-scripts answerDialogs), injected the moment its document commits. The
   * dialogs content script has done it already, before the page's first script, for a response that carried the token;
   * this covers the rest (a response the rule did not mark), though there an inline script at the very top may run
   * first and meet Chrome's own cancel.
   */
  private answerDialogs(tabId: number, frameId: number): void {
    void chrome.scripting.executeScript({ target: { tabId, frameIds: [frameId] }, world: "MAIN", injectImmediately: true, func: answerDialogs, args: [DIALOG_KEY] })
      .catch(() => undefined);
  }

  /** The dialogs the tab's frames showed and had answered (at most DIALOGS_MAX). */
  private async dialogsOf(job: Job): Promise<DialogSeen[]> {
    // The main frame and each frame that answered the snapshot are asked on their own, each bounded: one removed or slow
    // frame must not lose the others' dialogs.
    const ask = async (frameId: number): Promise<chrome.scripting.InjectionResult[] | undefined> => {
      const got = await job.race(this.bounded(chrome.scripting.executeScript({ target: { tabId: job.tabId!, frameIds: [frameId] }, world: "MAIN", injectImmediately: true, func: dialogsSeen, args: [DIALOG_KEY] }).catch(() => undefined), FRAME_CONTENT_MS));
      return got === TIMED_OUT ? undefined : got;
    };
    const results = (await Promise.all([0, ...job.frameIds].map(ask))).flatMap((r) => r ?? []);
    const out: DialogSeen[] = [];
    for (const r of results ?? []) {
      for (const d of Array.isArray(r.result) ? r.result as unknown[] : []) {
        const v = d as { type?: unknown; message?: unknown };
        if ((v.type === "alert" || v.type === "confirm" || v.type === "prompt") && typeof v.message === "string" && out.length < DIALOGS_MAX) {
          out.push({ type: v.type, message: v.message });
        }
      }
    }
    return out;
  }

  private onProgress(d: { tabId: number; frameId: number; url: string }, what: "dcl" | "loaded"): void {
    const job = this.jobOf(d);
    if (!job || !isWeb(d.url) || !job.committed) return;
    if (!job.dcl) job.dclAt = Date.now();
    if (what === "dcl") job.dcl = true; else { job.dcl = true; job.loaded = true; }
    job.poke();
  }

  private onNavError(d: { tabId: number; frameId: number; url: string; error: string }): void {
    // A popup the browser blocked (HTTPS-First, Safe Browsing) is closed at once: popups are never read, and its warning
    // must not stay in a window next to a pass.
    const opener = d.frameId === 0 && d.error === "net::ERR_BLOCKED_BY_CLIENT" ? this.popupOwner.get(d.tabId) : undefined;
    if (opener) {
      this.blockedPopups.set(d.tabId, opener);
      this.popupOwner.delete(d.tabId);
      void this.syncRules();
      void this.closeWorkTab(d.tabId);
      return;
    }
    const job = this.jobOf(d);
    if (job && job.pending !== undefined && d.error === "net::ERR_BLOCKED_BY_CLIENT") {
      job.reached(d.url);
      job.blockPending = true;
      job.blockShown = true;
      job.blockNav = job.navigations;
      // The pass's own reload of the read's tab: the warning shows again, as the pass expects (the pass decides).
      if (job.passing && job.expectBlock && hostOf(d.url) === job.passHost) {
        job.expectBlock = false;
        void this.onBlocked(job, d.tabId, d.url, job.navigations);
        return;
      }
      void this.onBlocked(job, d.tabId, d.url);
      return;
    }
    // A certificate warning that is passed (W6 Task 20): once per read; one that shows again fails in the load wait. It
    // may name a server redirect's address (the read's own navigation, which has not committed).
    const cert = passableCert(d.error);
    if (job && cert !== undefined && job.pending !== undefined && (noFragment(d.url) === job.pending || !job.pageNavigated)) job.reached(d.url);
    // Only the navigation in progress counts (an older one is aborted when a newer one starts).
    if (!job || job.pending === undefined || (noFragment(d.url) !== job.pending && (cert === undefined || job.pageNavigated))) return;
    if (cert !== undefined && !job.passTried) {
      job.assisting = true;
      void this.onCertWarning(job, d.tabId, d.url, cert);
      return;
    }
    if (d.error === "net::ERR_ABORTED") job.aborted = true; else job.navError = d.error;
    job.poke();
  }

  /**
   * The browser blocked the tab's main frame (net::ERR_BLOCKED_BY_CLIENT). Told apart in this order:
   * 1. Sonbal's own block rule (a server redirect to the admin page or an excluded host): blocked_by_policy, naming the
   *    address when the error or the tab shows it;
   * 2. a title that is not the address's (the warning page's own, which the tab shows a moment after the error): final for
   *    the whole read, since giving the page another way would pass a Safe Browsing warning. Its Korean and English titles
   *    are named (dangerous); any other title (another language, another extension, a policy) is blocked by Chrome;
   * 3. the address's own title on an http address: Chrome's HTTPS-First warning (its page is the browser's, with the host
   *    name as title). It is passed through the daemon, once per read; the page then loads again and is checked again
   *    (Safe Browsing's warning may come next: 2 makes that final). Not passed: the HTTPS-First failure, and the
   *    dedicated window reads next;
   * 4. the address's own title on an https address: another extension's rule or a browser policy.
   * A block while a pass runs (other than the pass's own reload: `own`, its navigation count, which still gets the title
   * checks) and a block of a host whose warning this read passed are final.
   */
  private async onBlocked(job: Job, tabId: number, url: string, own?: number): Promise<void> {
    try {
      let tab = await chrome.tabs.get(tabId).catch(() => undefined);
      if (job.failure) return;
      for (const u of [url, tab?.pendingUrl, tab?.url]) {
        const refused = u ? this.refusal(job, u) : undefined;
        if (refused) { this.end(job, refused); return; }
      }
      const urls = [url, tab?.pendingUrl, tab?.url];
      tab = await this.warningTitle(job, tabId, tab, urls);
      if (job.failure) return;
      const title = tab?.title?.trim();
      const kind = blockedPageKind(title, urls, url);
      if (kind === "safe_browsing") { this.end(job, new ReadFailure("blocked_by_policy", TEXT.dangerous, [], true)); return; }
      if (kind === "chrome") { this.end(job, new ReadFailure("blocked_by_policy", TEXT.blockedByChrome, [], true)); return; }
      // The pass's own reload of the read's tab (`own`: its navigation count), told apart like any block: with the address's
      // title it is the warning showing again, as the pass expects (the pass decides).
      if (own !== undefined) { job.ownBlockNav = own; job.poke(); return; }
      // A second block while a pass runs (the pass's own reload was taken in onNavError), or a block of a host whose
      // warning this read passed, http or https: not that warning again (it may be another one with the address's title). Final.
      if (job.passing || (job.passedHost !== undefined && job.passedHost === hostOf(url))) { this.end(job, new ReadFailure("blocked_by_policy", TEXT.blockedByChrome, [], true)); return; }
      if (kind === "rule") { this.end(job, new ReadFailure("blocked_by_policy", TEXT.blocked)); return; }
      // Only the site being read (or a server redirect of it): a page must not steer a pass for a host Chrome then remembers.
      if (!job.mayPass(url)) { this.end(job, new ReadFailure("upstream_error", notPassed(TEXT.httpsFirst, PASS_WHY.otherSite))); return; }
      // The daemon leaves this page to the dedicated window (no pass, no focus taken): not final, the window reads next.
      if (job.req.warning_pass === "skip") { this.end(job, new ReadFailure("upstream_error", notPassed(TEXT.httpsFirst, PASS_WHY.leftToWindow))); return; }
      const got = await this.passes.passAndLoad(job, "https_first", title || hostOf(url), url);
      if (job.failure) return;
      if (got.why === DANGER) { this.end(job, new ReadFailure("blocked_by_policy", TEXT.dangerous, [], true)); return; }   // UI Automation saw Safe Browsing's warning
      if (got.blockedAgain) { this.end(job, new ReadFailure("blocked_by_policy", TEXT.blockedByChrome, [], true)); return; }
      if (!got.ok) { this.end(job, new ReadFailure("upstream_error", notPassed(TEXT.httpsFirst, got.why ?? PASS_WHY.noAnswer))); return; }
      // Chrome let the page load when its warning was loaded again: nothing was pressed, so no warning was passed.
      if (!got.loaded) job.warningPassed = { kind: "https_first" };
      job.passedHost = hostOf(url);
      // The page loaded past the warning; a block after that navigation is still told apart (its own onBlocked).
      if (job.blockNav !== job.navigations) job.blockPending = false;
      job.poke();
    } catch {
      // The read ended meanwhile (its failure is already set).
    }
  }

  /** The blocked tab once its warning page has a title: until the tab completes or shows a title that is not the address's (at most BLOCK_TITLE_WAIT_MS). */
  private async warningTitle(job: Job, tabId: number, tab: chrome.tabs.Tab | undefined, urls: readonly (string | undefined)[]): Promise<chrome.tabs.Tab | undefined> {
    for (let waited = 0; tab && isDefaultTitle(tab.title, urls) && tab.status !== "complete" && waited < BLOCK_TITLE_WAIT_MS; waited += BLOCK_TITLE_POLL_MS) {
      await new Promise<void>((r) => setTimeout(r, BLOCK_TITLE_POLL_MS));
      if (job.failure) return tab;
      tab = await chrome.tabs.get(tabId).catch(() => undefined);
    }
    return tab;
  }

  /**
   * A passable certificate warning (net::ERR_CERT_DATE_INVALID, COMMON_NAME_INVALID, AUTHORITY_INVALID) on the read's
   * navigation: passed through the daemon once (it presses only Chrome's own "Advanced" and the proceed link for this
   * host, in a window titled with Chrome's certificate warning). Not passed: the warning's failure, not final (the
   * dedicated window reads next).
   */
  private async onCertWarning(job: Job, tabId: number, url: string, cert: CertKind): Promise<void> {
    try {
      const tab = await this.warningTitle(job, tabId, await chrome.tabs.get(tabId).catch(() => undefined), [url]);
      if (job.failure) return;
      const title = tab?.title?.trim() ?? "";
      if (isSafeBrowsingTitle(title)) { this.end(job, new ReadFailure("blocked_by_policy", TEXT.dangerous, [], true)); return; }
      if (!job.mayPass(url)) { this.end(job, new ReadFailure("upstream_error", notPassed(certWarned(cert), PASS_WHY.otherSite))); return; }
      if (job.req.warning_pass === "skip") { this.end(job, new ReadFailure("upstream_error", notPassed(certWarned(cert), PASS_WHY.leftToWindow))); return; }
      const got = await this.passes.passAndLoad(job, "certificate", title, url);
      if (job.failure) return;
      if (got.why === DANGER) { this.end(job, new ReadFailure("blocked_by_policy", TEXT.dangerous, [], true)); return; }   // UI Automation saw Safe Browsing's warning
      if (got.blockedAgain) { this.end(job, new ReadFailure("blocked_by_policy", TEXT.blockedByChrome, [], true)); return; }
      if (!got.ok) { this.end(job, new ReadFailure("upstream_error", notPassed(certWarned(cert), got.why ?? PASS_WHY.noAnswer))); return; }
      job.warningPassed = { kind: "certificate", cert };
      job.passedHost = hostOf(url);
      job.assisting = false;
      job.poke();
    } catch {
      // The read ended meanwhile.
    }
  }

  private onTabRemoved(tabId: number): void {
    this.popupOwner.delete(tabId);
    this.blockedPopups.delete(tabId);
    const job = this.byTab.get(tabId);
    if (!job) return;
    this.byTab.delete(tabId);
    void this.syncRules();
    job.tabId = undefined;
    job.fail(new ReadFailure("upstream_error", TEXT.tabClosed));
  }

  private onWindowRemoved(id: number): void {
    if (id === this.windowId) this.forgetWindow();
  }

  /** Whether this download was taken as a read's (control's referrer fallback never ties it then). */
  tookDownload(id: number): boolean { return this.takenDownloads.includes(id); }

  /**
   * Takes a download only when it is a work tab's: its address is where the tab's main frame is going, or its referrer
   * is the exact address of the page a work tab is reading. A control tab's download (control ties it by the tab's own
   * Page.downloadWillBegin, Task 14) is never taken, and every other download (the user's) is left alone.
   */
  private onDownload(item: DownloadItem): void {
    if (this.control?.claimsDownload?.(item)) return;
    const job = this.downloadOwner(item);
    if (!job) return;
    this.takenDownloads.push(item.id);
    if (this.takenDownloads.length > TAKEN_DOWNLOADS_MAX) this.takenDownloads.shift();
    // One file per read. From now on no download matches this read: a later one of the same address or page is the user's.
    job.download = item;
    job.pending = undefined;
    void (async () => {
      await chrome.downloads.cancel(item.id).catch(() => {});
      await chrome.downloads.erase({ id: item.id }).catch(() => {});
    })();
    job.poke();
  }

  private downloadOwner(item: DownloadItem): Job | undefined {
    const urls = [item.url, item.finalUrl].filter((u): u is string => typeof u === "string" && u !== "").map(noFragment);
    for (const job of this.byTab.values()) {
      if (job.failure || job.download !== undefined) continue;
      if (job.pending !== undefined && urls.includes(job.pending)) return job;
      if (item.referrer && job.current !== undefined && item.referrer === noFragment(job.current)) return job;
    }
    return undefined;
  }

  // Open.

  /** Opens `raw` in a focused tab of the user's own window (never the work window); a new window when there is none. */
  private async open(id: string, raw: unknown): Promise<void> {
    let url: URL;
    try { url = new URL(String(raw)); } catch { this.link.answer({ id, ok: false, error: { cause: "bad_request", message: "not a web address" } }); return; }
    if (url.protocol !== "http:" && url.protocol !== "https:") {
      this.link.answer({ id, ok: false, error: { cause: "bad_request", message: `only http and https addresses are opened (got ${url.protocol})` } });
      return;
    }
    try {
      const windowId = await this.userWindow();
      if (windowId === undefined) {
        await chrome.windows.create({ url: url.href, focused: true, type: "normal" });
      } else {
        await chrome.tabs.create({ windowId, url: url.href, active: true });
        await chrome.windows.update(windowId, { focused: true });
      }
      this.link.answer({ id, ok: true, result: { opened: url.href } });
    } catch (e) {
      this.link.answer({ id, ok: false, error: { cause: "upstream_error", message: `the browser did not open the address (${errorText(e)})` } });
    }
  }

  /** The user's last focused normal window, else another of theirs; undefined when only the work window is open. */
  private async userWindow(): Promise<number | undefined> {
    await this.restoring;
    // Never the extension's windows: the work window, a pass window (recorded, or one being made: its first tab shows the
    // work page), a window that holds a read's tab or popup, or a control session's window.
    const ours = (w: chrome.windows.Window): boolean => w.id === this.windowId || this.passes.ownsWindow(w.id!) || this.control?.ownsWindow(w.id!) === true
      || (w.tabs ?? []).some((t) => this.passes.isWorkPage(t.url) || this.passes.isWorkPage(t.pendingUrl) || (t.id !== undefined && (this.byTab.has(t.id) || this.popupOwner.has(t.id))))
      || (this.passes.creating && w.tabs === undefined);
    const theirs = (w: chrome.windows.Window | undefined): w is chrome.windows.Window & { id: number } =>
      w !== undefined && w.id !== undefined && !ours(w) && (w.type === undefined || w.type === "normal") && !w.incognito;
    const last = await chrome.windows.getLastFocused({ populate: true, windowTypes: ["normal"] }).catch(() => undefined);
    if (theirs(last)) return last.id;
    const all = (await chrome.windows.getAll({ populate: true, windowTypes: ["normal"] })).filter(theirs);
    return (all.find((w) => w.focused) ?? all.at(-1))?.id;
  }
}
