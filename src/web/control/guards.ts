// The tab guards of a browser session (B1, design 5 6.2, 6.3 and 9.5; ruling J15): the "guards" stage of every command.
// - Chrome's warning pages: the signals are ERR_BLOCKED_BY_CLIENT, a certificate error code, a chrome-error:// page with a
//   warning title and "Cannot attach to this target" (F2); the kind comes from the shared classifier (warning-kind.ts,
//   F10). HTTPS-First's and a passable certificate warning go to the session's pass hook first (Task 17); one that is not
//   passed blocks the tab's commands, and a tab Sonbal opened goes to about:blank with browser.interstitial blank. A final
//   one (Safe Browsing, any other) is never passed, by no path.
// - Local files (J15, J11; local-files.ts): a frame on a protected file (any file: with browser.file_urls deny) blocks
//   the tab (sent to about:blank; only its Target and Page lifecycle events reach the clients) or the child session it is
//   in, from the moment the navigation is requested; a protected file is never handed to a page (file input, drag, a
//   file: resource load), and a history entry is checked before the tab goes back to it. Files handed to a page follow
//   the upload rule (B2, 7.5, P15): the home's workspace is exempt, browser.upload_dirs narrows them, a missing file and
//   a relative path (the browser would read it from where it runs) are refused, each with its reason.
// - A tab that goes to a page no extension may attach to is unattachable.
// - The user's cancel of the infobar re-attaches at the next command; the user's pause refuses every call of the session.
// Commands to a tab whose address is not known yet, or whose warning is being decided, are held, with a cap (F4).
import { BRAND } from "../../brand.js";
import { ADMIN_BLOCKED_WHY } from "../../core/admin-origin.js";
import type { Config } from "../../core/config.js";
import { originOf } from "../../core/effects.js";
import { SonbalError } from "../../core/types.js";
import { CONTROL_PASS_ADVICE, CONTROL_TIMEOUT_MS, DANGER, isAttachable, type AttachResult, type TabInfo } from "../extension/protocol.js";
import { passableCert, type CertKind } from "../render-types.js";
import {
  BLOCK_TITLE_WAIT_MS, BLOCKED_BY_CLIENT, interstitialType, isDefaultTitle, isFinalWarning, isWarningError, isWarningTitle,
  type InterstitialType,
} from "../warning-kind.js";
import type { ControlEventKind } from "./events.js";
import { localFileBlocked, localFileRefusal, localPathNextSteps, localPathRefusalOf, type LocalFileRule } from "./local-files.js";
import type { SendContext } from "./relay.js";
import type { OwnedHow } from "./session.js";
import type { Backend, BackendEvent, WarningEvent } from "./types.js";

export { interstitialType } from "../warning-kind.js";
export { localFileBlocked, localFileRefusal, localPathBlocked, localPathNextSteps, localPathRefusal, localPathRefusalOf, ownHosts, REAL_FS, resolveLocalPath, type FileSystemView, type LocalFileRule } from "./local-files.js";

/** Why a tab (or the whole session) takes no command now. */
export type TabGuard =
  | { kind: "interstitial"; type: InterstitialType; url: string; final?: true; cert?: CertKind; /** Why a pass of it did not pass it (Task 17). */ why?: string }
  | { kind: "local_file_blocked"; url: string }
  | { kind: "admin_blocked"; url: string }
  | { kind: "unattachable"; url: string }
  | { kind: "paused_by_user" };

/**
 * Task 17's pass of Chrome's HTTPS-First or a passable certificate warning. The guard asks it before it blocks the tab;
 * `passed: false` (not allowed, the user busy, an HSTS host, the pass failed) lets the guard apply with `why` and
 * PASS_ADVICE, `why: DANGER` (UI Automation saw Safe Browsing's buttons) makes the warning Safe Browsing's, and `final`
 * (a block after a passed warning of the same host) makes it a final warning page. Commands to the tab wait for it up to
 * `holdMs` (at least CONTROL_TIMEOUT_MS). `onWarning` hears the extension's reports of the session's tabs' warnings,
 * `navigated` each navigation the daemon started in a tab (the only ones whose warnings are passed), `forget` a tab
 * that left the session.
 */
export interface WarningPassHook {
  readonly holdMs: number;
  pass(w: { tabId: number; type: "https_first" | "certificate"; url: string; cert?: CertKind }): Promise<{ passed: boolean; why?: string; final?: true }>;
  onWarning?(e: WarningEvent): void;
  navigated?(tabId: number, url: string): void;
  forget?(tabId: number): void;
}
/** No pass (a backend that cannot pass, or none plugged in): every warning applies, as it is (no pass was tried). */
export const NO_WARNING_PASS: WarningPassHook = { holdMs: 0, pass: async () => ({ passed: false }) };

/** The commands a blocked tab still takes: going to another address, closing it, showing it to the user. */
const ESCAPES: ReadonlySet<string> = new Set(["Page.navigate", "Target.closeTarget", "Target.activateTarget", "Page.bringToFront", "Page.close"]);
const isEscape = (c: SendContext): boolean => c.child === undefined && ESCAPES.has(c.method);
/** How often a blocked tab's title is read while its warning page has not shown its own title yet. */
const TITLE_POLL_MS = 250;

