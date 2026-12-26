// browser_run's Playwright child (B2 Task 19, design 7.2; P17): run-child.ts bundled with esbuild into a temp folder, as
// the daemon forks it (a clean env, no arguments, the gate address and the module folder in the IPC init only). The
// protocol, value, state, error, step, abort and dialog-listener cases run real child processes against a fake
// playwright module passed as playwrightDir. The connect and upload-contents cases run real playwright-core against a
// headless dedicated browser through the CDP gate (an engine alias), skipped without a browser (P29).
import { fork, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { buildSync } from "esbuild";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { WebSocket, WebSocketServer } from "ws";
import { findBrowser } from "../../../src/web/browser/find.js";
import { BrowserSession } from "../../../src/web/browser/session.js";
import { CHECK_UPLOAD, RUN_ABORTED_MESSAGE, RUN_ENDED_MESSAGE, type RunCall, type RunDone, type RunFromChild, type RunHelper, type RunHelperResult } from "../../../src/web/control/engines/run-protocol.js";
import { CdpGate } from "../../../src/web/control/gate.js";
import type { ControlSession } from "../../../src/web/control/session.js";
import { ControlSessions } from "../../../src/web/control/sessions.js";
import { testCore } from "../../helpers/test-core.js";
import { tmpDir } from "../../helpers/tmp-dir.js";
import { waitFor } from "../../helpers/wait.js";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const REAL_PLAYWRIGHT = join(REPO, "node_modules", "playwright-core");

let script = "";
beforeAll(() => {
  const dir = tmpDir("run-child-bundle-");
  script = join(dir, "browser-run-child.mjs");
  buildSync({
    entryPoints: [join(REPO, "src", "web", "control", "engines", "run-child.ts")],
    bundle: true, platform: "node", format: "esm", target: "node22", outfile: script, external: ["playwright-core"], logLevel: "silent",
  });
});

// ---- the fake playwright module ----------------------------------------------------------------------------------

/**
 * A CommonJS module shaped like playwright-core's client where the child touches it: Page and Locator delegate to the
 * Frame (as Playwright's do, so a wrapped method inside a wrapped method must not report twice), and every original
 * method records its call in `globalThis.__fake.calls`, which the code of a later call can read.
 */
const FAKE_PLAYWRIGHT = String.raw`
const { AsyncResource } = require("node:async_hooks");
const fake = (globalThis.__fake = { calls: [], connected: undefined });
// Code run in a context of no call at all (as Playwright's socket runs its listeners): the module's own load context.
const outside = new AsyncResource("fake-playwright");
fake.outside = (fn) => outside.runInAsyncScope(fn);
// Playwright calls route and locator handlers from its socket: here, from no call's context.
fake.dispatch = (page) => fake.outside(async () => {
  for (const r of page._routes.slice()) await r.handler({ url: r.url });
  for (const l of page._locatorHandlers.slice()) await l.handler(l.locator);
});
/** Playwright's client emitter in short: listeners are added through _addListener and called through _callHandler. */
class EventEmitter {
  constructor() { this._events = Object.create(null); }
  on(type, listener) { return this._addListener(type, listener); }
  addListener(type, listener) { return this._addListener(type, listener); }
  _addListener(type, listener) { (this._events[type] ??= []).push(listener); return this; }
  off(type, listener) { const l = this._events[type] ?? []; const i = l.indexOf(listener); if (i >= 0) l.splice(i, 1); return this; }
  removeListener(type, listener) { return this.off(type, listener); }
  removeAllListeners(type) { delete this._events[type]; return this; }
  listenerCount(type) { return (this._events[type] ?? []).length; }
  emit(type, ...args) { const l = (this._events[type] ?? []).slice(); for (const h of l) this._callHandler(type, h, args); return l.length > 0; }
  _callHandler(type, handler, args) { const r = Reflect.apply(handler, this, args); if (r && typeof r.catch === "function") r.catch(() => {}); }
}
const rec = (m, a) => { fake.calls.push({ m, a }); };
const delay = (ms) => new Promise((r) => setTimeout(r, ms));
class Frame {
  constructor(page) { this._page = page; }
  async goto(url) { rec("frame.goto", [url]); this._page._url = url; }
  async click(sel) { rec("frame.click", [sel]); await delay(20); }
  async dblclick(sel) { rec("frame.dblclick", [sel]); }
  async fill(sel, value) { rec("frame.fill", [sel, value]); }
  async press(sel, key) { rec("frame.press", [sel, key]); }
  async type(sel, text) { rec("frame.type", [sel, text]); }
  async hover(sel) { rec("frame.hover", [sel]); }
  async check(sel) { rec("frame.check", [sel]); }
  async selectOption(sel, v) { rec("frame.selectOption", [sel, v]); }
  async setInputFiles(sel, files) { rec("frame.setInputFiles", [sel, files]); }
  async evaluate(expr) {
    rec("frame.evaluate", []);
    if (expr === "boom") throw new TypeError("boom is not a function");
    return typeof expr === "function" ? expr() : expr;
  }
}
class Locator {
  constructor(frame, sel) { this._frame = frame; this._sel = sel; }
  toString() { return "locator('" + this._sel + "')"; }
  page() { return this._frame._page; }
  async click() { return this._frame.click(this._sel); }
  async fill(v) { return this._frame.fill(this._sel, v); }
  async press(k) { return this._frame.press(this._sel, k); }
  async setInputFiles(f) { return this._frame.setInputFiles(this._sel, f); }
}
class Keyboard {
  async type(t) { rec("keyboard.type", [t]); }
  async press(k) { rec("keyboard.press", [k]); }
  async insertText(t) { rec("keyboard.insertText", [t]); }
  async down(k) { rec("keyboard.down", [k]); }
  async up(k) { rec("keyboard.up", [k]); }
}
class Mouse {
  async click(x, y) { rec("mouse.click", [x, y]); }
  async move(x, y) { rec("mouse.move", [x, y]); }
  async down() { rec("mouse.down", []); }
  async up() { rec("mouse.up", []); }
  async wheel(x, y) { rec("mouse.wheel", [x, y]); }
}
class Page extends EventEmitter {
  constructor(ctx, targetId) { super(); this._ctx = ctx; this._targetId = targetId; this._url = "about:blank"; this._main = new Frame(this); this.keyboard = new Keyboard(); this.mouse = new Mouse(); }
  context() { return this._ctx; }
  mainFrame() { return this._main; }
  url() { return this._url; }
  locator(sel) { return new Locator(this._main, sel); }
  goto(u) { return this._main.goto(u); }
  click(s) { return this._main.click(s); }
  fill(s, v) { return this._main.fill(s, v); }
  press(s, k) { return this._main.press(s, k); }
  type(s, t) { return this._main.type(s, t); }
  setInputFiles(s, f) { return this._main.setInputFiles(s, f); }
  evaluate(e) { return this._main.evaluate(e); }
  async route(url, handler) { (this._routes ??= []).push({ url, handler }); }
  async unroute(url, handler) { this._routes = (this._routes ?? []).filter((r) => r.url !== url || (handler && r.handler !== handler)); }
  async addLocatorHandler(locator, handler) { (this._locatorHandlers ??= []).push({ locator, handler }); }
  get _routes() { return this.__routes ?? (this.__routes = []); }
  set _routes(v) { this.__routes = v; }
  get _locatorHandlers() { return this.__lh ?? (this.__lh = []); }
  set _locatorHandlers(v) { this.__lh = v; }
}
class Context extends EventEmitter {
  constructor() { super(); this._pages = [new Page(this, "T-1"), new Page(this, "T-2")]; }
  pages() { return this._pages.slice(); }
  setDefaultTimeout(ms) { rec("context.setDefaultTimeout", [ms]); }
  async newCDPSession(page) {
    rec("context.newCDPSession", []);
    return { send: async (m) => (m === "Target.getTargetInfo" ? { targetInfo: { targetId: page._targetId } } : {}), detach: async () => {} };
  }
}
class Browser extends EventEmitter {
  constructor() { super(); this._ctx = new Context(); }
  contexts() { return [this._ctx]; }
  async close() {}
}
exports.chromium = {
  async connectOverCDP(cdp) {
    fake.connected = cdp;
    if (cdp.includes("refused")) throw new Error("connect ECONNREFUSED " + cdp);
    return new Browser();
  },
};
`;

let fakeDir = "";
beforeAll(() => {
  fakeDir = join(tmpDir("run-child-fake-"), "playwright-core");
  mkdirSync(fakeDir, { recursive: true });
  writeFileSync(join(fakeDir, "package.json"), JSON.stringify({ name: "playwright-core", version: "0.0.0-fake", main: "index.js" }));
  writeFileSync(join(fakeDir, "index.js"), FAKE_PLAYWRIGHT);
});

// ---- a child as the daemon forks it ----------------------------------------------------------------------------------

type HelperAnswer = Omit<RunHelperResult, "type" | "id" | "hid">;
type Stamped = RunFromChild & { at: number };

class Child {
  readonly msgs: Stamped[] = [];
  readonly stderr: string[] = [];
  exitCode: number | null | undefined;
  private n = 0;
  private constructor(readonly proc: ChildProcess, readonly runDir: string, private readonly helper: (h: RunHelper) => HelperAnswer | Promise<HelperAnswer>) {
    proc.on("message", (m: RunFromChild) => {
      this.msgs.push({ ...m, at: Date.now() });
      if (m.type === "helper") {
        void Promise.resolve(this.helper(m)).then((a) => { if (proc.connected) proc.send({ type: "helper-result", id: m.id, hid: m.hid, ...a }); });
      }
    });
    proc.stderr!.setEncoding("utf8").on("data", (d: string) => this.stderr.push(d));
    proc.on("exit", (code) => { this.exitCode = code; });
  }

  /** Forks the child with a clean env and no arguments, then sends the init; `ready: false` does not wait for ready. */
  static async start(o: { playwrightDir: string; cdp: string; helper?: (h: RunHelper) => HelperAnswer | Promise<HelperAnswer>; ready?: boolean }): Promise<Child> {
    const runDir = tmpDir("run-child-cwd-");
    const env: NodeJS.ProcessEnv = { TEMP: runDir, TMP: runDir };
    for (const k of ["PATH", "Path", "SystemRoot"]) if (process.env[k] !== undefined) env[k] = process.env[k];
    const proc = fork(script, [], { cwd: runDir, env, execArgv: [], stdio: ["ignore", "pipe", "pipe", "ipc"] });
    const c = new Child(proc, runDir, o.helper ?? ((h) => ({ ok: true, value: h.args })));
    children.push(c);
    proc.send({ type: "init", cdp: o.cdp, playwrightDir: o.playwrightDir });
    if (o.ready !== false) {
      await waitFor(() => c.msgs.some((m) => m.type === "ready" || m.type === "fatal") || c.exitCode !== undefined, 30_000);
      const first = c.msgs.find((m) => m.type === "ready" || m.type === "fatal");
      if (first?.type !== "ready") throw new Error(`the child did not get ready: ${JSON.stringify(first)} ${c.stderr.join("")}`);
    }
    return c;
  }

  /** Sends a run and resolves with its done. */
  run(m: Partial<Omit<RunCall, "type">> & { code: string }): { id: string; done: Promise<Stamped & RunDone> } {
    const id = m.id ?? `run-${++this.n}`;
    const call: RunCall = { type: "run", id, args: null, files: {}, timeoutMs: 30_000, targetId: "T-1", onDialogCode: false, ...m };
    this.proc.send(call);
    const done = (async () => {
      await waitFor(() => this.msgs.some((x) => x.type === "done" && x.id === id) || this.exitCode !== undefined, 60_000);
      const d = this.msgs.find((x) => x.type === "done" && x.id === id);
      if (!d) throw new Error(`the child exited (${String(this.exitCode)}) without done: ${this.stderr.join("")}`);
      return d as Stamped & RunDone;
    })();
    return { id, done };
  }

  /** Runs `code` and answers its value (parsed), or throws with the call's error. */
  async value(code: string, o: Partial<Omit<RunCall, "type" | "code">> = {}): Promise<any> {
    const d = await this.run({ ...o, code }).done;
    if (!d.ok) throw new Error(`call failed: ${JSON.stringify(d.error)}`);
    return JSON.parse(d.value!);
  }

  steps(id: string): string[] { return this.msgs.filter((m): m is Stamped & { type: "step"; id: string; what: string } => m.type === "step" && m.id === id).map((m) => m.what); }
  helpers(): RunHelper[] { return this.msgs.filter((m): m is Stamped & RunHelper => m.type === "helper"); }
  abort(id: string): void { this.proc.send({ type: "abort", id }); }
}

const children: Child[] = [];
afterEach(() => { for (const c of children.splice(0)) if (c.exitCode === undefined) c.proc.kill(); });

const FAKE_CDP = `ws://127.0.0.1:9/cdp/${"s".repeat(8)}${randomBytes(8).toString("hex")}/devtools/browser`;
const fakeChild = (o: { helper?: (h: RunHelper) => HelperAnswer | Promise<HelperAnswer> } = {}): Promise<Child> => Child.start({ playwrightDir: fakeDir, cdp: FAKE_CDP, ...o });

// =====================================================================================================================

describe("the browser_run child with a fake playwright module", () => {
  it("the child connects from the init message alone; its env and argv hold neither the address nor the module path", async () => {
    const c = await fakeChild();
    const seen = await c.value("return { connected: globalThis.__fake.connected, argv: process.argv, execArgv: process.execArgv, env: process.env, cwd: process.cwd() }");
    expect(seen.connected).toBe(FAKE_CDP);
    const around = JSON.stringify({ argv: seen.argv, execArgv: seen.execArgv, env: seen.env });
    expect(around).not.toContain(new URL(FAKE_CDP).pathname.split("/")[2]);
    expect(around).not.toContain("9/cdp");
    expect(around.toLowerCase()).not.toContain(JSON.stringify(fakeDir).slice(1, -1).toLowerCase());
    expect(seen.execArgv).toEqual([]);
    expect(seen.argv).toHaveLength(2);   // node and the script, nothing else
    expect(seen.cwd.toLowerCase()).toBe(c.runDir.toLowerCase());
  });

  it("a failed connection answers fatal with the reason and the child exits", async () => {
    const c = await Child.start({ playwrightDir: fakeDir, cdp: "ws://127.0.0.1:9/refused", ready: false });
    await waitFor(() => c.exitCode !== undefined, 15_000);
    const fatal = c.msgs.find((m) => m.type === "fatal");
    expect(fatal).toMatchObject({ type: "fatal", error: { message: expect.stringContaining("ECONNREFUSED") } });
    expect(c.msgs.some((m) => m.type === "ready")).toBe(false);
    expect(c.exitCode).not.toBe(0);
  });

  it("a value comes back as JSON; state survives two calls", async () => {
    const c = await fakeChild();
    expect(await c.value("state.n = (state.n ?? 0) + 1; return { n: state.n, args, files, url: page.url() }", { args: { a: [1, "x"] }, files: { "a.txt": "text" } }))
      .toEqual({ n: 1, args: { a: [1, "x"] }, files: { "a.txt": "text" }, url: "about:blank" });
    expect(await c.value("state.n += 1; return state.n")).toBe(2);
    // undefined is null; a value JSON cannot hold is its String.
    expect((await c.run({ code: "return undefined" }).done).value).toBe("null");
    expect((await c.run({ code: "return 10n" }).done).value).toBe('"10"');
    expect((await c.run({ code: "const o = {}; o.o = o; return o" }).done).value).toBe('"[object Object]"');
    // The page is found by its target id once and cached; the call's action timeout is set on its context.
    expect(await c.value("await page.goto('https://two.example/'); return page.url()", { targetId: "T-2", timeoutMs: 1234 })).toBe("https://two.example/");
    expect(await c.value("return page.url()", { targetId: "T-1" })).toBe("about:blank");
    const calls = await c.value("return globalThis.__fake.calls.map((x) => x.m)");
    expect(calls.filter((m: string) => m === "context.newCDPSession")).toHaveLength(2);
    expect(await c.value("return globalThis.__fake.calls.filter((x) => x.m === 'context.setDefaultTimeout').map((x) => x.a[0])")).toContain(1234);
    // A call without a timeout of its own gets Playwright's default, not the last call's.
    expect(await c.value("return globalThis.__fake.calls.filter((x) => x.m === 'context.setDefaultTimeout').map((x) => x.a[0]).at(-1)", { timeoutMs: 0 })).toBe(30_000);
    // A target no page has fails that call, and only it.
    const missing = await c.run({ code: "return 1", targetId: "T-9" }).done;
    expect(missing).toMatchObject({ ok: false, error: { message: expect.stringContaining("T-9") } });
    expect(await c.value("return state.n")).toBe(2);
  });

  it("a page error keeps TypeError: message, with its stack; a thrown string and a syntax error are errors too", async () => {
    const c = await fakeChild();
    const d = await c.run({ code: "await page.evaluate('boom')" }).done;
    expect(d.ok).toBe(false);
    expect(d.error).toMatchObject({ name: "TypeError", message: "boom is not a function" });
    expect(d.error!.stack).toContain("TypeError: boom is not a function");
    expect((await c.run({ code: "throw 'plain'" }).done).error).toMatchObject({ name: "Error", message: "plain" });
    expect((await c.run({ code: "return (" }).done).error).toMatchObject({ name: "SyntaxError" });
    // The child goes on after each.
    expect(await c.value("return 7")).toBe(7);
  });

  it("fill sends a step without the text; each action is one step, an action inside another is not reported again", async () => {
    const c = await fakeChild();
    const { id, done } = c.run({
      code: `await page.goto("https://example.com/form");
        await page.fill("#name", "secret-text");
        await page.locator("#x").fill("abc");
        await page.type("#name", "more");
        await page.keyboard.type("typed!");
        await page.keyboard.insertText("inserted");
        await page.keyboard.press("Enter");
        await page.keyboard.press("q");
        await page.click("#go");
        await page.locator("#x").click();
        await page.mouse.click(10, 20);
        await page.evaluate(() => 1);
        const cdp = await context.newCDPSession(page);
        return globalThis.__fake.calls.filter((x) => x.m === "frame.fill").map((x) => x.a[1]);`,
    });
    const d = await done;
    expect(JSON.parse(d.value!)).toEqual(["secret-text", "abc"]);   // the originals got the text
    expect(c.steps(id)).toEqual([
      "goto https://example.com/form",
      "fill #name (11 chars)",
      "fill locator('#x') (3 chars)",
      "type #name (4 chars)",
      "keyboard.type (6 chars)",
      "keyboard.insertText (8 chars)",
      "keyboard.press Enter",
      "keyboard.press (1 char)",
      "click #go",
      "click locator('#x')",
      "mouse.click 10,20",
      "evaluate",
      "newCDPSession",
    ]);
    for (const s of c.steps(id)) for (const secret of ["secret-text", "abc)", "more", "typed!", "inserted", " q"]) expect(s).not.toContain(secret);
  });

  it("an aborted call whose code loops `await page.click()` stops at its next click and only then answers done", async () => {
    const c = await fakeChild();
    const { id, done } = c.run({
      code: `try { for (;;) await page.click("#b"); }
        finally { await new Promise((r) => setTimeout(r, 300)); state.finallyRan = true; }`,
    });
    await waitFor(() => c.steps(id).length >= 3, 10_000);
    const abortAt = Date.now();
    c.abort(id);
    const d = await done;
    expect(d.ok).toBe(false);
    expect(d.error).toMatchObject({ message: RUN_ABORTED_MESSAGE });
    expect(d.at - abortAt).toBeGreaterThanOrEqual(250);   // the code's finally ran first
    // Every click the code started after the abort threw before Playwright's: the originals equal the steps.
    const clicks = await c.value("return { clicks: globalThis.__fake.calls.filter((x) => x.m === 'frame.click').length, finallyRan: state.finallyRan }");
    expect(clicks).toEqual({ clicks: c.steps(id).length, finallyRan: true });
    // No step of the call after its done; the child takes the next call.
    expect(c.msgs.filter((m) => m.type === "step" && m.id === id && m.at > d.at)).toEqual([]);
    expect(await c.value("await page.click('#next'); return 'ok'")).toBe("ok");
  });

  it("an abort that comes before its run, or for an unknown call, leaves other calls alone", async () => {
    const c = await fakeChild();
    c.abort("early");
    c.abort("nobody");
    const early = await c.run({ id: "early", code: "await page.click('#a'); return 1" }).done;
    expect(early).toMatchObject({ ok: false, error: { message: RUN_ABORTED_MESSAGE } });
    expect(await c.value("await page.click('#a'); return 2")).toBe(2);
  });

  it("on_dialog code: no listener for that call only", async () => {
    const c = await fakeChild();
    expect(await c.value("return context.listenerCount('dialog')")).toBe(1);
    expect(await c.value("return context.listenerCount('dialog')", { onDialogCode: true })).toBe(0);
    expect(await c.value("return context.listenerCount('dialog')")).toBe(1);
    // A call that fails with on_dialog code gets the listener back too.
    expect((await c.run({ code: "throw new Error('x')", onDialogCode: true }).done).ok).toBe(false);
    expect(await c.value("return context.listenerCount('dialog')")).toBe(1);
  });

  it("a listener acts in the call that added it; once that call ended it can no longer act; code of no call at all cannot act or upload", async () => {
    const c = await fakeChild();
    const listener = `state.r = []; page.on("ping", async () => {
        try { await page.click("#l"); state.r.push("clicked"); } catch (e) { state.r.push(e.name + ": " + e.message); }
      });`;
    const ping = "page.emit('ping'); await new Promise((r) => setTimeout(r, 50)); return state.r";
    expect(await c.value(`${listener} ${ping}`)).toEqual(["clicked"]);
    // A later call fires it: the listener belongs to the call that ended.
    expect(await c.value(ping)).toEqual(["clicked", `AbortError: ${RUN_ENDED_MESSAGE}`]);
    const clicks = await c.value("return globalThis.__fake.calls.filter((x) => x.m === 'frame.click').length");
    expect(clicks).toBe(1);
    // Code that runs in no call's context (as Playwright's socket runs its callbacks).
    const none = await c.run({ code: "return await globalThis.__fake.outside(() => page.click('#n')).then(() => 'clicked', (e) => e.name + ': ' + e.message)" }).done;
    expect(JSON.parse(none.value!)).toBe(`AbortError: ${RUN_ENDED_MESSAGE}`);
    const upload = await c.run({ code: "return await globalThis.__fake.outside(() => page.setInputFiles('#f', '/home/u/x.txt')).then(() => 'set', (e) => e.name + ': ' + e.message)" }).done;
    expect(JSON.parse(upload.value!)).toMatch(/^blocked_by_policy: \/home\/u\/x\.txt: no browser_run call is running/);
    expect(await c.value("return globalThis.__fake.calls.filter((x) => x.m === 'frame.click' || x.m === 'frame.setInputFiles').length")).toBe(1);
  });

  it("route and locator handlers act while their call runs and no longer once it ended; unroute finds a handler routed twice", async () => {
    const c = await fakeChild();
    const handlers = `state.r = [];
      state.onRoute = async (route) => { try { await page.click("#r"); state.r.push("route clicked " + route.url); } catch (e) { state.r.push("route " + e.message); } };
      await page.route("**/a", state.onRoute);
      await page.route("**/b", state.onRoute);
      await page.addLocatorHandler(page.locator("#overlay"), async () => { try { await page.click("#close"); state.r.push("locator clicked"); } catch (e) { state.r.push("locator " + e.message); } });`;
    expect(await c.value(`${handlers} await globalThis.__fake.dispatch(page); return state.r`)).toEqual(["route clicked **/a", "route clicked **/b", "locator clicked"]);
    expect(await c.value("await globalThis.__fake.dispatch(page); return state.r.slice(3)")).toEqual([`route ${RUN_ENDED_MESSAGE}`, `route ${RUN_ENDED_MESSAGE}`, `locator ${RUN_ENDED_MESSAGE}`]);
    expect(await c.value("return globalThis.__fake.calls.filter((x) => x.m === 'frame.click').length")).toBe(3);
    // The code unroutes with its own function: each stand-in it was routed as goes.
    expect(await c.value("await page.unroute('**/a', state.onRoute); await page.unroute('**/b', state.onRoute); return page._routes.length")).toBe(0);
  });

  it("sonbal's daemon helpers ask the daemon by name with their arguments, one step each; a bad argument asks nothing", async () => {
    const c = await fakeChild();
    const { id, done } = c.run({
      code: `const g = await sonbal.goto("https://a.example/x", { waitForChallenge: false });
        const f = await sonbal.fetchFile("https://a.example/f.csv");
        const e = await sonbal.events();
        const d = await sonbal.dialog({ alert: "accept" });
        const s = await sonbal.screenshot({ fullPage: true });
        return [g, f, e, d, s];`,
    });
    const d = await done;
    expect(d.ok).toBe(true);
    expect(c.helpers().map((h) => [h.name, h.args])).toEqual([
      ["goto", { url: "https://a.example/x", waitForChallenge: false }],
      ["fetchFile", { url: "https://a.example/f.csv" }],
      ["events", {}],
      ["dialog", { policy: { alert: "accept" } }],
      ["screenshot", { fullPage: true }],
    ]);
    // The daemon's answers are the values (this stand-in daemon answers each request's arguments).
    expect(JSON.parse(d.value!)).toEqual(c.helpers().map((h) => h.args));
    expect(c.steps(id)).toEqual(["sonbal.goto https://a.example/x", "sonbal.fetchFile https://a.example/f.csv", "sonbal.events", "sonbal.dialog", "sonbal.screenshot"]);
    const asked = c.helpers().length;
    for (const code of ["await sonbal.goto(5)", "await sonbal.fetchFile()", "await sonbal.dialog('accept')", "await sonbal.screenshot('big')"]) {
      expect((await c.run({ code }).done).error, code).toMatchObject({ cause: "bad_request" });
    }
    expect(c.helpers().length).toBe(asked);
  });

  it("a function kept in state uses the helpers of the call that runs it, as it does page; what a call left behind stays stopped", async () => {
    const c = await fakeChild();
    // A model keeps its own helper for the next calls: sonbal in it is the one of the call that made it.
    expect(await c.value(`state.look = async (t) => { await page.click(t); return sonbal.screenshot({ scale: 1 }); };
      state.left = setTimeout(() => sonbal.events().then(() => { state.late = "acted"; }, (e) => { state.late = e.message; }), 100);
      await state.look("#a"); return 1`)).toBe(1);
    const { id, done } = c.run({ code: `await state.look("#b"); await new Promise((r) => setTimeout(r, 250)); return state.late` });
    const d = await done;
    expect(d, JSON.stringify(d)).toMatchObject({ ok: true });
    expect(JSON.parse(d.value!)).toBe(RUN_ENDED_MESSAGE);
    expect(c.helpers().filter((h) => h.id === id).map((h) => h.name)).toEqual(["screenshot"]);
    expect(c.steps(id)).toEqual(["click #b", "sonbal.screenshot"]);
  });

  it("input methods refuse a secret placeholder (bad_request) and call nothing; sonbal.fill clears the field and asks the daemon with the names only", async () => {
    const c = await fakeChild();
    const ph = "{{secret:demo.password}}";
    const refused = await c.value(`const out = {};
      const tries = {
        pageFill: () => page.fill("#p", ${JSON.stringify(ph)}), pageType: () => page.type("#p", "a" + ${JSON.stringify(ph)}), pagePress: () => page.press("#p", ${JSON.stringify(ph)}),
        locFill: () => page.locator("#p").fill(${JSON.stringify(ph)}), locPress: () => page.locator("#p").press(${JSON.stringify(ph)}),
        kbType: () => page.keyboard.type(${JSON.stringify(ph)}), kbInsert: () => page.keyboard.insertText(${JSON.stringify(ph)}), kbPress: () => page.keyboard.press(${JSON.stringify(ph)}),
      };
      for (const [k, f] of Object.entries(tries)) { try { await f(); out[k] = "ran"; } catch (e) { out[k] = e.name + ": " + e.message; } }
      out.calls = globalThis.__fake.calls.map((x) => x.m).filter((m) => !m.startsWith("context."));
      return out;`);
    const msg = "bad_request: secret placeholders go through sonbal.fill(locator, text)";
    expect(refused).toEqual({ pageFill: msg, pageType: msg, pagePress: msg, locFill: msg, locPress: msg, kbType: msg, kbInsert: msg, kbPress: msg, calls: [] });
    expect((await c.run({ code: `await page.fill("#p", "{{secret:demo.password}}")` }).done).error).toMatchObject({ cause: "bad_request" });
    // Plain text is typed as before.
    expect(await c.value(`await page.fill("#p", "hello"); return globalThis.__fake.calls.map((x) => x.m).filter((m) => !m.startsWith("context."))`)).toEqual(["frame.fill"]);

    const { id, done } = c.run({ code: `return await sonbal.fill(page.locator("#p"), ${JSON.stringify(ph)})`, targetId: "T-1" });
    const d = await done;
    expect(d.ok).toBe(true);
    expect(c.helpers().filter((h) => h.name === "fill").map((h) => h.args)).toEqual([{ text: ph, targetId: "T-1" }]);
    expect(c.steps(id)).toEqual(["sonbal.fill locator('#p') (secret demo.password)"]);
    // The field was cleared with the wrapped fill before the daemon typed.
    expect(await c.value(`return globalThis.__fake.calls.filter((x) => x.m === "frame.fill").map((x) => x.a)`)).toContainEqual(["#p", ""]);
    // A text without a placeholder, or a non-string, asks nothing.
    const asked = c.helpers().length;
    for (const code of [`await sonbal.fill(page.locator("#p"), "plain")`, `await sonbal.fill(page.locator("#p"), 5)`]) {
      expect((await c.run({ code }).done).error, code).toMatchObject({ cause: "bad_request" });
    }
    expect(c.helpers().length).toBe(asked);
  });

  it("a timer a call left behind cannot act once the call ended", async () => {
    const c = await fakeChild();
    await c.value("state.t = 'waiting'; setTimeout(() => page.click('#late').then(() => { state.t = 'clicked'; }, (e) => { state.t = e.message; }), 100); return 1");
    expect(await c.value("await new Promise((r) => setTimeout(r, 300)); return state.t")).toBe(RUN_ENDED_MESSAGE);
  });

  it("an upload check answer without the full paths fails closed: nothing reaches Playwright", async () => {
    const c = await fakeChild({ helper: () => ({ ok: true, value: {} }) });
    const d = await c.run({ code: "await page.setInputFiles('#f', 'rel.txt')" }).done;
    expect(d).toMatchObject({ ok: false, error: { cause: "blocked_by_policy", message: expect.stringContaining("rel.txt: the upload check gave no full paths") } });
    expect(await c.value("return globalThis.__fake.calls.filter((x) => x.m === 'frame.setInputFiles').length")).toBe(0);
  });

  it("setInputFiles of a path the daemon refuses throws blocked_by_policy before Playwright's own runs; an allowed path goes on as the daemon resolved it", async () => {
    const c = await fakeChild({
      helper: (h) => {
        const paths = (h.args as { paths: string[] }).paths;
        const bad = paths.find((p) => p.includes("refused"));
        if (bad) return { ok: false, error: { cause: "blocked_by_policy", message: `${bad}: outside browser.upload_dirs`, next_steps: ["Use another file."] } };
        return { ok: true, value: { paths: paths.map((p) => (p.startsWith("/") ? p : `/workspace/${p}`)) } };
      },
    });
    const refused = await c.run({ code: "await page.setInputFiles('#f', ['/home/u/refused.txt'])" }).done;
    expect(refused).toMatchObject({ ok: false, error: { name: "blocked_by_policy", cause: "blocked_by_policy", message: "/home/u/refused.txt: outside browser.upload_dirs", next_steps: ["Use another file."] } });
    const viaLocator = await c.run({ code: "await page.locator('#f').setInputFiles('/home/u/refused.txt')" }).done;
    expect(viaLocator.error).toMatchObject({ cause: "blocked_by_policy" });
    expect(await c.value("return globalThis.__fake.calls.filter((x) => x.m === 'frame.setInputFiles')")).toEqual([]);
    // Allowed: Playwright gets the full path the daemon answered, in the shape the code gave; one question per action.
    const before = c.helpers().length;
    await c.value("await page.locator('#f').setInputFiles('a.txt'); await page.setInputFiles('#f', ['/abs/b.txt', 'c.txt'])");
    expect(c.helpers().slice(before).map((h) => [h.name, h.args])).toEqual([[CHECK_UPLOAD, { paths: ["a.txt"] }], [CHECK_UPLOAD, { paths: ["/abs/b.txt", "c.txt"] }]]);
    // A buffer is not a path: nothing to ask.
    await c.value("await page.setInputFiles('#f', { name: 'x.txt', mimeType: 'text/plain', buffer: Buffer.from('x') })");
    expect(c.helpers().length).toBe(before + 2);
    const got = await c.value("return globalThis.__fake.calls.filter((x) => x.m === 'frame.setInputFiles').map((x) => typeof x.a[1] === 'string' || Array.isArray(x.a[1]) ? x.a[1] : 'buffer')");
    expect(got).toEqual(["/workspace/a.txt", ["/abs/b.txt", "/workspace/c.txt"], "buffer"]);
  });
});

// =====================================================================================================================

/** A WebSocket proxy in front of the gate that records every text frame the client sends. */
async function recordingProxy(target: string): Promise<{ url: string; sent: string[]; close(): Promise<void> }> {
  const t = new URL(target);
  const sent: string[] = [];
  const wss = new WebSocketServer({ host: "127.0.0.1", port: 0, maxPayload: 256 * 1024 * 1024 });
  await new Promise<void>((r) => wss.once("listening", () => r()));
  wss.on("connection", (client, req) => {
    const up = new WebSocket(`ws://${t.host}${req.url ?? ""}`, { perMessageDeflate: false, maxPayload: 256 * 1024 * 1024 });
    const queued: string[] = [];
    up.on("open", () => { for (const m of queued.splice(0)) up.send(m); });
    client.on("message", (d) => { const s = d.toString(); sent.push(s); if (up.readyState === WebSocket.OPEN) up.send(s); else queued.push(s); });
    up.on("message", (d) => { if (client.readyState === WebSocket.OPEN) client.send(d.toString()); });
    client.on("close", () => up.close());
    up.on("close", () => client.close());
    up.on("error", () => client.close());
  });
  const port = (wss.address() as AddressInfo).port;
  return { url: `ws://127.0.0.1:${port}${t.pathname}`, sent, close: () => new Promise<void>((r) => { for (const c of wss.clients) c.terminate(); wss.close(() => r()); }) };
}

describe.skipIf(!findBrowser())("the browser_run child with real playwright-core through the gate (a headless dedicated browser)", () => {
  let cleanups: Array<() => Promise<void> | void> = [];
  let s: ControlSession;
  let gate: CdpGate;
  let base = "";
  let targetId = "";
  let server: Server;

  beforeAll(async () => {
    const core = await testCore();
    const session = new BrowserSession(core, { forceHeadless: true, loadPlaywright: async () => await import("playwright-core") });
    const sessions = new ControlSessions(core, () => undefined, {
      hold: (id) => session.hold(id),
      dedicated: async () => { await session.get({ visible: true }); return session.controlBackend(); },
    });
    gate = new CdpGate(core, (x) => sessions.bySecret(x));
    await gate.listen();
    server = createServer((_q, res) => {
      res.writeHead(200, { "content-type": "text/html" });
      res.end(`<title>upload</title><input type=file id=f multiple><div id=zone style="width:200px;height:50px">drop</div><pre id=out></pre>
        <script>
          const show = (files) => { document.getElementById("out").textContent = [...files].map((x) => x.name + ":" + x.size).join(","); };
          document.getElementById("f").onchange = (e) => show(e.target.files);
          const z = document.getElementById("zone");
          z.ondragover = (e) => e.preventDefault();
          z.ondrop = (e) => { e.preventDefault(); show(e.dataTransfer.files); };
        </script>`);
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    s = await sessions.open({ client: "route|test", name: "default" });
    const tab = await s.openTab(`${base}/upload`);
    targetId = tab.targetId!;
    expect(targetId).toBeTruthy();
    cleanups.push(async () => {
      await sessions.close();
      await gate.close();
      await session.close();
      await new Promise<void>((r) => { server.close(() => r()); server.closeAllConnections(); });
      await core.close();
      rmSync(core.paths.home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    });
  }, 120_000);
  afterAll(async () => { for (const f of cleanups.reverse()) await f(); cleanups = []; });

  it("the child connects from the init message alone over the session's browser_run alias, and its env and argv hold neither the address nor the module path; a page error keeps TypeError: message", async () => {
    const alias = gate.alias(s, "browser_run");
    const c = await Child.start({ playwrightDir: REAL_PLAYWRIGHT, cdp: alias.ws });
    const seen = await c.value(`return { url: page.url(), title: await page.title(), argv: process.argv, execArgv: process.execArgv, env: process.env }`, { targetId });
    expect(seen).toMatchObject({ url: `${base}/upload`, title: "upload" });
    const around = JSON.stringify({ argv: seen.argv, execArgv: seen.execArgv, env: seen.env });
    const secret = new URL(alias.ws).pathname.split("/").filter(Boolean)[1]!;
    expect(secret.length).toBeGreaterThan(20);
    expect(around).not.toContain(secret);
    expect(around).not.toContain(new URL(alias.ws).host);
    expect(around.toLowerCase()).not.toContain(JSON.stringify(REAL_PLAYWRIGHT).slice(1, -1).toLowerCase());
    // A page's own error: Playwright's text keeps the page's TypeError and its message.
    const d = await c.run({ code: "await page.evaluate(() => { null.x; })", targetId }).done;
    expect(d.ok).toBe(false);
    expect(`${d.error!.name}: ${d.error!.message}`).toMatch(/TypeError: Cannot read properties of null/);
    // An exposed function runs from Playwright's socket: bound to its call, it can use the page while the call runs.
    expect(await c.value("await page.exposeFunction('sonbalTitle', async () => await page.title()); return await page.evaluate(() => window.sonbalTitle())", { targetId })).toBe("upload");
    alias.drop();
  }, 90_000);

  it("a child that connects to a tab that loaded before it learns its contexts and load state, with no reload: 10 rounds of a first child killed, a second, and a third beside it (Task 19's repro, gate fix G2)", async () => {
    const alias = gate.alias(s, "browser_run");
    // Each answer is bounded: a hang shows as "hang", not as the test's own timeout.
    const probe = `const cap = (p) => Promise.race([p, new Promise((r) => setTimeout(() => r("hang"), 5000))]);
      return [await cap(page.evaluate(() => document.readyState)), await cap(page.waitForLoadState().then(() => "loaded"))]`;
    const rounds: string[][] = [];
    for (let i = 0; i < 10; i++) {
      const c1 = await Child.start({ playwrightDir: REAL_PLAYWRIGHT, cdp: alias.ws });
      const r1 = await c1.value(probe, { targetId });
      c1.proc.kill();
      await waitFor(() => c1.exitCode !== undefined, 10_000);
      const c2 = await Child.start({ playwrightDir: REAL_PLAYWRIGHT, cdp: alias.ws });
      const r2 = await c2.value(probe, { targetId });
      const c3 = await Child.start({ playwrightDir: REAL_PLAYWRIGHT, cdp: alias.ws });
      const r3 = await c3.value(probe, { targetId });
      rounds.push([...r1, ...r2, ...r3]);
      c2.proc.kill();
      c3.proc.kill();
    }
    expect(rounds).toEqual(Array.from({ length: 10 }, () => ["complete", "loaded", "complete", "loaded", "complete", "loaded"]));
    alias.drop();
  }, 300_000);

  it("Playwright's context.newCDPSession(page): a command on it answers, its events are its own, and after its detach the page still evaluates (gate fix G1)", async () => {
    const alias = gate.alias(s, "browser_run");
    const c = await Child.start({ playwrightDir: REAL_PLAYWRIGHT, cdp: alias.ws });
    const got = await c.value(`const cap = (p) => Promise.race([p, new Promise((r) => setTimeout(() => r("hang"), 5000))]);
      const cdp = await context.newCDPSession(page);
      const sum = (await cdp.send("Runtime.evaluate", { expression: "20 + 22", returnByValue: true })).result.value;
      const logs = [];
      cdp.on("Runtime.consoleAPICalled", (e) => logs.push(e.args[0].value));
      await cdp.send("Runtime.enable");
      await page.evaluate(() => console.log("from the page"));
      for (let i = 0; i < 50 && logs.length === 0; i++) await new Promise((r) => setTimeout(r, 20));
      const during = await cap(page.evaluate(() => 2 + 3));
      await cdp.detach();
      const after = await cap(page.evaluate(() => document.title));
      const load = await cap(page.waitForLoadState().then(() => "loaded"));
      return { sum, logs, during, after, load, closed: page.isClosed(), pages: context.pages().length }`, { targetId });
    expect(got).toEqual({ sum: 42, logs: ["from the page"], during: 5, after: "upload", load: "loaded", closed: false, pages: 1 });
    // The page's session is the child's still: a later call on it works.
    expect(await c.value("return await page.evaluate(() => 6 * 7)", { targetId })).toBe(42);
    alias.drop();
  }, 90_000);

  it("setInputFiles of a path the daemon refuses throws blocked_by_policy, and no Runtime.callFunctionOn carrying its contents or its name reaches the gate; an allowed path's upload does", async () => {
    const files = tmpDir("run-child-upload-");
    const tag = randomBytes(6).toString("hex");
    const refused = join(files, `refused-${tag}.txt`);
    const allowed = join(files, `allowed-${tag}.txt`);
    const refusedText = `refused contents ${tag} ${randomBytes(12).toString("hex")}`;
    const allowedText = `allowed contents ${tag} ${randomBytes(12).toString("hex")}`;
    writeFileSync(refused, refusedText);
    writeFileSync(allowed, allowedText);
    const alias = gate.alias(s, "browser_run");
    const proxy = await recordingProxy(alias.ws);
    cleanups.push(() => proxy.close());
    const c = await Child.start({
      playwrightDir: REAL_PLAYWRIGHT, cdp: proxy.url,
      helper: (h) => {
        const paths = (h.args as { paths: string[] }).paths;
        const bad = paths.find((p) => p.includes("refused-"));
        return bad ? { ok: false, error: { cause: "blocked_by_policy", message: `${bad}: outside browser.upload_dirs` } } : { ok: true, value: { paths } };
      },
    });
    await c.value("return 1", { targetId });
    const mark = proxy.sent.length;
    // Every way a path reaches Playwright: the page, a locator, an element handle, a file chooser, a drop.
    for (const code of [
      `await page.setInputFiles("#f", ${JSON.stringify(refused)})`,
      `await page.locator("#f").setInputFiles([${JSON.stringify(refused)}])`,
      `await (await page.$("#f")).setInputFiles(${JSON.stringify(refused)})`,
      `const [fc] = await Promise.all([page.waitForEvent("filechooser"), page.click("#f")]); await fc.setFiles(${JSON.stringify(refused)})`,
      `await page.locator("#zone").drop({ files: ${JSON.stringify(refused)} })`,
    ]) {
      const d = await c.run({ code, targetId, timeoutMs: 10_000 }).done;
      expect(d, code).toMatchObject({ ok: false, error: { name: "blocked_by_policy", cause: "blocked_by_policy", message: expect.stringContaining(`refused-${tag}.txt`) } });
    }
    const after = proxy.sent.slice(mark);
    const b64 = Buffer.from(refusedText).toString("base64");
    expect(after.filter((m) => m.includes(b64) || m.includes(`refused-${tag}`))).toEqual([]);
    expect(await c.value("return await page.evaluate(() => document.getElementById('out').textContent)", { targetId })).toBe("");

    // The allowed file goes as contents in a Runtime.callFunctionOn (F6), and the page has it.
    const before = proxy.sent.length;
    await c.value(`await page.setInputFiles("#f", ${JSON.stringify(allowed)}); return 1`, { targetId });
    const allowedB64 = Buffer.from(allowedText).toString("base64");
    const carrying = proxy.sent.slice(before).filter((m) => m.includes(allowedB64)).map((m) => (JSON.parse(m) as { method: string }).method);
    expect(carrying).toContain("Runtime.callFunctionOn");
    expect(await c.value("return await page.evaluate(() => document.getElementById('out').textContent)", { targetId })).toBe(`allowed-${tag}.txt:${allowedText.length}`);
    alias.drop();
  }, 120_000);

  it("a filechooser listener that sets a refused file is refused, and its contents never reach the gate; a listener a call left behind can no longer act", async () => {
    const files = tmpDir("run-child-chooser-");
    const tag = randomBytes(6).toString("hex");
    const refused = join(files, `refused-${tag}.txt`);
    const allowed = join(files, `allowed-${tag}.txt`);
    const refusedText = `refused chooser ${tag} ${randomBytes(12).toString("hex")}`;
    writeFileSync(refused, refusedText);
    writeFileSync(allowed, `allowed chooser ${tag}`);
    const alias = gate.alias(s, "browser_run");
    const proxy = await recordingProxy(alias.ws);
    cleanups.push(() => proxy.close());
    const c = await Child.start({
      playwrightDir: REAL_PLAYWRIGHT, cdp: proxy.url,
      helper: (h) => {
        const paths = (h.args as { paths: string[] }).paths;
        const bad = paths.find((p) => p.includes("refused-"));
        return bad ? { ok: false, error: { cause: "blocked_by_policy", message: `${bad}: outside browser.upload_dirs` } } : { ok: true, value: { paths } };
      },
    });
    // A fresh page: the upload case before left its file in the list.
    await c.value("await page.reload(); await page.waitForLoadState(); return 1", { targetId });
    const out = "await page.evaluate(() => document.getElementById('out').textContent)";
    const settle = (key: string): string => `for (let i = 0; i < 100 && state.${key} === undefined; i++) await new Promise((r) => setTimeout(r, 100));`;
    // Playwright's idiom: the listener runs from the socket, not from the call's code.
    const mark = proxy.sent.length;
    const refusedRun = await c.value(`page.on("filechooser", (fc) => fc.setFiles(${JSON.stringify(refused)}).then(() => { state.l = "set"; }, (e) => { state.l = e.name; state.lmsg = e.message; }));
      await page.click("#f"); ${settle("l")} page.removeAllListeners("filechooser"); return [state.l, ${out}]`, { targetId });
    expect(refusedRun).toEqual(["blocked_by_policy", ""]);
    // The daemon refused it (the listener ran in its call), not the no-call rule.
    expect(await c.value("return state.lmsg", { targetId })).toContain("outside browser.upload_dirs");
    // A live listener with an allowed file uploads it.
    const allowedRun = await c.value(`page.on("filechooser", (fc) => fc.setFiles(${JSON.stringify(allowed)}).then(() => { state.a = "set"; }, (e) => { state.a = e.name + ": " + e.message; }));
      await page.click("#f"); ${settle("a")} page.removeAllListeners("filechooser"); return [state.a, ${out}]`, { targetId });
    expect(allowedRun).toEqual(["set", `allowed-${tag}.txt:${`allowed chooser ${tag}`.length}`]);
    // A fresh page for the last case: its file list must be empty again.
    await c.value("await page.reload(); await page.waitForLoadState(); return 1", { targetId });
    const b64 = Buffer.from(refusedText).toString("base64");
    expect(proxy.sent.slice(mark).filter((m) => m.includes(b64) || m.includes(`refused-${tag}`))).toEqual([]);
    // A listener added by a call that ended does nothing in a later call, even with an allowed file.
    await c.value(`page.on("filechooser", (fc) => fc.setFiles(${JSON.stringify(allowed)}).then(() => { state.e = "set"; }, (e) => { state.e = e.name; })); return 1`, { targetId });
    const later = await c.value(`await page.click("#f"); ${settle("e")} page.removeAllListeners("filechooser"); return [state.e, ${out}]`, { targetId });
    expect(later).toEqual(["blocked_by_policy", ""]);   // no live call: the path is refused, as any action stops
    alias.drop();
  }, 120_000);
});
