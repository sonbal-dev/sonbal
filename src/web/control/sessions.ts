// The browser sessions of a daemon (B1, design 5 6.3 and 10.1): one per key (MCP client, session name), each with the
// backend chosen when it started. Ownership is written to core.kv (`session:<id>`) on every change and pushed to the
// session's browser with the dialog answers of `browser.dialogs` (F23/F24). After a daemon restart, a key that opens again
// takes back its tabs whose target is unchanged; a record nobody opens within SESSION_IDLE_MS of the restore is dropped.
import { hasScreen } from "../../core/screen.js";
import { siteHasQuietHost } from "./quiet.js";
import { dirname, join } from "node:path";
import { BRAND } from "../../brand.js";
import type { Config } from "../../core/config.js";
import type { Core } from "../../core/index.js";
import { adminPageRefusal, blockedAdminOrigins } from "../../core/admin-origin.js";
import { SonbalError } from "../../core/types.js";
import { hstsHost, type HstsResult } from "../browser/cert-pass.js";
import { dedicatedSession, localRenderer } from "../browser/window.js";
import { prepareSharedProfile, RUN_AS_ENV } from "../browser/run-as.js";
import { sendBehind } from "../browser/window-order.js";
import type { CallHandle } from "../../core/calls.js";
import type { Connection, ExtensionHub } from "../extension/hub.js";
import { CONNECT_WAIT_MS } from "../waits.js";
import { preferredPairing, type ExtensionHubLike as ReaderHubLike, type LaunchIfNeeded } from "../extension/renderer.js";
import type { PermissionGrant } from "./emulate.js";
import { popupLists, PopupSites, resetAllPopups, type PopupReset } from "./popups.js";
import { ExtensionBackend, type ExtensionHubLike } from "./ext-backend.js";
import { isDedicatedBrowserId } from "./pipe-backend.js";
import { makeControl } from "./diagnose.js";
import { CdpGate, type Control } from "./gate.js";
import {
  ControlSession, grantsKey, KV_NS, recordKey, restorePermissions, SESSION_IDLE_MS, sessionId,
  type ControlCore, type OwnedHow, type OwnedTab, type SessionHost, type SessionKey, type SessionRecord,
} from "./session.js";
import type { Backend, DialogAnswers } from "./types.js";
import type { WarningPassHook } from "./guards.js";
import { WarningPasser } from "./warnings.js";
import { pruneTraces } from "./trace.js";
import { errorText, isRecord } from "../../core/util.js";

export type { ControlCore } from "./session.js";

/** `browser restart --extension` waits this long for the extension to connect again. */
export const RELOAD_WAIT_MS = 15_000;
/** A kept grant whose browser stays away this long is dropped (N4): 7 days. */
export const GRANT_KEEP_MS = 7 * 86_400_000;
/** How often idle sessions (and records nobody took back) are looked for. */
export const SWEEP_MS = 60_000;

const int = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v);
const HOWS: readonly OwnedHow[] = ["opened", "popup", "taken"];

/**
 * The answers the browser gives while the daemon is away, from `browser.dialogs`: nobody can be asked then, so `ask` is
 * the kind's own default (a prompt keeps the page's default text).
 */
export function dialogAnswers(d: Config["browser"]["dialogs"]): DialogAnswers {
  const one = (p: string): DialogAnswers["alert"] => (p === "dismiss" ? "dismiss" : p === "ask" ? "default" : "accept");
  return { alert: one(d.alert), confirm: one(d.confirm), prompt: one(d.prompt), beforeunload: one(d.beforeunload) };
}

function parseRecord(text: string): SessionRecord | undefined {
  let v: unknown;
  try { v = JSON.parse(text); } catch { return undefined; }
  if (!isRecord(v) || typeof v.client !== "string" || typeof v.name !== "string" || !Array.isArray(v.tabs)) return undefined;
  if (v.windowId !== undefined && !int(v.windowId)) return undefined;
  const tabs: OwnedTab[] = [];
  for (const t of v.tabs) {
    if (!isRecord(t) || !int(t.tabId) || typeof t.targetId !== "string" || !HOWS.includes(t.how as OwnedHow)) continue;
    tabs.push({
      tabId: t.tabId, targetId: t.targetId, how: t.how as OwnedHow,
      ...(int(t.openerTabId) ? { openerTabId: t.openerTabId } : {}), ...(t.popup === true ? { popup: true as const } : {}),
    });
  }
  return { client: v.client, name: v.name, ...(v.windowId !== undefined ? { windowId: v.windowId } : {}), tabs };
}

function parseGrants(text: string): PermissionGrant[] {
  let v: unknown;
  try { v = JSON.parse(text); } catch { return []; }
  if (!Array.isArray(v)) return [];
  return v.filter((g): g is PermissionGrant => isRecord(g) && typeof g.origin === "string" && typeof g.permission === "string" && typeof g.previous === "string")
    .map((g) => ({
      origin: g.origin, permission: g.permission, previous: g.previous, ...(typeof g.browserId === "string" ? { browserId: g.browserId } : {}),
      ...(typeof g.awaySince === "number" && Number.isFinite(g.awaySince) ? { awaySince: g.awaySince } : {}),
    }));
}

const secs = (ms: number): string => `${Math.round(ms / 1000)} s`;
const STATUS_STEP = `\`${BRAND.cli} browser status\` shows whether the extension is paired and connected.`;

/** Why the user's browser could not be had for a session: the message and next steps of its no_browser. */
export interface NoBrowserReason { readonly why: string; readonly next_steps: readonly string[]; readonly late?: true }

/** The reasons a session finds no browser. */
export const NO_BROWSER = {
  notConnected: { why: "the browser extension is not connected", next_steps: [`Open your browser with the ${BRAND.product} browser extension. ${STATUS_STEP}`, "Then call the tool again."] },
  notInstalled: {
    why: "the browser extension is not paired with this computer",
    next_steps: [`Install the ${BRAND.product} browser extension in your browser and accept it on the admin page. ${STATUS_STEP}`],
  },
  pending: {
    why: "the browser extension waits for you to accept it",
    next_steps: [`Accept it on the admin page or with \`${BRAND.cli} browser status --accept <n>\`, then call the tool again.`],
  },
  notLaunched: {
    why: "the browser extension is not connected and your browser is not running (web.browser.launch is false, so it was not started)",
    next_steps: ["Start your browser, or set web.browser.launch to true so it is started when needed.", STATUS_STEP],
  },
  notFound: {
    why: "the browser extension is not connected and its browser was not found where it is usually installed, so it was not started",
    next_steps: ["Start your browser yourself, then call the tool again.", STATUS_STEP],
  },
  runningNotConnected: {
    why: `your browser is running but the extension did not connect within ${secs(CONNECT_WAIT_MS)} (web.browser.launch is false, so it was not started again)`,
    next_steps: ["Check that the extension is turned on in your browser's extensions page, or reload it there.", STATUS_STEP],
  },
  stopped: { why: "the daemon is stopping", next_steps: ["Call the tool again once the daemon runs."] },
  /** `late`: a paired browser whose extension was waited for in vain; it may come yet. */
  timedOut: (started: boolean): NoBrowserReason => ({
    late: true,
    why: started
      ? `the browser was started but the extension did not connect within ${secs(CONNECT_WAIT_MS)}`
      : `the extension did not connect within ${secs(CONNECT_WAIT_MS)}`,
    next_steps: [
      "Your browser may close when its last window closes: turn on its \"continue running background apps when the browser is closed\" setting (Settings, System), or keep a browser window open.",
      STATUS_STEP,
    ],
  }),
  dedicated: {
    why: "web.browser.use is dedicated, and the dedicated window could not be used (no Chrome or Edge was found for it, or it closed while it was being prepared)",
    next_steps: ["Call the tool again; if this keeps happening, install Chrome or Edge or set web.browser.path, or set web.browser.use to auto or extension to use your own browser.", STATUS_STEP],
  },
} as const;

