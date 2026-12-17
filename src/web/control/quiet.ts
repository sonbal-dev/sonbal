// Quiet mode, the gate side (B4 Task 7, design 5 9.3): on a quiet site no engine runs and no Runtime.enable is let through, so
// the page cannot tell a debugger is attached. A site is quiet by browser.quiet_sites, by a site rule with browser.quiet, or
// because the session switched quiet mode on (browser_tabs quiet on). Entering a tab stops the session's engines (they enable
// Runtime on every tab they touch) and sends Runtime.disable on the tab's root and child sessions: the gate itself sends it,
// since a Runtime.disable from a client's separate session is answered and dropped (cdp.ts, SeparateSession; field fact F5).
import { SonbalError } from "../../core/types.js";
import type { ControlCore } from "./session.js";
import type { ToolSession } from "./tool-session.js";

/** Why a tab is quiet. */
export type QuietWhy = "config" | "rule" | "session";

/** How long one Runtime.disable may take: a tab that does not answer is left as it is (its Runtime.enable stays refused). */
const DISABLE_TIMEOUT_MS = 3_000;

/** The message the gate answers a refused Runtime.enable with. */
export const QUIET_ENABLE_REFUSED = "'Runtime.enable' is refused: quiet mode is on for this tab";

/** What `browser` and `browser_run` answer on a quiet tab (no engine runs there). */
export function quietRefusal(): SonbalError {
  return new SonbalError("quiet_mode", "quiet mode is on for this tab: engines do not run here", {
    next_steps: ["browser with open, snapshot -i, click @ref, fill @ref, press, scroll or get text; browser_shot; browser_input; browser_read; browser_tabs quiet off"],
  });
}

/** Whether `pattern` ("example.com" or "*.example.com", lowercase) covers `host`: the host itself, and under "*." everything below it too. */
function covers(pattern: string, host: string): boolean {
  if (pattern.startsWith("*.")) { const base = pattern.slice(2); return host === base || host.endsWith(`.${base}`); }
  return host === pattern;
}

/** Whether `host` is a quiet one: it matches a pattern of browser.quiet_sites, or the site rule that matches it says quiet. */
export function quietHost(host: string, o: { sites: string[]; rule?: { quiet?: boolean } }): boolean {
  const h = host.toLowerCase();
  return o.rule?.quiet === true || o.sites.some((p) => covers(p, h));
}

/**
 * Whether a page-hook site (a registrable domain, or an origin) may hold a quiet host: its hook would run on the quiet host too,
 * so the site is left out when a pattern is for it or for a host under it.
 */
export function siteHasQuietHost(site: string, sites: string[]): boolean {
  let host = site.toLowerCase();
  try { if (host.includes("://")) host = new URL(host).hostname; } catch { /* kept as it is */ }
  return sites.some((p) => { const base = p.startsWith("*.") ? p.slice(2) : p; return base === host || base.endsWith(`.${host}`) || covers(p, host); });
}

/** The quiet mode of one tool session. */
export class QuietState {
  /** `browser_tabs quiet on`: every tab of the session is quiet, whatever its site. */
  session = false;
  /** The host each tab was entered on (so a tab is entered once per host; a tab that is loud again is forgotten). */
  private readonly entered = new Map<number, string>();
  /** The tabs being entered now. */
  private readonly entering = new Set<number>();

  constructor(private readonly ts: ToolSession, private readonly core: Pick<ControlCore, "config" | "webRules">) {}

  private urlOf(tab: number): string | undefined { return this.ts.session.owned().find((t) => t.tabId === tab)?.url; }

  /** Why the tab is quiet at `url` (the tab's current address when omitted), or undefined. */
  private whyAt(url: string | undefined): { why: QuietWhy; host: string } | undefined {
    let host = "";
    let rule: { quiet?: boolean } | undefined;
    if (url !== undefined) {
      try {
        const u = new URL(url);
        host = u.hostname;
        rule = this.core.webRules.matchBrowser(u)?.rule.browser;
      } catch { /* not an address (about:blank...): no host */ }
    }
    if (this.session) return { why: "session", host };
    if (host === "") return undefined;
    if (quietHost(host, { sites: this.core.config.get().browser.quiet_sites })) return { why: "config", host };
    if (rule?.quiet === true) return { why: "rule", host };
    return undefined;
  }

  /** Whether the tab is quiet now: it reads the tab's current address. */
  isQuiet(tab: number): boolean { return this.whyAt(this.urlOf(tab)) !== undefined; }

