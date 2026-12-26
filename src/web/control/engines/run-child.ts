// browser_run's Playwright child (design 7.2; bundled to dist/browser-run-child.mjs, forked by run-host.ts). It connects
// to the session's browser_run engine alias on the gate with playwright-core from the folder the init message names, and
// runs each call's code as an async function of (page, context, browser, args, state, sonbal, files). Its protocol is
// run-protocol.ts; `sonbal` is the call's helpers (run-helpers.ts), each bound to the call (sonbalOf).
//
// Every action method of Page, Frame, Locator, ElementHandle, Keyboard and Mouse (and BrowserContext.newCDPSession) is
// wrapped on its prototype, once. A wrapped method reports a step (never typed text), throws once its call was aborted
// (RB4), and, for setInputFiles, FileChooser.setFiles and Locator.drop with paths, asks the daemon first (S5, F6): over
// connectOverCDP Playwright reads the file itself and sends its contents, so the gate's guard never sees the path. Which
// call a method belongs to is the AsyncLocalStorage of the call's code, so code an aborted call left running (a floating
// promise, a timer) stays aborted, and a method Playwright calls inside another (Page.click → Frame.click) is not
// reported twice. Playwright calls listeners, route handlers and exposed functions from its socket, outside any call, so
// each is bound to the call that added it: it acts while that call runs and throws once the call ended. Code that runs
// for no call at all cannot act, and its uploads are refused. Only the child's own lookups run in an `own` scope.
import { AsyncLocalStorage } from "node:async_hooks";
import { inPage, isPageCode, RUN_PARAMS, runBody } from "./run-code.js";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { HELPER_STEPS, hasPlaceholder, makeSonbal, type SonbalHelpers } from "./run-helpers.js";
import {
  CHECK_UPLOAD, RUN_ABORTED_MESSAGE, RUN_ENDED_MESSAGE,
  type RunCall, type RunError, type RunFromChild, type RunHelperError, type RunHelperResult, type RunToChild,
} from "./run-protocol.js";

// Playwright's objects are reached only through the module loaded at run time: typed loosely here on purpose, since the
// child never imports playwright-core (it is not in the bundle) and must also work with a test's stand-in module.
type Pw = any;
type Proto = Record<string, unknown>;

/** The longest step text. */
const STEP_MAX = 200;
/** How long a call waits for its target's page to appear among the browser's pages (a tab opened just now). */
const PAGE_WAIT_MS = 3_000;
/** Playwright's own default action timeout: a call without one of its own gets it, not the last call's. */
const PLAYWRIGHT_DEFAULT_TIMEOUT_MS = 30_000;

interface CallState {
  id: string;
  aborted: boolean;
  /** The call answered done: what it left behind (listeners, handlers, timers) cannot act any more. */
  ended: boolean;
  /** Full paths the daemon allowed in this call: an action Playwright runs inside another does not ask again. */
  approved: Set<string>;
  /** The call's helper requests waiting for their answer, by hid. */
  helpers: Map<number, { resolve(v: unknown): void; reject(e: unknown): void }>;
  /** The call's own `sonbal`. */
  sonbal?: SonbalHelpers;
}
/** A call's code (`inner`: inside a wrapped method), or the child's own use (finding a page). */
type Scope = { call: CallState; inner: boolean } | { own: true };

const als = new AsyncLocalStorage<Scope>();
const calls = new Map<string, CallState>();
/** Aborts that came before their run. */
const abortedEarly = new Set<string>();
/** What the code keeps across calls (the child's lifetime). */
const state: Record<string, unknown> = {};
let browser: Pw;
let connecting = false;
let closing = false;
let nextHid = 0;
/** The page each target id was found to be (Target.getTargetInfo once per page). */
const targetOfPage = new WeakMap<object, string>();
/** Contexts that have the no-op dialog listener (the gate answers dialogs, 7.3). */
const listening = new WeakSet<object>();
const patched = new WeakSet<object>();
/** The call each listener, route handler or exposed function was added by (bound to it). */
const listenerCall = new WeakMap<object, CallState>();
/** The bound stand-ins of each handler a call handed to route, exposeBinding and the like (unroute finds them here). */
const boundHandlers = new WeakMap<object, Array<(...a: unknown[]) => unknown>>();
/** Prototypes whose handler-taking methods bind their handler (apart from `patched`: the same prototypes are wrapped too). */
const handlersPatched = new WeakSet<object>();
/** At most this many aborts are kept for runs that have not come (an abort of a call that already ended is one too). */
const EARLY_ABORTS_MAX = 100;
/** Pin-dependent hooks that could not be set, told once on stderr. */
const warned = new Set<string>();