const WARNING_NAME: Record<InterstitialType, string> = {
  https_first: "HTTPS-First warning (the site has no https)",
  certificate: "certificate warning",
  safe_browsing: "Safe Browsing warning (a dangerous site)",
  other: "warning page",
};

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** The commands whose `url` sends the tab (or a request of it) to that address. */
const ADDRESS_COMMANDS: ReadonlySet<string> = new Set([
  "Page.navigate", "Target.createTarget", "Network.loadNetworkResource", "Fetch.continueRequest", "Network.continueInterceptedRequest",
]);
const REDIRECT = /^3\d\d$/;

/**
 * The address a command sends the tab or one of its requests to, if it names one: its `url`, or the Location of a
 * Fetch.fulfillRequest that answers a paused request with a redirect (an absolute address; a relative one stays on the
 * request's own origin).
 */
function addressOf(method: string, params: Record<string, unknown>): string | undefined {
  if (ADDRESS_COMMANDS.has(method)) return typeof params.url === "string" ? params.url : undefined;
  if (method !== "Fetch.fulfillRequest" || !REDIRECT.test(String(params.responseCode)) || !Array.isArray(params.responseHeaders)) return undefined;
  const loc = params.responseHeaders.find((h): h is { name: string; value: string } => isObj(h) && typeof h.name === "string" && h.name.toLowerCase() === "location" && typeof h.value === "string");
  if (loc === undefined) return undefined;
  try { return new URL(loc.value).href; } catch { return undefined; }
}

const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);
const errorText = (e: unknown): string => (e instanceof Error ? e.message : String(e));
const unref = <T>(t: T): T => { (t as { unref?: () => void }).unref?.(); return t; };
const CANNOT_ATTACH = /Cannot attach to this target/i;
const isThenable = (v: unknown): v is PromiseLike<void> => typeof (v as { then?: unknown } | undefined)?.then === "function";
const hostOf = (url: string): string => { try { return new URL(url).hostname.toLowerCase(); } catch { return ""; } };

/** What still reaches the clients of a tab on a blocked file: Target events and the Page lifecycle, nothing of the page. */
const PAGE_LIFECYCLE: ReadonlySet<string> = new Set([
  "Page.frameNavigated", "Page.frameAttached", "Page.frameDetached", "Page.frameStartedLoading", "Page.frameStoppedLoading",
  "Page.frameStartedNavigating", "Page.frameRequestedNavigation", "Page.frameScheduledNavigation", "Page.frameClearedScheduledNavigation",
  "Page.navigatedWithinDocument", "Page.loadEventFired", "Page.domContentEventFired", "Page.lifecycleEvent",
]);
/** What a blocked child of the tab refuses on the tab's own session too: they show (or record) every frame. */
const WHOLE_PAGE: ReadonlySet<string> = new Set(["Page.captureScreenshot", "Page.captureSnapshot", "Page.printToPDF", "Page.startScreencast"]);

/** What the guards need of their session. */
export interface GuardHost {
  readonly id: string;
  readonly label: string;
  readonly backend: Backend;
  howOf(tabId: number): OwnedHow | undefined;
  targetOf(tabId: number): string | undefined;
  report(kind: ControlEventKind, detail: Record<string, unknown>): void;
  warn(message: string): void;
  browser(): Config["browser"];
  fileRule(): LocalFileRule;
  /** The origins of the daemon's admin page while browser.block_admin is on (none while it is off). */
  adminOrigins(): ReadonlySet<string>;
  passHook(): WarningPassHook;
  /** The tab was attached and armed again (after the user's cancel): the dialog tracker hears how. */
  rearmed(tabId: number, armed: AttachResult): void;
  /**
   * The tab went to a page no extension may attach to: it is not listed any more, and its clients are told it is gone
   * (unless `told`: they were told already, or never heard of it).
   */
  unattachable(tabId: number, url: string, told: boolean): void;
}

type Signal = { kind: "nav" | "error_page" | "cannot_attach"; url: string };

interface TabState {
  /** The main frame's address as last known; undefined until the browser has said it (commands wait). */
  url: string | undefined;
  block?: TabGuard;
  deciding?: Promise<void>;
  /** A signal came while a decision ran: decide again once it ends (unless it blocked). */
  again?: Signal;
  /** How many decisions ended, and the guard the last one set (it holds for the commands that waited for it). */
  decisions: number;
  lastGuard?: TabGuard;
  /** The main frame's last navigation error (cleared when a page commits). */
  navError?: { error: string; url: string };
  /** Counts committed pages: a decision about an earlier page does not block a later one. */
  gen: number;
  canceled: boolean;
  reattaching?: Promise<void>;
  /** Child sessions by id, with their target ids; the ones on a blocked file. */
  children: Map<string, string | undefined>;
  blockedChildren: Set<string>;
  waiters: Set<() => void>;
  gone: boolean;
  /** The tab's address is being read from the browser (a command waits for an unknown one). */
  looking?: Promise<void>;
  /** The pass hook is passing the tab's warning now, and how many passes started (a held command records its hold, F4). */
  passing?: boolean;
  passes: number;
  /** The host whose warning is being passed: its pages, about:blank and error pages are the pass's own navigations. */
  passingHost?: string;
}

