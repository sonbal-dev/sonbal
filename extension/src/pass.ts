// The extension's pass of Chrome's HTTPS-First and certificate warnings (W6 Task 20, B1 Task 17): the flow the Reader
// used for its reads, for any tab that implements PassSubject (a read's tab, a control session's tab). One PassFlow per
// extension: every pass, read or control, runs in its one `passTurn` and under its one guard (F8), so two passes never
// share the screen. The daemon's UI Automation presses (op "assist"; it answers "assist_done"); the flow here only gets
// the tab ready for it: a pass window of its own (unfocused, its first tab the marker that carries the pass's nonce),
// the one tab moved in, the HTTPS-First proof first, the tab parked at about:blank while it waits, the warning loaded
// again in its turn, and the tab put back where it came from (`returnWindow`) once the pass ends.
import { DANGER, NO_DIALOG, PASS_WHY, WORK_NONCE_PARAM, workWindowTitle, type Assist, type AssistNote } from "../../src/web/extension/wire.js";
import { passableCert, type WarningKind } from "../../src/web/render-types.js";
import { BLOCK_TITLE_WAIT_MS } from "../../src/web/warning-kind.js";
import type { DaemonRequest } from "./connection.js";
import { lastFocusedWindow, newWindowBounds } from "./window-bounds.js";

/** A warning pass is asked for only with this much of the subject's time left (the daemon's UI Automation and the load after it). */
export const PASS_MIN_LEFT_MS = 8_000;
/** The daemon's answer to a pass is waited for this long at most... */
export const ASSIST_WAIT_MS = 20_000;
/** ...and never into the last this-many ms of the subject's time, which the page's load after the pass needs. */
const PASS_AFTER_MS = 3_000;
/** The pass window's first tab gets this long to show a pass's nonce in its title. */
const MARKER_WAIT_MS = 2_000;
/** A certificate warning moved into the pass window gets this long to show there before the daemon looks at it. */
export const CERT_SHOW_MS = 1_000;
/** HTTPS-First's dialog gets this long to show in the tab before the pass presses. */
export const DIALOG_SHOW_MS = 1_500;
/** After a pass: how long the tab gets to start loading the page. */
export const PASS_NAV_MS = 5_000;
/** `chrome.storage.session`: the pass windows that are open (a restarted service worker closes them). */
export const PASS_WINDOWS_KEY = "pass_windows";
/** A pass's end waits this long at most for its window to be put away; the lock and the pass line are given back after. */
export const PASS_CLOSE_MAX_MS = 5_000;
/** The page the work window's and each pass window's first tab shows (it names the window and says it closes by itself). */
export const WORK_PAGE = "work.html";
/** Where a tab waits for its HTTPS-First pass (its warning's dialog is gone meanwhile). */
const PARK_URL = "about:blank";
/** How often a tab is looked at while the flow waits for its title or address. */
const POLL_MS = 100;

/** A pass's nonce: 96 random bits, lowercase hex (isWorkNonce). */
const newPassNonce = (): string => [...crypto.getRandomValues(new Uint8Array(12))].map((b) => b.toString(16).padStart(2, "0")).join("");
const hostOf = (url: string): string => { try { return new URL(url).hostname; } catch { return ""; } };

/**
 * What a pass needs of the tab it passes for (a read's Job, a control tab). Its owner fills the navigation counters from
 * its webNavigation handling, as the Reader does for a read's tab:
 * - each main-frame navigation to a web address counts in `navigations`, and sets `navError` back to undefined;
 * - while `passing`, a document of `passHost` that commits sets `passCommitted`;
 * - a navigation the browser blocked (ERR_BLOCKED_BY_CLIENT) sets `blockShown` and `blockNav`; with `expectBlock` set,
 *   one whose title is the address's own (the warning again) sets `ownBlockNav` to its navigation count;
 * - any other main-frame error sets `navError`.
 */
