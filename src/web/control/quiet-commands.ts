// Sonbal's own commands for a quiet tab (B4 Task 8, design 5 9.3). On a quiet tab no engine runs and Runtime is never enabled, so
// the page cannot tell a debugger is attached; these commands do the little an agent needs without it: an accessibility
// snapshot with @refs (Accessibility.getFullAXTree, no Runtime), click, fill, press, scroll and get text through DOM.*, Input.*
// and Runtime.callFunctionOn on a node (no execution context is named, none is created: field facts F5/F6). The AX tree of a
// cross-origin frame comes from the frame's own child session, so its refs name that session.
// The comparison (`compareWithoutDebugger`) opens the same address in a tab the debugger is never attached to and reads it
// with tab.snapshot (executeScript), so the answer can tell whether the page also blocks a browser without a debugger. It
// reports what it saw and never says what caused the block.
import type { Core } from "../../core/index.js";
import { SonbalError } from "../../core/types.js";
import { isBotCheckText, isNetworkBlockText, isStaticDenyText } from "../bot-check.js";
import type { Snapshot } from "../page-snapshot.js";
import type { AbCommand } from "./engines/ab-command.js";
import { sendKeys, sendMouse } from "./input.js";
import { navigateTab, type NavigateOutcome } from "./navigate.js";
import type { RunningCall } from "./queue.js";
import { quietRefusal } from "./quiet.js";
import { enterSecret, refuseSiteOffDevice, resolveFresh, siteWhere } from "./secret-input.js";
import { PLACEHOLDER } from "./secret-text.js";
import type { ToolSession } from "./tool-session.js";
import { untilAborted } from "./types.js";
import { PAGE_TEXTS } from "./page-text.js";

/** Where a ref points: the node, and the child session of the cross-origin frame it is in (none: the tab's own page). */
export interface QuietRef { child?: string; backendNodeId: number }

/** What the comparison without the debugger found. */
export interface Comparison { without_debugger: "blocked" | "ok" | "unavailable"; detail?: string; /** Set when the comparison tab could not be closed: which window is left. */ hint?: string }

/** One CDP command of these commands gets this long at most (the call's deadline may be sooner). */
const STEP_TIMEOUT_MS = 10_000;
/** The default scroll distance, in CSS px. */
const SCROLL_PX = 300;
/** How long the comparison reads its tab at most (a bot check there is looked at again within this). */
const COMPARE_MS = 12_000;
/** The comparison reads its tab this often. */
const COMPARE_POLL_MS = 500;
/** Less than this left of the command's time and the comparison is not started. */
const COMPARE_MIN_MS = 3_000;
const COMPARE_NOTE = "opened without the debugger; this comparison does not settle why the page blocked";
const COMPARE_BLOCKED = "the page is a bot check or block there too; this comparison does not settle why the page blocked";
const NO_UNATTACHED_TAB = "the dedicated window has no tab without the debugger";
const STALE = "run snapshot first: refs come from the quiet snapshot";

const bad = (message: string, next?: string[]): SonbalError => new SonbalError("bad_request", message, next ? { next_steps: next } : {});

/** The refs of each tab's last quiet snapshot, per tool session (a snapshot replaces its tab's). */
const REFS = new WeakMap<ToolSession, Map<number, Map<string, QuietRef>>>();
const refsOf = (ts: ToolSession): Map<number, Map<string, QuietRef>> => { let m = REFS.get(ts); if (!m) { m = new Map(); REFS.set(ts, m); } return m; };

/** Roles that get a ref: what a person can click or type into. */
const INTERACTIVE = new Set([
  "button", "link", "textbox", "searchbox", "checkbox", "radio", "combobox", "listbox", "menuitem", "menuitemcheckbox", "menuitemradio",
  "option", "tab", "switch", "slider", "spinbutton", "treeitem", "PopUpButton", "DisclosureTriangle",
]);
/** Roles the full tree leaves out (they carry nothing the agent reads). */
const SKIPPED = new Set(["none", "generic", "presentation", "InlineTextBox", "LineBreak", "RootWebArea", "WebArea", "ignored"]);

interface AxNode { nodeId: string; ignored?: boolean; role?: { value?: unknown }; name?: { value?: unknown }; childIds?: string[]; parentId?: string; backendDOMNodeId?: number }

const str = (v: unknown): string => (typeof v === "string" ? v : "");