const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor as new (...a: string[]) => (...v: unknown[]) => Promise<unknown>;
const noDialogAnswer = (): void => {};

function send(m: RunFromChild): void {
  if (process.connected) process.send!(m);
}

/** Sends `m`, then exits with `code` once it left. */
function sendAndExit(m: RunFromChild, code: number): void {
  if (!process.connected) process.exit(code);
  process.send!(m, () => process.exit(code));
}

// ---- values and errors -----------------------------------------------------------------------------------------------

/** The call's value as JSON text: undefined is null, a value JSON cannot hold is its String. */
function toJson(v: unknown): string {
  if (v === undefined) return "null";
  try {
    const s = JSON.stringify(v);
    return s === undefined ? JSON.stringify(String(v)) : s;
  } catch {
    return JSON.stringify(String(v));
  }
}

/** An error Sonbal's own rules raise in the code (a refused upload): its name and `cause` are the Sonbal cause. */
class RuleError extends Error {
  constructor(readonly sonbalCause: string, message: string, readonly nextSteps?: string[]) {
    super(message);
    this.name = sonbalCause;
  }
}

/** The error as the code saw it: its own name and message, and its stack. */
function errorOf(e: unknown): RunError {
  if (e instanceof RuleError) {
    return { name: e.name, message: e.message, ...(e.stack ? { stack: e.stack } : {}), cause: e.sonbalCause, ...(e.nextSteps ? { next_steps: e.nextSteps } : {}) };
  }
  if (e instanceof Error) return { name: e.name || "Error", message: e.message, ...(e.stack ? { stack: e.stack } : {}) };
  if (e && typeof e === "object" && typeof (e as { message?: unknown }).message === "string") {
    const o = e as { name?: unknown; message: string; stack?: unknown };
    return { name: typeof o.name === "string" ? o.name : "Error", message: o.message, ...(typeof o.stack === "string" ? { stack: o.stack } : {}) };
  }
  return { name: "Error", message: String(e) };
}

const abortedError = (): Error => Object.assign(new Error(RUN_ABORTED_MESSAGE), { name: "AbortError" });
const endedError = (): Error => Object.assign(new Error(RUN_ENDED_MESSAGE), { name: "AbortError" });
/** Why a method may not run for `call` now (no live call, or an aborted one), or undefined. */
const stopped = (call: CallState | undefined): Error | undefined => (!call || call.ended ? endedError() : call.aborted ? abortedError() : undefined);

function warnOnce(key: string, text: string): void {
  if (warned.has(key)) return;
  warned.add(key);
  process.stderr.write(`browser_run child: ${text}\n`);
}

// ---- helpers (the daemon's side of sonbal.*, and checkUpload) ------------------------------------------------------

function helper(call: CallState, name: string, args: unknown): Promise<unknown> {
  const stop = stopped(call);
  if (stop) return Promise.reject(stop);
  const hid = ++nextHid;
  return new Promise((resolve, reject) => {
    call.helpers.set(hid, { resolve, reject });
    send({ type: "helper", id: call.id, hid, name, args });
  });
}

function onHelperResult(m: RunHelperResult): void {
  const call = calls.get(m.id);
  const waiting = call?.helpers.get(m.hid);
  if (!call || !waiting) return;
  call.helpers.delete(m.hid);
  if (m.ok) waiting.resolve(m.value);
  else {
    const err: RunHelperError = m.error ?? { message: "the daemon refused the request" };
    waiting.reject(err.cause !== undefined ? new RuleError(err.cause, err.message, err.next_steps) : new Error(err.message));
  }
}