export interface PassSubject {
  /** The daemon request the assists refer to (a read's id, a pass.start's id). */
  readonly id: string;
  readonly tabId: number | undefined;
  /** When the subject ends at the latest (Date.now()). */
  readonly endsAt: number;
  /** Set once the subject ended (its failure); its waits then reject with it. */
  readonly failure: unknown;
  /** Aborted when the subject ends. */
  readonly signal: AbortSignal;
  /** `p`, or the subject's failure when that comes first. */
  race<T>(p: Promise<T>): Promise<T>;
  sleep(ms: number): Promise<void>;
  /** True once `test` holds (tested again at each change of the subject), false after `ms`; rejects with its failure. */
  until(test: () => boolean, ms: number): Promise<boolean>;
  // The navigation counters.
  navigations: number;
  navError: string | undefined;
  passTried: boolean;
  passing: boolean;
  passHost: string | undefined;
  passStartNav: number;
  passCommitted: boolean;
  askNav: number | undefined;
  blockShown: boolean;
  blockNav: number;
  expectBlock: boolean;
  ownBlockNav: number;
  /** How long its passes took. */
  passMs: number;
  /** The hosts the subject's navigation reached through server redirects (the daemon may pass for them too). */
  readonly redirectHosts: ReadonlySet<string>;
  /** The tabs the subject's page opened that are still its own: closed with the pass window when they are in it. */
  passPopups(): Iterable<number>;
  /** A popup of the subject shows a block now (nothing is pressed then). */
  blockedPopup(): boolean;
  /** The window the tab goes back to after the pass (the work window for a read, the session window for a control tab). */
  returnWindow(): number | undefined;
  /** What the pass throws when the subject's tab is gone. */
  tabGone(): unknown;
  /** The `why` of an ask that the subject's end cut short. */
  readonly cancelledWhy: string;
  /** A restarted service worker puts this tab back into `returnWindow` and reports it (a control tab; a read's ended with the worker). */
  readonly keepsTab?: true;
}

/** The daemon's answer to an assist: `pressed`, not passed but its button was pressed (AssistDone). */
export interface PassAnswer { ok: boolean; why?: string; pressed?: true; /** The page loaded when its warning was loaded again: nothing was pressed. */ loaded?: true }
/** The end of passAndLoad. `blockedAgain`: the tab's latest navigation since the pass started was blocked by the browser again. */
export interface PassResult { ok: boolean; why?: string; blockedAgain?: boolean; loaded?: true; /** Not passed, but its button was pressed. */ pressed?: true }

/** A turn of TabLock: `ready` settles when the turn comes; `release` gives it back (once; before `ready` too). */
export interface LockTurn { ready: Promise<void>; release: () => void }

/**
 * One holder at a time, in the order asked. A turn given back before it came (its read ended, or it stopped waiting)
 * lets the turns after it through as soon as the ones before it are done.
 */
export class TabLock {
  private tail: Promise<void> = Promise.resolve();
  take(): LockTurn {
    let release!: () => void;
    const done = new Promise<void>((r) => { release = r; });
    const ready = this.tail;
    this.tail = ready.then(() => done);
    return { ready, release };
  }
}

/** Settles when `p` does, or after `ms`. */
export function within(p: Promise<void>, ms: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([p, new Promise<void>((r) => { timer = setTimeout(r, ms); })]).finally(() => clearTimeout(timer));
}

/**
 * A running pass's window and tabs: `own` may be the active tab of the pass window `windowId`; another one that becomes
 * it is put back to `want`.
 */
interface PassGuard { subject: PassSubject; windowId: number; own: Set<number>; want: number; putBack: number; loaded?: true }
/** A pass window as PASS_WINDOWS_KEY keeps it: its id, and for a subject that keeps its tab, that tab and where it goes back. */
type PassRecord = number | ({ windowId: number; tabId: number; back?: number } & Place);
/**
 * Where a tab that keeps its window (a control tab) was before its pass: its index and whether it was its window's active
 * tab, and the blank tab that holds that window open meanwhile when the tab was its only one (Chrome closes a window
 * whose last tab leaves).
 */
interface Place { index?: number; active?: boolean; holder?: number }

