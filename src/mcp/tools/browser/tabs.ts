// browser_tabs (B2 Task 11, design 5 7): the tabs of the browser session. In the session's line: new, use, take, release,
// close, reload, show. At once (they answer while a call holds the line): list, events, status, end, reset.
//
// The tab actions are functions here, not code inside the tool: browser's tab command (Task 17) calls the same ones, so the
// ownership and take rules are in one place (P12). A function takes the call's context (BrowserCallCtx) and answers a
// BrowserResult.
import { hasScreen } from "../../../core/screen.js";
import type { Core } from "../../../core/index.js";
import { SonbalError } from "../../../core/types.js";
import type { ToolSpec } from "../../toolset.js";
import type { InputField } from "../../../connectors/schema.js";
import { condense } from "../../../web/control/events.js";
import { diagnose } from "../../../web/control/diagnose.js";
import { navigateTab, type NavigateOutcome } from "../../../web/control/navigate.js";
import { quietOpen, type QuietOpened } from "../../../web/control/quiet-commands.js";
import { notOwned } from "../../../web/control/tool-session.js";
import { untilAborted } from "../../../web/control/types.js";
import { COMMAND_TIMEOUT_DEFAULT_MS, BROWSER_COMMON_INPUT, HUB_NO_SCREEN, NO_SESSION_STEP, noSessionError, runBrowserCall, toolError, type BrowserCallCtx, type BrowserCallOptions, type BrowserResult } from "./common.js";
import { stepsOf, THEN_INPUT, wentOn } from "./then.js";
import { errorText } from "../../../core/util.js";

/** What `show` always says: the window may stay behind the user's foreground app. */
export const SHOW_NOTE = "the window may not have come to the front (Windows keeps the foreground app); the user can open it from the taskbar";
/** The first next step of `status`. */
export const STATUS_FIRST_STEP = "Check this before sending anything again after a time-out, still_running or not_executed.";

const LINE_ACTIONS = ["new", "use", "take", "release", "close", "reload", "show", "quiet"] as const;
const NOW_ACTIONS = ["list", "events", "status", "end", "reset"] as const;
/** B5: a hub session chooses the browser it drives (an attached PC, or the hub's own); the hub answers it itself. */
const HUB_ACTIONS = ["use_node"] as const;
const ACTIONS: readonly string[] = [...LINE_ACTIONS, ...NOW_ACTIONS, ...HUB_ACTIONS];
/** The line actions that work on a tab of the session: without a session they have nothing to work on (I1). */
const SESSION_TAB_ACTIONS: readonly string[] = ["use", "release", "close", "reload", "show", "quiet"];
/** The actions that name their tab. */
const TAB_GIVEN: readonly string[] = ["use", "take"];
type Action = typeof LINE_ACTIONS[number] | typeof NOW_ACTIONS[number] | typeof HUB_ACTIONS[number];

/** `events` answers at most this many events (the newest); the rest is counted. */
const EVENTS_MAX = 200;
/** How long `close` waits for the browser to report the tab gone. */
const CLOSE_WAIT_MS = 2_000;
const CLOSE_SLICE_MS = 50;

const bad = (message: string, next?: string[]): SonbalError => new SonbalError("bad_request", `${message}; nothing was done.`, next ? { next_steps: next } : {});

/** The tab the action names: given and a whole number (the common `tab`), else bad_request. */
function needTab(x: BrowserCallCtx, action: string): number {
  if (x.tab === undefined) throw bad(`browser_tabs ${action} needs a tab`, ["browser_tabs list shows the session's tabs."]);
  return x.tab;
}

const tabLine = (x: BrowserCallCtx, tab: number): { url?: string; title?: string } => {
  const t = x.ts.session.owned().find((o) => o.tabId === tab);
  return t === undefined ? {} : { url: t.url, title: t.title };
};

