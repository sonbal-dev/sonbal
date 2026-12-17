// The page hook's extension side (B1, design 5 6.5): which sites carry it, and what its bridge reports. The hook
// (hook.js, MAIN world) and its bridge (hook-bridge.js, ISOLATED) are registered for the sites of control sessions
// only, never `<all_urls>`, because a page can tell that its functions are wrapped.
import { BRAND } from "../../src/brand.js";
import { sitePatterns, type ExtEvent, type HookDialog } from "../../src/web/extension/wire.js";
import { asHookReport, HOOK_MESSAGE } from "./hook-channel.js";

export { sitePatterns };

/** The page hook's last dialog of a tab is kept this long: the debugger attach reads it when a dialog stood open before it. */
export const HOOK_DIALOG_MS = 30_000;
/** At most this many tabs' hook dialogs are kept (the oldest go first). */
const HOOK_DIALOGS_MAX = 200;
/** A dialog the opener's wrapper reported for a popup and the popup's own hook reports again are one dialog within this time. */
const SAME_DIALOG_MS = 5_000;
/** The page hook's two registered content scripts (MAIN world hook, ISOLATED bridge). */
export const HOOK_SCRIPT_ID = `${BRAND.cli}-hook`;
export const HOOK_BRIDGE_ID = `${BRAND.cli}-hook-bridge`;

/** What the hook needs of ControlOps. */
export interface PageHookDeps {
  send(e: ExtEvent): void;
  /** The tabs a debugger is attached to now. */
  attached(): number[];
  /** A tab control owns and the Reader does not. */
  owns(tabId: number): boolean;
  /** A tab of a session the user paused. */
  isPaused(tabId: number): boolean;
}
interface Kept { at: number; dialog: HookDialog; inPopup: boolean }

export class PageHook {
  /** The last `dialog.called` of each tab (memory only; never sent for a tab not attached). */
  private readonly records = new Map<number, Kept>();
  /** Dialogs of a window a tab opened that no opened tab is known for yet, by the opener's tab. */
  private readonly slots = new Map<number, Kept>();
  private readonly lastOpened = new Map<number, number>();
  private readonly openedBy = new Map<number, number>();
  private write: Promise<void> = Promise.resolve();
  private purgeTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(private readonly deps: PageHookDeps) {}

  /**
   * Registers the page hook for exactly these sites, at document start in every frame; no site (an empty list) removes
   * both. It affects pages loaded after this: a page already open is not changed. The registration lasts for this browser
   * session only (the daemon sends the sites again when it connects), and ControlOps removes it when the daemon is gone.
   */
  sites(sites: string[]): Promise<void> {
    const run = this.write.then(async () => {
      const matches = sitePatterns(sites);
      const ids = [HOOK_BRIDGE_ID, HOOK_SCRIPT_ID];
      const have = new Set((await chrome.scripting.getRegisteredContentScripts({ ids })).map((r) => r.id));
      if (matches.length === 0) {
        if (have.size > 0) await chrome.scripting.unregisterContentScripts({ ids: ids.filter((id) => have.has(id)) });
        return;
      }
      // The bridge first: it listens for the hook's announcement, so it must run before the hook does.
      const scripts: chrome.scripting.RegisteredContentScript[] = [
        { id: HOOK_BRIDGE_ID, js: ["hook-bridge.js"], world: "ISOLATED" as const },
        { id: HOOK_SCRIPT_ID, js: ["hook.js"], world: "MAIN" as const },
      ].map((s) => ({ ...s, matches, runAt: "document_start" as const, allFrames: true, matchOriginAsFallback: true, persistAcrossSessions: false }));
      const update = scripts.filter((s) => have.has(s.id));
      const add = scripts.filter((s) => !have.has(s.id));
      if (update.length > 0) await chrome.scripting.updateContentScripts(update);
      if (add.length > 0) await chrome.scripting.registerContentScripts(add);
    });
    this.write = run.catch(() => {});
    return run;
  }

  /** A tab another tab opened: dialogs the opener's wrapper reports for its window belong to this tab. */
  opened(tabId: number, openerTabId: number): void {
    this.lastOpened.set(openerTabId, tabId);
    this.openedBy.set(tabId, openerTabId);
  }

  removed(tabId: number): void {
    this.records.delete(tabId);
    this.openedBy.delete(tabId);
    this.slots.delete(tabId);
    this.lastOpened.delete(tabId);
    for (const [opener, t] of [...this.lastOpened]) if (t === tabId) this.lastOpened.delete(opener);
  }