export class PassFlow {
  /** Warning passes run one at a time (each makes its tab the active one of its window). */
  private passTurn: Promise<void> = Promise.resolve();
  /** The passes in passTurn that have not ended (running or waiting for their turn). */
  private passesRunning = 0;
  /** A read's new tab and a warning pass never overlap (Reader.openTab, pass). */
  readonly tabLock = new TabLock();
  /** The running pass's hold on its window's active tab (guardPass). */
  private guard: PassGuard | undefined;
  /** The pass windows that are open (openPassWindow), and how many are being made now. */
  private readonly passWindows = new Map<number, PassRecord>();
  private passCreating = 0;
  /** The subjects waiting for the daemon's answer to their assist, by request id. */
  private readonly assists = new Map<string, (a: PassAnswer) => void>();
  private readonly interrupted = new Set<(tabId: number) => void>();

  /** Registers its browser event listeners: make it at the service worker's top level. */
  constructor(private readonly link: { send(m: unknown): boolean }) {
    chrome.tabs.onActivated.addListener((info) => this.onActivated(info.tabId, info.windowId));
    chrome.windows.onRemoved.addListener((id) => { if (this.passWindows.delete(id)) void this.savePassWindows(); });
  }

  /** The passes that have not ended (running, or waiting for their turn). */
  get running(): number { return this.passesRunning; }
  /** Pass windows are being made now (their tabs are not known yet). */
  get creating(): boolean { return this.passCreating > 0; }

  /** A pass window. */
  ownsWindow(windowId: number): boolean { return this.passWindows.has(windowId); }

  /** Whether `url` is the extension's work page (the work window's first tab, a pass window's marker). */
  isWorkPage(url: string | undefined): boolean {
    const work = chrome.runtime.getURL(WORK_PAGE);
    return url !== undefined && (url === work || url.startsWith(`${work}?`));
  }

  /** A restarted service worker found the tab of a pass that kept its tab (a control tab) in a pass window it closed. */
  onInterrupted(fn: (tabId: number) => void): void { this.interrupted.add(fn); }

  /**
   * After a service worker restart: the pass windows a stopped worker left are closed (their pass ended with it). Only
   * the extension's own marker pages are its own for sure: a window with any other tab is left open. A control tab that
   * was in one goes back to the window it came from first, and is reported (onInterrupted).
   */
  async restore(): Promise<void> {
    try {
      const left = (await chrome.storage.session.get(PASS_WINDOWS_KEY))[PASS_WINDOWS_KEY];
      for (const entry of Array.isArray(left) ? left as unknown[] : []) {
        const rec = typeof entry === "object" && entry !== null ? entry as { windowId?: unknown; tabId?: unknown; back?: unknown; holder?: unknown; index?: unknown; active?: unknown } : undefined;
        const id = rec ? rec.windowId : entry;
        if (typeof id !== "number") continue;
        if (rec && typeof rec.tabId === "number") {
          const tabId = rec.tabId;
          const t = await chrome.tabs.get(tabId).catch(() => undefined);
          if (t?.windowId === id) {
            const back = typeof rec.back === "number" && await chrome.windows.get(rec.back).then(() => true, () => false) ? rec.back : undefined;
            const index = typeof rec.index === "number" ? rec.index : -1;
            const moved = back !== undefined && await chrome.tabs.move(tabId, { windowId: back, index }).then(() => true, () => false);
            if (moved && rec.active === true) await chrome.tabs.update(tabId, { active: true }).catch(() => undefined);
          }
          // The holder goes wherever it is (the worker may have stopped before or after the move).
          if (typeof rec.holder === "number") await chrome.tabs.remove(rec.holder).catch(() => {});
          if (t) for (const fn of [...this.interrupted]) { try { fn(tabId); } catch { /* a listener's failure is its own */ } }
        }
        const tabs = await chrome.tabs.query({ windowId: id }).catch(() => []);
        const own = tabs.filter((t) => this.isWorkPage(t.url) || this.isWorkPage(t.pendingUrl));
        if (own.length === tabs.length) await chrome.windows.remove(id).catch(() => {});
        else for (const t of own) if (t.id !== undefined) await chrome.tabs.remove(t.id).catch(() => {});
      }
      await chrome.storage.session.remove(PASS_WINDOWS_KEY);
    } catch { /* nothing to close */ }
  }