/** How long a wait in vain is remembered: a second one within it goes on in the dedicated window. */
export const LATE_MEMORY_MS = 10 * 60_000;
/** The first wait in vain opens no other profile (2026-12-31: on a PC at full load the extension came after five minutes, and a window without the user's sign-ins had opened meanwhile). */
const late = (r: NoBrowserReason): NoBrowserReason => ({
  why: `${r.why}. No other browser was opened`,
  next_steps: [
    "Call the same tool again in 30 seconds: the extension tries to connect every 30 seconds, and a busy computer makes it late.",
    `If it does not come then either, ${BRAND.product}'s own browser window opens: another profile, without the user's sign-ins.`,
    ...r.next_steps,
  ],
});
/** The note of a session that runs in the dedicated window because the user's own browser did not connect. */
export const OTHER_PROFILE_NOTE = `This is NOT the user's own Chrome: its ${BRAND.product} extension did not connect, so this session runs in ${BRAND.product}'s own browser window, another profile without their sign-ins. A sign-in page here does not mean they are signed out. Do not ask them to sign in here: end this session (browser_tabs, action: "end") and open a new one to try their Chrome again.`;

const noBrowser = (r: NoBrowserReason): SonbalError =>
  new SonbalError("no_browser", `no browser for browser control: ${r.why}`, { next_steps: [...r.next_steps] });

/**
 * What the dedicated window gives a session: its backend, whether its window was just launched in front (J7), and the
 * launched browser's process id (to send its window behind the user's windows, Task 26).
 */
export type DedicatedPick = Backend | { backend: Backend; front: boolean; pid?: number };

/** What sending a launched window behind the user's windows did (window-order.ts). */
export type SendBehind = (pid: number) => Promise<{ moved: number; verified: boolean }>;

/** The note a session's first answer carries when its dedicated window was launched in front of the user's windows (J7). */
export const LAUNCHED_IN_FRONT_NOTE = "The dedicated browser window opened in front of other windows.";
/** The note when the launched window was sent behind the user's windows but that could not be verified (Task 26). */
export const LAUNCHED_MAYBE_IN_FRONT_NOTE = "The dedicated browser window opened and may still be in front of other windows.";

/** How an extension that was away came (or did not come) back. */
export type ConnectOutcome = { backend: Backend } | { reason: NoBrowserReason };

export interface ControlSessionsOptions {
  /**
   * The extension is away: start the user's browser as reads do and wait for its extension (ExtensionBackends.connect).
   * `step` reports progress. Without it, no browser is started.
   */
  startBrowser?: (step: (text: string) => void, signal: AbortSignal) => Promise<ConnectOutcome>;
  /**
   * The dedicated window as a backend, the fallback after the user's browser (Task 20); never with web.browser.use
   * extension. It is asked only once the session holds the dedicated browser (`hold`), so it is not relaunched meanwhile.
   * `{backend, front: true}`: the window was launched visible for this session just now, which puts it in front of the
   * user's windows (a J7 moment the session's events and its first answer record).
   */
  dedicated?: () => DedicatedPick | undefined | Promise<DedicatedPick | undefined>;
  /**
   * Holds the dedicated browser for a session (by its id) while that session may use it (J17: visible, never relaunched);
   * answers the release. A session that does not end up on the dedicated window is released at once.
   */
  hold?: (sessionId: string) => () => void;
  /** The backend of a browser (by its id, a pairing id) while it is connected: a reset reaches it at once (J6). */
  backendOf?: (browserId: string) => Backend | undefined;
  /**
   * Tells of a browser that connected and that no backend in use follows (ExtensionBackends.onConnect): its pending reset,
   * its pop-up list and the page hook's sites reach it too. Answers the function that stops it.
   */
  connections?: (fn: (b: Backend) => void) => () => void;
  /** True while only the dedicated browser is there to use, whatever web.browser.use says (a hub without a screen or a paired extension: that setting is for its PCs). */
  dedicatedOnly?: () => boolean;
  /** The pass hook of a new session (Task 17's WarningPasser); none: no warning is passed. */
  warningPasser?: (s: ControlSession) => WarningPassHook | undefined;
  /**
   * Sends a dedicated window launched in front (`{front: true, pid}`) behind the user's windows without activation
   * (Task 26). Verified: the launch is recorded as sent behind, without the J7 note. Moved but not verified: `front:
   * "unknown"` and a note that it may still be in front. None, nothing moved, or failed: B1's J7 event and note.
   */
  sendBehind?: SendBehind;
}

/**
 * Progress for everyone waiting on one shared start: each step goes to every listener, and one that joins later hears
 * the current step at once.
 */
class Steps {
  private readonly listeners = new Set<(text: string) => void>();
  private last: string | undefined;
  add(fn: ((text: string) => void) | undefined): void {
    if (!fn) return;
    this.listeners.add(fn);
    if (this.last !== undefined) fn(this.last);
  }
  send(text: string): void {
    this.last = text;
    for (const fn of [...this.listeners]) { try { fn(text); } catch { /* a listener's failure is its own */ } }
  }
}

/**
 * Hears a session's end (ControlSessions.onEnded): `daemonStop` when the daemon let it go without ending it (its tabs and
 * ownership stay for the next daemon). A promise is waited for before the end (or the daemon's stop) is done.
 */
export type SessionEndedListener = (s: ControlSession, o: { daemonStop?: true }) => void | Promise<void>;

/** A session that started to end, and the promise its end settles. */
interface Ending { session: ControlSession; wait: Promise<void>; done: () => void }