/** The lines of one AX tree (the node list `Accessibility.getFullAXTree` answers), refs from `next()`. */
function linesOf(nodes: AxNode[], o: { interactive: boolean; child?: string; next: () => string; refs: Map<string, QuietRef> }): string[] {
  const byId = new Map(nodes.map((n) => [n.nodeId, n]));
  const out: string[] = [];
  const visit = (n: AxNode, depth: number): void => {
    let d = depth;
    const role = str(n.role?.value);
    const name = str(n.name?.value).replace(/\s+/g, " ").trim();
    if (n.ignored !== true && role !== "") {
      if (INTERACTIVE.has(role) && n.backendDOMNodeId !== undefined) {
        const ref = o.next();
        o.refs.set(ref, { ...(o.child !== undefined ? { child: o.child } : {}), backendNodeId: n.backendDOMNodeId });
        out.push(`${"  ".repeat(o.interactive ? 0 : d)}- ${role}${name !== "" ? ` ${JSON.stringify(name)}` : ""} [ref=${ref}]`);
        d++;
      } else if (!o.interactive && !SKIPPED.has(role)) {
        out.push(role === "StaticText" ? `${"  ".repeat(d)}- text: ${JSON.stringify(name)}` : `${"  ".repeat(d)}- ${role}${name !== "" ? ` ${JSON.stringify(name)}` : ""}`);
        d++;
      }
    }
    for (const id of n.childIds ?? []) { const c = byId.get(id); if (c) visit(c, d); }
  };
  for (const n of nodes) if (n.parentId === undefined || !byId.has(n.parentId)) visit(n, 0);
  return out;
}

const left = (ts: ToolSession, deadline: number): number => Math.max(1, Math.min(STEP_TIMEOUT_MS, deadline - ts.session.clock.now()));

/**
 * The tab's accessibility tree as agent-browser's snapshot shape (`- button "Sign in" [ref=e3]`), refs `e1...` numbered over the
 * page and then each cross-origin frame. `interactive`: only what can be clicked or typed into. The refs replace the tab's
 * previous ones. No Runtime command is sent.
 */
export async function quietSnapshot(ts: ToolSession, tab: number, o: { interactive: boolean; signal?: AbortSignal; deadline?: number }): Promise<{ text: string; refs: Map<string, QuietRef> }> {
  const s = ts.session;
  const deadline = o.deadline ?? s.clock.now() + STEP_TIMEOUT_MS;
  const refs = new Map<string, QuietRef>();
  let n = 0;
  const lines: string[] = [];
  for (const f of s.frames(tab)) {
    let r: { nodes?: AxNode[] };
    try {
      r = await untilAborted(s.command(tab, "Accessibility.getFullAXTree", {}, { ...(f.child !== undefined ? { child: f.child } : {}), timeoutMs: left(ts, deadline) }), o.signal) as { nodes?: AxNode[] };
    } catch (e) {
      // A frame that does not answer is said so; the page's own tree is the answer's start and is needed.
      if (f.child === undefined) throw e;
      lines.push(`# frame ${f.url ?? f.child}: not read (${e instanceof Error ? e.message : String(e)})`);
      continue;
    }
    lines.push(...linesOf(Array.isArray(r?.nodes) ? r.nodes : [], { interactive: o.interactive, ...(f.child !== undefined ? { child: f.child } : {}), next: () => `e${++n}`, refs }));
  }
  refsOf(ts).set(tab, refs);
  return { text: lines.join("\n"), refs };
}

/** The ref a selector names in this tab's last quiet snapshot. Not a ref at all: quiet_mode (no selectors here). Not in it: run a snapshot. */
function refOf(ts: ToolSession, tab: number, selector: string | undefined): QuietRef {
  if (selector === undefined || !/^@e\d+$/.test(selector)) throw quietRefusal();
  const r = refsOf(ts).get(tab)?.get(selector.slice(1));
  if (!r) throw bad(STALE, ["snapshot -i"]);
  return r;
}

/** A node the page no longer has is the same as a ref that was never given: a new snapshot is the way on. */
async function node<T>(go: () => Promise<T>): Promise<T> {
  try { return await go(); } catch (e) {
    if (e instanceof SonbalError && e.cause === "tab_not_owned" && /child session/.test(e.message)) throw bad(STALE, ["snapshot -i"]);
    if (e instanceof Error && /could not find node|no node|node with given id|node.*not found|does not belong|node is detached/i.test(e.message)) throw bad(STALE, ["snapshot -i"]);
    throw e;
  }
}