  /** The daemon's answer to an assist. */
  assistDone(m: DaemonRequest): void {
    const done = this.assists.get(m.id);
    if (!done) return;
    done({ ok: m.ok === true, ...(typeof m.why === "string" ? { why: m.why.slice(0, 300) } : {}), ...(m.ok !== true && m.pressed === true ? { pressed: true as const } : {}) });
  }

  /**
   * Before a tab of a pass window's neighbour closes: while a pass runs, a tab that is the active one in the pass window
   * (a popup that just opened) is first put back behind the pass's own tab: Chrome would make a neighbour active, maybe
   * another warning, which the daemon's UI Automation would then see in the pass's place.
   */
  async beforeClose(tabId: number): Promise<void> {
    const g = this.guard;
    if (g && !g.own.has(tabId)) {
      const t = await chrome.tabs.get(tabId).catch(() => undefined);
      if (t?.active && t.windowId === g.windowId) await this.activateIn(g.windowId, g.want);
    }
  }

  /**
   * Passes the warning and waits for a document of its host to commit (PASS_NAV_MS after the answer at most); the time it
   * took counts in `passMs`. `blockedAgain`: the tab's latest navigation since the pass started was blocked by the browser
   * again (final: it may be another warning with the address's title); a certificate warning that shows again fails as
   * not passed.
   */
  async passAndLoad(s: PassSubject, kind: WarningKind, title: string, url: string): Promise<PassResult> {
    const started = Date.now();
    s.passing = true;
    s.passHost = hostOf(url);
    s.passStartNav = s.navigations;
    s.passCommitted = false;
    try {
      const got = await this.pass(s, kind, title, url);
      const again = (): boolean => s.navError !== undefined && passableCert(s.navError) !== undefined && s.navigations > s.passStartNav;
      // Bounded by the subject's end too, so a pass that did nothing fails as not passed rather than at the deadline.
      const navWait = (): number => Math.min(PASS_NAV_MS, Math.max(0, s.endsAt - Date.now() - 500));
      if (!got.ok) {
        // The daemon pressed but did not see the press take effect, or the tab began a navigation after the ask: a press
        // that took effect after the daemon's own check (a busy browser). A document of the host that commits counts as
        // passed. Never after Safe Browsing's warning (final).
        if (got.why === DANGER || s.askNav === undefined || (!got.pressed && s.navigations <= s.askNav)) return got;
        await s.until(() => s.passCommitted || again(), navWait());
        return s.passCommitted ? { ok: true } : got;
      }
      await s.until(() => s.passCommitted || again(), navWait());
      if (s.passCommitted) return got;
      if (again()) return { ok: false, why: PASS_WHY.again };
      if (s.blockNav > s.passStartNav && s.blockNav === s.navigations) return { ok: false, blockedAgain: true };
      return { ok: false, why: PASS_WHY.noLoad };
    } finally {
      s.passing = false;
      s.passMs += Date.now() - started;
    }
  }