export class ControlSessions {
  private readonly live = new Map<string, ControlSession>();
  private readonly secrets = new Map<string, ControlSession>();
  private readonly opening = new Map<string, { p: Promise<ControlSession>; steps: Steps }>();
  /** Aborted by close(): a start or a wait for the user's browser ends at once when the daemon stops. */
  private readonly stopping = new AbortController();
  private readonly endings = new Map<string, Ending>();
  /** Records found at `restore` that no session took back yet, by id, with when they were found. */
  private readonly stored = new Map<string, number>();
  private readonly host: SessionHost;
  private readonly timer: NodeJS.Timeout;
  private sweeping: Promise<void> | undefined;
  private closed = false;
  /** The page hook's sites last sent to each backend (JSON); one nothing was sent to yet is sent its list whatever it is. */
  private readonly hookSent = new WeakMap<Backend, string>();
  /** The backends whose page hook sites go out at the end of this turn (several changes at once send one list). */
  private readonly hookDue = new Set<Backend>();
  /** The admin origins last sent to each backend (JSON); one nothing was sent to is sent them only when there are some. */
  private readonly adminSent = new WeakMap<Backend, string>();
  private readonly onConfig = (): void => { this.adminChanged(); this.hooksChanged(); };
  /** A web rule was added or removed: a quiet rule changes the page hook's sites (final review I9). */
  private readonly onRules = (): void => this.hooksChanged();
  /** The backend followed for each browser (by browser id) and how to stop following it: its link-ups are heard here. */
  private readonly watched = new Map<string, { b: Backend; off: () => void }>();
  /** The browsers whose whole pop-up list was sent again in this daemon run (on their first link up). */
  private readonly popupsResent = new Set<string>();
  /** The dedicated browser's hold of each session that uses it (released at its end). */
  private readonly holds = new Map<string, () => void>();
  private readonly offConnections: (() => void) | undefined;
  /**
   * Session starts in progress (I1): while one runs no backend is let go, since it may be the one the start is about to
   * pick (a pop-up sync of a browser that just connected settles in the same turns as the start's wait for it).
   */
  private starts = 0;
  /** The backends let go while a start ran: looked at again once the last start is done. */
  private readonly letGoLater = new Set<Backend>();
  /** Who hears every session's end (onEnded). */
  private readonly endedListeners = new Set<SessionEndedListener>();

  /**
   * `pickBackend`: a connected extension's backend (none: the extension is away). The order of 10.1, local: that, else
   * the user's browser started and its extension waited for (`o.startBrowser`), else the dedicated window (`o.dedicated`,
   * never with web.browser.use extension), else no_browser saying why.
   */
  constructor(private readonly core: ControlCore, private readonly pickBackend: () => Backend | undefined, private readonly o: ControlSessionsOptions = {}) {
    this.host = {
      core,
      ownerOf: (tabId, backend) => this.ownerOf(tabId, backend),
      changed: (s) => this.changed(s),
      grantsChanged: (s) => this.saveGrants(s),
      sharedGrant: (s, g) => [...this.live.values()].some((o) => o !== s && o.live && o.backend.browserId === s.backend.browserId
        && o.allGrants().some((x) => x.origin === g.origin && x.permission === g.permission && (x.browserId ?? s.backend.browserId) === (g.browserId ?? s.backend.browserId))),
      sitesChanged: (s) => this.hookSoon(s.backend),
      ending: (s) => this.onEnding(s),
      ended: (s, grantsLeft) => this.sessionEnded(s, grantsLeft),
    };
    pruneTraces(join(core.paths.logs, "browser-trace"), core.clock.now());
    this.timer = setInterval(() => { void this.sweep(); }, SWEEP_MS);
    this.timer.unref();
    this.offConnections = o.connections?.((b) => this.linkUp(b));
    // browser.block_admin is read each time it is used; its change reaches the browsers that hold a rule for it.
    if (typeof core.config.on === "function") core.config.on("change", this.onConfig);
    // A quiet site rule (or quiet_sites above) takes the site out of the page hook at once, not at the next sites change.
    if (typeof core.webRules?.on === "function") core.webRules.on("changed", this.onRules);
  }

  /**
   * The session of `key`, started when there is none (its backend chosen now, for its whole life). Starting the user's
   * browser waits up to CONNECT_WAIT_MS; the wait is reported on `o.call` and the open answers only once it ended.
   */
  async open(key: SessionKey, o: { call?: Pick<CallHandle, "step"> } = {}): Promise<ControlSession> {
    if (this.closed) throw new SonbalError("unreachable", "the daemon is stopping");
    if (typeof key.client !== "string" || key.client === "" || typeof key.name !== "string" || key.name === "") {
      throw new SonbalError("bad_request", "a browser session needs a client and a name");
    }
    const id = sessionId(key);
    const s = this.live.get(id);
    // A session on a dedicated browser that ended (I1) is ended here: its next call opens the session anew (the backend
    // chosen again: the extension, or a dedicated browser launched again).
    // I1: one whose backend was closed under it (no browser event reaches it any more) is never kept dead either.
    if (s && (isEnded(s.backend) || isClosed(s.backend))) await s.end();
    else if (s) { s.touch(); return s; }
    let entry = this.opening.get(id);
    if (!entry) {
      const steps = new Steps();
      entry = { p: this.start(key, id, steps).finally(() => this.opening.delete(id)), steps };
      this.opening.set(id, entry);
    }
    // A second open of the key joins the first one's start, and hears its progress as well.
    entry.steps.add(o.call ? (text) => o.call!.step(text) : undefined);
    return entry.p;
  }

  private async start(key: SessionKey, id: string, steps: Steps): Promise<ControlSession> {
    this.starts++;
    try {
      return await this.startNow(key, id, steps);
    } finally {
      if (--this.starts === 0) for (const b of [...this.letGoLater]) { this.letGoLater.delete(b); this.letGo(b); }
    }
  }

  private async startNow(key: SessionKey, id: string, steps: Steps): Promise<ControlSession> {
    // A session of the same key still ending finishes first: its end must not drop the new session's record.
    await this.endings.get(id)?.wait;
    if (this.closed) throw new SonbalError("unreachable", "the daemon is stopping");
    let { backend, front, pid, otherProfile } = await this.chooseBackend(steps, id);
    // Task 26: a window launched in front goes behind the user's windows at once, before anything else waits.
    const behind = front && pid !== undefined && this.o.sendBehind ? await this.trySendBehind(pid) : undefined;
    if (isClosed(backend)) {
      // Closed before it was picked: the pool makes a new one for the same connection.
      const again = this.pickBackend();
      if (again && !isClosed(again) && again.browserId === backend.browserId) backend = again;
      else if (again) this.letGo(again);
    }
    if (this.closed) { this.letGo(backend); this.unhold(id); throw new SonbalError("unreachable", "the daemon is stopping"); }
    this.watch(backend);
    const s = new ControlSession(key, backend, this.host, { grants: this.readGrants(id) });
    // J7: launching the dedicated window visible put it above the user's windows (it does not take the keyboard focus).
    // That is recorded like a pass's front: true, and the session's next answer says so once. Sent behind them again
    // (Task 26, verified), it is recorded as such and needs no note; moved but not verified, it may still be in front.
    if (behind?.verified) s.report("window.launched", { window: "dedicated", front: false, sent_behind: true });
    else if (behind && behind.moved > 0) {
      s.report("window.launched", { window: "dedicated", front: "unknown" });
      s.addNote(LAUNCHED_MAYBE_IN_FRONT_NOTE);
    } else if (front) {
      s.report("window.launched", { window: "dedicated", front: true });
      s.addNote(LAUNCHED_IN_FRONT_NOTE);
    }
    if (otherProfile) s.addNote(OTHER_PROFILE_NOTE);
    const pass = this.o.warningPasser?.(s);
    if (pass) s.warningPass = pass;
    this.live.set(id, s);
    this.secrets.set(s.secret, s);
    // I1: a dedicated browser that ended before it was followed (between dedicated() and watch) lets go of the hold now.
    if (isEnded(backend)) this.unhold(id);
    this.stored.delete(id);
    const r = this.readRecord(id, key);
    if (r) await s.reclaim(r).catch((e: unknown) => this.core.log.warn(`browser session ${id}: taking its tabs back failed: ${errorText(e)}`));
    await this.changed(s);
    return s;
  }

