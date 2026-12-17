// Passing Chrome's HTTPS-First and passable certificate warnings on control tabs (B1 Task 17, design 5 6.2, RB1, RB2):
// the session's pass hook (Task 16's guards ask it before they block a tab). The extension reports the warning (`ev
// warning`); the daemon checks it and starts the pass (`pass.start` through Backend.passWarning), so a page can never
// start one on its own. The rules:
// - owned tabs only, and only for a navigation the daemon started in the tab (Page.navigate, openTab, Target.createTarget)
//   or one of its server redirects: a navigation the page made by itself (a script's location = ...) is otherSite, as
//   for W6's reads;
// - once per navigation of the tab (one report of the extension gives one pass at most);
// - a certificate warning on an HSTS host is not passed (a person could not pass it either); a probe that could not tell
//   passes it, stated as hsts: "unchecked" (RB12), unless browser.cert_pass is strict;
// - a block that follows a passed warning of the same host is final (it may be another warning with the host's title);
// - Safe Browsing's warning never gets here (the guards' classifier makes it final first).
// While a pass runs, the guards hold the tab's commands up to PASS_REQUEST_MS (F4); the session's other tabs go on.
import { HSTS_REFUSAL, HSTS_UNCHECKED_REFUSAL, type HstsResult } from "../browser/cert-pass.js";
import { DANGER, PASS_REQUEST_MS, PASS_WHY, type AttachResult } from "../extension/protocol.js";
import type { CertKind } from "../render-types.js";
import { BLOCK_TITLE_WAIT_MS } from "../warning-kind.js";
import type { WarningPassHook } from "./guards.js";
import type { ControlSession } from "./session.js";
import type { WarningEvent } from "./types.js";

export { PASS_REQUEST_MS };
/** The extension's report follows its nav_error after its own title wait: a pass waits for it this long at most. */
export const WARNING_REPORT_MS = BLOCK_TITLE_WAIT_MS + 2_000;
/** A report older than this is not about the warning being decided now. */
const REPORT_TTL_MS = 30_000;
/** Why a control tab's warning was not passed, beyond W6's PASS_WHY and what the extension and the hub answer. */
export const PASSER_WHY = {
  notOwned: "the tab is not the session's",
  // The reporter is the extension or the dedicated window's pipe backend: the text names neither.
  noReport: "the browser did not report this warning",
  otherKind: "the browser reported another kind of warning",
  noPass: "this browser cannot pass warnings",
} as const;

/** What the passer uses of its session (a reattach is told to it: its relay and its guards drop the old attachment's children). */
export type PasserSession = Pick<ControlSession, "owns" | "backend" | "report" | "log" | "dialogs" | "reattached">;

const hostOf = (url: string): string => { try { return new URL(url).hostname.toLowerCase(); } catch { return ""; } };
/** An address as navigations are compared: host, path and query, without scheme or fragment (HTTPS-First may upgrade the scheme). */
const navKey = (url: string): string | undefined => {
  try { const u = new URL(url); return /^https?:$/.test(u.protocol) ? `${u.host.toLowerCase()}${u.pathname}${u.search}` : undefined; } catch { return undefined; }
};
const errorText = (e: unknown): string => (e instanceof Error ? e.message : String(e));
/** The warn line of a reclaim that failed (the warning still counts as passed). */
const reclaimFailed = (tabId: number, e: unknown): string => `taking tab ${tabId} back after its warning pass failed: ${errorText(e)}`;
/** How long the check of the tab's attachment after a pass may take before it counts as failed (Task 17b, R6). */
export const RECLAIM_PROBE_MS = 2_000;
/** How the session took its tab's attachment back after a pass (`reclaim` on the passed event). */
export type Reclaim = "kept" | "reattached" | "failed";
/** Chrome's answer to an attach of a tab that is attached: the tab is attached (R6). */
const ALREADY_ATTACHED = /another debugger is already attached/i;