  /**
   * Asks the daemon to pass the warning `kind` that the subject's tab shows (op "assist"; the daemon answers
   * "assist_done"), at most once per subject and one pass at a time. The tab is made the active tab of its window first
   * (UI Automation sees only a window's active tab); the window itself is not focused (that made the certificate pass
   * fail, W6 Task 1). From the mark to the last ask the pass holds the tab lock (no read opens a tab) and its guard
   * (another tab that becomes active is put back).
   */
  private async pass(s: PassSubject, kind: WarningKind, title: string, url: string): Promise<PassAnswer> {
    if (s.passTried) return { ok: false, why: PASS_WHY.again };
    s.passTried = true;
    // Chrome can keep the dialog of a tab blocked right before another one in the window's UI, and a dialog does not say
    // its site (UI Automation then sees more than one and presses none): the tab waits for its turn at PARK_URL, and its
    // warning is loaded again in its turn, in the active tab, with a dialog of its own.
    if (kind === "https_first") await this.park(s);
    let release!: () => void;
    const prev = this.passTurn;
    const mine = new Promise<void>((r) => { release = r; });
    // Chained on the previous turn, not just after it: a subject that stops waiting (it ended) never lets the next one overlap.
    this.passTurn = prev.then(() => mine);
    this.passesRunning++;
    // The pass window is the pass's from its mark until its last ask ends: no read opens a tab meanwhile (Reader.openTab
    // takes the same lock), and a tab that becomes active there otherwise is put back (onActivated).
    let hold: LockTurn | undefined;
    let win: { windowId: number; marker: number | undefined } | undefined;
    let place: Place | undefined;
    try {
      await s.race(prev);
      if (s.endsAt - Date.now() < PASS_MIN_LEFT_MS + (kind === "https_first" ? DIALOG_SHOW_MS : 0)) return { ok: false, why: PASS_WHY.noTime };
      if (s.tabId === undefined) throw s.tabGone();
      hold = this.tabLock.take();
      await s.race(hold.ready);
      const tab = s.tabId;
      if (tab === undefined) throw s.tabGone();
      if (kind === "https_first" && s.blockShown) return { ok: false, why: PASS_WHY.noPark };
      // The pass's own window: its first tab is the marker, whose title carries this pass's nonce (work.html sets it from
      // its address, which no page can know), and the subject's tab is moved in as its only other tab. UI Automation
      // proves and acts only there: no other tab, popup or leftover dialog shares it.
      const nonce = newPassNonce();
      // Made and recorded without the subject's race: a subject that ends meanwhile still gets its window closed (finally).
      win = await this.openPassWindow(nonce);
      if (!win) return { ok: false, why: PASS_WHY.noPassWindow };
      if (!(await this.markerShown(s, win, nonce))) return { ok: false, why: PASS_WHY.noMarker };
      const back = s.returnWindow();
      // A tab that keeps its window (a control tab): its place there, and a holder when it is the window's only tab. Recorded
      // before the move, so a worker that stops at any point puts it back and removes the holder (restore).
      if (s.keepsTab) {
        place = await this.placeOf(tab);
        this.passWindows.set(win.windowId, { windowId: win.windowId, tabId: tab, ...(back !== undefined ? { back } : {}), ...place });
        await this.savePassWindows();
      }
      const moved = await s.race(chrome.tabs.move(tab, { windowId: win.windowId, index: -1 }).then(() => true, () => false));
      if (!moved) return { ok: false, why: PASS_WHY.noPassWindow };
      const marker = win.marker!;
      const guard = this.guardPass(s, win.windowId, [marker, tab], tab);
      // A certificate warning is a page and the whole window shows with the tab active: one ask.
      if (kind !== "https_first") {
        await this.showTab(s, guard, tab);
        await s.sleep(CERT_SHOW_MS);
        if (!(await this.passReady(s, guard, marker, tab))) return { ok: false, why: PASS_WHY.noDialog };
        return await this.ask(s, { kind, title, host: hostOf(url), nonce });
      }
      // HTTPS-First's dialog hides the rest of its window, and does not come back reliably when its tab is shown again.
      // So the window is proven first, with its marker shown (an ask that presses nothing: NO_DIALOG and the window).
      // Then the parked tab is made active and its warning loaded again there, and the daemon is asked to press, in the
      // window it proved, while the dialog shows. Chrome may load the page instead (nothing pressed, nothing passed).
      await this.showTab(s, guard, marker);
      const proof = await this.ask(s, { kind, title, host: hostOf(url), nonce, prove: true });
      if (proof.ok || proof.why !== NO_DIALOG) return proof;
      await this.showTab(s, guard, tab, true);
      const shown = await this.loadAgain(s, tab, url);
      if (shown === "loaded") { guard.loaded = true; return { ok: true, loaded: true }; }
      if (shown === "none") return { ok: false, why: PASS_WHY.noReturn };
      const press = async (): Promise<PassAnswer> => {
        await s.sleep(DIALOG_SHOW_MS);
        if (s.endsAt - Date.now() < PASS_MIN_LEFT_MS) return { ok: false, why: PASS_WHY.noTime };
        await this.showTab(s, guard, tab, true);
        // Right before each press: the pass window holds only its marker and the subject's tab, and no other tab of the
        // subject shows a block. Otherwise nothing is pressed.
        if (!(await this.passReady(s, guard, marker, tab))) return { ok: false, why: PASS_WHY.noDialog };
        return this.ask(s, { kind, title, host: hostOf(url), nonce, retry: true });
      };
      const got = await press();
      // A press that was made (seen to work or not) is never made again: its page is waited for (pressed).
      if (got.ok || got.pressed || got.why !== NO_DIALOG) return got;
      // No dialog showed: the extension loads its tab again where it is (the active tab), and asks once more. The single
      // retry of the pass.
      await this.showTab(s, guard, tab, true);
      const reloaded = await this.loadAgain(s, tab);
      if (reloaded === "loaded") { guard.loaded = true; return { ok: true, loaded: true }; }
      if (reloaded === "none") return { ok: false, why: PASS_WHY.noDialog };
      const again = await press();
      return again.ok || again.why !== NO_DIALOG ? again : { ok: false, why: PASS_WHY.noDialog, ...(again.pressed ? { pressed: true as const } : {}) };
    } finally {
      try {
        this.endGuard(s);
        if (win) await within(this.closePassWindow(s, win, place).catch(() => {}), PASS_CLOSE_MAX_MS);
      } finally {
        hold?.release();
        this.passesRunning--;
        release();
      }
    }
  }

