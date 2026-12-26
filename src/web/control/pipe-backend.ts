// The dedicated window as a Backend (B1 Task 20, design 5 10.3, J17): browser control in Sonbal's own browser when the
// user's extension is away. The daemon holds the browser's DevTools pipe; this backend drives the targets browser control
// owns over it (each tab is a page target with a numeric id, unique for the browser's run) and claims them
// (TargetClaims), so the reader scope of the gate never shows them to a read. New pop-ups of owned tabs are followed
// through browser-level auto-attach (they wait for the debugger, are armed, then run); every other target the browser
// attaches that way is let go at once. Pop-ups are let through by the browser's launch flag (no per-site list), and
// HTTPS-First never shows (the launch switches it off).
//
// Certificates (6.2, Task 20 ruling I2): each owned tab decides its own certificate errors (Security.
// setOverrideCertificateErrors; measured to work on the installed Chrome 158). An error is let through only for a host
// whose warning was passed in that tab and only for a passable code (cert-pass.ts certificateAction); every other error
// is cancelled and reported as the warning it is (`nav_error`, plus a `warning` report for a passable one of a daemon
// navigation's own address or of an address its main frame was redirected to, as the main frame's own Network events
// show), so the guards and the warning passer decide as for the user's browser. A client cannot change this (its
// Security certificate commands are refused by every session's pipeline, and here too).
//
// A Chrome without Security.setOverrideCertificateErrors (it is deprecated; -32601): the browser is marked, the log
// says so once, and the tabs attach without it. Chrome then shows its own certificate warnings, which are reported as
// before and never passed (passesOff). There is no fallback to Security.setIgnoreCertificateErrors: it would let every
// host of the browser through (B1 ruling I2).
import { createHash } from "node:crypto";
import { BRAND } from "../../brand.js";
import { readSystemClipboard, writeSystemClipboard, type ClipboardContent } from "../../core/clipboard.js";
import { SonbalError } from "../../core/types.js";
import { certificateAction } from "../browser/cert-pass.js";
import { CdpPipeError, PIPE_CLOSED, type CdpPipe, type PipeEvent, type TargetClaims } from "../browser/cdp-pipe.js";
import { HIDDEN_ATTR, snapshot, type Snapshot } from "../page-snapshot.js";
import { passableCert } from "../render-types.js";
import { ARM_CONFIRM_MS, armChild, armRoot, type ArmOutcome } from "./arm.js";
import { CERT_COMMAND_REFUSED, CERT_COMMANDS, CdpError, METHOD_NOT_FOUND, SERVER_ERROR } from "./cdp.js";
import type { ControlDownloads, PipeDownloads } from "./pipe-downloads.js";
import { CommandTimeoutError, withCommandTimeout, type AttachResult, type Backend, type BackendCaps, type BackendEvent, type BackendVersion, type PermissionSetting, type SendOptions, type SessionTabs, type SnapshotOptions, type TabInfo, type WindowInfo } from "./types.js";
import { errorText, isRecord } from "../../core/util.js";

/** The bound of each command of a tab's attach (CdpPipe.send has none): past it the attach fails unattachable. */
export const ATTACH_COMMAND_MS = 10_000;

/** The browser-level auto-attach that follows pop-ups (each new target waits for the debugger until it is decided). */
export const BROWSER_AUTO_ATTACH = { autoAttach: true, waitForDebuggerOnStart: true, flatten: true } as const;
/** Why a warning other than a certificate's is not passed here: the dedicated window switches HTTPS-First off at launch. */
export const NO_HTTPS_FIRST = "the dedicated window does not show HTTPS-First's warning (it is switched off at launch)";
const NOT_PASSABLE = "the certificate warning is not one the dedicated window passes";
/** The log line, and why no certificate warning is passed, once the browser has no setOverrideCertificateErrors. */
export const OVERRIDE_GONE = "this Chrome no longer has Security.setOverrideCertificateErrors; certificate warnings are not passed in the dedicated window";
/** The browsers (their pipes) that answered setOverrideCertificateErrors as a method they do not have. */
const overrideGone = new WeakSet<CdpPipe>();
/**
 * Whether setOverrideCertificateErrors failed because the browser has no such method: -32601, or a message naming the
 * method as not found ("'Security.setOverrideCertificateErrors' wasn't found"); a lost session's "Session with given id
 * not found" is not one.
 */