/** The guards of one session. */
export class TabGuards {
  private readonly tabs = new Map<number, TabState>();
  private pausedNow = false;

  constructor(private readonly host: GuardHost) {}

  get paused(): boolean { return this.pausedNow; }

  /** The failure a command to the tab would get now (a pause first), if any. */
  errorFor(tabId: number): SonbalError | undefined {
    if (this.pausedNow) return this.failure(tabId, { kind: "paused_by_user" });
    const g = this.tabs.get(tabId)?.block;
    return g ? this.failure(tabId, g) : undefined;
  }

  /** Refuses the session's own operations (opening, taking a tab) while the user paused it. */
  assertNotPaused(): void {
    if (this.pausedNow) throw this.failure(undefined, { kind: "paused_by_user" });
  }

  /** Whether a frame on `url` may not be read (J15), by the current browser.file_urls. */
  fileBlocked(url: string): boolean { return localFileBlocked(url, this.host.fileRule()); }

  /** Whether `url` is on the admin page while browser.block_admin is on (the second layer behind the browser's own rules, 9.4). */
  adminBlocked(url: string): boolean {
    const origins = this.host.adminOrigins();
    return origins.size > 0 && origins.has(originOf(url));
  }

  /** The blocked_by_policy failure for the admin page `url` in `tabId` (undefined: a new tab). */
  adminFailure(tabId: number | undefined, url: string): SonbalError { return this.failure(tabId, { kind: "admin_blocked", url }); }

  /**
   * The blocked_by_policy failure for a local path a command hands to a page (a file input, a drag) when it may not be
   * handed to it (J11, P15), with what to do next; undefined when it may. A relative path stays refused here: the
   * browser would read it from where it runs, not from the workspace. On the CDP wire it is `<path>: <reason>` with
   * cause blocked_by_policy (relay.ts errorOf); Sonbal's own tools also get its next steps.
   */
  uploadFailure(path: unknown): SonbalError | undefined {
    if (typeof path !== "string") return new SonbalError("blocked_by_policy", `${JSON.stringify(path)}: not a path`, { next_steps: ["Give each file as its full path."] });
    const rule = { ...this.host.fileRule(), purpose: "upload" as const, relative: "refuse" as const };
    const r = localPathRefusalOf(path, rule);
    return r === undefined ? undefined : new SonbalError("blocked_by_policy", `${path}: ${r.reason}`, { next_steps: localPathNextSteps(r, path, rule) });
  }

  /**
   * Whether an event of the tab may reach the clients: while the tab (or the child session it comes from) is on a blocked
   * file, only Target events and the Page lifecycle do (I-2).
   */
  deliverable(tabId: number, child: string | undefined, method: string): boolean {
    const st = this.tabs.get(tabId);
    if (!st) return true;
    const blocked = st.block?.kind === "local_file_blocked" || st.block?.kind === "admin_blocked" || (child !== undefined && st.blockedChildren.has(child));
    return !blocked || method.startsWith("Target.") || PAGE_LIFECYCLE.has(method);
  }

  /** The local_file_blocked failure for `url` in `tabId` (undefined: a new tab). */
  fileFailure(tabId: number | undefined, url: string): SonbalError {
    const e = this.failure(tabId, { kind: "local_file_blocked", url });
    // Asked before anything went to the browser: nothing was opened, and no server was reached.
    const r = url === "" ? undefined : localFileRefusal(url, this.host.fileRule());
    return r === undefined ? e : new SonbalError(e.cause, `a local file the browser tools may not read was not opened (${r.reason})`, { ...e.extra, next_steps: (e.extra.next_steps ?? []).filter((x) => x !== "Close the tab.") });
  }

  /** A tab joined the session at `url` ("" while its address is not known: its commands wait for it). */
  adopted(tabId: number, url: string): void {
    const st: TabState = { url: url === "" ? undefined : url, decisions: 0, gen: 0, canceled: false, children: new Map(), blockedChildren: new Set(), waiters: new Set(), gone: false, passes: 0 };
    const old = this.tabs.get(tabId);
    if (old) { old.gone = true; this.notify(old); }
    this.tabs.set(tabId, st);
    if (st.url === undefined) return;
    if (!isAttachable(st.url)) this.markUnattachable(tabId, st, st.url, true);
    else if (this.fileBlocked(st.url)) this.blockFile(tabId, st, st.url);
    else if (this.adminBlocked(st.url)) this.blockAdmin(tabId, st, st.url);
  }

  /** The tab is on a page no extension may attach to (the session found it so): its commands fail unattachable. */
  unattachable(tabId: number, url: string, told: boolean): void {
    const st = this.tabs.get(tabId);
    if (st) this.markUnattachable(tabId, st, url, told);
  }

  /** The daemon attached the tab anew: the old attachment's child sessions (and the blocks on them) are gone. */
  reattached(tabId: number): void {
    const st = this.tabs.get(tabId);
    if (!st) return;
    st.children.clear();
    st.blockedChildren.clear();
  }