export class WarningPasser implements WarningPassHook {
  readonly holdMs = PASS_REQUEST_MS;
  /** The extension's last report per tab, not yet used by a pass. */
  private readonly reports = new Map<number, { e: WarningEvent; at: number }>();
  private readonly waiters = new Set<() => void>();
  /** The hosts whose warning was passed, per tab. */
  private readonly passedHosts = new Map<number, Set<string>>();
  /** The last navigation the daemon started in each tab (navKey). */
  private readonly started = new Map<number, string>();

  /** `o.hsts`: the HSTS probe of control tabs (sessions.ts controlHsts: cert-pass.ts hstsHost under browser.cert_pass). */
  constructor(private readonly session: PasserSession, private readonly o: { hsts: (url: URL) => Promise<HstsResult> }) {}

  /**
   * The daemon started a navigation in the tab: it is the tab's own from now on, and what earlier passes knew of the tab
   * (a passed host, a report) is dropped.
   */
  navigated(tabId: number, url: string): void {
    const key = navKey(url);
    if (key === undefined) return;
    this.started.set(tabId, key);
    this.passedHosts.delete(tabId);
    this.reports.delete(tabId);
  }

  /** The tab left the session (closed, released). */
  forget(tabId: number): void {
    this.started.delete(tabId);
    this.passedHosts.delete(tabId);
    this.reports.delete(tabId);
  }

  /** The extension reported a warning in one of the session's tabs (`ev warning`). */
  onWarning(e: WarningEvent): void {
    if (!this.session.owns(e.tabId)) return;
    this.reports.set(e.tabId, { e, at: Date.now() });
    for (const w of [...this.waiters]) w();
  }

  async pass(w: { tabId: number; type: "https_first" | "certificate"; url: string; cert?: CertKind }): Promise<{ passed: boolean; why?: string; final?: true }> {
    const { tabId } = w;
    if (!this.session.owns(tabId)) return { passed: false, why: PASSER_WHY.notOwned };
    const host = hostOf(w.url);
    if (w.type === "https_first" && this.passedHosts.get(tabId)?.has(host)) return { passed: false, final: true };
    // The browser said it passes no control tab's warning now: nothing is waited for or probed.
    const off = this.session.backend.passesOff?.();
    if (off !== undefined) return { passed: false, why: off };
    const report = await this.reportFor(tabId, host);
    if (!report) return { passed: false, why: PASSER_WHY.noReport };
    // One report, one pass: a second warning of the same navigation is not passed again.
    this.reports.delete(tabId);
    if (report.type !== w.type) return { passed: false, why: PASSER_WHY.otherKind };
    // The reported navigation must be one the daemon started (not the page's own), and the warning its host or a redirect's.
    const own = this.started.get(tabId);
    if (own === undefined || navKey(report.url) !== own) return { passed: false, why: PASS_WHY.otherSite };
    if (host !== hostOf(report.url) && !report.redirects.map((h) => h.toLowerCase()).includes(host)) return { passed: false, why: PASS_WHY.otherSite };
    // RB12: a probe that could not tell passes by default (the event says hsts: "unchecked"); under browser.cert_pass
    // strict it counted as HSTS, and the refusal says why.
    const hsts: HstsResult = w.type === "certificate" ? await this.hsts(w.url) : { hsts: false };
    if (hsts.hsts) return { passed: false, why: hsts.unchecked ? HSTS_UNCHECKED_REFUSAL : HSTS_REFUSAL };
    const backend = this.session.backend;
    if (!backend.passWarning) return { passed: false, why: PASSER_WHY.noPass };
    const started = Date.now();
    let r: { passed: boolean; why?: string; pressed?: true };
    try {
      r = await backend.passWarning(tabId, w.type, host);
    } catch (e) {
      r = { passed: false, why: errorText(e) };
    }
    if (!r.passed) {
      // F4: how long the tab's commands were held for it, in the event too.
      this.session.report("warning.not_passed", { tabId, url: w.url, host, type: w.type, ...(r.why !== undefined ? { why: r.why } : {}), held_ms: Date.now() - started });
      return { passed: false, ...(r.why !== undefined ? { why: r.why === DANGER ? DANGER : r.why } : {}) };
    }
    let hosts = this.passedHosts.get(tabId);
    if (!hosts) { hosts = new Set(); this.passedHosts.set(tabId, hosts); }
    hosts.add(host);
    // The attachment is taken back before the pass is reported: the tab's commands stay held through it (held_ms counts it).
    let reclaim: Reclaim;
    try {
      reclaim = await this.reclaimAfterPass(tabId);
    } catch (e) {
      this.session.log.warn(reclaimFailed(tabId, e));
      reclaim = "failed";
    }
    // RB1: the pass window came to the front for the press (W6 gives the focus back); the event says so.
    const held_ms = Date.now() - started;
    if (w.type === "https_first") this.session.report("http_warning_passed", { tabId, host, front: true, reclaim, held_ms });
    else this.session.report("certificate_warning_passed", { tabId, host, front: true, ...(w.cert !== undefined ? { cert: w.cert } : {}), ...(hsts.unchecked ? { hsts: "unchecked" } : {}), reclaim, held_ms });
    // A failed reclaim still passed the warning: the tab's next command meets the broken attachment and gets its own error.
    return { passed: true };
  }

