// Whether a click (or a key) took the page elsewhere. The engine answers a click before the page it leads to is there, so the
// next command could still meet the old page, and the answer could not say where the click led.
import type { ToolSession } from "./tool-session.js";

/** The browser tells of a navigation a click asked for within this time; a page that asks for none costs no more. */
export const ASKED_WITHIN_MS = 60;
/** How long the new page's server may take to answer before the click's own answer goes without it. */
export const ARRIVE_MS = 5_000;

export interface Leaving {
  /** Waits for a navigation that began since, until the new page is there; undefined when none began. */
  arrived(o: { deadline: number; signal?: AbortSignal }): Promise<string | undefined>;
  /** The address is a new page's, not one the page gave itself. */
  newPage(): boolean;
  stop(): void;
}

export function watchLeaving(ts: ToolSession, tab: number): Leaving {
  const s = ts.session;
  const main = s.ownedTabs().find((t) => t.tabId === tab)?.targetId;
  const from = s.owned().find((t) => t.tabId === tab)?.url;
  let asked = false;
  let url: string | undefined;
  let loaded = false;
  let wake: (() => void) | undefined;
  const stop = s.listen(tab, ["Page.frameRequestedNavigation", "Page.frameStartedNavigating", "Page.frameNavigated", "Page.navigatedWithinDocument"], (method, p, child) => {
    if (child !== undefined) return;
    if (method === "Page.frameNavigated") {
      const f = p.frame as { parentId?: unknown; url?: unknown } | undefined;
      if (f === undefined || f.parentId !== undefined || typeof f.url !== "string") return;
      url = f.url;
      loaded = true;
    } else if (method === "Page.navigatedWithinDocument") {
      if (p.frameId !== main || typeof p.url !== "string" || p.url === from) return;
      url = p.url;
    } else if (p.frameId === main && (p.disposition === undefined || p.disposition === "currentTab") && !/sameDocument/i.test(String(p.navigationType ?? ""))) asked = true;
    else return;
    wake?.();
  });
  const until = async (done: () => boolean, ms: number, signal?: AbortSignal): Promise<void> => {
    const end = s.clock.now() + ms;
    while (!done() && signal?.aborted !== true) {
      const left = end - s.clock.now();
      if (left <= 0) return;
      await new Promise<void>((resolve) => {
        const t = setTimeout(resolve, Math.min(left, 250));
        wake = () => { clearTimeout(t); resolve(); };
      });
      wake = undefined;
    }
  };
  return {
    async arrived(o) {
      await until(() => asked || url !== undefined, ASKED_WITHIN_MS, o.signal);
      if (asked && url === undefined) await until(() => url !== undefined, Math.min(ARRIVE_MS, Math.max(0, o.deadline - s.clock.now())), o.signal);
      return url;
    },
    newPage: () => loaded,
    stop,
  };
}