  /** The tab left the session: what waits on it is let go. */
  forget(tabId: number): void {
    const st = this.tabs.get(tabId);
    if (!st) return;
    st.gone = true;
    this.tabs.delete(tabId);
    this.notify(st);
  }

  /** The "guards" stage. Without a guard on the tab it is synchronous; it waits only while the tab's address or warning is open. */
  check(c: SendContext): void | Promise<void> {
    if (this.pausedNow) throw this.failure(c.tabId, { kind: "paused_by_user" });
    this.refuseProtected(c);
    if (c.tabId === undefined) return;
    const tabId = c.tabId;
    const st = this.tabs.get(tabId);
    if (!st) return;
    const r = this.checkTab(c, tabId, st);
    // A history navigation goes back to an address the tab had: it is checked before the tab goes there.
    if (c.method !== "Page.navigateToHistoryEntry" || c.child !== undefined) return r;
    return isThenable(r) ? Promise.resolve(r).then(() => this.checkHistory(c, tabId)) : this.checkHistory(c, tabId);
  }

  /**
   * Refuses, before anything is sent, a command that names a protected address itself: a navigation, a new tab, a resource
   * load, or a paused request continued to it or answered with a redirect to it (I3: the page never sees such a rewrite, so
   * the frame guards would not either), on the admin page while browser.block_admin is on, or on a protected file (J15); and
   * a file handed to a file input or a drag that the upload rule refuses (J11, P15), as `<path>: <reason>` with cause
   * blocked_by_policy.
   */
  private refuseProtected(c: SendContext): void {
    const url = addressOf(c.method, c.params);
    if (url !== undefined && this.adminBlocked(url)) throw this.adminFailure(c.tabId, url);
    if (url !== undefined && this.fileBlocked(url)) throw this.fileFailure(c.tabId, url);
    const files = c.method === "DOM.setFileInputFiles" ? c.params.files
      : c.method === "Input.dispatchDragEvent" && isObj(c.params.data) ? c.params.data.files : undefined;
    if (!Array.isArray(files)) return;
    for (const f of files) {
      const failure = this.uploadFailure(f);
      if (failure) throw failure;
    }
  }

  private checkTab(c: SendContext, tabId: number, st: TabState): void | Promise<void> {
    if (st.canceled || st.reattaching) return this.reattachFirst(c, tabId, st);
    // Going elsewhere, closing the tab or showing it to the user need not wait for its address or its warning.
    if ((st.deciding || st.url === undefined) && !isEscape(c)) return this.held(c, tabId, st);
    this.judge(c, tabId, st);
  }

  /** The address of the history entry a navigation goes to, read from the tab first; one that cannot be read is not gone to. */
  private async checkHistory(c: SendContext, tabId: number): Promise<void> {
    let entries: unknown;
    try {
      const h = await this.host.backend.send(tabId, undefined, "Page.getNavigationHistory", {});
      entries = isObj(h) ? h.entries : undefined;
    } catch (e) {
      throw new SonbalError("unreachable", `the history entry's address in tab ${tabId} could not be checked (${errorText(e)}), so the tab was not sent back to it`, {
        next_steps: ["Send it again, or go to the address with Page.navigate."],
      });
    }
    const entry = Array.isArray(entries) ? entries.find((x) => isObj(x) && x.id === c.params.entryId) : undefined;
    const url = isObj(entry) ? str(entry.url) : undefined;
    if (url !== undefined && this.fileBlocked(url)) throw this.fileFailure(tabId, url);
  }

  /**
   * A command failed in the backend. "Cannot attach to this target" on a tab's root is the third warning signal: the
   * command fails with the tab's guard once the warning is decided. Answers the error to give the client.
   */
  onSendError(c: SendContext, e: unknown): unknown {
    if (c.tabId === undefined || c.child !== undefined || !CANNOT_ATTACH.test(errorText(e))) return e;
    const tabId = c.tabId;
    const st = this.tabs.get(tabId);
    if (!st || st.gone) return e;
    const n = st.decisions;
    this.signal(tabId, st, { kind: "cannot_attach", url: st.navError?.url ?? st.url ?? "" });
    return this.until(st, () => !st.deciding, this.holdCap()).then(() => {
      const g = st.block ?? (st.decisions > n ? st.lastGuard : undefined);
      return g ? this.failure(tabId, g) : e;
    });
  }

  onEvent(e: BackendEvent): void {
    switch (e.kind) {
      case "paused":
      case "resumed": {
        if (e.sessionId !== this.host.id) return;
        const paused = e.kind === "paused";
        if (paused === this.pausedNow) return;
        this.pausedNow = paused;
        // The extension let go of the tabs while the session was paused: each attaches again (and is checked) at its next command.
        if (!paused) for (const st of this.tabs.values()) st.canceled = true;
        this.host.report(paused ? "session.paused" : "session.resumed", { label: e.label });
        return;
      }
      case "nav_error": {
        const st = this.tabs.get(e.tabId);
        if (!st || e.frameId !== 0) return;
        st.navError = { error: e.error, url: e.url };
        // The browser rules' own block of the admin page (ERR_BLOCKED_BY_CLIENT) is no HTTPS-First warning.
        if (this.adminBlocked(e.url)) { if (st.block?.kind !== "admin_blocked") this.blockAdmin(e.tabId, st, e.url); return; }
        if (isWarningError(e.error)) this.signal(e.tabId, st, { kind: "nav", url: e.url });
        return;
      }
      case "detached": {
        const st = this.tabs.get(e.tabId);
        if (!st || (e.reason !== "canceled_by_user" && e.reason !== "pass_interrupted")) return;
        // The user pressed Cancel on the infobar, or a restarted extension found the tab in a pass window it closed: the
        // next command attaches again (the child sessions are gone).
        st.canceled = true;
        st.children.clear();
        st.blockedChildren.clear();
        if (e.reason === "canceled_by_user") this.host.report("debugger.canceled", { tabId: e.tabId });
        return;
      }
      case "cdp":
        this.onCdp(e.tabId, e.sessionId, e.method, isObj(e.params) ? e.params : {});
        return;
    }
  }