  /**
   * From now until endGuard, a tab that becomes the pass window's active tab and is not one of `own` is put back: `want`
   * (the one of `own` that was active last) is made active again at once, and counted.
   */
  private guardPass(subject: PassSubject, windowId: number, own: number[], want: number): PassGuard {
    const g: PassGuard = { subject, windowId, own: new Set(own), want, putBack: 0 };
    this.guard = g;
    return g;
  }

  /** The pass of `s` ended: nothing is put back any more, and the daemon's log gets the count (assist_note). */
  private endGuard(s: PassSubject): void {
    const g = this.guard;
    if (g?.subject !== s) return;
    this.guard = undefined;
    if (g.putBack > 0 || g.loaded) this.link.send({ id: s.id, op: "assist_note", put_back: g.putBack, ...(g.loaded ? { loaded: true as const } : {}) } satisfies AssistNote);
  }

  /**
   * Makes `tab` (one of the guard's own) the pass window's active tab; `ifNot`: only when it is not already. A tab that
   * is no longer in the pass window (the user dragged it out) is never activated.
   */
  private async showTab(s: PassSubject, guard: PassGuard, tab: number, ifNot = false): Promise<void> {
    guard.want = tab;
    const t = await chrome.tabs.get(tab).catch(() => undefined);
    if (t?.windowId !== guard.windowId || (ifNot && t.active)) return;
    await s.race(chrome.tabs.update(tab, { active: true }).then(() => undefined, () => undefined));
  }

  /** Activates `tab` only while it is in `windowId` (never a tab the user dragged into a window of theirs). */
  private async activateIn(windowId: number, tab: number): Promise<void> {
    const t = await chrome.tabs.get(tab).catch(() => undefined);
    if (t?.windowId === windowId && !t.active) await chrome.tabs.update(tab, { active: true }).catch(() => {});
  }

  /** Before a press: the pass window holds only its marker and the subject's tab, and no popup of the subject shows a block. */
  private async passReady(s: PassSubject, guard: PassGuard, marker: number, tab: number): Promise<boolean> {
    const tabs = await chrome.tabs.query({ windowId: guard.windowId }).catch(() => undefined);
    const ids = (tabs ?? []).map((t) => t.id).sort();
    if (ids.length !== 2 || !ids.includes(marker) || !ids.includes(tab)) return false;
    return !s.blockedPopup();
  }