/** What the answer of a stopped PDF says: the tab is where it was. */
export const PDF_NOT_SHOWN = "the tab did not show the PDF: PDFs are stopped so the tab stays drivable, and the tab is where it was";
/** How to show a stopped PDF to the user. */
export const PDF_SHOW_STEP = "To show it to the user, call browser_open with the address (a tab of their browser that is not driven).";

/** What the answer says of a page given over before its load event. */
export const STILL_LOADING = "the page can be used; a part of it (a picture, a map tile, an ad) is still loading";

/** The answer of an address that was opened (new, and Task 17's goto): what the page, the PDF, the file or the bot check was. */
export function navigationResult(tab: number, o: NavigateOutcome): BrowserResult {
  switch (o.kind) {
    case "page": return { data: { tab, url: o.url, title: o.title, status: o.status, ...(o.challenge === "waited" ? { challenge: "waited" } : {}), ...(o.still_loading ? { still_loading: true } : {}) },
      ...(o.still_loading ? { note: STILL_LOADING } : {}) };
    // The PDF was stopped at the response, so the tab stays drivable (RB19): it never showed it (design 2026-12-20-show-pdf).
    case "pdf": return {
      data: { tab, url: o.url, pdf: true, shown: false },
      note: PDF_NOT_SHOWN,
      hints: [o.advice],
      next_steps: [PDF_SHOW_STEP],
    };
    case "file": return { data: { tab, download: o.download }, note: o.note };
    case "needs_user":
      return {
        data: { tab, url: o.url, needs_user: true },
        next_steps: [o.next_step],
        ...(o.shot !== undefined ? { images: [{ mime: o.shot.mime, base64: o.shot.base64 }] } : {}),
        ...(o.shot_note !== undefined ? { hints: [o.shot_note] } : {}),
      };
  }
}

/** An opened address's answer with the comparison of a quiet address (what the page was without the debugger) and its hints beside it. */
export function quietNavigationResult(tab: number, r: QuietOpened): BrowserResult {
  const base = navigationResult(tab, r.outcome);
  if (r.compare === undefined && r.hints.length === 0) return base;
  return { ...base, ...(r.compare !== undefined ? { data: { ...(base.data as object), compare: { without_debugger: r.compare.without_debugger, ...(r.compare.detail !== undefined ? { detail: r.compare.detail } : {}) } } } : {}), hints: [...(base.hints ?? []), ...r.hints] };
}

/** `new <url>`: a blank tab, then the navigation (so the first load has navigateTab's wait and checks); the tab becomes current. */
export async function newTab(x: BrowserCallCtx, url: string): Promise<BrowserResult> {
  const { ts } = x;
  const info = await ts.session.openTab("about:blank");
  ts.use(info.tabId);
  try {
    // An address on a quiet site: a bot check or block that stays is also tried without the debugger (the comparison).
    if (ts.quiet.wouldBeQuiet(url)) return quietNavigationResult(info.tabId, await quietOpen(ts, info.tabId, url, { signal: x.running.signal, deadline: x.deadline, running: x.running }));
    return navigationResult(info.tabId, await navigateTab(ts, info.tabId, url, { deadline: x.deadline, running: x.running, waitDownload: ts.waitDownload }));
  } catch (e) {
    // The tab stays whatever the failure (the page's, the browser's, an engine's): the AI may look at it or close it.
    const err = toolError(e, ts, info.tabId);
    const next = Array.isArray(err.extra.next_steps) ? err.extra.next_steps as string[] : [];
    throw new SonbalError(err.cause, err.message, { ...err.extra, next_steps: [...next, `tab ${info.tabId} stays open (browser_tabs close ${info.tabId} closes it).`] });
  }
}