const overrideMissingError = (e: unknown): boolean =>
  e instanceof CdpPipeError && (e.code === METHOD_NOT_FOUND || (/setOverrideCertificateErrors/.test(e.message) && /not found|wasn't found/i.test(e.message)));
/** What a navigation answers when its certificate error was cancelled (Chrome 158 with the override on). */
const ABORTED = "net::ERR_ABORTED";
/**
 * An address as the backend compares it (B3): parsed and without its fragment, which Chrome leaves out of its request
 * addresses (Network.Request.url, the certificate error's requestURL) while a daemon navigation may carry one.
 */
const urlKey = (url: string | undefined): string | undefined => {
  if (url === undefined) return undefined;
  try { const u = new URL(url); u.hash = ""; return u.href; } catch { return undefined; }
};
/** Whether an address is `url` (both as the browser writes them, fragments left out). */
const sameUrl = (url: string): ((other: string) => boolean) => {
  const a = urlKey(url);
  if (a === undefined) return () => false;
  return (other) => urlKey(other) === a;
};
/**
 * The backend's own Network domain on each control tab (B1): it reads only the main frame's redirect chain, so it keeps no
 * response bodies or post data. A client's own Network.enable is sent as it asks and sets Chrome's sizes again.
 */
export const NETWORK_OWN = { maxTotalBufferSize: 0, maxResourceBufferSize: 0, maxPostDataSize: 0 } as const;
/** The Target methods a tab's session may send (its own auto-attach, its own info, letting go of its own children). */
const PAGE_TARGET_METHODS: ReadonlySet<string> = new Set(["Target.setAutoAttach", "Target.getTargetInfo", "Target.detachFromTarget"]);
/** What a control command gets once the dedicated browser has ended (a crash, or the user closed its window). */
export const DEDICATED_GONE = "the dedicated browser closed (it ended, or its window was closed); this session's tabs are gone. Call again: the next call opens the session anew";
/** The browser ids of dedicated browsers start so (their profile is Sonbal's own). */
export const DEDICATED_ID_PREFIX = "dedicated:";
export const isDedicatedBrowserId = (id: string | undefined): boolean => id !== undefined && id.startsWith(DEDICATED_ID_PREFIX);

/** A stable id of the dedicated browser of a profile, without the profile's path (kv keys carry it). */
export function dedicatedBrowserId(profile: string): string {
  return `${DEDICATED_ID_PREFIX}${createHash("sha256").update(profile).digest("hex").slice(0, 12)}`;
}

interface Tab {
  tabId: number;
  targetId: string;
  /** The tab's root session on the pipe (undefined: not attached now; the next command attaches it again). */
  session?: string;
  attaching?: Promise<AttachResult>;
  windowId: number;
  url: string;
  title: string;
  openerTabId?: number;
  /** The last navigation the daemon started in the tab (a certificate pass loads it again). */
  lastNav?: string;
  /** The hosts whose certificate warning was passed in this tab (their passable errors are let through until the tab is let go). */
  allowed: Set<string>;
  /** The main frame's navigation in progress (the daemon's or the page's own), until it commits. */
  navigating?: string;
  /** Daemon navigations in flight, and the certificate errors cancelled during them. */
  daemonNavs: number;
  cancels: Array<{ host: string; code: string; url: string }>;
  /** The hosts the last daemon navigation reached through a server redirect and failed on (a pass may cover one of them). */
  redirectHosts: Set<string>;
  /**
   * The addresses (urlKey) the main frame was redirected to during the daemon navigation: the redirects of its own
   * document requests only (B2), the ones whose first requestWillBeSent named the daemon's address.
   */
  chain: Set<string>;
  /** The requestIds of the daemon navigations' own document requests (B2). */
  navRequests: Set<string>;
  /** The addresses (urlKey) of the daemon navigations in flight, to know their document requests by. */
  navUrls: Set<string>;
  /** A client of the tab turned the Network domain on: its events are passed on (the backend keeps it on for the chain). */
  clientNetwork: boolean;
  gone?: boolean;
}

interface TargetInfo { targetId: string; type: string; url: string; title: string; openerId?: string }

const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);
const infoOf = (v: unknown): TargetInfo | undefined => {
  if (!isRecord(v) || typeof v.targetId !== "string") return undefined;
  return { targetId: v.targetId, type: str(v.type) ?? "", url: str(v.url) ?? "", title: str(v.title) ?? "", ...(str(v.openerId) ? { openerId: v.openerId as string } : {}) };
};
const hostOf = (url: string | undefined): string => { try { return url !== undefined ? new URL(url).hostname.toLowerCase() : ""; } catch { return ""; } };

export interface PipeBackendOptions {
  /** What results and status name this browser (default: "dedicated window"; a hub names its own browser). */
  label?: string;
  browserId: string;
  version: BackendVersion;
  log?: { warn(message: string): void };
  /** The browser run's tab id counter: a later backend on the same browser goes on numbering (m7). */
  tabIds?: { next: number };
  /** The browser's download owner (made at launch): this backend takes its control tabs' downloads while it follows the browser. */
  downloads?: PipeDownloads;
  /** The browser's main process id (B3: Chrome's own UI, the saved-account list and the save bubble, is driven on its window). */
  pid?: number;
}

export class PipeBackend implements Backend, ControlDownloads {
  readonly kind = "pipe" as const;
  get label(): string { return this.o.label ?? "dedicated window"; }
  readonly caps: BackendCaps = { mute: false, popups: "launch_flag", pageHook: false, userTabs: false };
  readonly browserId: string;
  private readonly tabsById = new Map<number, Tab>();
  private readonly byTarget = new Map<string, number>();
  private readonly bySession = new Map<string, number>();
  /** Child sessions (frames, workers) of the tabs, to their tab. */
  private readonly children = new Map<string, number>();
  private readonly listeners = new Set<(e: BackendEvent) => void>();
  private readonly tabIds: { next: number };
  private isClosed = false;
  private readonly offPipe: () => void;
  private readonly offClose: () => void;

  /** The dedicated browser's main process, for UI Automation on its window. */
  browserPid(): number | undefined { return this.o.pid; }

  /** Starts following the browser (browser-level auto-attach and target discovery) and answers the backend. */
  static async open(pipe: CdpPipe, claims: TargetClaims, o: PipeBackendOptions): Promise<PipeBackend> {
    const b = new PipeBackend(pipe, claims, o);
    try {
      await pipe.send("Target.setDiscoverTargets", { discover: true });
      await pipe.send("Target.setAutoAttach", BROWSER_AUTO_ATTACH);
    } catch (e) {
      b.close();
      throw new SonbalError("unreachable", `the dedicated browser did not take browser control (${errorText(e)})`);
    }
    return b;
  }

  constructor(private readonly pipe: CdpPipe, private readonly claims: TargetClaims, private readonly o: PipeBackendOptions) {
    this.browserId = o.browserId;
    this.tabIds = o.tabIds ?? { next: 1 };
    this.offPipe = pipe.on((m) => this.onPipe(m));
    this.offClose = pipe.onClose(() => this.browserGone());
    o.downloads?.setControl(this);
  }

  // Downloads (Task 14b): the pipe's download owner gives this backend its tabs' downloads.

  downloadTab(q: { targetId?: string; sessionId?: string }): number | undefined {
    const tabId = q.targetId !== undefined ? this.byTarget.get(q.targetId) : q.sessionId !== undefined ? this.bySession.get(q.sessionId) ?? this.children.get(q.sessionId) : undefined;
    return tabId !== undefined && this.tabsById.get(tabId)?.gone !== true ? tabId : undefined;
  }

  downloadEvent(e: Extract<BackendEvent, { kind: "download" }>): void { if (!this.isClosed) this.emit(e); }

  /**
   * Stops following the browser (no session uses it any more): auto-attach goes off, and the tabs are not browser
   * control's any more (they are unclaimed: a tab still open would be shown to reads).
   */
  close(): void {
    if (this.isClosed) return;
    this.isClosed = true;
    this.offPipe();
    this.offClose();
    this.listeners.clear();
    this.o.downloads?.dropControl(this);
    void this.pipe.send("Target.setAutoAttach", { autoAttach: false, waitForDebuggerOnStart: false }).catch(() => {});
    for (const t of this.tabsById.values()) this.claims.unclaim(t.targetId);
  }

  get closed(): boolean { return this.isClosed; }

  /** The browser behind this backend has ended (its pipe closed): nothing comes back on it. */
  get ended(): boolean { return !this.pipe.isOpen; }

  connected(): boolean { return !this.isClosed && this.pipe.isOpen; }

  version(): BackendVersion { return { ...this.o.version }; }

  /** The dedicated window runs on this PC: the OS clipboard. */
  writeClipboard(text: string, o: { timeoutMs: number; secret?: true }): Promise<void> { return writeSystemClipboard(text, { timeoutMs: o.timeoutMs, ...(o.secret ? { secret: true } : {}) }); }
  readClipboard(o: { timeoutMs: number }): Promise<ClipboardContent> { return readSystemClipboard({ timeoutMs: o.timeoutMs }); }

  on(listener: (e: BackendEvent) => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  private emit(e: BackendEvent): void {
    for (const l of [...this.listeners]) { try { l(e); } catch (x) { this.o.log?.warn(`a dedicated window listener failed: ${errorText(x)}`); } }
  }

  /** I1: the browser ended. Every tab is told closed (as a closed tab is), then the link goes down. */
  private browserGone(): void {
    for (const t of this.tabsById.values()) {
      if (t.gone) continue;
      t.gone = true;
      this.forgetTab(t);
      this.emit({ kind: "tab", what: "removed", tab: this.infoOf(t) });
    }
    this.emit({ kind: "link", up: false });
  }

  // The pipe

  private onPipe(m: PipeEvent): void {
    const p = isRecord(m.params) ? m.params : {};
    if (m.sessionId === undefined) { this.onBrowserEvent(m.method, p); return; }
    const root = this.bySession.get(m.sessionId);
    const tabId = root ?? this.children.get(m.sessionId);
    if (tabId === undefined) return;
    const t = this.tabsById.get(tabId);
    if (m.method === "Security.certificateError") {
      // The backend's own decision (never a client's); a child session's is not armed for it.
      if (root !== undefined && t) this.certificateError(t, m.sessionId, p);
      return;
    }
    if (m.method === "Target.attachedToTarget") {
      const child = str(p.sessionId);
      if (child === undefined) return;
      // C2: only the tab's own auto-attached frames and workers are its children. Anything else attached on its session
      // (another tab, the browser, a service worker shared by every tab of a site) is let go at once and never told.
      if (!this.ownChild(p)) { void this.dropChild(m.sessionId, child, p.waitingForDebugger === true); return; }
      this.children.set(child, tabId);
      void armChild((method, params) => this.pipe.send(method, params, child), p.waitingForDebugger === true);
    } else if (m.method === "Target.detachedFromTarget") {
      const child = str(p.sessionId);
      if (child !== undefined) this.children.delete(child);
    } else if (root !== undefined && t) {
      if (m.method === "Network.requestWillBeSent") {
        // N2, B2: the main frame's own redirect chain of a daemon navigation: the redirects of the document request that
        // the daemon's navigation made (its first requestWillBeSent names the daemon's address; redirects keep its requestId).
        const url = urlKey(isRecord(p.request) ? str(p.request.url) : undefined);
        const requestId = str(p.requestId);
        if (t.daemonNavs > 0 && p.type === "Document" && p.frameId === t.targetId && url !== undefined && requestId !== undefined) {
          if (!isRecord(p.redirectResponse)) { if (t.navUrls.has(url)) t.navRequests.add(requestId); }
          else if (t.navRequests.has(requestId)) t.chain.add(url);
        }
      }
      // The backend's own Network domain is not a client's: its events go on only when a client turned it on too.
      if (m.method.startsWith("Network.") && !t.clientNetwork) return;
      if (m.method === "Page.frameNavigated" && isRecord(p.frame) && p.frame.parentId === undefined) {
        if (typeof p.frame.url === "string") t.url = p.frame.url;
        delete t.navigating;
      } else if ((m.method === "Page.frameStartedNavigating" || m.method === "Page.frameRequestedNavigation") && p.frameId === t.targetId && typeof p.url === "string") {
        t.navigating = p.url;
      }
    }
    this.emit({ kind: "cdp", tabId, ...(root === undefined ? { sessionId: m.sessionId } : {}), method: m.method, params: m.params });
  }

  /**
   * One certificate error of an owned tab: let through only for a host passed in this tab and a passable code; otherwise
   * cancelled. A cancelled one of the main frame's navigation is reported as its warning (a daemon navigation reports it
   * when it answers, with its own address).
   */
  private certificateError(t: Tab, sid: string, p: Record<string, unknown>): void {
    const eventId = p.eventId;
    const url = str(p.requestURL) ?? "";
    const { action, code, host } = certificateAction(t.allowed, url, str(p.errorType) ?? "");
    void this.pipe.send("Security.handleCertificateError", { eventId, action }, sid).catch(() => {});
    if (action === "continue") return;
    if (t.daemonNavs > 0) { t.cancels.push({ host, code, url }); return; }
    if (t.navigating !== undefined && hostOf(t.navigating) === host && !t.gone) {
      // The page's own navigation (never passed: the passer passes daemon navigations only), reported as what it is.
      this.emit({ kind: "nav_error", tabId: t.tabId, frameId: 0, url: t.navigating, error: code });
    }
  }

  private onBrowserEvent(method: string, p: Record<string, unknown>): void {
    switch (method) {
      case "Target.attachedToTarget": {
        const info = infoOf(p.targetInfo);
        const sid = str(p.sessionId);
        if (!info || sid === undefined || this.bySession.has(sid)) return;
        // An attach of this backend's own (Target.attachToTarget is told here too, before its answer): never waiting.
        if (this.claims.has(info.targetId) && p.waitingForDebugger !== true) return;
        const popup = info.type === "page" && !this.claims.has(info.targetId) && info.openerId !== undefined && this.claims.has(info.openerId);
        if (popup && !this.isClosed) { void this.popup(info, sid, p.waitingForDebugger === true); return; }
        // Not browser control's (a read's tab, a worker, the browser's own UI), or a tab it makes itself (attached on its
        // own, then): run it and let go.
        void this.letGo(sid, p.waitingForDebugger === true);
        return;
      }
      case "Target.detachedFromTarget": {
        const sid = str(p.sessionId);
        const tabId = sid !== undefined ? this.bySession.get(sid) : undefined;
        if (tabId === undefined) return;
        this.bySession.delete(sid!);
        // m8: the root's children went with it.
        for (const [c, tab] of [...this.children]) if (tab === tabId) this.children.delete(c);
        const t = this.tabsById.get(tabId);
        // B4: a client's Network enable was that session's; the next root session starts with it off.
        if (t && t.session === sid) { delete t.session; t.allowed.clear(); t.clientNetwork = false; }
        return;
      }
      case "Target.targetInfoChanged": {
        const info = infoOf(p.targetInfo);
        const tabId = info ? this.byTarget.get(info.targetId) : undefined;
        const t = tabId !== undefined ? this.tabsById.get(tabId) : undefined;
        if (t && info) { t.url = info.url; t.title = info.title; }
        return;
      }
      case "Target.targetDestroyed": {
        const id = str(p.targetId);
        const tabId = id !== undefined ? this.byTarget.get(id) : undefined;
        const t = tabId !== undefined ? this.tabsById.get(tabId) : undefined;
        if (!t || t.gone) return;
        t.gone = true;
        this.forgetTab(t);
        this.emit({ kind: "tab", what: "removed", tab: this.infoOf(t) });
        return;
      }
    }
  }

  /**
   * Whether a child attach on a tab's session is the tab's own: an iframe or a worker (its auto-attach reports those; one
   * that already ran when auto-attach went on does not wait), never a page, the browser or a target browser control claims.
   */
  private ownChild(p: Record<string, unknown>): boolean {
    const info = infoOf(p.targetInfo);
    if (!info || (info.type !== "iframe" && info.type !== "worker")) return false;
    return !this.claims.has(info.targetId) && !this.byTarget.has(info.targetId);
  }

  /** Lets go of a child attach that is not the tab's own, on the session that reported it (run first when it waits). */
  private async dropChild(parent: string, sid: string, waiting: boolean): Promise<void> {
    if (waiting) await this.pipe.send("Runtime.runIfWaitingForDebugger", undefined, sid).catch(() => {});
    await this.pipe.send("Target.detachFromTarget", { sessionId: sid }, parent).catch(() => {});
  }

  private async letGo(sid: string, waiting: boolean): Promise<void> {
    if (waiting) await this.pipe.send("Runtime.runIfWaitingForDebugger", undefined, sid).catch(() => {});
    await this.pipe.send("Target.detachFromTarget", { sessionId: sid }).catch(() => {});
  }

  /**
   * The tab's own certificate decisions (I2): asked before anything in its session loads. A browser without the override
   * (overrideMissingError) is marked once and the tab goes on without it (Chrome shows its warnings; none is passed); any other
   * failure of it fails the attach.
   */
  private guardCertificates(sid: string): Promise<unknown> {
    return Promise.all([
      this.pipe.send("Security.enable", undefined, sid),
      overrideGone.has(this.pipe) ? undefined : this.pipe.send("Security.setOverrideCertificateErrors", { override: true }, sid).catch((e: unknown) => {
        if (!overrideMissingError(e)) throw e;
        this.overrideMissing();
      }),
      // The main frame's redirects (N2): a certificate error is a redirect target's only when that chain names it.
      this.pipe.send("Network.enable", NETWORK_OWN, sid),
    ]);
  }

  /** The browser has no setOverrideCertificateErrors: marked for every backend on it, logged once. */
  private overrideMissing(): void {
    if (overrideGone.has(this.pipe)) return;
    overrideGone.add(this.pipe);
    this.o.log?.warn(OVERRIDE_GONE);
  }

  /** Why no warning of this browser's tabs is passed (OVERRIDE_GONE), once it has no setOverrideCertificateErrors. */
  passesOff(): string | undefined {
    return overrideGone.has(this.pipe) ? OVERRIDE_GONE : undefined;
  }

  /** A pop-up of an owned tab: claimed, armed (certificates decided by the backend) before it runs, then reported as a tab created (with its opener). */
  private async popup(info: TargetInfo, sid: string, waiting: boolean): Promise<void> {
    const started = Date.now();
    this.claims.claim(info.targetId);
    const t = this.addTab(info.targetId, { url: info.url, title: info.title, ...(info.openerId !== undefined && this.byTarget.has(info.openerId) ? { openerTabId: this.byTarget.get(info.openerId)! } : {}) });
    t.session = sid;
    this.bySession.set(sid, t.tabId);
    // The first new window of a browser starts a process, which took over 400 ms; silent past the confirm bound, it is
    // blocked as "unanswered", so the gate looks again and lifts the block when the page answers.
    // Sent before the run command (a session keeps its order), so the pop-up's first load is decided too.
    const guarded = this.guardCertificates(sid).catch((e: unknown) => this.o.log?.warn(`the dedicated window could not decide a pop-up's certificate errors (${errorText(e)})`));
    const armed = await armChild((method, params) => this.pipe.send(method, params, sid), waiting, ARM_CONFIRM_MS);
    // A pop-up held by a dialog answers none of these either.
    if (armed) await guarded;
    t.windowId = await this.windowOf(info.targetId);
    const r: AttachResult = armed ? { targetId: info.targetId, armed: true } : { targetId: info.targetId, blocked: { unanswered: true } };
    if (t.gone) return;
    this.emit({ kind: "tab", what: "created", tab: this.infoOf(t), armed: r, armedInMs: Date.now() - started });
  }

  private addTab(targetId: string, o: { url: string; title: string; openerTabId?: number }): Tab {
    const t: Tab = {
      tabId: this.tabIds.next++, targetId, windowId: -1, url: o.url, title: o.title, allowed: new Set(), daemonNavs: 0, cancels: [], redirectHosts: new Set(), chain: new Set(), navRequests: new Set(), navUrls: new Set(), clientNetwork: false,
      ...(o.openerTabId !== undefined ? { openerTabId: o.openerTabId } : {}),
    };
    this.tabsById.set(t.tabId, t);
    this.byTarget.set(targetId, t.tabId);
    return t;
  }

  /** A tab that is gone: its sessions, children and claim go, and so does the tab itself (m2: the tables do not grow). */
  private forgetTab(t: Tab): void {
    if (t.session !== undefined) this.bySession.delete(t.session);
    for (const [c, tab] of [...this.children]) if (tab === t.tabId) this.children.delete(c);
    this.claims.unclaim(t.targetId);
    t.allowed.clear();
    delete t.session;
    if (this.tabsById.get(t.tabId) === t) this.tabsById.delete(t.tabId);
    if (this.byTarget.get(t.targetId) === t.tabId) this.byTarget.delete(t.targetId);
  }

  private infoOf(t: Tab): TabInfo {
    return { tabId: t.tabId, windowId: t.windowId, targetId: t.targetId, url: t.url, title: t.title, muted: false, active: false, attachable: true, ...(t.openerTabId !== undefined ? { openerTabId: t.openerTabId } : {}) };
  }

  private async windowOf(targetId: string): Promise<number> {
    try {
      const r = await this.pipe.send("Browser.getWindowForTarget", { targetId }) as { windowId?: number };
      return typeof r.windowId === "number" ? r.windowId : -1;
    } catch { return -1; }
  }

  private tab(tabId: number): Tab {
    if (this.ended) throw new SonbalError("unreachable", DEDICATED_GONE);
    const t = this.tabsById.get(tabId);
    if (!t || t.gone) throw new SonbalError("bad_request", `there is no tab ${tabId} in the dedicated window`);
    return t;
  }

  /** A command's failure as the client sees it: the browser's own error, or unreachable when the pipe is gone. */
  private failure(e: unknown): Error {
    if (e instanceof CdpPipeError) {
      if (e.code === PIPE_CLOSED && !this.pipe.isOpen) return new SonbalError("unreachable", DEDICATED_GONE);
      // The pipe's own refusals carry their cause (an answer the budget had no room for is bad_request, P5).
      const cause = isRecord(e.data) && e.data.cause === "bad_request" ? "bad_request" as const : undefined;
      return new CdpError(e.code, e.message, cause ? { cause } : undefined);
    }
    return e instanceof Error ? e : new Error(String(e));
  }

  // Backend

  /** Attaches the tab's root session and arms it (`blocked` when a dialog stands open: the tab is then let go again). */
  attach(tabId: number): Promise<AttachResult> {
    const t = this.tab(tabId);
    if (t.session !== undefined) return Promise.resolve({ targetId: t.targetId, armed: true });
    t.attaching ??= this.attachNow(t).finally(() => { delete t.attaching; });
    return t.attaching;
  }

  private async attachNow(t: Tab): Promise<AttachResult> {
    // Every command of an attach is bounded (CdpPipe.send has no bound of its own): an attach never hangs (GF round 1).
    const bound = <T>(p: Promise<T>, method: string): Promise<T> => withCommandTimeout(p, ATTACH_COMMAND_MS, method, t.tabId);
    let sid: string;
    try {
      sid = (await bound(this.pipe.send("Target.attachToTarget", { targetId: t.targetId, flatten: true }), "Target.attachToTarget") as { sessionId: string }).sessionId;
    } catch (e) {
      const f = this.failure(e);
      throw f instanceof SonbalError ? f : new SonbalError("unattachable", errorText(f));
    }
    t.session = sid;
    this.bySession.set(sid, t.tabId);
    let armed: ArmOutcome;
    try {
      // G3: the browser's own answer (no renderer) tells a dialog from a slow tab once Page.enable stays silent.
      armed = await armRoot((method, params) => bound(this.pipe.send(method, params, sid), method), { heartbeat: () => this.pipe.send("Browser.getVersion") });
      // Certificate errors are the backend's to decide before the tab loads anything (I2): without that, no attach.
      if (armed === "armed") await bound(this.guardCertificates(sid), "Security.enable");
    } catch (e) {
      await this.release(t);
      throw new SonbalError("unattachable", errorText(this.failure(e)));
    }
    if (armed !== "armed") {
      await this.release(t);
      return { targetId: t.targetId, blocked: armed === "unanswered" ? { unanswered: true } : {} };
    }
    return { targetId: t.targetId, armed: true };
  }

  /** Lets the tab's root session go: a passed host's allowance ends with it (Chrome drops the session's decisions too). */
  private async release(t: Tab): Promise<void> {
    const sid = t.session;
    t.allowed.clear();
    // B4: a client's Network enable goes with the session; a later client hears no Network event it did not ask for.
    t.clientNetwork = false;
    if (sid === undefined) return;
    delete t.session;
    this.bySession.delete(sid);
    for (const [c, tab] of [...this.children]) if (tab === t.tabId) this.children.delete(c);
    // Bounded like the attach itself: a browser that answers nothing must not keep a failed attach (or a detach) waiting.
    const bound = (p: Promise<unknown>, method: string): Promise<unknown> => withCommandTimeout(p, ATTACH_COMMAND_MS, method, t.tabId).catch(() => {});
    if (!overrideGone.has(this.pipe)) await bound(this.pipe.send("Security.setOverrideCertificateErrors", { override: false }, sid), "Security.setOverrideCertificateErrors");
    await bound(this.pipe.send("Target.detachFromTarget", { sessionId: sid }), "Target.detachFromTarget");
  }

  async detach(tabId: number): Promise<void> {
    const t = this.tabsById.get(tabId);
    if (!t) return;
    await this.release(t);
  }

  /** `o.timeoutMs` (Sonbal's own commands, P20) races the answer: past it only that command fails (CommandTimeoutError). */
  send(tabId: number, sessionId: string | undefined, method: string, params?: object, o: SendOptions = {}): Promise<unknown> {
    // Past a timeout the answer counts as not arrived: a late one is not told.
    let late = false;
    const onAnswer = o.onAnswer ? (): void => { if (!late) o.onAnswer!(); } : undefined;
    const sent = this.sendNow(tabId, sessionId, method, params, onAnswer);
    if (o.timeoutMs === undefined) return sent;
    return withCommandTimeout(sent, o.timeoutMs, method, tabId).catch((e: unknown) => { if (e instanceof CommandTimeoutError) late = true; throw e; });
  }

  /** `onAnswer` (SendOptions): told as the browser's answer is read; a refusal made here, before sending, reads none. */
  private async sendNow(tabId: number, sessionId: string | undefined, method: string, params?: object, onAnswer?: () => void): Promise<unknown> {
    const t = this.tab(tabId);
    // The certificate decisions are the backend's (I2). The session's pipeline refuses these for every backend (P1); this
    // is the same rule kept at the backend, for any other caller.
    if (CERT_COMMANDS.has(method)) throw new CdpError(SERVER_ERROR, CERT_COMMAND_REFUSED, { cause: "blocked_by_policy" });
    // C2: a tab's session reaches no other target and not the browser (the relay refuses these first, for every backend).
    if (!PAGE_TARGET_METHODS.has(method) && (method.startsWith("Target.") || method.startsWith("Browser."))) {
      throw new CdpError(SERVER_ERROR, `'${method}' is not allowed on a page session of the dedicated window`, { cause: "blocked_by_policy" });
    }
    let sid: string;
    if (sessionId !== undefined) {
      if (this.children.get(sessionId) !== tabId) throw new CdpError(-32001, "Session with given id not found");
      sid = sessionId;
    } else {
      if (t.session === undefined) {
        const r = await this.attach(tabId);
        if ("blocked" in r) throw new SonbalError("blocked_by_dialog", "a dialog stands open in the tab: close it, or reload the tab");
      }
      sid = t.session!;
    }
    if (sessionId === undefined && method === "Page.navigate" && isRecord(params) && typeof params.url === "string") return this.navigate(t, sid, params as { url: string });
    // The root's Network domain stays on for the backend: a client's enable is noted (and passed), its disable only noted.
    if (sessionId === undefined && method === "Network.enable") t.clientNetwork = true;
    if (sessionId === undefined && method === "Network.disable") { t.clientNetwork = false; return {}; }
    try {
      return await this.pipe.send(method, params, sid, onAnswer);
    } catch (e) {
      throw this.failure(e);
    }
  }

  /**
   * A navigation of the tab's main frame the daemon started. A failed one is told as the extension tells it
   * (`nav_error`). A certificate error the backend cancelled carries its own code and the address it was for: the
   * navigation's own address (fragments left out), else, when the answer is ERR_ABORTED (as a cancelled certificate makes
   * it), an address in the main frame's redirect chain of this navigation's own document request (N2, B2). A passable one
   * is also reported as a `warning` (the host, the navigation's address, and a redirect's host among `redirects`), so the
   * guards and the warning passer decide as for the user's browser.
   */
  private async navigate(t: Tab, sid: string, params: { url: string } & Record<string, unknown>, o: { later?: boolean } = {}): Promise<unknown> {
    t.lastNav = params.url;
    t.navigating = params.url;
    t.daemonNavs++;
    if (t.daemonNavs === 1) { t.cancels = []; t.chain = new Set(); t.navRequests = new Set(); t.navUrls = new Set(); }
    const navUrl = urlKey(params.url);
    if (navUrl !== undefined) t.navUrls.add(navUrl);
    t.redirectHosts = new Set();
    let r: unknown;
    try {
      r = await this.pipe.send("Page.navigate", params, sid);
    } catch (e) {
      throw this.failure(e);
    } finally {
      t.daemonNavs--;
    }
    const answered = isRecord(r) ? str(r.errorText) : undefined;
    // A certificate error cancelled during the navigation is its own only when the navigation failed (a page's late
    // subresource errors are not), and only for the navigation's own address or one its main frame was redirected to
    // (N2: the main frame's own redirect chain, never a guess). A claimed cancel is taken (an overlapping navigation
    // cannot claim it too).
    const failed = answered !== undefined && answered !== "";
    const navHost = hostOf(params.url);
    const own = sameUrl(params.url);
    const at = !failed ? -1 : t.cancels.findIndex((c) => own(c.url) || (answered === ABORTED && t.chain.has(urlKey(c.url) ?? "")));
    const cancelled = at >= 0 ? t.cancels.splice(at, 1)[0] : undefined;
    if (t.daemonNavs === 0) { t.cancels = []; t.chain = new Set(); t.navRequests = new Set(); t.navUrls = new Set(); }
    const error = cancelled?.code ?? (failed ? answered : undefined);
    if (error !== undefined) {
      const redirected = cancelled !== undefined && cancelled.host !== navHost ? cancelled : undefined;
      if (redirected) t.redirectHosts.add(redirected.host);
      const report = (): void => {
        if (t.gone) return;
        // The address the error was for: a redirect's target is named, not the address asked for.
        this.emit({ kind: "nav_error", tabId: t.tabId, frameId: 0, url: redirected?.url ?? params.url, error });
        const cert = passableCert(error);
        const host = redirected?.host ?? navHost;
        if (cert !== undefined && host !== "") {
          this.emit({ kind: "warning", tabId: t.tabId, type: "certificate", cert, host, title: t.title, url: params.url, redirects: redirected ? [redirected.host] : [] });
        }
      };
      // A new tab's first navigation is told once its session holds the tab (as the extension's reports come: later).
      if (o.later) setTimeout(report, 0); else report();
    }
    return r;
  }

  async tabs(): Promise<TabInfo[]> {
    if (this.ended) throw new SonbalError("unreachable", DEDICATED_GONE);
    let infos: TargetInfo[] = [];
    try {
      const r = await this.pipe.send("Target.getTargets") as { targetInfos?: unknown[] };
      infos = (r.targetInfos ?? []).map(infoOf).filter((x): x is TargetInfo => x !== undefined);
    } catch (e) { throw this.failure(e); }
    const live = new Map(infos.map((i) => [i.targetId, i]));
    const out: TabInfo[] = [];
    for (const t of this.tabsById.values()) {
      if (t.gone) continue;
      const i = live.get(t.targetId);
      if (!i) continue;
      t.url = i.url;
      t.title = i.title;
      t.windowId = await this.windowOf(t.targetId);
      out.push(this.infoOf(t));
    }
    return out;
  }

  /**
   * A tab of browser control: in a new window that does not take the focus (`Target.createTarget` has no parameter that
   * puts a tab into a given window: each tab gets its own window, ruling of Task 20), made blank, attached, armed (400 ms)
   * with auto-attach for its frames and its certificate decisions, and only then sent to `url`.
   */
  async createTab(o: { url: string; windowId?: number; newWindow?: { focused: false }; attach: false }): Promise<TabInfo>;
  async createTab(o: { url: string; windowId?: number; newWindow?: { focused: false }; attach?: true }): Promise<TabInfo & { armed: AttachResult }>;
  async createTab(o: { url: string; windowId?: number; newWindow?: { focused: false }; attach?: boolean }): Promise<TabInfo & { armed: AttachResult }> {
    if (o.attach === false) throw new SonbalError("bad_request", "the dedicated window has no tab without the debugger");
    if (!this.connected()) throw new SonbalError("unreachable", DEDICATED_GONE);
    let targetId: string;
    try {
      targetId = await this.claims.creatingTarget(async () => {
        const r = await this.pipe.send("Target.createTarget", { url: "about:blank", newWindow: true, background: true, focus: false }) as { targetId: string };
        this.claims.claim(r.targetId);
        return r.targetId;
      });
    } catch (e) {
      throw this.failure(e);
    }
    const t = this.addTab(targetId, { url: "about:blank", title: "" });
    let armed: AttachResult;
    try {
      armed = await this.attach(t.tabId);
    } catch (e) {
      await this.pipe.send("Target.closeTarget", { targetId }).catch(() => {});
      t.gone = true;
      this.forgetTab(t);
      throw e;
    }
    t.windowId = await this.windowOf(targetId);
    if (o.url !== "about:blank") {
      if (t.session !== undefined) await this.navigate(t, t.session, { url: o.url }, { later: true });
      else {
        // Blocked (a dialog in a blank tab is all but impossible): sent there from a session of its own, then let go.
        const sid = (await this.pipe.send("Target.attachToTarget", { targetId, flatten: true }).catch(() => undefined) as { sessionId?: string } | undefined)?.sessionId;
        if (sid) {
          await this.pipe.send("Page.navigate", { url: o.url }, sid).catch(() => {});
          await this.pipe.send("Target.detachFromTarget", { sessionId: sid }).catch(() => {});
        }
      }
    }
    t.url = o.url;
    return { ...this.infoOf(t), armed };
  }

  async updateTab(tabId: number, o: { url?: string; active?: boolean; muted?: boolean }): Promise<TabInfo> {
    const t = this.tab(tabId);
    if (o.url !== undefined) {
      await this.send(tabId, undefined, "Page.navigate", { url: o.url });
      t.url = o.url;
    }
    // `active` selects the tab in its own window (each tab has one); nothing is brought to the front (J7).
    return this.infoOf(t);
  }

  async closeTab(tabId: number): Promise<void> {
    const t = this.tab(tabId);
    try {
      await this.pipe.send("Target.closeTarget", { targetId: t.targetId });
    } catch (e) {
      throw this.failure(e);
    }
  }

  /**
   * The page as `snapshot` sees it, from Page.getFrameTree: each frame gets an isolated world (Page.createIsolatedWorld,
   * whose context id is in its answer) and `snapshot`'s source is evaluated there; a cross-process frame is reached on its
   * child session (the child's own frame tree names it), the rest on the tab's root. A frame that does not answer is left
   * out; the main frame must. Raw: the daemon's guards ran before (snapshotTab).
   */
  async snapshot(tabId: number, o: SnapshotOptions = {}): Promise<{ main: Snapshot; frames: Snapshot[] }> {
    const send = (sid: string | undefined, method: string, params: object): Promise<unknown> =>
      this.send(tabId, sid, method, params, o.timeoutMs !== undefined ? { timeoutMs: o.timeoutMs } : {});
    const walk = (node: unknown, out: { id: string }[]): void => {
      if (!isRecord(node)) return;
      const f = node.frame;
      if (isRecord(f) && typeof f.id === "string") out.push({ id: f.id });
      if (Array.isArray(node.childFrames)) for (const c of node.childFrames) walk(c, out);
    };
    const rootTree = ((await send(undefined, "Page.getFrameTree", {})) as { frameTree?: unknown }).frameTree;
    const rootFrames: { id: string }[] = [];
    walk(rootTree, rootFrames);
    const mainId = rootFrames[0]?.id;
    if (mainId === undefined) throw new SonbalError("upstream_error", "the browser gave no frame tree for the tab");
    // frame id -> the session it is reached on (undefined: the root).
    const where = new Map<string, string | undefined>(rootFrames.map((f) => [f.id, undefined]));
    for (const [sid, tab] of [...this.children]) {
      if (tab !== tabId) continue;
      let tree: unknown;
      try { tree = ((await send(sid, "Page.getFrameTree", {})) as { frameTree?: unknown }).frameTree; } catch { continue; }   // a worker has no Page domain
      const own: { id: string }[] = [];
      walk(tree, own);
      for (const f of own) where.set(f.id, sid);
    }
    const expression = `(${snapshot.toString()})(${JSON.stringify(HIDDEN_ATTR)})`;
    const one = async (frameId: string, sid: string | undefined): Promise<Snapshot | undefined> => {
      let contextId: number | undefined;
      // A quiet tab (B4): no isolated world; the expression runs in the page's own main world, with no context (design 5 9.3).
      if (o.quiet !== true) {
        const w = await send(sid, "Page.createIsolatedWorld", { frameId, worldName: `${BRAND.cli}-snapshot` }) as { executionContextId?: number };
        if (typeof w?.executionContextId !== "number") return undefined;
        contextId = w.executionContextId;
      }
      const r = await send(sid, "Runtime.evaluate", { expression, ...(contextId !== undefined ? { contextId } : {}), returnByValue: true }) as { result?: { value?: Snapshot }; exceptionDetails?: unknown };
      const v = r?.result?.value;
      return r?.exceptionDetails === undefined && v !== undefined && typeof v.url === "string" && typeof v.html === "string" ? v : undefined;
    };
    const main = await one(mainId, where.get(mainId));
    if (!main) throw new SonbalError("upstream_error", "the page could not be read in the tab (scripts do not run in it: a browser page or a viewer)");
    const frames: Snapshot[] = [];
    for (const [id, sid] of where) {
      // A quiet tab reads its main frame only: a frame has no main world to evaluate in without its own context.
      if (id === mainId || o.quiet === true) continue;
      try { const f = await one(id, sid); if (f) frames.push(f); } catch { /* a frame that does not answer is left out */ }
    }
    return { main, frames };
  }

  async reloadTab(tabId: number): Promise<void> {
    await this.send(tabId, undefined, "Page.reload", {});
  }

  async window(windowId: number): Promise<WindowInfo | undefined> {
    let r: { bounds?: Record<string, unknown> };
    try {
      r = await this.pipe.send("Browser.getWindowBounds", { windowId }) as { bounds?: Record<string, unknown> };
    } catch (e) {
      // The browser answered: there is no such window. The pipe's end is a failure, not an answer.
      if (e instanceof CdpPipeError && this.pipe.isOpen) return undefined;
      throw this.failure(e);
    }
    const b = r.bounds ?? {};
    const n = (v: unknown): number => (typeof v === "number" ? v : 0);
    return { windowId, left: n(b.left), top: n(b.top), width: n(b.width), height: n(b.height), state: str(b.windowState) ?? "normal", focused: false };
  }

  /** Places a window (never focuses it: J7). A position or size needs the normal state, so that goes first. */
  async updateWindow(windowId: number, o: Partial<Pick<WindowInfo, "left" | "top" | "width" | "height">> & { focused?: boolean; attention?: boolean; state?: "normal" }): Promise<WindowInfo> {
    try {
      if (o.state === "normal") await this.pipe.send("Browser.setWindowBounds", { windowId, bounds: { windowState: "normal" } });
      const bounds = Object.fromEntries((["left", "top", "width", "height"] as const).filter((k) => o[k] !== undefined).map((k) => [k, o[k]]));
      if (Object.keys(bounds).length > 0) await this.pipe.send("Browser.setWindowBounds", { windowId, bounds });
    } catch (e) {
      throw this.failure(e);
    }
    const w = await this.window(windowId);
    if (!w) throw new SonbalError("bad_request", `there is no window ${windowId} in the dedicated window`);
    return w;
  }

  /** Pop-ups are let through by the launch flag: the per-site list sends nothing. */
  async allowPopups(_patterns: string[]): Promise<void> {}
  async clearPopups(_patterns: string[], _o: { all?: boolean } = {}): Promise<void> {}

  /** `default` puts the browser's prompt back: the profile is Sonbal's own, so the user has no setting of their own there. */
  async setPermissions(origin: string, permissions: string[], setting: PermissionSetting): Promise<void> {
    const value = setting === "allow" ? "granted" : setting === "block" ? "denied" : "prompt";
    try {
      for (const name of permissions) await this.pipe.send("Browser.setPermission", { permission: { name }, setting: value, origin });
    } catch (e) {
      throw this.failure(e);
    }
  }

  /** CDP cannot read a content setting: each is "ask", and a restore puts the browser's prompt back (the profile is Sonbal's own). */
  async getPermissions(_origin: string, permissions: string[]): Promise<Record<string, string>> {
    return Object.fromEntries(permissions.map((p) => [p, "ask"]));
  }

  /** No page hook: the dedicated window reports dialogs over CDP only. */
  async hookSites(_sites: string[]): Promise<void> {}

  /** Nothing to push: there is no extension, and the browser ends with the daemon's pipe. */
  pushSessions(_list: SessionTabs[]): void {}

  /**
   * F1 with I2's scope: a passable certificate warning of an owned tab is passed by allowing that host's passable errors
   * in that tab only (its other tabs and every other host, and every other code, stay refused), then loading the address
   * again. The allowance ends when the tab is let go. The caller (the warning passer) refused an HSTS host first.
   * HTTPS-First never shows here.
   */
  async passWarning(tabId: number, kind: string, host: string): Promise<{ passed: boolean; why?: string }> {
    if (kind !== "certificate") return { passed: false, why: NO_HTTPS_FIRST };
    const off = this.passesOff();
    if (off !== undefined) return { passed: false, why: off };
    const t = this.tab(tabId);
    const url = t.lastNav;
    const passHost = host.toLowerCase();
    // The navigation's own host, or a host its server redirect reached (the passer probed that address for HSTS).
    if (url === undefined || (hostOf(url) !== passHost && !t.redirectHosts.has(passHost))) return { passed: false, why: NOT_PASSABLE };
    if (t.session === undefined) {
      const r = await this.attach(tabId);
      if ("blocked" in r) return { passed: false, why: "a dialog stands open in the tab" };
    }
    const sid = t.session!;
    t.allowed.add(passHost);
    let r: unknown;
    try {
      r = await this.navigate(t, sid, { url });
    } catch (e) {
      return { passed: false, why: errorText(this.failure(e)) };
    }
    const error = isRecord(r) ? str(r.errorText) : undefined;
    return error ? { passed: false, why: `the page did not load after the pass (${error})` } : { passed: true };
  }
}