  /**
   * The pass's own window, unfocused, with its marker as its first tab (work.html with this pass's nonce), recorded
   * (also in storage) as soon as the browser made it. Undefined when the browser made no window. While it is being made,
   * `creating` keeps Reader.userWindow from taking a window that shows the work page for the user's.
   */
  private async openPassWindow(nonce: string): Promise<{ windowId: number; marker: number | undefined } | undefined> {
    const url = `${chrome.runtime.getURL(WORK_PAGE)}?${WORK_NONCE_PARAM}=${nonce}`;
    this.passCreating++;
    try {
      const w = await chrome.windows.create({ url, focused: false, state: "normal", type: "normal", ...newWindowBounds(await lastFocusedWindow()) }).catch(() => undefined);
      if (w?.id === undefined) return undefined;
      this.passWindows.set(w.id, w.id);
      await this.savePassWindows();
      return { windowId: w.id, marker: w.tabs?.[0]?.id };
    } finally {
      this.passCreating--;
    }
  }

  /** Whether the pass window's first tab shows this pass's nonce in its title within MARKER_WAIT_MS. */
  private async markerShown(s: PassSubject, win: { windowId: number; marker: number | undefined }, nonce: string): Promise<boolean> {
    const want = workWindowTitle(nonce);
    for (let waited = 0; win.marker !== undefined && waited <= MARKER_WAIT_MS; waited += POLL_MS) {
      const t = await chrome.tabs.get(win.marker).catch(() => undefined);
      if (t?.title === want && t.windowId === win.windowId && t.index === 0) return true;
      await s.sleep(POLL_MS);
    }
    return false;
  }

  /**
   * After a pass: the tab goes back to its return window when that is still open (never a new window just for it;
   * otherwise it stays and closes with its subject). Then only the pass's own tabs are closed (the marker, and the
   * subject's popups there); when that leaves no tab the window closes with them. A tab the user put into the window is
   * never closed: the window stays theirs and is dropped from the pass windows.
   */
  private async closePassWindow(s: PassSubject, win: { windowId: number; marker: number | undefined }, place?: Place): Promise<void> {
    const windowId = win.windowId;
    const tabId = s.tabId;
    const tab = tabId === undefined ? undefined : await chrome.tabs.get(tabId).catch(() => undefined);
    let stays = false;
    if (tabId !== undefined && tab?.windowId === windowId) {
      const back = s.returnWindow();
      const open = back !== undefined && await chrome.windows.get(back).then(() => true, () => false);
      const moved = open && await chrome.tabs.move(tabId, { windowId: back!, index: place?.index ?? -1 }).then(() => true, () => false);
      stays = !moved;
      // Back in its place, and the active tab there again when it was (a tab in an unfocused window: nothing comes up).
      if (moved && place?.active) await chrome.tabs.update(tabId, { active: true }).catch(() => undefined);
    }
    // The blank tab that held the return window open goes in every case (the tab is back, gone, or stays out).
    if (place?.holder !== undefined) await chrome.tabs.remove(place.holder).catch(() => {});
    const tabs = await chrome.tabs.query({ windowId }).catch(() => []);
    const own = new Set<number>([...(win.marker !== undefined ? [win.marker] : []), ...s.passPopups()]);
    const others = tabs.filter((t) => t.id !== undefined && !own.has(t.id) && !(stays && t.id === tabId));
    this.passWindows.delete(windowId);
    await this.savePassWindows();
    if (others.length === 0 && !stays) { await chrome.windows.remove(windowId).catch(() => {}); return; }
    for (const t of tabs) if (t.id !== undefined && own.has(t.id)) await chrome.tabs.remove(t.id).catch(() => {});
  }

  private async savePassWindows(): Promise<void> {
    await chrome.storage.session.set({ [PASS_WINDOWS_KEY]: [...this.passWindows.values()] }).catch(() => {});
  }

  /**
   * `tab`'s place in its window, and a blank inactive tab there when `tab` is the window's only one (its id: the holder),
   * so the window outlives the tab's move.
   */
  private async placeOf(tab: number): Promise<Place> {
    const t = await chrome.tabs.get(tab).catch(() => undefined);
    if (!t) return {};
    const place: Place = { index: t.index, active: t.active === true };
    const all = await chrome.tabs.query({ windowId: t.windowId }).catch(() => undefined);
    if (all?.length !== 1) return place;
    const h = await chrome.tabs.create({ windowId: t.windowId, url: "about:blank", active: false }).catch(() => undefined);
    return { ...place, ...(h?.id !== undefined ? { holder: h.id } : {}) };
  }