  /** The failure of a guard, with its next steps. */
  failure(tabId: number | undefined, g: TabGuard): SonbalError {
    const tab = tabId === undefined ? "the new tab" : `tab ${tabId}`;
    switch (g.kind) {
      case "interstitial":
        return new SonbalError("interstitial", `Chrome shows a ${WARNING_NAME[g.type]} in ${tab} instead of ${g.url}${g.final ? `; ${BRAND.product} never passes it` : g.why !== undefined ? `; it was not passed (${g.why})` : ""}`, {
          next_steps: [
            // A pass that was tried and did not pass: W6's advice (the user passes it once, Chrome remembers the site).
            ...(g.why !== undefined && !g.final ? [CONTROL_PASS_ADVICE] : []),
            ...(g.type !== "safe_browsing" ? ["If the user trusts the site, ask them to pass the warning in the browser themselves (`browser_tabs show` brings the tab up)."] : []),
            "Go to another address in the tab.",
            "Close the tab.",
          ],
        });
      case "local_file_blocked": {
        const r = localFileRefusal(g.url, this.host.fileRule());
        return new SonbalError("local_file_blocked", `${tab} opened a local file the browser tools may not read (${r?.reason ?? `a file under the ${BRAND.product} home, its master key file or /proc`}); the tab was sent to about:blank`, {
          ...(r?.setting !== undefined ? { setting: r.setting } : {}),
          next_steps: [r?.setting !== undefined ? `Only the user can allow it: ${r.setting}, on the ${BRAND.product} settings page, Allowed (${BRAND.cli} open allow).` : r?.kind === "own_share" ? "Give the file's path on this computer (C:\\...), not its network name." : "Use another file or address.", ...(r?.setting !== undefined ? ["Use another file or address."] : []), "Close the tab."],
        });
      }
      case "admin_blocked":
        return new SonbalError("blocked_by_policy", `${tab} opened the ${BRAND.product} admin page, which ${ADMIN_BLOCKED_WHY}; the tab was sent to about:blank`, {
          next_steps: ["Use another address.", "Close the tab.", `Only the user can allow it: browser.block_admin, on the ${BRAND.product} settings page, Allowed (${BRAND.cli} open allow).`],
        });
      case "unattachable":
        return new SonbalError("unattachable", `${tab} shows a page no extension may control (a browser page, an extension's page or the Web Store): ${g.url}`, {
          next_steps: ["There is no other way to control this page: go to another address with the tab tools, or close the tab."],
        });
      case "paused_by_user":
        return new SonbalError("paused_by_user", `the user paused the browser session "${this.host.label}" in the ${BRAND.product} extension's popup`, {
          next_steps: ["Ask the user to resume the session in the extension's popup (its toolbar icon), then call again."],
        });
    }
  }

  // Inside.

  private holdCap(): number { return Math.max(CONTROL_TIMEOUT_MS, this.host.passHook().holdMs); }

  private notify(st: TabState): void { for (const w of [...st.waiters]) w(); }

  /** Resolves true once `pred` holds (checked at each change of the tab), false after `ms`. */
  private until(st: TabState, pred: () => boolean, ms: number): Promise<boolean> {
    if (pred() || st.gone) return Promise.resolve(true);
    return new Promise<boolean>((resolve) => {
      const done = (v: boolean): void => { clearTimeout(timer); st.waiters.delete(check); resolve(v); };
      const check = (): void => { if (pred() || st.gone) done(true); };
      const timer = unref(setTimeout(() => done(pred()), ms));
      st.waiters.add(check);
    });
  }

  /** Refuses a command the tab's guards refuse (a blocked tab, a blocked child session, a screenshot over one). */
  private judge(c: SendContext, tabId: number, st: TabState): void {
    if (st.gone) throw new SonbalError("tab_not_owned", `tab ${tabId} left the browser session while the command waited`);
    if (st.block && !isEscape(c)) throw this.failure(tabId, st.block);
    if (c.child !== undefined && st.blockedChildren.has(c.child)) throw this.fileFailure(tabId, "");
    if (WHOLE_PAGE.has(c.method) && st.blockedChildren.size > 0) throw this.fileFailure(tabId, "");
  }