type Opts = { signal?: AbortSignal; deadline: number; route: string | undefined; core: Core; running?: RunningCall };

/** The centre of a box model's content quad. */
function centre(model: unknown): { x: number; y: number; left: number; top: number } {
  const raw = (model as { model?: { content?: unknown } } | undefined)?.model?.content;
  if (!Array.isArray(raw) || raw.length < 8 || !raw.every((v) => typeof v === "number")) throw new SonbalError("upstream_error", "the page gave no box for that element (it may be hidden)", { next_steps: ["snapshot -i, then try another ref."] });
  const q = raw as [number, number, number, number, number, number, number, number];
  return { x: (q[0] + q[2] + q[4] + q[6]) / 4, y: (q[1] + q[3] + q[5] + q[7]) / 4, left: q[0], top: q[1] };
}

/** Where a cross-origin frame's viewport starts in the page: the frame element's content box. */
async function frameOffset(ts: ToolSession, tab: number, child: string, o: { signal?: AbortSignal; deadline: number }): Promise<{ x: number; y: number }> {
  const s = ts.session;
  const frameId = s.frames(tab).find((f) => f.child === child)?.targetId;
  const fail = (): SonbalError => new SonbalError("upstream_error", "the frame's place in the page could not be found", { next_steps: ["snapshot -i, then try again."] });
  if (frameId === undefined) throw fail();
  try {
    const owner = await untilAborted(s.command(tab, "DOM.getFrameOwner", { frameId }, { timeoutMs: left(ts, o.deadline) }), o.signal) as { backendNodeId?: number };
    if (typeof owner?.backendNodeId !== "number") throw fail();
    const box = centre(await untilAborted(s.command(tab, "DOM.getBoxModel", { backendNodeId: owner.backendNodeId }, { timeoutMs: left(ts, o.deadline) }), o.signal));
    return { x: box.left, y: box.top };
  } catch (e) {
    if (e instanceof SonbalError) throw e;
    throw fail();
  }
}

const select = "function () { if (typeof this.select === 'function') { this.select(); } else if (this.isContentEditable) { const r = document.createRange(); r.selectNodeContents(this); const s = getSelection(); s.removeAllRanges(); s.addRange(r); } }";

/** Words of a command after its verb; `fill`'s text may follow `--`. */
function fillArgs(c: AbCommand): { target: string | undefined; text: string } {
  const [target, ...rest] = c.argv.slice(1);
  const words = rest[0] === "--" ? rest.slice(1) : rest;
  if (words.length !== 1) throw bad("fill takes a ref and one text: fill @e3 \"text\"", ["snapshot -i gives the refs."]);
  return { target, text: words[0]! };
}

/** What a page shows, as the bot-check and block tests read it. */
interface Reading { title: string; url: string; text: string; length: number }

/** Whether a reading is a bot check or a block, by the daemon's own wording tests. */
function judged(m: Reading): boolean {
  return isBotCheckText(m.text.slice(0, 2_500), m.title, m.url, m.length) || isStaticDenyText(m.text, m.title, m.length) || (m.length < 1_500 && isNetworkBlockText(m.text));
}

/** The page the tab shows now, read without a context (nothing is enabled for one); undefined when it cannot be read. */
async function readPage(ts: ToolSession, tab: number, o: { signal?: AbortSignal; deadline: number }): Promise<Reading | undefined> {
  const expression = "(() => { const t = document.body ? document.body.innerText : ''; return { title: document.title, url: location.href, text: t.slice(0, 2500), length: t.length }; })()";
  try {
    const r = await untilAborted(ts.session.command(tab, "Runtime.evaluate", { expression, returnByValue: true }, { timeoutMs: left(ts, o.deadline) }), o.signal) as { result?: { value?: Record<string, unknown> } };
    const v = r?.result?.value;
    if (typeof v !== "object" || v === null) return undefined;
    const text = typeof v.text === "string" ? v.text : "";
    return { title: typeof v.title === "string" ? v.title : "", url: typeof v.url === "string" ? v.url : "", text, length: typeof v.length === "number" ? v.length : text.length };
  } catch (e) {
    if (o.signal?.aborted) throw e;
    return undefined;
  }
}