/** The `url` argument of a tool that looks at a tab (browser_read, browser_shot). */
export const PAGE_URL_INPUT: InputField = { type: "string", description: "An address to open in a new tab first (a tab given beside it is left as it is); a current tab that already shows it is used as it is. Leave it out for the tab as it is now." };
const sameAddress = (open: string | undefined, asked: string): boolean => { try { return open !== undefined && new URL(open).href === new URL(asked).href; } catch { return false; } };
/** Its openFirst: nothing without a url. */
export function openFirst(a: Record<string, unknown>): Pick<BrowserCallOptions, "openFirst"> {
  if (typeof a.url !== "string" || a.url === "") return {};
  const url = a.url;
  return { openFirst: async (x) => {
    // The same address again (a picture, then the text) is the tab it is open in, with what was done there.
    const at = x.ts.current();
    if (at !== undefined) await x.ts.session.refreshed(at);
    if (at !== undefined && sameAddress(x.ts.session.owned().find((o) => o.tabId === at)?.url, url)) return { tab: at, hint: `tab ${at} already shows this address, so it was used as it is (browser_tabs reload loads it anew)` };
    const d = (await newTab(x, url)).data as { status?: unknown };
    return { tab: x.ts.current()!, ...(typeof d.status === "number" && d.status >= 400 ? { hint: `the site answered ${d.status} for this address` } : {}) };
  } };
}
/** A url beside a tab: the address is what is asked for, and it opens in a tab of its own, so the tab is left as it is. */
export function urlOverTab(a: Record<string, unknown>): Record<string, unknown> {
  if (typeof a.url !== "string" || a.url === "" || a.tab === undefined) return a;
  const { tab: _left, ...rest } = a;
  return rest;
}

/** `use <tab>`: the session's tab becomes the one calls act on without a `tab`. */
export async function useTab(x: BrowserCallCtx, tab: number): Promise<BrowserResult> {
  x.ts.use(tab);
  await x.ts.session.refreshed(tab);
  return { data: { tab, current: true, ...tabLine(x, tab) } };
}

/**
 * `take <tab> [force]`: the user's tab, or with force another session's, joins this session. Bound by the call's own signal, so
 * a page that keeps raising dialogs cannot hold the call past its end.
 */
export async function takeTab(x: BrowserCallCtx, tab: number, force: boolean): Promise<BrowserResult> {
  const before = force ? x.ts.session.heldElsewhere(tab) : undefined;
  try {
    await x.ts.session.take(tab, { force, signal: x.running.signal });
  } catch (e) {
    if (!force && e instanceof SonbalError && e.cause === "tab_not_owned") {
      throw new SonbalError(e.cause, e.message, { ...e.extra, next_steps: [`browser_tabs take ${tab} force moves the tab into this session (the other session is told).`] });
    }
    throw e;
  }
  // A tab is taken to work on it: it becomes the current tab, as a new one does (FC-25: the next call went to the old tab).
  x.ts.use(tab);
  return { data: { tab, how: "taken", current: true, ...tabLine(x, tab) }, note: before === "opened" || before === "popup"
    ? "another Sonbal session opened this tab: it stays open when this session ends, close closes it"
    : "the tab is the user's own: release gives it back, close closes it" };
}

/** `release <tab>`: the tab is detached and stays open in the browser. */
export async function releaseTab(x: BrowserCallCtx, tab: number): Promise<BrowserResult> {
  await x.ts.session.release(tab, { signal: x.running.signal });
  return { data: { tab, released: true }, note: "the tab stays open in the browser" };
}

/** `release` without a tab: every tab the session took from the user (and their pop-ups) is given back. */
export async function releaseTaken(x: BrowserCallCtx): Promise<BrowserResult> {
  const taken = x.ts.session.ownedTabs().filter((o) => o.how === "taken" || o.how === "popup").map((o) => o.tabId);
  for (const tab of taken) await x.ts.session.release(tab, { signal: x.running.signal });
  return taken.length === 0
    ? { data: { released: [] }, note: "the session held none of the user's tabs; tabs it opened itself are closed with close or end" }
    : { data: { released: taken }, note: "the tabs stay open in the browser" };
}

