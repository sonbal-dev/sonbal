// browser_run test rig (B2 Task 20): the child bundled with esbuild into a temp folder (P17), a stand-in playwright-core
// module that connects to the gate for real (a WebSocket on the session's browser_run alias, Target.getTargets for its
// pages), and a daemon of a FakeBackend, the real CDP gate, the tool sessions and the core tools.
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { buildSync } from "esbuild";
import type { Clock } from "../../src/core/types.js";
import { Session } from "../../src/mcp/session.js";
import { Toolset, type ToolCtx } from "../../src/mcp/toolset.js";
import { registerCoreTools } from "../../src/mcp/tools/index.js";
import { VERSION } from "../../src/version.js";
import { makeControl } from "../../src/web/control/diagnose.js";
import { runHostOf, type RunHost, type RunHostOptions } from "../../src/web/control/engines/run-host.js";
import { CdpGate } from "../../src/web/control/gate.js";
import type { SessionKey } from "../../src/web/control/session.js";
import { ControlSessions } from "../../src/web/control/sessions.js";
import { ToolSessions, type ToolSession } from "../../src/web/control/tool-session.js";
import { FakeBackend, tabOf } from "./fake-backend.js";
import { testCore, type TestCoreOptions } from "./test-core.js";
import { tmpDir } from "./tmp-dir.js";

export const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
export const REAL_PLAYWRIGHT = join(REPO, "node_modules", "playwright-core");
export const KEY: SessionKey = { client: "local|claude-code", name: "default" };

/** Bundles run-child.ts as the build does (playwright-core external) into a temp folder; the bundle's path. */
export function buildRunChild(): string {
  const script = join(tmpDir("run-host-bundle-"), "browser-run-child.mjs");
  buildSync({
    entryPoints: [join(REPO, "src", "web", "control", "engines", "run-child.ts")],
    bundle: true, platform: "node", format: "esm", target: "node22", outfile: script, external: ["playwright-core"], logLevel: "silent",
  });
  return script;
}

/**
 * A CommonJS module shaped like playwright-core's client where the child touches it. connectOverCDP opens a real
 * WebSocket to the address it is given (the gate's alias) and lists the session's tabs with Target.getTargets; the
 * connection's close is the browser's "disconnected". Each action records itself in `globalThis.__fake.calls`.
 */
const FAKE_PLAYWRIGHT = String.raw`
const fake = (globalThis.__fake = { calls: [], connected: undefined });
class EventEmitter {
  constructor() { this._events = Object.create(null); }
  on(type, listener) { (this._events[type] ??= []).push(listener); return this; }
  addListener(type, listener) { return this.on(type, listener); }
  off(type, listener) { const l = this._events[type] ?? []; const i = l.indexOf(listener); if (i >= 0) l.splice(i, 1); return this; }
  removeListener(type, listener) { return this.off(type, listener); }
  listenerCount(type) { return (this._events[type] ?? []).length; }
  emit(type, ...args) { const l = (this._events[type] ?? []).slice(); for (const h of l) h.apply(this, args); return l.length > 0; }
}
const rec = (m, a) => { fake.calls.push({ m, a }); };
const delay = (ms) => new Promise((r) => setTimeout(r, ms));
class Frame {
  constructor(page) { this._page = page; }
  async goto(url) { rec("goto", [url]); this._page._url = url; }
  async click(sel) { rec("click", [sel]); await delay(20); }
  async fill(sel, value) { rec("fill", [sel, value]); }
  async hover(sel) { rec("hover", [sel]); }
  async press(sel, key) { rec("press", [sel, key]); }
  async setInputFiles(sel, files) { rec("setInputFiles", [sel, files]); }
  async evaluate(expr) { rec("evaluate", []); return typeof expr === "function" ? expr() : expr; }
}
class Locator {
  constructor(frame, sel) { this._frame = frame; this._sel = sel; }
  toString() { return "locator('" + this._sel + "')"; }
  page() { return this._frame._page; }
  async click() { return this._frame.click(this._sel); }
  async fill(v) { return this._frame.fill(this._sel, v); }
}
class Keyboard { async type(t) { rec("keyboard.type", [t]); } async press(k) { rec("keyboard.press", [k]); } }
class Mouse { async click(x, y) { rec("mouse.click", [x, y]); } }
class Page extends EventEmitter {
  constructor(ctx, targetId) { super(); this._ctx = ctx; this._targetId = targetId; this._url = "about:blank"; this._main = new Frame(this); this.keyboard = new Keyboard(); this.mouse = new Mouse(); }
  context() { return this._ctx; }
  mainFrame() { return this._main; }
  url() { return this._url; }
  async title() { return "fake title"; }
  locator(sel) { return new Locator(this._main, sel); }
  goto(u) { return this._main.goto(u); }
  click(s) { return this._main.click(s); }
  fill(s, v) { return this._main.fill(s, v); }
  hover(s) { return this._main.hover(s); }
  press(s, k) { return this._main.press(s, k); }
  setInputFiles(s, f) { return this._main.setInputFiles(s, f); }
  evaluate(e) { return this._main.evaluate(e); }
}
class Context extends EventEmitter {
  constructor(browser) { super(); this._browser = browser; this._pages = new Map(); }
  pages() { void this._browser._refresh(); return [...this._pages.values()]; }
  setDefaultTimeout(ms) { rec("context.setDefaultTimeout", [ms]); }
  async newCDPSession(page) {
    return { send: async (m) => (m === "Target.getTargetInfo" ? { targetInfo: { targetId: page._targetId } } : {}), detach: async () => {} };
  }
}
class Browser extends EventEmitter {
  constructor(ws) {
    super();
    this._ws = ws; this._next = 1; this._waits = new Map(); this._ctx = new Context(this);
    ws.onmessage = (e) => {
      const m = JSON.parse(String(e.data));
      const w = m.id !== undefined ? this._waits.get(m.id) : undefined;
      if (w) { this._waits.delete(m.id); w(m); }
    };
    ws.onclose = () => { for (const w of this._waits.values()) w({ error: { message: "closed" } }); this._waits.clear(); this.emit("disconnected"); };
  }
  _send(method, params = {}) {
    const id = this._next++;
    return new Promise((r) => { this._waits.set(id, r); this._ws.send(JSON.stringify({ id, method, params })); });
  }
  async _refresh() {
    const m = await this._send("Target.getTargets");
    for (const t of m.result?.targetInfos ?? []) if (t.type === "page" && !this._ctx._pages.has(t.targetId)) this._ctx._pages.set(t.targetId, new Page(this._ctx, t.targetId));
  }
  contexts() { return [this._ctx]; }
  async close() { this._ws.close(); }
}
exports.chromium = {
  async connectOverCDP(cdp) {
    fake.connected = cdp;
    const ws = new WebSocket(cdp);
    await new Promise((res, rej) => { ws.onopen = () => res(); ws.onerror = () => rej(new Error("connect failed: " + cdp)); });
    const b = new Browser(ws);
    await b._refresh();
    return b;
  },
};
`;