/**
 * The call's `sonbal` object (run-helpers.ts), each method bound to the call: it stops once the call was aborted or
 * ended, reports one step (the helper, never the text it types), and runs as the call's inner code, so the Playwright
 * methods it uses are not reported again. A function kept in `state` holds the `sonbal` of the call that made it: run by
 * a later call it uses that call's, as `page` in it does. Code the ended call itself left behind stays stopped.
 */
function sonbalOf(call: CallState, page: Pw): SonbalHelpers {
  const helpers = makeSonbal({
    page,
    ask: (name, args) => helper(call, name, args),
    targetOf: (p) => targetIdOf(p),
    fail: (cause, message, next) => new RuleError(cause, message, next),
  }) as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>;
  const out: Record<string, (...a: unknown[]) => Promise<unknown>> = {};
  for (const [name, fn] of Object.entries(helpers)) {
    out[name] = function bound(...a: unknown[]): Promise<unknown> {
      const scope = als.getStore();
      const now = scope && "call" in scope ? scope.call : undefined;
      if (call.ended && now?.sonbal && !now.ended) return (now.sonbal as unknown as typeof out)[name]!(...a);
      const stop = stopped(call);
      if (stop) return Promise.reject(stop);
      if (!(scope && "call" in scope && scope.inner)) {
        let what = `sonbal.${name}`;
        try { what = HELPER_STEPS[name as keyof SonbalHelpers](a); } catch { /* the bare name */ }
        send({ type: "step", id: call.id, what: clip(what.trimEnd()) });
      }
      return als.run({ call, inner: true }, async () => await fn(...a));
    };
  }
  return Object.freeze(out) as unknown as SonbalHelpers;
}

// ---- steps -----------------------------------------------------------------------------------------------------------

const clip = (s: string): string => (s.length > STEP_MAX ? `${s.slice(0, STEP_MAX - 1)}…` : s);
const chars = (t: unknown): string => {
  const n = typeof t === "string" ? t.length : 0;
  return `(${n} char${n === 1 ? "" : "s"})`;
};
/** A key as a step shows it: a named key or a chord as written, one character only as its count (it is typed text). */
const keyText = (k: unknown): string => (typeof k === "string" && (k.length > 1) ? k : chars(k));
const fileCount = (f: unknown): string => {
  const n = Array.isArray(f) ? f.length : f === undefined || f === null ? 0 : 1;
  return `(${n} file${n === 1 ? "" : "s"})`;
};
const str = (v: unknown): string => (typeof v === "string" ? v : "");

type Describe = (self: unknown, a: unknown[]) => string;

/** Page and Frame methods: the selector (or address) comes first. */
const bySelector: Record<string, Describe> = {
  goto: (_s, a) => `goto ${str(a[0])}`,
  click: (_s, a) => `click ${str(a[0])}`,
  dblclick: (_s, a) => `dblclick ${str(a[0])}`,
  tap: (_s, a) => `tap ${str(a[0])}`,
  fill: (_s, a) => `fill ${str(a[0])} ${chars(a[1])}`,
  press: (_s, a) => `press ${str(a[0])} ${keyText(a[1])}`,
  type: (_s, a) => `type ${str(a[0])} ${chars(a[1])}`,
  hover: (_s, a) => `hover ${str(a[0])}`,
  focus: (_s, a) => `focus ${str(a[0])}`,
  check: (_s, a) => `check ${str(a[0])}`,
  uncheck: (_s, a) => `uncheck ${str(a[0])}`,
  selectOption: (_s, a) => `selectOption ${str(a[0])}`,
  setInputFiles: (_s, a) => `setInputFiles ${str(a[0])} ${fileCount(a[1])}`,
  dragAndDrop: (_s, a) => `dragAndDrop ${str(a[0])} ${str(a[1])}`,
  waitForSelector: (_s, a) => `waitForSelector ${str(a[0])}`,
  waitForTimeout: (_s, a) => `waitForTimeout ${String(a[0])}`,
  evaluate: () => "evaluate",
  evaluateHandle: () => "evaluateHandle",
  waitForLoadState: (_s, a) => `waitForLoadState ${str(a[0])}`,
  waitForURL: (_s, a) => `waitForURL ${str(a[0])}`,
  waitForFunction: () => "waitForFunction",
  waitForEvent: (_s, a) => `waitForEvent ${str(a[0])}`,
  title: () => "title",
  content: () => "content",
  textContent: (_s, a) => `textContent ${str(a[0])}`,
  innerText: (_s, a) => `innerText ${str(a[0])}`,
  getAttribute: (_s, a) => `getAttribute ${str(a[0])} ${str(a[1])}`,
  inputValue: (_s, a) => `inputValue ${str(a[0])}`,
  isVisible: (_s, a) => `isVisible ${str(a[0])}`,
  isChecked: (_s, a) => `isChecked ${str(a[0])}`,
  dispatchEvent: (_s, a) => `dispatchEvent ${str(a[0])} ${str(a[1])}`,
  screenshot: () => "screenshot",
  reload: () => "reload",
  goBack: () => "goBack",
  goForward: () => "goForward",
};