/** What opening an address on a quiet site gave: the outcome, the comparison when the page is a bot check or block, and hints. */
export interface QuietOpened { outcome: NavigateOutcome; compare?: Comparison; hints: string[] }

/**
 * Opens `url` in the tab (navigateTab: the bot-check, PDF and file rules). A bot check that stays, or a page the tab shows as a
 * static refusal or network block, is also tried in a tab that has no debugger. The comparison is bound by the call: the client's
 * cancel (`o.signal`) stops it, and it gets at most what is left of `o.deadline` (and COMPARE_MS); with less than COMPARE_MIN_MS
 * left it is skipped, with a hint.
 */
export async function quietOpen(ts: ToolSession, tab: number, url: string, o: { signal?: AbortSignal; deadline: number; running?: RunningCall }): Promise<QuietOpened> {
  refsOf(ts).delete(tab);
  const clock = ts.session.clock;
  // A bot check is compared as soon as it is first seen, beside the wait for it to clear: the comparison tab is not the debugged one,
  // so the wait (up to 30 s, the whole default timeout_ms) does not starve it.
  const stop = new AbortController();
  // The comparison also ends with the session (browser_tabs end): its tab is not left open for a call nobody waits on.
  const sig = AbortSignal.any([stop.signal, ts.session.endSignal, ...(o.signal ? [o.signal] : [])]);
  let early: Promise<Comparison> | undefined;
  let skipped = false;
  const start = (at: string): void => {
    if (early !== undefined || skipped) return;
    const time = o.deadline - clock.now();
    if (time < COMPARE_MIN_MS) { skipped = true; return; }
    early = compareWithoutDebugger(ts, at, { signal: sig, timeoutMs: Math.min(COMPARE_MS, time) });
  };
  let outcome: NavigateOutcome;
  try {
    outcome = await navigateTab(ts, tab, url, { deadline: o.deadline, ...(o.running ? { running: o.running } : {}), waitDownload: ts.waitDownload, onBotCheck: start });
  } catch (e) {
    stop.abort();
    await early?.catch(() => undefined);
    throw e;
  }
  if (outcome.kind === "page" && early === undefined && !skipped) {
    const page = await readPage(ts, tab, o);
    if (page !== undefined && judged(page)) start(outcome.url);
  }
  if (outcome.kind !== "needs_user" && outcome.kind !== "page") stop.abort();
  // A bot check that cleared by itself is not compared: its comparison tab is stopped and closed.
  if (outcome.kind === "page" && outcome.challenge === "waited") stop.abort();
  if (early === undefined) {
    return { outcome, hints: skipped ? ["the comparison without the debugger was skipped: too little of timeout_ms was left when the bot check was seen; call again with a longer timeout_ms to have it"] : [] };
  }
  const compare = await early;
  if (stop.signal.aborted) return { outcome, hints: compare.hint !== undefined ? [compare.hint] : [] };
  return { outcome, compare, hints: compare.hint !== undefined ? [compare.hint] : [] };
}

/**
 * One command line on a quiet tab. Handles `snapshot [-i]`, `click @ref`, `fill @ref <text>` (a secret placeholder goes
 * to enterSecret after the focus), `press <key>`, `scroll [up|down|left|right] [px]` and `get text [@ref]`. Anything else, or a
 * selector that is not a ref (and `open`, which the browser tool runs through quietOpen), is quiet_mode; a ref the tab's last quiet snapshot did not give is bad_request.
 */