  /** A command to a tab whose address is not known yet, or whose warning is being decided: it waits for that, at most the cap (F4). */
  private async held(c: SendContext, tabId: number, st: TabState): Promise<void> {
    const deciding = st.deciding !== undefined;
    const n = st.decisions;
    const cap = deciding ? this.holdCap() : CONTROL_TIMEOUT_MS;
    const heldFrom = Date.now();
    const passing = st.passing === true;
    const passes = st.passes;
    // An unknown address is asked of the browser at once (I-7), not only waited for.
    if (st.url === undefined) st.looking ??= this.lookUp(tabId, st).finally(() => { st.looking = undefined; });
    const ok = await this.until(st, () => !st.deciding && st.url !== undefined, cap);
    // A hold that a warning pass made: the call's steps say how long (F4).
    if (passing || st.passes !== passes) c.held = { ms: Date.now() - heldFrom, why: "warning pass" };
    if (this.pausedNow) throw this.failure(tabId, { kind: "paused_by_user" });
    if (!ok) {
      const why = st.deciding
        ? `the warning page in tab ${tabId} was not decided within ${Math.round(cap / 1000)} s`
        : `tab ${tabId}'s address was not known within ${Math.round(cap / 1000)} s (the browser did not report it)`;
      throw new SonbalError("unreachable", `${why}, so the command was not sent`, {
        next_steps: ["Send the command again: nothing of it was sent.", "If it keeps happening, the tab may be stuck: reload or close it."],
      });
    }
    // The warning decided while it waited holds for it, even when the tab was sent to about:blank right after.
    const decided = st.decisions > n ? st.lastGuard : undefined;
    if (decided && !st.block && deciding && decided.kind === "interstitial") throw this.failure(tabId, decided);
    this.judge(c, tabId, st);
  }

  /** The tab's address from the browser, for a tab whose address no event gave: none yet is the initial about:blank. */
  private async lookUp(tabId: number, st: TabState): Promise<void> {
    const info = await this.lookup(tabId);
    if (st.gone || st.url !== undefined || typeof info !== "object") return;
    this.mainUrl(tabId, st, info.url === "" ? "about:blank" : info.url, undefined);
  }

  /**
   * The debugger let go of the tab (the user's cancel, or a pause that ended): it is attached and armed again before the
   * command goes (one attach for all that wait), the dialog tracker hears how, and its address is read again from the
   * browser (it may have gone anywhere meanwhile, unheard).
   */
  private async reattachFirst(c: SendContext, tabId: number, st: TabState): Promise<void> {
    st.reattaching ??= (async () => {
      try {
        const armed = await this.host.backend.attach(tabId);
        st.canceled = false;
        if (st.gone) return;
        this.host.rearmed(tabId, armed);
        const info = await this.lookup(tabId);
        if (!st.gone && typeof info === "object" && info.url !== "" && info.url !== st.url) this.mainUrl(tabId, st, info.url, undefined);
      } finally {
        st.reattaching = undefined;
      }
    })();
    await st.reattaching;
    if ((st.deciding || st.url === undefined) && !isEscape(c)) return this.held(c, tabId, st);
    this.judge(c, tabId, st);
  }

  private onCdp(tabId: number, child: string | undefined, method: string, p: Record<string, unknown>): void {
    const st = this.tabs.get(tabId);
    if (!st) return;
    switch (method) {
      case "Page.frameNavigated": {
        const frame = isObj(p.frame) ? p.frame : undefined;
        const url = str(frame?.url);
        if (!frame || url === undefined) return;
        if (child !== undefined) { if (this.fileBlocked(url)) this.blockChild(tabId, st, child, url); return; }
        if (frame.parentId === undefined) this.mainUrl(tabId, st, url, str(frame.unreachableUrl));
        else if (this.fileBlocked(url)) this.blockFile(tabId, st, url);   // a frame of the tab's own process: the whole tab
        return;
      }
      case "Target.attachedToTarget": {
        const sid = str(p.sessionId);
        const info = isObj(p.targetInfo) ? p.targetInfo : {};
        if (sid === undefined) return;
        st.children.set(sid, str(info.targetId));
        const url = str(info.url);
        if (url !== undefined && this.fileBlocked(url)) this.blockChild(tabId, st, sid, url);
        return;
      }
      case "Target.targetInfoChanged": {
        const info = isObj(p.targetInfo) ? p.targetInfo : {};
        const targetId = str(info.targetId);
        const url = str(info.url);
        if (targetId === undefined || url === undefined) return;
        if (child === undefined && targetId === this.host.targetOf(tabId)) { this.mainUrl(tabId, st, url, undefined); return; }
        for (const [sid, t] of st.children) if (t === targetId && this.fileBlocked(url)) this.blockChild(tabId, st, sid, url);
        return;
      }
      case "Target.detachedFromTarget": {
        const sid = str(p.sessionId);
        if (sid !== undefined) { st.children.delete(sid); st.blockedChildren.delete(sid); }
        return;
      }
      case "Page.frameRequestedNavigation":
      case "Page.frameStartedNavigating": {
        // Before the navigation commits: a protected file is blocked before the page could be read.
        const url = str(p.url);
        if (url === undefined) return;
        if (!this.fileBlocked(url)) {
          // The admin page, asked for by the tab's own main frame (a child session's frame is the browser rules' business).
          if (child === undefined && this.adminBlocked(url) && p.frameId === this.host.targetOf(tabId)) this.blockAdmin(tabId, st, url);
          return;
        }
        if (child !== undefined) this.blockChild(tabId, st, child, url);
        else this.blockFile(tabId, st, url);
        return;
      }
    }
  }