/** Writes the stand-in playwright-core package into `dir` (made if missing); `dir` itself. */
export function writeFakePlaywright(dir: string): string {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "playwright-core", version: "0.0.0-fake", main: "index.js" }));
  writeFileSync(join(dir, "index.js"), FAKE_PLAYWRIGHT);
  return dir;
}

type Core = Awaited<ReturnType<typeof testCore>>;
export const realClock: Clock = { now: () => Date.now(), sleep: (ms) => new Promise((r) => setTimeout(r, ms)) };
const links = { secretUrl: () => "fake", open: async () => true, adminUrl: () => "fake", approvalUrl: () => "fake" };

export interface RunRig {
  core: Core;
  backend: FakeBackend;
  sessions: ControlSessions;
  gate: CdpGate;
  toolset: Toolset;
  tools: ToolSessions;
  /** Where the runs' folders go (one per rig, so test files running at once never share one). */
  tmpRoot: string;
  /** The tool session of KEY with one opened tab (current), and its browser_run host made with `o`. */
  withTab(o?: Partial<RunHostOptions>): Promise<{ ts: ToolSession; tab: number; host: RunHost }>;
  call(args: Record<string, unknown>, s?: Session): Promise<Record<string, any>>;
  raw(args: Record<string, unknown>, s?: Session): Promise<CallToolResult>;
  close(): Promise<void>;
}

export const mcp = (id: string, client = "claude-code"): Session => new Session({ id, client, route: "local", capabilities: {} });
const ctx = (session: Session, o: Partial<ToolCtx> = {}): ToolCtx => ({ session, requestId: 1, resent: false, ...o });
const parsed = (r: CallToolResult): Record<string, any> => JSON.parse((r.content[0] as { text: string }).text) as Record<string, any>;

/** A daemon of a FakeBackend, the gate, the tool sessions and the core tools; hosts use `childScript` and `playwrightDir`. */
export async function runRig(o: { childScript: string; playwrightDir: string; core?: TestCoreOptions }): Promise<RunRig> {
  const backend = new FakeBackend();
  backend.tabList.push(tabOf(5, { windowId: 7, url: "https://user.example/", title: "User page" }));
  backend.answer("Page.navigate", (tabId, _sid, params) => {
    const url = (params as { url: string }).url;
    backend.emit({ kind: "cdp", tabId, method: "Page.lifecycleEvent", params: { name: "load", loaderId: "L1" } });
    const t = backend.tabList.find((x) => x.tabId === tabId);
    if (t) t.url = url;
    return { frameId: `T${tabId}`, loaderId: "L1" };
  });
  backend.answer("Runtime.evaluate", () => ({ result: { value: "visible" } }));
  const core = await testCore({ clock: realClock, ...o.core });
  const sessions = new ControlSessions(core, () => backend);
  const gate = new CdpGate(core, (x) => sessions.bySecret(x));
  await gate.listen();
  const control = makeControl(core, gate, sessions);
  core.control = control;
  const toolset = new Toolset(core);
  registerCoreTools(toolset, core, links, { pid: 1, version: VERSION, started: 0, sessions: () => [] });
  const tools = new ToolSessions(control, { queue: core.queue, unreceived: (k) => toolset.calls.unreceived(k), core });
  core.browserTools = tools;
  const tmpRoot = tmpDir("run-host-runs-");
  const raw = (args: Record<string, unknown>, s: Session = mcp("s1")): Promise<CallToolResult> => toolset.call("browser_run", args, ctx(s));
  return {
    core, backend, sessions, gate, toolset, tools, tmpRoot, raw,
    call: async (args, s) => parsed(await raw(args, s)),
    async withTab(ho = {}) {
      const ts = await tools.open(KEY);
      const tab = await ts.session.openTab("https://work.example/");
      ts.use(tab.tabId);
      const host = runHostOf(ts, core, { childScript: o.childScript, playwrightDir: async () => o.playwrightDir, tmpRoot, ...ho });
      return { ts, tab: tab.tabId, host };
    },
    async close() {
      await sessions.close();
      await gate.close();
      await core.close();
    },
  };
}