/** The tab `close` means without a number: the current one, if the session opened it (the user's own is never closed by default). */
function ownCurrent(x: BrowserCallCtx): number {
  const now = x.ts.current();
  if (now !== undefined && x.ts.session.ownedTabs().find((o) => o.tabId === now)?.how === "opened") return now;
  if (now === undefined) return needTab(x, "close");
  throw bad(`browser_tabs close without a tab closes only a tab this session opened; the current one (${now}) was taken from the user or another session`, [`browser_tabs release gives it back; browser_tabs close with tab ${now} closes it.`]);
}

/** `close <tab>`: the tab is closed once the browser reports it gone (a short wait, within the call's deadline). */
export async function closeTab(x: BrowserCallCtx, tab: number): Promise<BrowserResult> {
  const s = x.ts.session;
  if (!s.owns(tab)) throw notOwned(tab, s.label, s.holderOf(tab));
  // Its open dialogs are answered by policy first: a dialog must not hold the close. Both waits end with the call (m1).
  await untilAborted(s.beforeDetach(tab).catch((e: unknown) => s.log.warn(`browser session ${s.id}: answering the dialogs of tab ${tab} before it was closed failed: ${errorText(e)}`)), x.running.signal);
  await untilAborted(s.backend.closeTab(tab), x.running.signal);
  const until = Math.min(s.clock.now() + CLOSE_WAIT_MS, x.deadline);
  while (s.owns(tab) && s.clock.now() < until) await s.clock.sleep(CLOSE_SLICE_MS);
  if (s.owns(tab)) return { data: { tab, closing: true }, hints: [`the browser has not reported tab ${tab} closed yet (browser_tabs list shows whether it is gone).`] };
  const left = s.ownedTabs().filter((o) => o.how === "opened").length;
  return { data: { tab, closed: true }, ...(left > 0 ? { next_steps: [`${left} more ${left === 1 ? "tab" : "tabs"} of this session ${left === 1 ? "is" : "are"} open: when you are done, browser_tabs({action: "end"}) closes all of them in one call.`] } : {}) };
}

/** `reload <tab>`: the tab (the current one when none is given) loads its page again. */
export async function reloadTab(x: BrowserCallCtx): Promise<BrowserResult> {
  const { tab, hint } = x.ts.resolveTab(x.tab);
  const s = x.ts.session;
  await s.command(tab, "Page.reload", {}, { timeoutMs: Math.max(1, x.deadline - s.clock.now()) });
  return { data: { tab, reloaded: true }, ...(hint !== undefined ? { hints: [hint] } : {}) };
}

/** `show <tab>`: the tab's window is brought forward, if Windows lets it (the answer always says it may not). */
export async function showTab(x: BrowserCallCtx): Promise<BrowserResult> {
  const { tab, hint } = x.ts.resolveTab(x.tab);
  await x.ts.show(tab, { signal: x.running.signal });
  return { data: { tab, shown: true }, note: SHOW_NOTE, ...(hint !== undefined ? { hints: [hint] } : {}) };
}

/** `list [all]`: this session's tabs, or every tab of the profile with its window and owner. */
export async function listTabs(x: BrowserCallCtx, all: boolean): Promise<BrowserResult> {
  const { ts } = x;
  const s = ts.session;
  const current = ts.current();
  if (all) {
    const tabs = (await s.tabs({ all: true })).map((t) => ({
      tab: t.tabId, window: t.windowId, url: t.url, title: t.title,
      ...(t.owner !== undefined ? { owner: t.owner.label } : {}), ...(t.tabId === current ? { current: true } : {}),
    }));
    return { data: { tabs }, audit: { received: `${tabs.length} tabs` } };
  }
  // The browser's own list has the live title and address; the session's copy only follows navigations and
  // can keep the title of the blank page a tab opened with.
  const live = new Map((await s.tabs({ all: true }).catch(() => [])).map((t) => [t.tabId, t]));
  const info = new Map(s.owned().map((t) => [t.tabId, t]));
  const tabs = s.ownedTabs().map((o) => {
    const t = live.get(o.tabId) ?? info.get(o.tabId);
    return {
      tab: o.tabId, url: t?.url ?? "", title: t?.title ?? "", how: o.how,
      ...(o.openerTabId !== undefined || o.popup === true ? { popup: true as const } : {}),
      ...(o.openerTabId !== undefined ? { opener: o.openerTabId } : {}),
      current: o.tabId === current,
    };
  });
  return { data: { tabs }, audit: { received: `${tabs.length} tabs` } };
}