  /** The main frame is on `url` now (a committed page, or the target's own report). */
  private mainUrl(tabId: number, st: TabState, url: string, unreachable: string | undefined): void {
    // The pass's own navigations (the park at about:blank, the warning loaded again, the page after the press) are not a
    // new page: the pass's decision still holds for the tab (a navigation elsewhere is, and makes that decision stale).
    const passOwn = st.passing === true && (url === "about:blank" || /^chrome-error:/i.test(url) || hostOf(url) === st.passingHost);
    if (/^chrome-error:/i.test(url)) {
      // An error page: a warning page when its title says so, or after a warning's error (decided), else a failed navigation.
      st.url = url;
      const target = unreachable ?? st.navError?.url;
      if (target !== undefined && this.adminBlocked(target)) {
        if (st.block?.kind !== "admin_blocked") this.blockAdmin(tabId, st, target);
        this.notify(st);
        return;
      }
      if (!passOwn) this.signal(tabId, st, { kind: "error_page", url: unreachable ?? st.navError?.url ?? url });
      this.notify(st);
      return;
    }
    if (!passOwn) st.gen++;
    st.navError = undefined;
    st.url = url;
    if (!isAttachable(url)) this.markUnattachable(tabId, st, url, false);
    else if (this.fileBlocked(url)) this.blockFile(tabId, st, url);
    else if (this.adminBlocked(url)) this.blockAdmin(tabId, st, url);
    else if (st.block && unreachable === undefined && !((st.block.kind === "local_file_blocked" || st.block.kind === "admin_blocked") && url === "about:blank")) {
      // A page committed at an allowed address: the tab's block is over (another address, or the user passed the warning).
      // The about:blank a blocked file was sent to is not one.
      st.block = undefined;
    }
    this.notify(st);
  }

  private markUnattachable(tabId: number, st: TabState, url: string, told: boolean): void {
    if (st.block?.kind === "unattachable" && st.block.url === url) return;
    st.block = { kind: "unattachable", url };
    this.notify(st);
    this.host.unattachable(tabId, url, told);
  }

  /** A frame of the tab's own session is on a blocked file: the tab goes to about:blank and takes no command but an escape. */
  private blockFile(tabId: number, st: TabState, url: string): void {
    // A warning decision still running is about the page before: it must not replace this block.
    st.gen++;
    st.block = { kind: "local_file_blocked", url };
    this.host.report("local_file_blocked", { tabId, url });
    this.notify(st);
    this.host.backend.updateTab(tabId, { url: "about:blank" }).catch((e: unknown) => this.host.warn(`sending tab ${tabId} away from a blocked file failed: ${errorText(e)}`));
  }

  /** The tab's main frame is on the admin page while browser.block_admin is on: the tab goes to about:blank and takes no command but an escape. */
  private blockAdmin(tabId: number, st: TabState, url: string): void {
    st.gen++;
    st.block = { kind: "admin_blocked", url };
    this.host.report("admin_blocked", { tabId, url });
    this.notify(st);
    this.host.backend.updateTab(tabId, { url: "about:blank" }).catch((e: unknown) => this.host.warn(`sending tab ${tabId} away from the admin page failed: ${errorText(e)}`));
  }

  /** A child session (an out-of-process frame, a worker) is on a blocked file: its commands are refused, and the tab's screenshot. */
  private blockChild(tabId: number, st: TabState, sid: string, url: string): void {
    if (st.blockedChildren.has(sid)) return;
    st.blockedChildren.add(sid);
    this.host.report("local_file_blocked", { tabId, url, frame: true });
  }

  /** A warning signal: one decision at a time per tab; a signal during one is decided after it (unless it blocked). */
  private signal(tabId: number, st: TabState, s: Signal): void {
    if (st.block?.kind === "interstitial" || st.gone) return;
    if (st.deciding) { st.again = s; return; }
    st.lastGuard = undefined;
    st.deciding = (async () => {
      let sig: Signal | undefined = s;
      let blank: TabGuard | undefined;
      while (sig && !st.block && !st.gone) {
        st.again = undefined;
        blank = await this.decide(tabId, st, sig);
        sig = st.again;
      }
      return blank;
    })().then(
      (blank) => this.decided(tabId, st, blank),
      (e: unknown) => { this.host.warn(`deciding the warning page of tab ${tabId} failed: ${errorText(e)}`); this.decided(tabId, st, undefined); },
    );
  }

  private decided(tabId: number, st: TabState, blank: TabGuard | undefined): void {
    st.deciding = undefined;
    st.decisions++;
    this.notify(st);
    if (blank) void this.blankTab(tabId, st, blank);
  }

  /** The tab's info from the browser (undefined when it cannot be read; `gone` when it is closed). */
  private async lookup(tabId: number): Promise<TabInfo | "gone" | undefined> {
    let all: TabInfo[];
    try { all = await this.host.backend.tabs({ all: true }); } catch { return undefined; }
    return all.find((t) => t.tabId === tabId) ?? "gone";
  }