  /** HTTPS-First: the tab waits for its pass at PARK_URL, where its warning (and the warning's dialog) is gone. */
  private async park(s: PassSubject): Promise<void> {
    const tab = s.tabId;
    if (tab === undefined) return;
    await s.race(chrome.tabs.update(tab, { url: PARK_URL }).then(() => undefined, () => undefined));
    for (let waited = 0; waited <= BLOCK_TITLE_WAIT_MS; waited += POLL_MS) {
      const t = await chrome.tabs.get(tab).catch(() => undefined);
      // Only a tab seen at PARK_URL counts as parked (blockShown stays set otherwise, and the pass fails as noPark).
      if (t?.url === PARK_URL && (t.pendingUrl === undefined || t.pendingUrl === "")) { s.blockShown = false; return; }
      if (t === undefined) return;
      await s.sleep(POLL_MS);
    }
  }

  /**
   * The pass loads the tab again (`url`, or a reload): "blocked" when the warning shows again (as the pass expects; the
   * pass's own navigations then count as before it), "loaded" when a document of the host committed instead (Chrome
   * lets the page load: nothing to pass), "none" when neither happened in time.
   */
  private async loadAgain(s: PassSubject, tab: number, url?: string): Promise<"blocked" | "loaded" | "none"> {
    const at = s.navigations;
    s.expectBlock = true;
    const go = url === undefined ? chrome.tabs.reload(tab) : chrome.tabs.update(tab, { url });
    await s.race(go.then(() => undefined, () => undefined));
    const done = await s.until(() => s.ownBlockNav > at || s.passCommitted, PASS_NAV_MS + BLOCK_TITLE_WAIT_MS);
    s.expectBlock = false;
    if (s.passCommitted) return "loaded";
    if (!done) return "none";
    s.passStartNav = s.navigations;
    return "blocked";
  }

  /** A tab became the active one of its window: during a pass, one in the pass window that is not the pass's is put back. */
  private onActivated(tabId: number, windowId: number): void {
    const g = this.guard;
    if (!g || windowId !== g.windowId) return;
    if (g.own.has(tabId)) { g.want = tabId; return; }
    g.putBack++;
    void this.activateIn(g.windowId, g.want);
  }

  /** Sends one assist of the subject's pass and waits for its answer (bounded by the subject's time). */
  private ask(s: PassSubject, a: { kind: WarningKind; title: string; host: string; nonce: string; retry?: true; prove?: true }): Promise<PassAnswer> {
    const left = s.endsAt - Date.now();
    return new Promise<PassAnswer>((resolve) => {
      const finish = (r: PassAnswer): void => {
        clearTimeout(timer);
        this.assists.delete(s.id);
        s.signal.removeEventListener("abort", onStop);
        resolve(r);
      };
      const onStop = (): void => finish({ ok: false, why: s.cancelledWhy });
      const waitMs = Math.min(ASSIST_WAIT_MS, left - PASS_AFTER_MS);
      const timer = setTimeout(() => finish({ ok: false, why: PASS_WHY.noAnswer }), Math.max(0, waitMs));
      this.assists.set(s.id, finish);
      s.signal.addEventListener("abort", onStop, { once: true });
      if (s.failure) { finish({ ok: false, why: s.cancelledWhy }); return; }
      // The daemon gets the hosts it may pass for (the request's and its server redirects') and how long this wait lasts.
      s.askNav = s.navigations;
      const msg: Assist = { id: s.id, op: "assist", kind: a.kind, title: a.title, host: a.host, redirects: [...s.redirectHosts], wait_ms: waitMs, nonce: a.nonce, ...(a.retry ? { retry: true as const } : {}), ...(a.prove ? { prove: true as const } : {}) };
      if (!this.link.send(msg)) finish({ ok: false, why: PASS_WHY.noLink });
    });
  }
}