  /** How many of the session's tabs are quiet now. */
  count(): number { return this.ts.session.owned().filter((t) => this.isQuiet(t.tabId)).length; }

  /**
   * Makes the tab quiet (see the file head): the session's engines stop, Runtime is disabled on its root and child sessions, and
   * `quiet.entered {tab, host, why}` is reported, once per tab and host. `url`: the address the tab is about to open (a
   * navigation into a quiet site enters first). A Runtime.disable that fails is logged; the gate still refuses Runtime.enable.
   */
  async enter(tab: number, why: QuietWhy, url?: string): Promise<void> {
    const host = this.whyAt(url ?? this.urlOf(tab))?.host ?? "";
    if (this.entered.get(tab) === host || this.entering.has(tab)) return;
    this.entering.add(tab);
    const s = this.ts.session;
    const failed = (what: string, e: unknown): void => { ok = false; s.log.warn(`browser session ${s.id}: ${what} failed on tab ${tab}: ${e instanceof Error ? e.message : String(e)}`); };
    let ok = true;
    try {
      try { await this.ts.reset("quiet mode: engines do not run on a quiet tab"); } catch (e) { failed("stopping the engines for quiet mode", e); }
      for (const f of s.frames(tab)) {
        try { await s.command(tab, "Runtime.disable", {}, { ...(f.child !== undefined ? { child: f.child } : {}), timeoutMs: DISABLE_TIMEOUT_MS }); } catch (e) { failed("Runtime.disable for quiet mode", e); }
      }
    } finally { this.entering.delete(tab); }
    // Only a complete entry counts: a failure is tried again at the next call (the gate refuses Runtime.enable meanwhile).
    if (!ok) return;
    this.entered.set(tab, host);
    s.report("quiet.entered", { tabId: tab, host, why });
    s.quietChanged();
  }

  /** Whether an address is on a quiet site (what a navigation to it would enter). */
  wouldBeQuiet(url: string): boolean { return this.whyAt(url) !== undefined; }

  /** A navigation to `url` is about to start in `tab`: a quiet address enters first. */
  async beforeNavigate(tab: number, url: string): Promise<void> {
    const q = this.whyAt(url);
    if (q) await this.enter(tab, q.why, url);
  }

  /**
   * The tab's main frame committed `url` (any navigation: an engine's click or script, the page itself), B4 I8. On a quiet
   * address Runtime is disabled on the tab at once and the page hook's sites are worked out again, so the page does not see
   * the debugger until the next call's sweep. The engines are left running (a running call is not cut off; the gate refuses
   * their Runtime.enable) and the tab is not marked entered, so the next sweep still stops them and reports `quiet.entered`.
   * A loud address forgets the tab's entry (an engine may enable Runtime there), so a later return disables Runtime again.
   */
  async navigated(tab: number, url: string): Promise<void> {
    const s = this.ts.session;
    const q = this.whyAt(url);
    if (q === undefined) {
      if (this.entered.delete(tab)) s.quietChanged();
      return;
    }
    // Entered on this host already (Sonbal's own open enters before it navigates), or being entered now: Runtime is off.
    if (this.entered.get(tab) === q.host || this.entering.has(tab)) return;
    s.quietChanged();
    for (const f of s.frames(tab)) {
      try { await s.command(tab, "Runtime.disable", {}, { ...(f.child !== undefined ? { child: f.child } : {}), timeoutMs: DISABLE_TIMEOUT_MS }); } catch (e) {
        s.log.warn(`browser session ${s.id}: Runtime.disable for quiet mode failed on tab ${tab} after a navigation: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
  }

  /** A call starts: every tab that is quiet now is entered (an engine's navigation into a quiet site is seen here), and a tab that is loud is forgotten. */
  async sweep(): Promise<void> {
    const owned = this.ts.session.owned();
    let changed = false;
    for (const tab of [...this.entered.keys()]) if (!owned.some((t) => t.tabId === tab)) { this.entered.delete(tab); changed = true; }
    for (const t of owned) {
      const q = this.whyAt(t.url);
      if (q) await this.enter(t.tabId, q.why);
      else if (this.entered.delete(t.tabId)) changed = true;
    }
    if (changed) this.ts.session.quietChanged();
  }

  /** `browser_tabs quiet on|off`: switches the session flag and looks at every tab (on enters them; off forgets those that are loud again). The tabs quiet now. */
  async set(on: boolean): Promise<number> {
    this.session = on;
    this.ts.session.quietChanged();
    await this.sweep();
    return this.count();
  }
}