export async function runQuiet(ts: ToolSession, tab: number, cmd: AbCommand, o: Opts): Promise<{ output: string; data?: unknown }> {
  const s = ts.session;
  const cmdOf = (method: string, params: Record<string, unknown>, child?: string): Promise<unknown> =>
    untilAborted(s.command(tab, method, params, { ...(child !== undefined ? { child } : {}), timeoutMs: left(ts, o.deadline) }), o.signal);
  const send = { deadline: o.deadline, ...(o.signal ? { signal: o.signal } : {}) };
  const [, a1, a2] = cmd.argv;
  switch (cmd.verb) {
    case "snapshot": {
      const flags = cmd.argv.slice(1);
      if (flags.some((f) => f !== "-i" && f !== "--interactive")) throw quietRefusal();
      const r = await quietSnapshot(ts, tab, { interactive: flags.length > 0, ...(o.signal ? { signal: o.signal } : {}), deadline: o.deadline });
      return { output: r.text, data: { snapshot: r.text } };
    }
    case "click": {
      if (cmd.argv.length !== 2) throw quietRefusal();
      const ref = refOf(ts, tab, a1);
      const id = { backendNodeId: ref.backendNodeId };
      await node(() => cmdOf("DOM.scrollIntoViewIfNeeded", id, ref.child));
      const c = centre(await node(() => cmdOf("DOM.getBoxModel", id, ref.child)));
      const off = ref.child !== undefined ? await frameOffset(ts, tab, ref.child, send) : { x: 0, y: 0 };
      await sendMouse(ts, tab, { x: c.x + off.x, y: c.y + off.y, action: "click", hold_ms: 0 }, send);
      return { output: `clicked ${a1}`, data: { clicked: a1 } };
    }
    case "fill": {
      const { target, text } = fillArgs(cmd);
      const ref = refOf(ts, tab, target);
      const secret = new RegExp(PLACEHOLDER.source).test(text);
      // J16 and the stored name, before anything is focused (enterSecret checks the route again for every path in).
      if (secret) refuseSiteOffDevice(o.route, text, siteWhere(o.core));
      const resolved = secret ? await resolveFresh(text, o.core, o.signal) : undefined;
      await node(() => cmdOf("DOM.focus", { backendNodeId: ref.backendNodeId }, ref.child));
      if (resolved) {
        const e = await enterSecret(ts, tab, resolved, { mode: "insert", route: o.route, clear: true, ...(o.signal ? { signal: o.signal } : {}), deadline: o.deadline, core: o.core });
        return { output: `entered ${e.names.join(", ")} into ${target}`, data: { filled: target, entered: e.names, origin: e.origin, verified: e.verified, ...(e.hints.length > 0 ? { hints: e.hints } : {}) } };
      }
      const obj = (await node(() => cmdOf("DOM.resolveNode", { backendNodeId: ref.backendNodeId }, ref.child))) as { object?: { objectId?: string } };
      const objectId = obj?.object?.objectId;
      if (objectId !== undefined) await node(() => cmdOf("Runtime.callFunctionOn", { objectId, functionDeclaration: select }, ref.child));
      if (text === "") await sendKeys(ts, tab, { combo: "Delete", mode: "text" }, send);
      else await node(() => cmdOf("Input.insertText", { text }, ref.child));
      return { output: `filled ${target}`, data: { filled: target } };
    }
    case "press": {
      if (a1 === undefined || cmd.argv.length !== 2) throw bad("press takes one key: press Enter");
      await sendKeys(ts, tab, { combo: a1, mode: "text" }, send);
      return { output: `pressed ${a1}`, data: { pressed: a1 } };
    }
    case "scroll": {
      const dirs = ["up", "down", "left", "right"];
      if (cmd.argv.length > 3) throw quietRefusal();
      const dir = a1 !== undefined && dirs.includes(a1) ? a1 : "down";
      const rawPx = a1 !== undefined && dirs.includes(a1) ? a2 : a1;
      const px = rawPx === undefined ? SCROLL_PX : Number(rawPx);
      if (!Number.isFinite(px) || px <= 0) throw bad("scroll takes a direction (up, down, left, right) and a distance in px");
      const m = (await cmdOf("Page.getLayoutMetrics", {})) as { cssVisualViewport?: { clientWidth?: number; clientHeight?: number }; cssLayoutViewport?: { clientWidth?: number; clientHeight?: number } };
      const vp = m?.cssVisualViewport ?? m?.cssLayoutViewport;
      const x = (vp?.clientWidth ?? 800) / 2, y = (vp?.clientHeight ?? 600) / 2;
      await sendMouse(ts, tab, { x, y, action: "wheel", dx: dir === "right" ? px : dir === "left" ? -px : 0, dy: dir === "down" ? px : dir === "up" ? -px : 0 }, send);
      return { output: `scrolled ${dir} ${px}`, data: { scrolled: dir, px } };
    }
    case "get": {
      if (a1 !== "text" || cmd.argv.length > 3) throw quietRefusal();
      let value: unknown;
      if (a2 !== undefined) {
        const ref = refOf(ts, tab, a2);
        const obj = (await node(() => cmdOf("DOM.resolveNode", { backendNodeId: ref.backendNodeId }, ref.child))) as { object?: { objectId?: string } };
        if (obj?.object?.objectId === undefined) throw bad(STALE, ["snapshot -i"]);
        const r = (await node(() => cmdOf("Runtime.callFunctionOn", { objectId: obj.object!.objectId, functionDeclaration: "function () { return this.innerText; }", returnByValue: true }, ref.child))) as { result?: { value?: unknown }; exceptionDetails?: unknown };
        value = r?.exceptionDetails === undefined ? r?.result?.value : undefined;
      } else {
        // No context is named: the page's own default one answers (nothing was enabled for it).
        const r = (await cmdOf("Runtime.evaluate", { expression: `${PAGE_TEXTS}.join("\\n\\n")`, returnByValue: true })) as { result?: { value?: unknown }; exceptionDetails?: unknown };
        value = r?.exceptionDetails === undefined ? r?.result?.value : undefined;
      }
      if (typeof value !== "string") throw new SonbalError("upstream_error", "the page gave no text for that", { next_steps: ["snapshot -i, then try again."] });
      return { output: value, data: { text: value } };
    }
    default:
      throw quietRefusal();
  }
}

