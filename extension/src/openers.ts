// The tabs that other tabs open (window.open, a link with target=_blank). Chrome reports such a tab twice, in either
// order: tabs.onCreated (with its openerTabId) and webNavigation.onCreatedNavigationTarget (with its source tab). This
// listens to both once for the whole extension and reports each tab once, so the Reader (whose read tabs open pop-ups)
// and ControlOps (whose control tabs do) each take the tabs whose opener is theirs, and neither sees the other's.

import { FocusKeeper } from "./focus.js";

/** Which browser event reported the tab first. */
export type OpenedVia = "tabs.onCreated" | "webNavigation";

/**
 * A tab `openerTabId` opened. `url`: where it is going, when the event said. `again`: a second report of the same tab,
 * made only because the first did not carry its address and this one does (the Reader checks the address again;
 * a listener that counts tabs ignores it).
 */
export type OpenedListener = (tabId: number, openerTabId: number, url: string | undefined, via: OpenedVia, again: boolean) => void;

/** At most this many opened tabs are remembered for the de-duplication (a closed tab is forgotten at once). */
export const OPENED_KEPT_MAX = 1_000;

/** An address worth reporting: not empty and not the blank page every new tab starts on. */
const addressOf = (url: string | undefined): string | undefined => (url === undefined || url === "" || url === "about:blank" ? undefined : url);

export class Openers {
  /** Gives the focus back when an opened window took it from the user's (the two that know whose the opener is ask for it). */
  readonly focus = new FocusKeeper();
  private readonly listeners: OpenedListener[] = [];
  /** The tabs reported so far, by id: whether the report carried an address. */
  private readonly seen = new Map<number, boolean>();

  /** Registers the browser event listeners: make it at the service worker's top level. */
  constructor() {
    chrome.tabs.onCreated.addListener((tab) => {
      if (tab.id !== undefined && tab.openerTabId !== undefined) this.report(tab.id, tab.openerTabId, tab.pendingUrl || tab.url || undefined, "tabs.onCreated");
    });
    chrome.webNavigation.onCreatedNavigationTarget.addListener((d) => this.report(d.tabId, d.sourceTabId, d.url || undefined, "webNavigation"));
    chrome.tabs.onRemoved.addListener((tabId) => { this.seen.delete(tabId); });
  }

  /** Calls `l` for every tab another tab opens. */
  onOpened(l: OpenedListener): void {
    this.listeners.push(l);
  }

  private report(tabId: number, openerTabId: number, url: string | undefined, via: OpenedVia): void {
    const had = this.seen.get(tabId);
    const addressed = addressOf(url) !== undefined;
    if (had === true || (had === false && !addressed)) return;   // the other event of a tab already reported
    this.seen.delete(tabId);
    this.seen.set(tabId, addressed);
    while (this.seen.size > OPENED_KEPT_MAX) this.seen.delete(this.seen.keys().next().value!);
    for (const l of this.listeners) {
      // One listener's failure must not keep the tab from the other.
      try { l(tabId, openerTabId, url, via, had !== undefined); } catch (e) { console.warn(`an opened-tab listener failed: ${String(e)}`); }
    }
  }
}