  /** The sites Sonbal allowed pop-ups on, per browser id (`<all_urls>` for every site), kept in kv across restarts (J6). */
  popupSites(): Record<string, string[]> { return popupLists(this.core.kv); }

  /**
   * `browser popups reset` (J6): in every browser Sonbal allowed pop-ups in, every pattern its extension set goes back to
   * the browser's own setting; a connected browser at once, any other when it next connects. A setting the user made is
   * not touched.
   */
  async resetPopups(): Promise<PopupReset> {
    const picked = new Set<Backend>();
    try {
      return await resetAllPopups(this.core.kv, (id) => {
        const b = this.connectedBackend(id);
        if (b && ![...this.live.values()].some((s) => s.backend === b)) picked.add(b);
        return b;
      });
    } finally {
      for (const b of picked) this.letGo(b);
    }
  }

  /** The connected backend of a browser: one followed here, else the pool's, else the preferred one when it is that browser. */
  private connectedBackend(browserId: string): Backend | undefined {
    const w = this.watched.get(browserId)?.b;
    if (w?.connected()) return w;
    const b = this.o.backendOf?.(browserId);
    if (b?.connected()) return b;
    const p = this.pickBackend();
    if (p?.browserId === browserId && p.connected()) return p;
    if (p) this.letGo(p);
    return undefined;
  }

  private popupsOf(b: Backend): PopupSites {
    return new PopupSites(this.core.kv, () => b, () => this.core.config.get().browser);
  }

  /**
   * Follows a backend's link (one per browser: a newer backend of the same browser replaces the older), and treats its
   * being there now as a link-up: the first one of a daemon run sends the browser its whole pop-up list again.
   */
  private watch(b: Backend): void {
    const w = this.watched.get(b.browserId);
    if (w?.b === b) return;
    w?.off();
    const off = b.on((e) => {
      if (e.kind !== "link") return;
      if (e.up) this.linkUp(b);
      // I1: the dedicated browser ended. Its sessions let go of it (reads launch as they normally do again); their tabs
      // were told closed by the backend, and their calls fail with why until the next open starts them anew.
      else if (isEnded(b)) for (const s of [...this.live.values()]) if (s.backend === b) this.unhold(s.id);
    });
    this.watched.set(b.browserId, { b, off });
    if (b.connected()) this.syncPopups(b);
  }

  /**
   * A browser's link came up (a backend followed here, or one ExtensionBackends made for a connection): a reset that waited
   * is applied and pending pop-up entries are sent (the whole list once per daemon run), and the page hook's current sites
   * are sent again, `[]` included: the extension clears its registration at every welcome. A backend no session uses is
   * let go afterwards.
   */
  linkUp(b: Backend): void {
    if (this.closed) return;
    const known = this.watched.get(b.browserId)?.b === b;
    if (!known) this.watch(b);
    else this.syncPopups(b);
    this.hookSent.delete(b);
    this.sendHook(b);
    // The extension forgets the admin origins at every welcome: they are sent again, none included.
    this.adminSent.delete(b);
    this.sendAdmin(b);
  }

  private syncPopups(b: Backend): void {
    if (b.caps.popups !== "per_site") return;
    const all = !this.popupsResent.has(b.browserId);
    this.popupsResent.add(b.browserId);
    void this.popupsOf(b).sync({ all })
      .catch((e: unknown) => {
        if (all) this.popupsResent.delete(b.browserId);
        this.core.log.warn(`could not give the browser its pop-up permission list (${errorText(e)}); it is sent again at its next link up`);
      })
      .finally(() => this.letGo(b));
  }

  /**
   * The page hook (6.5) runs on the sites the live sessions of a browser work on (`browser.page_hook: work_sites`), on
   * none with `off`. A change is sent at the end of the turn and a list the backend already has is not sent again; after
   * a link-up `linkUp` sends it whatever it is.
   */
  private hookSoon(b: Backend): void {
    if (this.hookDue.has(b)) return;
    this.hookDue.add(b);
    queueMicrotask(() => { this.hookDue.delete(b); this.sendHook(b); this.sendAdmin(b); });
  }

  /**
   * Tells a browser which origins its control tabs may not open (browser.block_admin, 9.4); a list it has already is not sent
   * again, and an empty one is sent only to a browser that was told a list before.
   */
  private sendAdmin(b: Backend): void {
    if (!b.adminBlock) return;
    const origins = [...blockedAdminOrigins(this.core)].sort();
    const key = JSON.stringify(origins);
    const had = this.adminSent.get(b);
    if (had === undefined ? origins.length === 0 : had === key) return;
    this.adminSent.set(b, key);
    b.adminBlock(origins).catch((e: unknown) => {
      // Sent again with the next change or link-up.
      if (this.adminSent.get(b) === key) this.adminSent.delete(b);
      this.core.log.warn(`could not tell the browser which origins control may not open (${errorText(e)})`);
    });
  }

  /** browser.block_admin changed: every live session's tabs and every browser followed get what the setting says now. */
  private adminChanged(): void {
    if (this.closed) return;
    const backends = new Set<Backend>([...this.watched.values()].map((w) => w.b));
    for (const s of this.live.values()) {
      if (!s.live) continue;
      backends.add(s.backend);
      s.syncAdmin();
    }
    for (const b of backends) this.sendAdmin(b);
  }

  /** quiet_sites, page_hook or a site rule changed: every browser followed or used gets its page hook sites worked out again. */
  private hooksChanged(): void {
    if (this.closed) return;
    const backends = new Set<Backend>([...this.watched.values()].map((w) => w.b));
    for (const s of this.live.values()) if (s.live) backends.add(s.backend);
    for (const b of backends) this.hookSoon(b);
  }

  private hookSites(b: Backend): string[] {
    if (this.core.config.get().browser.page_hook !== "work_sites") return [];
    const sites = new Set<string>();
    // Quiet mode (B4): a site that holds a quiet host (quiet_sites, a site rule, a quiet tab) or belongs to a quiet session gets no page hook.
    const quiet = this.core.config.get().browser.quiet_sites;
    const ruleHosts = this.core.webRules.quietHosts();
    const ruleQuiet = (site: string): boolean => {
      if (siteHasQuietHost(site, ruleHosts)) return true;
      try { return this.core.webRules.matchBrowser(new URL(site.includes("://") ? site : `https://${site}/`))?.rule.browser?.quiet === true; } catch { return false; }
    };
    const onB = [...this.live.values()].filter((s) => s.live && s.backend === b);
    // The hook is per browser, not per session: a site a session is quiet on stays out whoever else visits it (final review M4).
    const sessionQuiet = (site: string): boolean => onB.some((s) => s.sites().includes(site) && s.quietSite(site));
    for (const s of onB) {
      for (const site of s.sites()) if (!siteHasQuietHost(site, quiet) && !ruleQuiet(site) && !sessionQuiet(site)) sites.add(site);
    }
    return [...sites].sort();
  }