/** Locator and ElementHandle methods: the target is the object itself. */
const locatorText = (self: unknown): string => {
  try { const s = String(self); return s.startsWith("[object") ? "element" : s; } catch { return "element"; }
};
const byElement: Record<string, Describe> = {
  click: (s) => `click ${locatorText(s)}`,
  dblclick: (s) => `dblclick ${locatorText(s)}`,
  tap: (s) => `tap ${locatorText(s)}`,
  fill: (s, a) => `fill ${locatorText(s)} ${chars(a[0])}`,
  press: (s, a) => `press ${locatorText(s)} ${keyText(a[0])}`,
  pressSequentially: (s, a) => `pressSequentially ${locatorText(s)} ${chars(a[0])}`,
  type: (s, a) => `type ${locatorText(s)} ${chars(a[0])}`,
  hover: (s) => `hover ${locatorText(s)}`,
  focus: (s) => `focus ${locatorText(s)}`,
  check: (s) => `check ${locatorText(s)}`,
  uncheck: (s) => `uncheck ${locatorText(s)}`,
  selectOption: (s) => `selectOption ${locatorText(s)}`,
  setInputFiles: (s, a) => `setInputFiles ${locatorText(s)} ${fileCount(a[0])}`,
  drop: (s) => `drop ${locatorText(s)}`,
  dragTo: (s, a) => `dragTo ${locatorText(s)} ${locatorText(a[0])}`,
  waitFor: (s) => `waitFor ${locatorText(s)}`,
  evaluate: (s) => `evaluate ${locatorText(s)}`,
  evaluateHandle: (s) => `evaluateHandle ${locatorText(s)}`,
  textContent: (s) => `textContent ${locatorText(s)}`,
  innerText: (s) => `innerText ${locatorText(s)}`,
  allTextContents: (s) => `allTextContents ${locatorText(s)}`,
  getAttribute: (s, a) => `getAttribute ${locatorText(s)} ${str(a[0])}`,
  inputValue: (s) => `inputValue ${locatorText(s)}`,
  isVisible: (s) => `isVisible ${locatorText(s)}`,
  isChecked: (s) => `isChecked ${locatorText(s)}`,
  count: (s) => `count ${locatorText(s)}`,
  boundingBox: (s) => `boundingBox ${locatorText(s)}`,
  dispatchEvent: (s, a) => `dispatchEvent ${locatorText(s)} ${str(a[0])}`,
  screenshot: (s) => `screenshot ${locatorText(s)}`,
};

const keyboard: Record<string, Describe> = {
  type: (_s, a) => `keyboard.type ${chars(a[0])}`,
  insertText: (_s, a) => `keyboard.insertText ${chars(a[0])}`,
  press: (_s, a) => `keyboard.press ${keyText(a[0])}`,
  down: (_s, a) => `keyboard.down ${keyText(a[0])}`,
  up: (_s, a) => `keyboard.up ${keyText(a[0])}`,
};
const point = (a: unknown[]): string => (typeof a[0] === "number" && typeof a[1] === "number" ? ` ${a[0]},${a[1]}` : "");
const mouse: Record<string, Describe> = {
  click: (_s, a) => `mouse.click${point(a)}`,
  dblclick: (_s, a) => `mouse.dblclick${point(a)}`,
  move: (_s, a) => `mouse.move${point(a)}`,
  down: () => "mouse.down",
  up: () => "mouse.up",
  wheel: (_s, a) => `mouse.wheel${point(a)}`,
};
const contextMethods: Record<string, Describe> = { newCDPSession: () => "newCDPSession" };