  /**
   * The session takes the tab's attachment back after a pass moved it into the pass window and back (Task 1's R6: when
   * pass.start answers passed, the page has committed and the same attachment works again). One command on the tab
   * checks it, within RECLAIM_PROBE_MS: it answers, the attachment is kept (no detach, no attach; the dialog arming is
   * the same session's). It fails or does not answer in time: detach (a failure is ignored), then attach and arm the
   * dialogs again, and the session drops the old attachment's child sessions (its relay's clients and its guards). An
   * attach answered "Another debugger is already attached" means the old attachment is still there (it may be live): it
   * is kept as it is, its children too.
   */
  async reclaimAfterPass(tabId: number): Promise<Reclaim> {
    const backend = this.session.backend;
    if (await this.probe(tabId)) return "kept";
    await backend.detach(tabId).catch(() => undefined);
    let armed: AttachResult;
    try {
      armed = await backend.attach(tabId);
    } catch (e) {
      if (ALREADY_ATTACHED.test(errorText(e))) return "kept";
      this.session.log.warn(reclaimFailed(tabId, e));
      return "failed";
    }
    // The old attachment is gone: its child sessions and contexts are dropped, as for a lost one.
    this.session.reattached(tabId);
    if (this.session.owns(tabId)) this.session.dialogs.attached(tabId, armed);
    return "reattached";
  }

  /** Whether the tab's attachment answers one command within RECLAIM_PROBE_MS. */
  private probe(tabId: number): Promise<boolean> {
    return new Promise((resolve) => {
      const timer = setTimeout(() => resolve(false), RECLAIM_PROBE_MS);
      (timer as { unref?: () => void }).unref?.();
      this.session.backend.send(tabId, undefined, "Runtime.evaluate", { expression: "1", returnByValue: true })
        .then(() => { clearTimeout(timer); resolve(true); }, () => { clearTimeout(timer); resolve(false); });
    });
  }

  /** The HSTS probe of the warning's address; one that throws could not tell (unchecked, not HSTS: the probe's own default). */
  private async hsts(url: string): Promise<HstsResult> {
    let u: URL;
    try { u = new URL(url); } catch { return { hsts: false }; }
    try { return await this.o.hsts(u); } catch { return { hsts: false, unchecked: true }; }
  }

  /** The tab's unused report of a warning of `host`, waited for up to WARNING_REPORT_MS. */
  private reportFor(tabId: number, host: string): Promise<WarningEvent | undefined> {
    const fresh = (): WarningEvent | undefined => {
      const r = this.reports.get(tabId);
      return r && Date.now() - r.at <= REPORT_TTL_MS && r.e.host.toLowerCase() === host ? r.e : undefined;
    };
    const now = fresh();
    if (now) return Promise.resolve(now);
    return new Promise((resolve) => {
      const done = (v: WarningEvent | undefined): void => { clearTimeout(timer); this.waiters.delete(check); resolve(v); };
      const check = (): void => { const r = fresh(); if (r) done(r); };
      const timer = setTimeout(() => done(fresh()), WARNING_REPORT_MS);
      (timer as { unref?: () => void }).unref?.();
      this.waiters.add(check);
    });
  }
}