/** `events [since]`: the session's condensed events after the sequence number `since` (all it keeps, newest EVENTS_MAX). */
export function listEvents(x: BrowserCallCtx, since: number): BrowserResult {
  const log = x.ts.session.events;
  const all = log.since(since);
  const kept = all.slice(-EVENTS_MAX);
  return {
    data: { events: condense(kept), last: log.last, ...(all.length > kept.length ? { older_not_shown: all.length - kept.length } : {}) },
    audit: { received: `${kept.length} events` },
  };
}

/** `status`: the line, the tabs, the engines and the link, answered at once (before anything is sent again). */
export async function sessionStatus(x: BrowserCallCtx): Promise<BrowserResult> {
  const { ts } = x;
  const s = ts.session;
  const st = ts.queue.status();
  const diag = await diagnose(s, { engines: () => ts.engineStatus() });
  const how = new Map(st.tabs.map((t) => [t.tab, t]));
  const current = ts.current();
  const tabs = diag.tabs.map((t) => {
    const o = how.get(t.tab);
    return {
      ...t, ...(o !== undefined ? { how: o.how } : {}), ...(o?.popup ? { popup: true, opener: o.opener } : {}), current: t.tab === current,
    };
  });
  return {
    data: {
      session: s.key.name, backend: st.backend,
      link: diag.extension !== undefined ? { ...diag.extension } : { connected: s.backend.connected() },
      ...(st.running !== undefined ? { running: st.running } : {}),
      queued: st.queued, unreceived: st.unreceived, tabs, engines: diag.engines,
    },
    next_steps: [STATUS_FIRST_STEP, ...diag.next_steps],
  };
}

/** `end`: the tool session closes (its engines), then the control session ends; waiting calls leave as not_executed. */
export async function endSession(x: BrowserCallCtx): Promise<BrowserResult> {
  const { ts } = x;
  const name = ts.session.key.name;
  await ts.close();
  await ts.session.end();
  return { data: { session: name, ended: true }, hints: ["The next browser call opens the session anew."] };
}

/** `reset`: this session's engine processes restart; the tabs and other sessions stay. */
export async function resetEngines(x: BrowserCallCtx): Promise<BrowserResult> {
  const restarted = await x.ts.reset();
  return {
    data: { engines: restarted },
    ...(restarted.length === 0 ? { hints: ["This session has no engine process yet; they start with the first call that needs one."] } : {}),
  };
}

/** `quiet on|off` (B4 Task 7, design 5 9.3): quiet mode for the whole session. On enters every tab; off lets only the tabs whose site is quiet stay so. */
export async function setQuiet(x: BrowserCallCtx, on: boolean): Promise<BrowserResult> {
  const tabs = await x.ts.quiet.set(on);
  return {
    data: { quiet: on, tabs },
    ...(on ? { hints: ["Engines (browser, browser_run) do not run on a quiet tab; browser_shot, browser_input and browser_read do."] } : {}),
  };
}

/** What the actions that only look at a session answer when there is none (nothing is opened). */
function noSession(action: string): BrowserResult {
  if (action === "end") return { data: { ended: false }, note: "there is no browser session to end" };
  if (action === "list") return { data: { tabs: [] }, hints: [NO_SESSION_STEP] };
  if (action === "events") return { data: { events: [], last: 0 }, hints: [NO_SESSION_STEP] };
  if (action === "reset") return { data: { engines: [] }, note: "there is no browser session; no engine was running" };
  return { data: { session: null }, note: "there is no browser session yet (none was started, or it ended)", next_steps: [NO_SESSION_STEP] };
}