// ---- uploads (S5, F6) ------------------------------------------------------------------------------------------------

/** Where a method's files argument is: an index, or the `files` of a drop payload. */
type FilesAt = number | "drop";
const PAGE_FILES: Record<string, FilesAt> = { setInputFiles: 1 };
const ELEMENT_FILES: Record<string, FilesAt> = { setInputFiles: 0, setFiles: 0, drop: "drop" };

/**
 * Asks the daemon about the paths among `a`'s files before Playwright reads them, and hands Playwright the full paths it
 * answered (P15). A buffer is not a path: nothing to ask. A refusal throws `blocked_by_policy`.
 */
function filesOf(a: unknown[], at: FilesAt): { holder?: { files?: unknown }; files: unknown; items: unknown[]; paths: string[] } {
  const holder = at === "drop" ? (a[0] && typeof a[0] === "object" ? (a[0] as { files?: unknown }) : undefined) : undefined;
  const files = at === "drop" ? holder?.files : a[at];
  const items: unknown[] = Array.isArray(files) ? files : files === undefined ? [] : [files];
  return { ...(holder ? { holder } : {}), files, items, paths: items.filter((x): x is string => typeof x === "string") };
}

async function checkFiles(call: CallState, a: unknown[], at: FilesAt): Promise<unknown[]> {
  const { holder, files, items, paths } = filesOf(a, at);
  if (paths.length === 0 || paths.every((p) => call.approved.has(p))) return a;
  const answer = (await helper(call, CHECK_UPLOAD, { paths })) as { paths?: unknown } | undefined;
  // The daemon checked the full paths it answers: without them Playwright would resolve a relative path elsewhere (P15).
  if (!Array.isArray(answer?.paths) || answer.paths.length !== paths.length || !answer.paths.every((p) => typeof p === "string")) {
    throw new RuleError("blocked_by_policy", `${paths.join(", ")}: the upload check gave no full paths, so nothing was uploaded`);
  }
  const full = answer.paths as string[];
  for (const p of full) call.approved.add(p);
  let i = 0;
  const swapped = items.map((x) => (typeof x === "string" ? full[i++] : x));
  const value = Array.isArray(files) ? swapped : swapped[0];
  const out = a.slice();
  if (at === "drop") out[0] = { ...holder, files: value };
  else out[at] = value;
  return out;
}

// ---- wrapping --------------------------------------------------------------------------------------------------------

/** Input methods that type their string arguments: a secret placeholder goes through sonbal.fill, never through these. */
const TYPES_TEXT = new Set(["fill", "type", "press", "pressSequentially", "insertText"]);
const PLACEHOLDER_REFUSED = "secret placeholders go through sonbal.fill(locator, text)";

/** Wraps each listed method of `proto` once: a step, the abort check and, for files, the daemon's check first. */
function wrap(proto: Proto | null | undefined, describe: Record<string, Describe>, filesAt: Record<string, FilesAt> = {}): void {
  if (!proto || patched.has(proto)) return;
  patched.add(proto);
  for (const [name, text] of Object.entries(describe)) {
    const original = proto[name];
    if (typeof original !== "function") continue;
    const at = filesAt[name];
    proto[name] = function wrapped(this: unknown, ...a: unknown[]): unknown {
      const scope = als.getStore();
      if (scope && "own" in scope) return original.apply(this, a);   // the child's own use (finding a page)
      const call = scope?.call;
      const stop = stopped(call);
      if (stop) {
        // No live call: a path is refused as such, everything else stops.
        const paths = at === undefined || stop.message !== RUN_ENDED_MESSAGE ? [] : filesOf(a, at).paths;
        if (paths.length > 0) return Promise.reject(new RuleError("blocked_by_policy", `${paths.join(", ")}: no browser_run call is running, so the file cannot be checked (a listener or timer a call left behind cannot upload)`));
        return Promise.reject(stop);
      }
      if (TYPES_TEXT.has(name) && a.some((x) => typeof x === "string" && hasPlaceholder(x))) return Promise.reject(new RuleError("bad_request", PLACEHOLDER_REFUSED));
      if (!scope!.inner && call) {
        let what = name;
        try { what = text(this, a); } catch { /* the bare name */ }
        send({ type: "step", id: call.id, what: clip(what.trimEnd()) });
      }
      return als.run({ call: call!, inner: true }, async () => {
        const args = at === undefined ? a : await checkFiles(call!, a, at);
        const late = stopped(call);
        if (late) throw late;
        return await original.apply(this, args);
      });
    };
  }
}