  private sendHook(b: Backend): void {
    if (!b.caps.pageHook) return;
    const sites = this.hookSites(b);
    const key = JSON.stringify(sites);
    if (this.hookSent.get(b) === key) return;
    this.hookSent.set(b, key);
    b.hookSites(sites).catch((e: unknown) => {
      // Sent again with the next change or link-up.
      if (this.hookSent.get(b) === key) this.hookSent.delete(b);
      this.core.log.warn(`could not tell the browser the page hook's sites (${errorText(e)})`);
    });
  }

  /** Task 26: sends the launched window `pid` behind the user's windows; a failure is undefined. */
  private async trySendBehind(pid: number): Promise<{ moved: number; verified: boolean } | undefined> {
    try {
      const r = await this.o.sendBehind!(pid);
      if (!r.verified) this.core.log.info(`the dedicated window may still be in front of other windows: sending it behind them was not verified (${r.moved} moved)`);
      return r;
    } catch (e) {
      this.core.log.warn(`could not send the dedicated window behind other windows (${errorText(e)})`);
      return undefined;
    }
  }

  /** When a paired browser's extension was last waited for in vain. */
  private lateAt: number | undefined;

  /** 10.1, local: a connected extension, else the user's browser started (as reads do), else the dedicated window. */
  private async chooseBackend(steps: Steps, id: string): Promise<{ backend: Backend; front: boolean; pid?: number; otherProfile?: true }> {
    const use = this.o.dedicatedOnly?.() ? "dedicated" : this.core.config.get().web.browser.use;
    let reason: NoBrowserReason = NO_BROWSER.notConnected;
    if (use !== "dedicated") {
      const now = this.pickBackend();
      if (now) return { backend: now, front: false };
      if (this.o.startBrowser) {
        const r = await this.o.startBrowser((text) => steps.send(text), this.stopping.signal);
        if (this.closed) {
          // The daemon stopped during the wait: a backend that came just then is not kept.
          if ("backend" in r) this.letGo(r.backend);
          throw new SonbalError("unreachable", "the daemon is stopping");
        }
        if ("backend" in r) return { backend: r.backend, front: false };
        reason = r.reason;
        if (reason.late && use !== "extension") {
          const before = this.lateAt; this.lateAt = this.core.clock.now();
          if (before === undefined || this.lateAt - before > LATE_MEMORY_MS) throw noBrowser(late(reason));
        }
      }
    } else reason = NO_BROWSER.dedicated;
    if (use !== "extension" && this.o.dedicated) {
      // The session holds the dedicated browser before it is asked for, so nothing relaunches it in between (J17).
      const release = this.o.hold?.(id);
      let fallback: DedicatedPick | undefined;
      try {
        fallback = await this.o.dedicated();
      } catch (e) {
        release?.();
        throw e;
      }
      if (fallback) {
        if (release) { this.holds.get(id)?.(); this.holds.set(id, release); }
        const other = reason.late ? { otherProfile: true as const } : {};
        return isPick(fallback)
          ? { backend: fallback.backend, front: fallback.front, ...(fallback.pid !== undefined ? { pid: fallback.pid } : {}), ...other }
          : { backend: fallback, front: false, ...other };
      }
      release?.();
    }
    throw noBrowser(reason);
  }

  /** Lets go of the dedicated browser's hold of a session (its end, or a start that failed). */
  private unhold(id: string): void {
    const release = this.holds.get(id);
    this.holds.delete(id);
    release?.();
  }

  /**
   * Calls `l` at every end of a session (P2): `end()` and the idle sweep (SessionHost.ended), and the daemon's stop
   * (`close`, with `daemonStop`) for each session it lets go. `browser restart --relay` is not an end: it closes the
   * clients only. Answers the function that stops it.
   */
  onEnded(l: SessionEndedListener): () => void {
    this.endedListeners.add(l);
    return () => { this.endedListeners.delete(l); };
  }

  /** Tells every listener of a session's end; one that fails is logged and never keeps the others from hearing it. */
  private async tellEnded(s: ControlSession, o: { daemonStop?: true }): Promise<void> {
    await Promise.all([...this.endedListeners].map(async (l) => {
      try { await l(s, o); } catch (e) { this.core.log.warn(`browser session ${s.id}: a listener of its end failed: ${errorText(e)}`); }
    }));
  }

  get(key: SessionKey): ControlSession | undefined { return this.live.get(sessionId(key)); }

  /** The session a gate secret opens. A hash lookup: the gate confirms the match in constant time. */
  bySecret(secret: string): ControlSession | undefined { return this.secrets.get(secret); }

  list(): ControlSession[] { return [...this.live.values()]; }

  /**
   * The session holding `tabId` in `backend`'s browser (tab ids are per browser): a live one, else one that is ending,
   * whose tabs are its own until its end has closed or let go of them.
   */
  ownerOf(tabId: number, backend: Backend): ControlSession | undefined {
    for (const s of this.live.values()) if (s.live && s.backend === backend && s.owns(tabId)) return s;
    for (const { session: s } of this.endings.values()) if (s.backend === backend && s.owns(tabId)) return s;
    return undefined;
  }

  /**
   * At daemon start: notes the sessions kept in kv (a damaged file is repaired and reported as it is read: restored from
   * its .bak, or reset, and then nothing is reclaimed). Their tabs are taken back when the same key opens again.
   */
  async restore(): Promise<void> {
    const now = this.core.clock.now();
    for (const k of this.core.kv.keys(KV_NS)) {
      const m = /^(?:session|grants):([0-9a-f]{12})$/.exec(k);
      if (m && !this.live.has(m[1]!)) this.stored.set(m[1]!, now);
    }
  }

  /** The ids of the sessions kept from an earlier run that no live session has taken back (daemon start). */
  storedIds(): string[] { return [...this.stored.keys()]; }

  /** Ends the sessions idle for SESSION_IDLE_MS and drops the kept records nobody took back in that time. */
  sweep(): Promise<void> {
    this.sweeping ??= this.sweepOnce().finally(() => { this.sweeping = undefined; });
    return this.sweeping;
  }

  private async sweepOnce(): Promise<void> {
    const now = this.core.clock.now();
    for (const s of [...this.live.values()]) {
      // Undefined: a client on the session's own secret is connected, so the session is in use (m3).
      const since = s.idleSince();
      if (since !== undefined && now - since >= SESSION_IDLE_MS) await s.end();
    }
    for (const [id, at] of [...this.stored]) {
      if (now - at < SESSION_IDLE_MS || this.live.has(id) || this.opening.has(id)) continue;
      await this.expireStored(id).catch((e: unknown) => this.core.log.warn(`browser session ${id}: dropping its kept record failed: ${errorText(e)}`));
    }
  }