  /**
   * Decides one signal: reads the tab (waiting up to BLOCK_TITLE_WAIT_MS for a warning page's own title), classifies it,
   * asks the pass hook for HTTPS-First's or a passable certificate warning, and blocks the tab when it was not passed.
   * Answers the guard when the tab is to go to about:blank (browser.interstitial blank, a tab Sonbal opened).
   */
  private async decide(tabId: number, st: TabState, s: Signal): Promise<TabGuard | undefined> {
    const gen = st.gen;
    const stale = (): boolean => st.gone || st.gen !== gen;
    let info = await this.lookup(tabId);
    const titleMatters = (): boolean => s.kind === "cannot_attach" || isWarningError(st.navError?.error);
    // The warning page's own title comes a moment after the error: wait for it, BLOCK_TITLE_WAIT_MS of wall time at most.
    const titleBy = Date.now() + BLOCK_TITLE_WAIT_MS;
    while (typeof info === "object" && titleMatters() && isDefaultTitle(info.title, [s.url, info.url]) && Date.now() < titleBy) {
      await new Promise<void>((r) => { unref(setTimeout(r, TITLE_POLL_MS)); });
      if (stale()) return undefined;
      info = await this.lookup(tabId);
    }
    if (stale() || info === "gone") return undefined;
    const tab = info;
    if (s.kind === "cannot_attach" && tab && !isAttachable(tab.url)) { this.markUnattachable(tabId, st, tab.url, false); return undefined; }
    const error = st.navError?.error;
    const title = tab?.title;
    // An error page is a warning page only by its error or title; "Cannot attach to this target" also by an error page itself.
    const evidence = isWarningError(error) || isWarningTitle(title) || (s.kind === "cannot_attach" && /^chrome-error:/i.test(st.url ?? ""));
    if (!evidence) {
      // A DNS failure's error page, or another plain failure: not a warning page. "Cannot attach to this target" with no
      // sign of one: the tab cannot be controlled now (it is not sent anywhere); a page that commits lifts it.
      if (s.kind === "cannot_attach") {
        const url = tab?.url ?? s.url;
        st.block = { kind: "unattachable", url };
        st.lastGuard = st.block;
        this.host.report("target.unattachable", { tabId, url, cause: "cannot_attach" });
      }
      return undefined;
    }
    const url = s.kind === "cannot_attach" ? (st.navError?.url ?? tab?.url ?? s.url) : s.url;
    // A blocked page whose title could not be read is never taken for HTTPS-First's (it may be Safe Browsing's).
    let type: InterstitialType = !tab && error === BLOCKED_BY_CLIENT
      ? "other"
      : interstitialType({ ...(error !== undefined ? { error } : {}), ...(title !== undefined ? { title } : {}), url, urls: tab ? [tab.url] : [] });
    const cert = type === "certificate" && error !== undefined ? passableCert(error) : undefined;
    this.reportWarning(tabId, type, url);
    let why: string | undefined;
    if (type === "https_first" || cert !== undefined) {
      let r: { passed: boolean; why?: string; final?: true };
      st.passing = true;
      st.passingHost = hostOf(url);
      st.passes++;
      try {
        r = await this.host.passHook().pass({ tabId, type: type === "https_first" ? "https_first" : "certificate", url, ...(cert !== undefined ? { cert } : {}) });
      } catch (e) {
        this.host.warn(`passing the warning of tab ${tabId} failed: ${errorText(e)}`);
        r = { passed: false };
      } finally {
        st.passing = false;
      }
      if (stale()) return undefined;
      if (r.passed) return undefined;
      if (r.why === DANGER) { type = "safe_browsing"; this.reportWarning(tabId, type, url); }
      // A block of a host whose warning was passed: not that warning again (it may be another one). Final, as for reads.
      else if (r.final) { type = "other"; this.reportWarning(tabId, type, url); }
      else why = r.why;
    }
    const guard: TabGuard = {
      kind: "interstitial", type, url, ...(isFinalWarning(type) ? { final: true as const } : {}), ...(type === "certificate" && cert !== undefined ? { cert } : {}),
      ...(why !== undefined && !isFinalWarning(type) ? { why } : {}),
    };
    st.block = guard;
    st.lastGuard = guard;
    return this.host.browser().interstitial === "blank" && this.host.howOf(tabId) !== "taken" ? guard : undefined;
  }

  private reportWarning(tabId: number, type: InterstitialType, url: string): void {
    this.host.report("interstitial", { tabId, type, url, ...(isFinalWarning(type) ? { final: true } : {}) });
  }

  /** browser.interstitial blank: a tab Sonbal opened goes to about:blank, so its next command is not blocked (6.2). */
  private async blankTab(tabId: number, st: TabState, guard: TabGuard): Promise<void> {
    try {
      await this.host.backend.updateTab(tabId, { url: "about:blank" });
    } catch (e) {
      this.host.warn(`sending tab ${tabId} away from its warning page failed: ${errorText(e)}`);
      return;
    }
    if (st.block === guard) { st.block = undefined; this.notify(st); }
  }
}