/** `fn` bound to the running call (a handler Playwright calls later from its socket); as it is outside a call. */
function bindToCall(fn: unknown): unknown {
  const scope = als.getStore();
  if (typeof fn !== "function" || !scope || "own" in scope) return fn;
  const call = scope.call;
  const bound = function (this: unknown, ...a: unknown[]): unknown { return als.run({ call, inner: false }, () => fn.apply(this, a)); };
  const list = boundHandlers.get(fn);
  if (list) list.push(bound);
  else boundHandlers.set(fn, [bound]);
  return bound;
}

/** Methods that take a handler Playwright calls later: the handler's argument index; `unbind` finds the bound one. */
const HANDLER_METHODS: Record<string, { at: number; unbind?: true }> = {
  route: { at: 1 }, routeWebSocket: { at: 1 }, exposeBinding: { at: 1 }, exposeFunction: { at: 1 }, addLocatorHandler: { at: 1 },
  unroute: { at: 1, unbind: true },
};

function bindHandlers(proto: Proto | null | undefined): void {
  if (!proto || handlersPatched.has(proto)) return;
  handlersPatched.add(proto);
  for (const [name, h] of Object.entries(HANDLER_METHODS)) {
    const original = proto[name];
    if (typeof original !== "function") continue;
    proto[name] = h.unbind
      ? async function withStandIns(this: unknown, ...a: unknown[]): Promise<unknown> {
        // unroute(url, fn): each stand-in fn was routed as (the one for another url stays routed and is kept), then fn
        // itself (a handler added outside any call).
        const fn = a[h.at];
        const standIns = typeof fn === "function" ? boundHandlers.get(fn) ?? [] : [];
        for (const b of standIns) await original.apply(this, [...a.slice(0, h.at), b, ...a.slice(h.at + 1)]);
        return await original.apply(this, a);
      }
      : function withBoundHandler(this: unknown, ...a: unknown[]): unknown {
        if (a[h.at] !== undefined) a[h.at] = bindToCall(a[h.at]);
        return original.apply(this, a);
      };
  }
}

/**
 * Binds every listener a call adds to that call, on Playwright's client emitter (the base of Page, BrowserContext,
 * Browser, CDPSession, Worker…): `_addListener` records the call, `_callHandler` runs the listener in it. Both are found
 * by `this.` at each use, so instances made before the patch are covered; the listener itself is stored unchanged, so
 * `off` and `once` keep working.
 */
function bindListeners(page: Pw): void {
  let p = Object.getPrototypeOf(page) as Proto | null;
  while (p && !(Object.prototype.hasOwnProperty.call(p, "_addListener") && Object.prototype.hasOwnProperty.call(p, "_callHandler"))) p = Object.getPrototypeOf(p) as Proto | null;
  if (!p) { warnOnce("emitter", "this playwright-core has no _addListener/_callHandler: listeners are not bound to their call, and run as code of no call"); return; }
  if (patched.has(p)) return;
  patched.add(p);
  const add = p._addListener as (...a: unknown[]) => unknown;
  const callHandler = p._callHandler as (...a: unknown[]) => unknown;
  p._addListener = function (this: unknown, type: unknown, listener: unknown, ...rest: unknown[]): unknown {
    const scope = als.getStore();
    if (scope && "call" in scope && typeof listener === "function") listenerCall.set(listener, scope.call);
    return add.call(this, type, listener, ...rest);
  };
  p._callHandler = function (this: unknown, type: unknown, handler: unknown, args: unknown): unknown {
    const call = typeof handler === "object" || typeof handler === "function" ? listenerCall.get(handler as object) : undefined;
    return call ? als.run({ call, inner: false }, () => callHandler.call(this, type, handler, args)) : callHandler.call(this, type, handler, args);
  };
}