/** The action's own arguments, checked before anything is opened (I1): a bad one opens no session and starts no browser. */
function checkArgs(action: string, a: Record<string, unknown>): void {
  if (!ACTIONS.includes(action)) throw bad(`action must be one of ${ACTIONS.join(", ")} (got ${JSON.stringify(a.action)})`);
  if (action === "use_node") throw bad("use_node works on a hub (it chooses which attached PC's browser a hub session drives); this daemon drives its own browser", ["Use browser_tabs list or status to see this daemon's browser."]);
  if (action === "quiet" && a.value !== "on" && a.value !== "off") throw bad(`browser_tabs quiet needs a value: "on" or "off" (got ${JSON.stringify(a.value)})`);
  if (action === "new" && (typeof a.url !== "string" || a.url === "")) throw bad("browser_tabs new needs a url");
  if (TAB_GIVEN.includes(action) && a.tab === undefined) throw bad(`browser_tabs ${action} needs a tab`, ["browser_tabs list shows the session's tabs."]);
  if (action === "events" && a.since !== undefined && (typeof a.since !== "number" || !Number.isInteger(a.since) || a.since < 0)) {
    throw bad(`since must be a sequence number from an earlier answer (got ${JSON.stringify(a.since)})`);
  }
}

/** What an action does when its session does not exist: answer without opening it, fail without opening it, or open it. */
function whenMissingOf(action: string, a: Record<string, unknown>): (() => BrowserResult) | undefined {
  if ((NOW_ACTIONS as readonly string[]).includes(action) && !(action === "list" && a.all === true)) return () => noSession(action);
  // Nothing is held any more: what release asks for is so already.
  if (action === "release") return () => ({ data: { released: [] }, note: "there is no browser session (it ended), so it holds no tab; the tabs stay open in the browser" });
  // Without a tab named there is none this could mean; a named one is refused below.
  if (action === "close" && a.tab === undefined) return () => ({ data: { closed: false }, note: "there is no browser session (none was started, or it ended), so there is no current tab to close; browser_tabs list with all: true shows the browser's tabs" });
  if (SESSION_TAB_ACTIONS.includes(action)) return () => { throw noSessionError(`browser_tabs ${action}`); };
  // new opens a tab; take and list all read the browser's own tabs: they open the session (and may start the browser).
  return undefined;
}