  /**
   * A kept record nobody took back: the permissions it granted are put back, each in the browser it was granted in, once
   * that browser is connected; then it goes. P2: a dedicated browser's grants are dropped (its profile is Sonbal's own),
   * and no grant is ever put back in another browser.
   */
  private async expireStored(id: string): Promise<void> {
    const kept = this.readGrants(id);
    const grants = kept.filter((g) => !isDedicatedBrowserId(g.browserId));
    if (grants.length > 0) {
      const left: PermissionGrant[] = [];
      for (const bid of [...new Set(grants.map((g) => g.browserId))]) {
        const mine = grants.filter((g) => g.browserId === bid);
        // A grant from before grants named their browser: the browser in use now, as before.
        const b = bid === undefined ? this.pickBackend() : this.connectedBackend(bid);
        if (!b) {
          // Tried again at the next sweep, for GRANT_KEEP_MS since the browser was first found away (N4); then dropped.
          const now = this.core.clock.now();
          const away = mine.filter((g) => g.awaySince === undefined || now - g.awaySince < GRANT_KEEP_MS);
          const gone = mine.length - away.length;
          if (gone > 0) this.core.log.warn(`browser session ${id}: ${gone} permission grant(s) of a browser that has not come back in ${GRANT_KEEP_MS / 86_400_000} days were dropped without being put back`);
          left.push(...away.map((g) => ({ ...g, awaySince: g.awaySince ?? now })));
          continue;
        }
        try { left.push(...await restorePermissions(b, mine)); } finally { this.letGo(b); }
      }
      if (left.length > 0) {
        // Every grant whose browser is there was tried; the rest stay for the next sweep (with when their browser was away).
        if (JSON.stringify(left) !== JSON.stringify(kept)) await this.core.kv.set(KV_NS, grantsKey(id), JSON.stringify(left));
        return;
      }
    }
    await this.closeLeft(id).catch((e: unknown) => this.core.log.warn(`browser session ${id}: closing the tabs it left failed: ${errorText(e)}`));
    this.stored.delete(id);
    await this.core.kv.delete(KV_NS, recordKey(id));
    await this.core.kv.delete(KV_NS, grantsKey(id));
  }

  /**
   * Closes the tabs an unclaimed session had opened, as its own end would have: they stayed in the user's browser, a window
   * for each session a restart had cut off. Only a tab that is still the one recorded (its target id too: a browser that
   * restarted gives old ids to other tabs) and that no session holds; the user's own (`taken`) are left alone.
   */
  private async closeLeft(id: string): Promise<void> {
    const text = this.core.kv.get(KV_NS, recordKey(id));
    const own = (text === undefined ? undefined : parseRecord(text))?.tabs.filter((t) => t.how !== "taken") ?? [];
    if (own.length === 0) return;
    const b = this.pickBackend();
    if (b === undefined) return;
    try {
      const now = await b.tabs({ all: true });
      for (const o of own) {
        if (now.some((t) => t.tabId === o.tabId && t.targetId === o.targetId) && this.ownerOf(o.tabId, b) === undefined) await b.closeTab(o.tabId).catch(() => undefined);
      }
    } finally { this.letGo(b); }
  }