/**
 * Opens `url` in a tab the debugger is never attached to, reads it with the backend's snapshot (executeScript, no CDP), judges
 * it with the bot-check and block tests, and closes it. Only the extension backend can: the dedicated window answers
 * `unavailable`. It reports what it saw; it does not say why a block happened. `o.timeoutMs`: how long the tab is read.
 */
export async function compareWithoutDebugger(ts: ToolSession, url: string, o: { signal?: AbortSignal; timeoutMs?: number }): Promise<Comparison> {
  const s = ts.session;
  const b = s.backend;
  if (b.kind !== "extension") return { without_debugger: "unavailable", detail: NO_UNATTACHED_TAB };
  if (!/^https?:\/\//i.test(url)) return { without_debugger: "unavailable", detail: "only http and https pages are compared" };
  let opened: { tabId: number } | undefined;
  let result: Comparison | undefined;
  try {
    opened = await b.createTab({ url, attach: false, newWindow: { focused: false } });
    const end = s.clock.now() + (o.timeoutMs ?? COMPARE_MS);
    let last: Snapshot | undefined;
    read: for (;;) {
      o.signal?.throwIfAborted();
      try {
        const r = await b.snapshot(opened.tabId, { timeoutMs: Math.max(1, Math.min(5_000, end - s.clock.now())) });
        // A page that has not begun to load is read again; one that has is judged.
        if (r.main.url !== "" && r.main.url !== "about:blank" && (r.main.text !== "" || r.main.status !== 0)) {
          last = r.main;
          if (!judged({ title: r.main.title, url: r.main.url, text: r.main.text, length: r.main.text.length })) { result = { without_debugger: "ok", detail: COMPARE_NOTE }; break read; }
        }
      } catch (e) {
        o.signal?.throwIfAborted();   // a read that failed because the call was cancelled ends the comparison now, not after the next sleep
        if (e instanceof SonbalError && e.cause !== "upstream_error" && e.cause !== "unreachable") throw e;
      }
      if (s.clock.now() >= end) break;
      await s.clock.sleep(Math.min(COMPARE_POLL_MS, Math.max(1, end - s.clock.now())));
    }
    result ??= last !== undefined
      ? { without_debugger: "blocked", detail: COMPARE_BLOCKED }
      : { without_debugger: "unavailable", detail: "the page did not load in the comparison tab in time" };
  } catch (e) {
    result = o.signal?.aborted ? { without_debugger: "unavailable", detail: "the comparison was stopped before it finished" } : { without_debugger: "unavailable", detail: `the comparison tab could not be read: ${e instanceof Error ? e.message : String(e)}` };
  }
  // The tab is closed once more when the first close fails; a window that stays is named, so the user can close it.
  if (opened) {
    const close = (): Promise<boolean> => b.closeTab(opened!.tabId).then(() => true, (e: unknown) => { s.log.warn(`browser session ${s.id}: closing the comparison tab failed: ${e instanceof Error ? e.message : String(e)}`); return false; });
    if (!await close() && !await close()) result = { ...result!, hint: `the comparison tab (tab ${opened.tabId}) could not be closed and its window is left open: close it by hand` };
  }
  return result!;
}