/**
 * Wraps the prototypes reachable from `page` (Page, Frame, Locator, Keyboard, Mouse, BrowserContext). ElementHandle has
 * no instance yet: its prototype is wrapped when Playwright first makes one (its connection's object factory), which also
 * covers FileChooser.setFiles (it calls ElementHandle.setInputFiles).
 */
function wrapFrom(page: Pw): void {
  wrap(Object.getPrototypeOf(page), bySelector, PAGE_FILES);
  try { wrap(Object.getPrototypeOf(page.mainFrame()), bySelector, PAGE_FILES); } catch { /* no frame */ }
  try { wrap(Object.getPrototypeOf(page.locator(":root")), byElement, ELEMENT_FILES); } catch { /* no locator */ }
  if (page.keyboard) wrap(Object.getPrototypeOf(page.keyboard), keyboard);
  if (page.mouse) wrap(Object.getPrototypeOf(page.mouse), mouse);
  try { wrap(Object.getPrototypeOf(page.context()), contextMethods); } catch { /* no context */ }
  bindHandlers(Object.getPrototypeOf(page));
  try { bindHandlers(Object.getPrototypeOf(page.context())); } catch { /* no context */ }
  bindListeners(page);
  const connection = (page as { _connection?: { _objectFactories?: Map<string, (...a: unknown[]) => unknown> } })._connection;
  const factories = connection?._objectFactories;
  const make = factories?.get("ElementHandle");
  if (connection && !make) warnOnce("factories", "this playwright-core has no ElementHandle object factory: uploads through element handles and file choosers are not checked");
  if (factories && make && !patched.has(make)) {
    const watching = (...a: unknown[]): unknown => {
      const handle = make(...a);
      wrap(Object.getPrototypeOf(handle) as Proto, byElement, ELEMENT_FILES);
      return handle;
    };
    patched.add(watching);
    factories.set("ElementHandle", watching);
  }
}

// ---- pages and dialogs -----------------------------------------------------------------------------------------------

function listen(context: Pw): void {
  if (listening.has(context)) return;
  listening.add(context);
  context.on("dialog", noDialogAnswer);
}

/**
 * The target id of `page`, found once per page. playwright-core runs its server in this process (connectOverCDP), and
 * its connection's `toImpl` gives the server's page, which holds the target id: nothing is sent. Without it (a stand-in
 * module), a CDP session of the page asks Target.getTargetInfo. That fallback is not used with the pinned module because
 * of the gate: it gives a client one session per tab, so newCDPSession gets the id of the page's own session, Playwright
 * then routes the page's messages to the new CDPSession, and the page stops answering.
 */
async function targetIdOf(page: Pw): Promise<string | undefined> {
  const known = targetOfPage.get(page);
  if (known !== undefined) return known;
  let id: string | undefined;
  try {
    const impl = page._connection?.toImpl?.(page);
    if (typeof impl?.delegate?._targetId === "string") id = impl.delegate._targetId;
  } catch { /* not the in-process module */ }
  if (id === undefined && page._connection) warnOnce("toImpl", "this playwright-core has no in-process toImpl: pages are found through a CDP session, which the gate shares with the page");
  if (id === undefined) {
    try {
      const cdp = await page.context().newCDPSession(page);
      const info = (await cdp.send("Target.getTargetInfo")) as { targetInfo?: { targetId?: string } };
      id = info.targetInfo?.targetId;
    } catch {
      return undefined;   // a page that closed meanwhile, or one the gate does not let this child see
    }
  }
  if (id) targetOfPage.set(page, id);
  return id;
}