  /**
   * `browser restart` (design 5 6.8): `relay` closes every gate client (the sessions, their secrets and tabs stay, so a client
   * connects again to the same address); `extension` tells each browser's extension to reload and waits for it to connect
   * again (at most `waitMs`), after which the sessions have checked their tabs and attached them again. Neither is a
   * restart of the other; with neither, the relay is restarted. Refused (bad_request) while a session's call runs, unless
   * `force`: the restart would cut its work off.
   */
  async restart(o: { relay?: boolean; extension?: boolean; force?: boolean; waitMs?: number } = {}): Promise<{ relay?: { clients: number }; extension?: { told: number; reconnected: number } }> {
    if (this.closed) throw new SonbalError("unreachable", "the daemon is stopping");
    const sessions = [...this.live.values()].filter((s) => s.live);
    if (o.force !== true) {
      for (const s of sessions) {
        const running = this.core.queue.pending(`control|${s.id}`).running;
        if (!running) continue;
        throw new SonbalError("bad_request", `session ${s.key.name} has a call running (${running.label ?? "a call"}); use --force`, {
          next_steps: ["Wait for the call to end (`status` shows it), or restart anyway with --force: the call fails."],
        });
      }
    }
    const out: { relay?: { clients: number }; extension?: { told: number; reconnected: number } } = {};
    if (o.relay === true || o.extension !== true) {
      let clients = 0;
      for (const s of sessions) clients += s.closeClients("the gate was restarted (browser restart --relay)");
      out.relay = { clients };
    }
    if (o.extension === true) {
      const waitMs = o.waitMs ?? RELOAD_WAIT_MS;
      const backends = [...new Set(sessions.map((s) => s.backend))].filter((b) => b.reloadExtension);
      let told = 0;
      const back = await Promise.all(backends.map(async (b) => {
        // Listening before the reload is sent: a quick reconnect must not be missed.
        let up!: () => void;
        const reconnected = new Promise<boolean>((resolve) => { up = () => resolve(true); });
        const off = b.on((e) => { if (e.kind === "link" && e.up) up(); });
        let timer: NodeJS.Timeout | undefined;
        try {
          if (!b.reloadExtension!()) return false;
          told++;
          const came = await Promise.race([reconnected, new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(false), waitMs); timer.unref(); })]);
          // Each session has started to check its tabs by now (its own hear of the link-up came first): wait for the check.
          if (came) await Promise.all(sessions.filter((s) => s.backend === b).map((s) => s.checked()));
          return came;
        } finally {
          if (timer) clearTimeout(timer);
          off();
        }
      }));
      out.extension = { told, reconnected: back.filter(Boolean).length };
    }
    return out;
  }

  /** The daemon stops: every client is closed and every secret dropped; tabs and ownership (in kv) stay as they are. */
  async close(): Promise<void> {
    this.closed = true;
    this.stopping.abort();
    clearInterval(this.timer);
    this.offConnections?.();
    if (typeof this.core.config.off === "function") this.core.config.off("change", this.onConfig);
    if (typeof this.core.webRules?.off === "function") this.core.webRules.off("changed", this.onRules);
    for (const w of this.watched.values()) w.off();
    this.watched.clear();
    await Promise.allSettled([...this.opening.values()].map((e) => e.p));
    await Promise.allSettled([...this.endings.values()].map((e) => e.wait));
    const backends = new Set<Backend>();
    const left = [...this.live.values()];
    for (const s of left) { s.detachFromDaemon(); backends.add(s.backend); }
    // P2: what lives with a session (its engines) goes with the daemon too.
    await Promise.all(left.map((s) => this.tellEnded(s, { daemonStop: true })));
    this.live.clear();
    this.secrets.clear();
    this.stored.clear();
    for (const b of backends) close(b);
    for (const id of [...this.holds.keys()]) this.unhold(id);
  }

  private readRecord(id: string, key: SessionKey): SessionRecord | undefined {
    const text = this.core.kv.get(KV_NS, recordKey(id));
    const r = text === undefined ? undefined : parseRecord(text);
    return r && r.client === key.client && r.name === key.name ? r : undefined;
  }

  private readGrants(id: string): PermissionGrant[] {
    const text = this.core.kv.get(KV_NS, grantsKey(id));
    return text === undefined ? [] : parseGrants(text);
  }

  /** Writes the session's ownership (a live session only) and tells its browser every session it has. */
  private async changed(s: ControlSession): Promise<void> {
    if (s.live) {
      await this.core.kv.set(KV_NS, recordKey(s.id), JSON.stringify(s.record()))
        .catch((e: unknown) => this.core.log.warn(`browser session ${s.id}: saving its tabs failed (they are not taken back after a restart): ${errorText(e)}`));
    }
    this.push(s.backend);
  }

  private async saveGrants(s: ControlSession): Promise<void> {
    if (!s.live) return;
    // N1: every browser's grants (the emulation's view is this browser's only).
    const list = s.allGrants();
    if (list.length === 0) await this.core.kv.delete(KV_NS, grantsKey(s.id));
    else await this.core.kv.set(KV_NS, grantsKey(s.id), JSON.stringify(list));
  }

  /**
   * F24/F23: the whole list of the backend's sessions, with the dialog answers for while the daemon is away. While a
   * session checks its tabs after a link-up, nothing is pushed: the last one to finish pushes the checked list.
   */
  private push(b: Backend): void {
    if ([...this.live.values()].some((s) => s.live && s.backend === b && s.verifying)) return;
    const list = [...this.live.values()].filter((s) => s.live && s.backend === b)
      .map((s) => ({ sessionId: s.id, label: s.label, tabs: s.ownedTabs().map((t) => t.tabId) }));
    b.pushSessions(list, dialogAnswers(this.core.config.get().browser.dialogs));
  }

  private onEnding(s: ControlSession): void {
    if (this.secrets.get(s.secret) === s) this.secrets.delete(s.secret);
    if (this.live.get(s.id) === s) this.live.delete(s.id);
    let done!: () => void;
    const wait = new Promise<void>((resolve) => { done = resolve; });
    this.endings.set(s.id, { session: s, wait, done });
  }

  private async sessionEnded(s: ControlSession, grantsLeft: PermissionGrant[]): Promise<void> {
    const warn = (what: string) => (e: unknown): void => this.core.log.warn(`browser session ${s.id}: ${what} failed: ${errorText(e)}`);
    try {
      // First: what lives with the session (its engines) goes before its end is done.
      await this.tellEnded(s, {});
      await this.core.kv.delete(KV_NS, recordKey(s.id)).catch(warn("removing its record"));
      if (grantsLeft.length === 0) await this.core.kv.delete(KV_NS, grantsKey(s.id)).catch(warn("removing its grants"));
      else {
        // The permissions that could not be put back stay, and the next sweep tries them again (once a browser answers).
        await this.core.kv.set(KV_NS, grantsKey(s.id), JSON.stringify(grantsLeft)).catch(warn("keeping its grants to put back"));
        this.stored.set(s.id, this.core.clock.now() - SESSION_IDLE_MS);
      }
      this.push(s.backend);
      // The page hook leaves the ended session's sites, and every site once the browser's last session is gone.
      this.sendHook(s.backend);
      this.letGo(s.backend);
    } finally {
      // The dedicated browser may be relaunched again once no session holds it.
      if (!this.live.has(s.id)) this.unhold(s.id);
      const e = this.endings.get(s.id);
      if (e?.session === s) { this.endings.delete(s.id); e.done(); }
    }
  }

  /** A backend no session uses any more is closed (an ExtensionBackend stops following the hub). */
  private letGo(b: Backend): void {
    if ([...this.live.values()].some((s) => s.backend === b)) return;
    if (this.starts > 0 && !this.closed) { this.letGoLater.add(b); return; }
    close(b);
  }
}

const close = (b: Backend): void => { (b as { close?: () => void }).close?.(); };
/** A backend that was closed (it follows its browser no more): whoever hands backends out makes a new one. */
const isClosed = (b: Backend): boolean => (b as { closed?: boolean }).closed === true;
/** A backend whose browser has ended for good (the dedicated browser's pipe closed). */
const isEnded = (b: Backend): boolean => (b as { ended?: boolean }).ended === true;

/** What the pool uses of the hub. */
export type ExtensionPoolHub = ExtensionHubLike & ReaderHubLike & Pick<ExtensionHub, "pick">;

/**
 * One ExtensionBackend per paired browser, shared by all its sessions (the extension takes the whole session list at
 * once); a closed one is replaced by a new one the next time it is asked for.
 */
export class ExtensionBackends {
  private readonly byPairing = new Map<string, ExtensionBackend>();
  /** The one start-and-wait in progress, and its progress: sessions opening together share both. */
  private connecting: { p: Promise<ConnectOutcome>; steps: Steps } | undefined;

  /** `o.launch`: the core's launcher (core.launchUserBrowser), shared with reads; without it nothing is started. */
  constructor(private readonly hub: ExtensionPoolHub, private readonly core: Pick<Core, "config" | "log">, private readonly o: { launch?: LaunchIfNeeded } = {}) {}

  /**
   * The extension is away: its browser is started as a read starts it (the same launcher, so one start is shared and a
   * start is not repeated within CONNECT_WAIT_MS), and its extension is waited for up to CONNECT_WAIT_MS. With
   * web.browser.launch false nothing is started, but a browser that is already running is still waited for (its extension
   * may be about to connect); no running browser is an immediate answer. Sessions opening at the same time share one wait.
   */
  connect(step: (text: string) => void, signal?: AbortSignal): Promise<ConnectOutcome> {
    const now = this.pick();
    if (now) return Promise.resolve({ backend: now });
    if (!this.connecting) {
      const steps = new Steps();
      const job = { p: this.startAndWait(steps, signal).finally(() => { if (this.connecting === job) this.connecting = undefined; }), steps };
      this.connecting = job;
    }
    this.connecting.steps.add(step);
    return this.connecting.p;
  }