export function tabsSpec(core: Core): ToolSpec {
  return {
    name: "browser_tabs",
    description: "The browser session's tabs. Actions: new <url> (opens and loads a tab, now current; with then: [\"Visit\", \"Opening hours\"] it goes straight on to the page you need and answers with its text, all in this one call), use <tab> (make it "
      + "current), take <tab> [force] (take the user's tab, or another session's, and make it current; starts the browser if no session is open), release [tab] (give a taken tab back, or with no tab every tab the session took; it stays "
      + "open), close [tab] (without one: the current tab, if the session opened it; to close everything you opened, use end), reload [tab], show [tab] (put the window in front of what the user is doing: only when they ask to see it or must act in it; your own work, pictures included, goes on in a window at the back), list [all] (this session's tabs, or "
      + "every browser tab with its owner; all starts the browser if no session is open), events [since] (what happened in the browser), status (the call line, tabs, engines and link; "
      + "check it before sending a call again after a time-out; on a hub it also names the session's bound browser), use_node <node> (hub only: drive the browser of attached PC <node>, or the hub's own with server; the old browser's session ends), quiet on|off (whole session: no engine runs on a quiet tab, no Runtime.enable reaches the page; sites in browser.quiet_sites are always quiet), end (when you are done: closes every tab the session opened, in one call, and ends the session), reset (restart this session's engines; tabs stay). "
      + "list, events, status, end and reset answer at once, even while another call runs; the rest wait in the session's line.",
    readOnly: false,
    input: {
      action: { type: "string", enum: [...ACTIONS], required: true },
      ...BROWSER_COMMON_INPUT,
      tab: { type: "integer", description: "The tab to act on (browser_tabs list). use and take need it. Without it reload and show act on the current tab, close on the current tab if the session opened it, release on every tab the session took." },
      url: { type: "string", description: "new: the address to open." },
      then: { ...THEN_INPUT, description: `With new, use, take or reload: ${THEN_INPUT.description}` },
      force: { type: "boolean", description: "take: also take a tab another session holds." },
      all: { type: "boolean", description: "list: every tab of the browser, not only this session's." },
      value: { type: "string", enum: ["on", "off"], description: "For quiet." },
      node: { type: "string", description: "use_node: the name of an attached PC with a browser, or server for the hub's own browser." },
      since: { type: "integer", description: "events: only the events after this sequence number (the `last` of an earlier answer)." },
    },
    handler: (a, t) => {
      const action = typeof a.action === "string" ? a.action : "";
      const line = (LINE_ACTIONS as readonly string[]).includes(action);
      const whenMissing = whenMissingOf(action, a);
      const per = typeof a.timeout_ms === "number" ? a.timeout_ms : COMMAND_TIMEOUT_DEFAULT_MS;
      let steps: ReturnType<typeof stepsOf> = [];
      const further = async (x: BrowserCallCtx, r: BrowserResult): Promise<BrowserResult> => {
        if (steps.length === 0) return r;
        const w = await wentOn(core, x, x.tab ?? x.ts.current()!, steps, per);
        return { ...r, data: w.data, hints: [...(r.hints ?? []), ...w.hints] };
      };
      return runBrowserCall(core, t, a, {
        label: "browser_tabs", line, needsTab: false, ...(Array.isArray(a.then) ? { limitMs: (1 + a.then.length) * per } : {}),
        check: () => {
          checkArgs(action, a);
          steps = stepsOf(a.then);
          if (steps.length > 0 && !["new", "use", "take", "reload"].includes(action)) throw bad("then goes with new, use, take and reload");
          // B5: on a hub without a screen there is no window to bring forward.
          if (action === "show" && core.hubBrowsers !== undefined && !hasScreen()) throw bad(HUB_NO_SCREEN, ["Use browser_shot to see a tab, or `browser_tabs use_node <name>` for a PC's browser."]);
        }, ...(whenMissing ? { whenMissing } : {}),
      }, async (x) => {
        switch (action as Action) {
          case "new": {
            const r = await newTab(x, a.url as string), d = r.data as { status?: unknown };
            // A file, a PDF or a bot check has nothing to press.
            if (steps.length === 0 || !("status" in d)) return r;
            const w = await wentOn(core, x, x.ts.current()!, steps, per);
            return { ...r, data: { ...(typeof d.status === "number" ? { status: d.status } : {}), ...w.data }, hints: [...(r.hints ?? []), ...w.hints] };
          }
          case "use": return further(x, await useTab(x, needTab(x, "use")));
          case "take": return further(x, await takeTab(x, needTab(x, "take"), a.force === true));
          case "release": return x.tab === undefined ? releaseTaken(x) : releaseTab(x, x.tab);
          case "close": return closeTab(x, x.tab ?? ownCurrent(x));
          case "reload": return further(x, await reloadTab(x));
          case "show": return showTab(x);
          case "list": return listTabs(x, a.all === true);
          case "events": return listEvents(x, typeof a.since === "number" ? a.since : 0);
          case "status": return sessionStatus(x);
          case "end": return endSession(x);
          case "reset": return resetEngines(x);
          case "quiet": return setQuiet(x, a.value === "on");
          case "use_node": throw bad("use_node works on a hub");
        }
      });
    },
  };
}