  /** How many records are held (records and slots). */
  size(): number { return this.records.size + this.slots.size; }

  /**
   * A message of the page hook's bridge. Only this extension's own content scripts count (`sender.id`, and a tab to
   * name); a page cannot send one. The tab's last `dialog.called` is kept HOOK_DIALOG_MS for the debugger attach (also
   * for a tab not attached yet: it stays in this memory and goes nowhere). The `hook` event goes out only for a tab
   * attached now that control owns and the user has not paused. A dialog of a window the tab opened (`inPopup`) is the
   * popup tab's, never the opener's own. Only `tabId` and `frameUrl` are the browser's word: the rest is what the page said.
   */
  message(msg: unknown, sender: { id?: string; url?: string; origin?: string; tab?: { id?: number } }): boolean {
    this.purge();
    if (sender.id !== chrome.runtime.id || typeof sender.tab?.id !== "number" || !Number.isInteger(sender.tab.id)) return false;
    if (typeof msg !== "object" || msg === null || (msg as { type?: unknown }).type !== HOOK_MESSAGE) return false;
    const m = msg as { frameUrl?: unknown; report?: unknown };
    const report = asHookReport(m.report);
    if (!report) return false;
    const tabId = sender.tab.id;
    const url = sender.url;
    // A document with no address of its own (about:blank, srcdoc, data:) is named by its site.
    const frameUrl = (typeof url === "string" && url !== "" && !/^(about|data|blob):/i.test(url) ? url : typeof sender.origin === "string" && sender.origin !== "" ? sender.origin : typeof m.frameUrl === "string" ? m.frameUrl : "").slice(0, 2000);
    if (report.what === "popup.blocked") {
      if (this.live(tabId)) this.deps.send({ op: "ev", kind: "hook", tabId, frameUrl, what: "popup.blocked", url: report.url, target: report.target, userGesture: report.userGesture });
      return true;
    }
    const popup = report.inPopup === true;
    const now = Date.now();
    if (popup && !this.lastOpened.has(tabId)) {
      this.keep(this.slots, tabId, { at: now, dialog: { ...report.dialog, frameUrl: "about:blank" }, inPopup: true });
      return true;
    }
    const target = popup ? this.lastOpened.get(tabId)! : tabId;
    const dialog: HookDialog = { ...report.dialog, frameUrl: popup ? "about:blank" : frameUrl };
    const before = this.records.get(target);
    const same = before !== undefined && before.inPopup !== popup && before.dialog.type === dialog.type && before.dialog.message === dialog.message && now - before.at <= SAME_DIALOG_MS;
    this.keep(this.records, target, { at: now, dialog: same && !popup ? { ...dialog } : same ? before.dialog : dialog, inPopup: same ? false : popup });
    if (!same && this.live(target)) this.deps.send({ op: "ev", kind: "hook", tabId: target, frameUrl: dialog.frameUrl, what: "dialog.called", dialog });
    return true;
  }

  /** The last dialog the page hook saw in the tab (or reported by its opener for it) within HOOK_DIALOG_MS, for DebuggerOps. */
  dialog(tabId: number): HookDialog | undefined {
    const now = Date.now();
    const own = this.records.get(tabId);
    if (own && now - own.at <= HOOK_DIALOG_MS) return own.dialog;
    const opener = this.openedBy.get(tabId);
    const slot = opener === undefined ? undefined : this.slots.get(opener);
    return slot && now - slot.at <= HOOK_DIALOG_MS ? slot.dialog : undefined;
  }

  private live(tabId: number): boolean {
    return this.deps.attached().includes(tabId) && this.deps.owns(tabId) && !this.deps.isPaused(tabId);
  }

  private keep(map: Map<number, Kept>, tabId: number, kept: Kept): void {
    map.delete(tabId);   // the newest goes last
    map.set(tabId, kept);
    while (map.size > HOOK_DIALOGS_MAX) map.delete(map.keys().next().value!);
    this.purgeTimer ??= setTimeout(() => { this.purgeTimer = undefined; this.purge(); }, HOOK_DIALOG_MS + 1);
  }

  /** Drops the expired records now, and again later while any are left (a user tab's record must not outlive its 30 s). */
  private purge(): void {
    const now = Date.now();
    for (const map of [this.records, this.slots]) for (const [t, k] of map) if (now - k.at > HOOK_DIALOG_MS) map.delete(t);
    if (this.size() > 0 && this.purgeTimer === undefined) this.purgeTimer = setTimeout(() => { this.purgeTimer = undefined; this.purge(); }, HOOK_DIALOG_MS + 1);
  }
}