  /**
   * As a read's connect (renderer.ts): with web.browser.launch true the browser is started (or its recent start reused)
   * and its extension waited for; with it false only a running browser is waited for (its extension may be reloading).
   * The progress step is sent only when a start or a wait happens. `signal` (the daemon stops) ends both at once.
   */
  private async startAndWait(steps: Steps, signal?: AbortSignal): Promise<ConnectOutcome> {
    const pairing = preferredPairing(this.hub.pairings);
    if (!pairing) return { reason: this.hub.pending().length > 0 ? NO_BROWSER.pending : NO_BROWSER.notInstalled };
    const launching = this.core.config.get().web.browser.launch;
    if (launching) steps.send(`starting your browser (up to ${secs(CONNECT_WAIT_MS)})`);
    let launch = { started: false, running: false };
    if (this.o.launch) {
      try { launch = await this.o.launch(pairing, signal); } catch (e) {
        this.core.log.warn(`starting the browser of the extension (${pairing.name}) failed: ${errorText(e)}`);
      }
    }
    if (signal?.aborted) return { reason: NO_BROWSER.stopped };
    if (!launching) {
      if (!launch.running) return { reason: NO_BROWSER.notLaunched };
      steps.send(`waiting for your browser's extension to connect (up to ${secs(CONNECT_WAIT_MS)})`);
    } else if (!launch.started && !launch.running) return { reason: NO_BROWSER.notFound };
    const conn = await this.hub.waitForConnection(CONNECT_WAIT_MS, signal);
    // A connection that came is handed over even when the daemon stops now: its taker closes it.
    const backend = conn ? this.pick() : undefined;
    if (backend) { this.hub.noteWait?.(pairing.id, launch.started, true); return { backend }; }
    if (signal?.aborted) return { reason: NO_BROWSER.stopped };
    this.hub.noteWait?.(pairing.id, launch.started, false);
    return { reason: launching ? NO_BROWSER.timedOut(launch.started) : NO_BROWSER.runningNotConnected };
  }

  pick(): Backend | undefined {
    const conn: Connection | undefined = this.hub.pick();
    return conn ? this.forConnection(conn) : undefined;
  }

  /** The backend of a browser (by its pairing id) while its extension is connected, else none. */
  backendOf(browserId: string): Backend | undefined {
    const conn = this.hub.connected().find((c) => c.pairing.id === browserId);
    return conn ? this.forConnection(conn) : undefined;
  }

  /**
   * Tells `fn` of each browser that connects while no backend follows it (none was made, or the one made was closed when
   * its last session ended): a followed backend reports its own link-up. Told after the hub's status round, so a listener
   * the new backend adds does not hear the same connect again. Answers the function that stops it.
   */
  onConnect(fn: (b: Backend) => void): () => void {
    return this.hub.onStatus((s) => {
      if (s.type !== "connected") return;
      const known = this.byPairing.get(s.connection.pairing.id);
      if (known && !known.closed) return;
      const b = this.forConnection(s.connection);
      queueMicrotask(() => fn(b));
    });
  }

  private forConnection(conn: Connection): ExtensionBackend {
    const known = this.byPairing.get(conn.pairing.id);
    if (known && !known.closed) return known;
    // The sessions push after they checked their tabs at a link-up; a replay of the last list could name replaced tabs.
    const b = new ExtensionBackend(this.hub, conn, { log: this.core.log, replayOnLinkUp: false });
    this.byPairing.set(conn.pairing.id, b);
    return b;
  }
}

const isPick = (p: DedicatedPick): p is { backend: Backend; front: boolean; pid?: number } => "backend" in p && typeof (p as { front?: unknown }).front === "boolean";

/**
 * The HSTS probe of control tabs' certificate passes: hstsHost under the same guards as a direct read, with
 * browser.cert_pass read at each probe (strict: a probe that could not tell counts as HSTS, RB12).
 */
export function controlHsts(core: Pick<Core, "isPrivateHost" | "selfOrigins" | "config">): (url: URL) => Promise<HstsResult> {
  return (url) => {
    const cfg = core.config.get();
    return hstsHost(url, {
      isPrivateHost: (h) => core.isPrivateHost(h),
      adminError: (u) => adminPageRefusal(core.selfOrigins, u, "browser control", "browser.block_admin"),
      denyPrivate: cfg.network.private_addresses === "deny",
    }, undefined, { strict: cfg.browser.cert_pass === "strict" });
  };
}

/**
 * Starts the gate and the sessions, the same on a PC and on a hub: the extension pool first, the dedicated browser after it
 * (headless on a machine without a screen). What there is to use decides (browserAvailable), not the mode. None only when
 * the browser's own OS user (the :browser image) cannot be given its folder. The gate listens on loopback (10.4).
 */
export async function startControl(core: Core): Promise<Control | undefined> {
  const prepared = prepareSharedBrowser(core);
  if (prepared !== undefined) { core.log.warn(prepared); return undefined; }
  const pool = new ExtensionBackends(core.extension, core, { launch: core.launchUserBrowser });
  const sessions = new ControlSessions(core, () => pool.pick(), {
    // The dedicated window (Task 20, J17): held by the session first, then shown and driven over its pipe.
    hold: (id) => dedicatedSession(core).hold(id),
    dedicated: () => dedicatedBackend(core),
    dedicatedOnly: () => core.nodeJobs !== undefined && !hasScreen() && !core.extension.paired(),
    // A window launched for a session goes behind the user's windows (Task 26, Windows).
    sendBehind: (pid) => sendBehind(pid),
    startBrowser: (step, signal) => pool.connect(step, signal),
    backendOf: (id) => pool.backendOf(id),
    connections: (fn) => pool.onConnect(fn),
    // A backend that can pass Chrome's HTTPS-First and certificate warnings gets W6's pass (Task 17, RB1).
    warningPasser: (s) => (s.backend.passWarning ? new WarningPasser(s, { hsts: controlHsts(core) }) : undefined),
  });
  const gate = new CdpGate(core, (s) => sessions.bySecret(s));
  await sessions.restore();
  await gate.listen();
  // The reads reach the dedicated browser through this gate's reader scope from its next launch on.
  dedicatedSession(core).useGate(gate);
  return makeControl(core, gate, sessions);
}

/** Where the browser runs as another user (the :browser image): shares the profile folder with that user's group. Answers a problem as text. */
function prepareSharedBrowser(core: Core): string | undefined {
  const user = process.env[RUN_AS_ENV];
  if (!user) return undefined;
  // The daemon set umask 077 at its start (restrictUmask): the browser's user reaches only the shared browser folder.
  try { prepareSharedProfile(dirname(core.paths.browserProfile), user); return undefined; } catch (e) {
    return `this machine's browser is off: ${errorText(e)}`;
  }
}

/**
 * The dedicated window as a session's backend: the browser shown (relaunched visible once when it ran headless; under
 * deny behind the reads' egress filter, as browser_open), then its PipeBackend. None without a browser.
 */
async function dedicatedBackend(core: Core): Promise<DedicatedPick | undefined> {
  const s = dedicatedSession(core);
  if (!s.hasBrowser()) return undefined;
  const before = s.running;
  const r = core.config.get().network.private_addresses === "deny" ? localRenderer(core) : undefined;
  if (r) await r.withEgress((proxy) => s.get({ visible: true, proxy }));
  else await s.get({ visible: true });
  const after = s.running;
  // A window launched now (none ran, or a headless one was replaced) comes up above the user's windows (J7, Task 1).
  const front = hasScreen() && after !== undefined && after.visible && (before === undefined || before.pid !== after.pid || !before.visible);
  const backend = await s.controlBackend();
  return backend ? { backend, front, ...(front ? { pid: after.pid } : {}) } : undefined;
}