/** The page whose target id is `targetId`, waiting briefly for a tab opened just now. */
async function pageFor(targetId: string): Promise<Pw> {
  const end = Date.now() + PAGE_WAIT_MS;
  for (;;) {
    for (const context of browser.contexts() as Pw[]) {
      listen(context);
      for (const page of context.pages() as Pw[]) if ((await targetIdOf(page)) === targetId) return page;
    }
    if (Date.now() >= end) throw new Error(`no page of this browser session has the target ${targetId} (the tab closed, or it is not the session's)`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

// ---- calls -----------------------------------------------------------------------------------------------------------

function abort(id: string): void {
  const call = calls.get(id);
  if (!call) {
    abortedEarly.add(id);
    if (abortedEarly.size > EARLY_ABORTS_MAX) abortedEarly.delete(abortedEarly.values().next().value!);
    return;
  }
  call.aborted = true;
  for (const w of call.helpers.values()) w.reject(abortedError());
  call.helpers.clear();
}

async function run(m: RunCall): Promise<void> {
  const call: CallState = { id: m.id, aborted: abortedEarly.delete(m.id), ended: false, approved: new Set(), helpers: new Map() };
  calls.set(m.id, call);
  let done: RunFromChild;
  try {
    if (!browser) throw new Error("the child is not connected to the browser yet");
    if (call.aborted) throw abortedError();
    const page = await als.run({ own: true }, () => pageFor(m.targetId));
    const context = page.context();
    wrapFrom(page);
    listen(context);
    context.setDefaultTimeout(m.timeoutMs > 0 ? m.timeoutMs : PLAYWRIGHT_DEFAULT_TIMEOUT_MS);
    if (m.onDialogCode) { context.off("dialog", noDialogAnswer); listening.delete(context); }
    try {
      const fn = isPageCode(m.code) ? () => page.evaluate(inPage(m.code)) as Promise<unknown> : new AsyncFunction(...RUN_PARAMS, runBody(m.code));
      const sonbal = call.sonbal = sonbalOf(call, page);
      const value = await als.run({ call, inner: false }, () => fn(page, context, browser, m.args, state, sonbal, m.files));
      done = { type: "done", id: m.id, ok: true, value: toJson(value) };
    } finally {
      listen(context);   // back for the next call
    }
  } catch (e) {
    done = { type: "done", id: m.id, ok: false, error: errorOf(e) };
  }
  calls.delete(m.id);
  call.ended = true;   // what the call left behind (listeners, handlers, timers) stays stopped
  for (const w of call.helpers.values()) w.reject(endedError());
  call.helpers.clear();
  if (closing && calls.size === 0) sendAndExit(done, 1);
  else send(done);
}

async function init(m: { cdp: string; playwrightDir: string }): Promise<void> {
  if (connecting) return;
  connecting = true;
  try {
    const req = createRequire(join(m.playwrightDir, "package.json"));
    const pkg = JSON.parse(readFileSync(join(m.playwrightDir, "package.json"), "utf8")) as { main?: string };
    const pw = req(`./${pkg.main ?? "index.js"}`) as Pw;
    browser = await pw.chromium.connectOverCDP(m.cdp);
    for (const context of browser.contexts() as Pw[]) listen(context);
    browser.on("disconnected", () => {
      // The gate closed the connection (the session ended, the relay restarted): the host starts a new child (P2). A call
      // still running fails on its own (Playwright's methods throw now), and the child exits after its done.
      closing = true;
      const fatal: RunFromChild = { type: "fatal", error: { name: "Error", message: "the browser connection closed" } };
      if (calls.size === 0) sendAndExit(fatal, 1);
      else send(fatal);
    });
    send({ type: "ready" });
  } catch (e) {
    sendAndExit({ type: "fatal", error: errorOf(e) }, 1);
  }
}

function onMessage(m: RunToChild): void {
  switch (m?.type) {
    case "init": void init(m); break;
    case "run": void run(m); break;
    case "abort": abort(m.id); break;
    case "helper-result": onHelperResult(m); break;
  }
}

if (typeof process.send === "function") {
  process.on("message", onMessage);
  // The daemon went away: nothing to answer to.
  process.on("disconnect", () => process.exit(0));
  // Code the user wrote may leave a promise rejected or a timer throwing: that is its own, never the child's end.
  process.on("unhandledRejection", (e) => { process.stderr.write(`unhandled rejection in browser_run code: ${errorOf(e).message}\n`); });
  process.on("uncaughtException", (e) => { process.stderr.write(`uncaught exception in browser_run code: ${errorOf(e).message}\n`); });
}
