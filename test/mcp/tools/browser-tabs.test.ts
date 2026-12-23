// browser_tabs (B2 Task 11, design 5 7): the tab actions in the session's line (new, use, take, release, close, reload, show)
// and those that answer at once (list, events, status, end, reset). The browser is a FakeBackend; a fake EngineProc stands in
// for the engines of Tasks 15 and 20; the tool is registered through browserSpec on a real Toolset.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Clock } from "../../../src/core/types.js";
import { SonbalError } from "../../../src/core/types.js";
import { Session } from "../../../src/mcp/session.js";
import { Toolset, type ToolCtx } from "../../../src/mcp/toolset.js";
import { registerCoreTools } from "../../../src/mcp/tools/index.js";
import { BROWSER_COMMON_INPUT, runBrowserCall } from "../../../src/mcp/tools/browser/common.js";
import { SHOW_NOTE } from "../../../src/mcp/tools/browser/tabs.js";
import { VERSION } from "../../../src/version.js";
import { CdpError, SERVER_ERROR } from "../../../src/web/control/cdp.js";
import { ExtensionFailure } from "../../../src/web/extension/hub.js";
import { makeControl } from "../../../src/web/control/diagnose.js";
import { CdpGate } from "../../../src/web/control/gate.js";
import type { SessionKey } from "../../../src/web/control/session.js";
import { ControlSessions } from "../../../src/web/control/sessions.js";
import { ToolSessions, type EngineProc, type ToolSession } from "../../../src/web/control/tool-session.js";
import { FakeBackend, tabOf } from "../../helpers/fake-backend.js";
import { readAll, testCore } from "../../helpers/test-core.js";
import { tmpDir } from "../../helpers/tmp-dir.js";

type Core = Awaited<ReturnType<typeof testCore>>;

const clock: Clock = { now: () => Date.now(), sleep: (ms) => new Promise((r) => setTimeout(r, ms)) };
const links = { secretUrl: () => "fake", open: async () => true, adminUrl: () => "fake", approvalUrl: () => "fake" };
const KEY: SessionKey = { client: "local|claude-code", name: "default" };
const mcp = (id: string, client = "claude-code"): Session => new Session({ id, client, route: "local", capabilities: {} });
const parsed = (r: CallToolResult): Record<string, unknown> => JSON.parse((r.content[0] as { text: string }).text) as Record<string, unknown>;
const gate = (): { p: Promise<void>; open: () => void } => { let open!: () => void; const p = new Promise<void>((r) => { open = r; }); return { p, open }; };

let core: Core;
let backend: FakeBackend;
let sessions: ControlSessions;
let cdpGate: CdpGate;
let toolset: Toolset;
let tools: ToolSessions;
/** How often a session asked for a backend (a browser start, when the extension is away). */
let picks = 0;

/** A navigation as Chrome plays it: the page commits and loads. */
function serveLoad(): void {
  backend.answer("Page.navigate", (tabId, _sid, params) => {
    const url = (params as { url: string }).url;
    backend.emit({ kind: "cdp", tabId, method: "Page.lifecycleEvent", params: { name: "load", loaderId: "L1" } });
    const t = backend.tabList.find((x) => x.tabId === tabId);
    if (t) t.url = url;
    return { frameId: `T${tabId}`, loaderId: "L1" };
  });
  backend.answer("Runtime.evaluate", () => ({ result: { value: { title: "Work", url: "https://work.example/", text: "Hello", length: 5 } } }));
}

/** The browser reports a closed tab, as the extension does when closeTab is done. */
function closesReport(): void {
  const close = backend.closeTab.bind(backend);
  backend.closeTab = async (id: number): Promise<void> => {
    const t = backend.tabList.find((x) => x.tabId === id);
    await close(id);
    if (t) backend.emit({ kind: "tab", what: "removed", tab: t });
  };
}

async function setup(): Promise<void> {
  backend = new FakeBackend();
  backend.tabList.push(tabOf(5, { windowId: 7, url: "https://user.example/", title: "User page" }));
  core = await testCore({ clock });
  picks = 0;
  sessions = new ControlSessions(core, () => { picks++; return backend; });
  cdpGate = new CdpGate(core, (s) => sessions.bySecret(s));
  const control = makeControl(core, cdpGate, sessions);
  core.control = control;
  toolset = new Toolset(core);
  registerCoreTools(toolset, core, links, { pid: 1, version: VERSION, started: 0, sessions: () => [] });
  tools = new ToolSessions(control, { queue: core.queue, unreceived: (k) => toolset.calls.unreceived(k), core });
  core.browserTools = tools;
  serveLoad();
  closesReport();
}

beforeEach(setup);
afterEach(async () => {
  await sessions.close();
  await cdpGate.close();
  await core.close();
});

const ctx = (session: Session, o: Partial<ToolCtx> = {}): ToolCtx => ({ session, requestId: 1, resent: false, ...o });
const call = async (args: Record<string, unknown>, o: { session?: Session; name?: string } = {}): Promise<Record<string, unknown>> =>
  parsed(await toolset.call(o.name ?? "browser_tabs", args, ctx(o.session ?? mcp("s1"))));
const dataOf = (r: Record<string, unknown>): Record<string, any> => r.data as Record<string, any>;
const navigations = (): number => backend.sent.filter((c) => c.method === "Page.navigate").length;
const calls = (re: RegExp): string[] => backend.calls.filter((c) => re.test(c));

/** The default tool session of claude-code with one opened tab (current). */
async function withTab(): Promise<{ ts: ToolSession; tab: number }> {
  const ts = await tools.open(KEY);
  const tab = await ts.session.openTab("https://work.example/");
  ts.use(tab.tabId);
  return { ts, tab: tab.tabId };
}

/** A test tool through runBrowserCall that holds the session's line until `g` opens. */
function registerHolder(g: { p: Promise<void> }, name = "bt_hold"): void {
  toolset.register({
    name, description: name, readOnly: false, input: { ...BROWSER_COMMON_INPUT },
    handler: (a, t) => runBrowserCall(core, t, a, { label: name, line: true, needsTab: false, limitMs: 9_000 }, async (x) => {
      x.running.step("holding the line");
      await Promise.race([g.p, new Promise<never>((_, rej) => x.running.signal.addEventListener("abort", () => rej(x.running.signal.reason), { once: true }))]);
      return { data: { held: true } };
    }),
  });
}

describe("browser_tabs in the session's line", () => {
  it("new opens a blank tab, navigates it once through navigateTab, and makes it current", async () => {
    const r = await call({ action: "new", url: "https://work.example/page" });
    expect(r.ok).toBe(true);
    const d = dataOf(r);
    expect(d).toMatchObject({ url: "https://work.example/", title: "Work" });
    expect(typeof d.tab).toBe("number");
    expect(calls(/^createTab/)[0]).toContain('"url":"about:blank"');
    expect(navigations()).toBe(1);
    expect(backend.sent.find((c) => c.method === "Page.navigate")?.params).toEqual({ url: "https://work.example/page" });
    expect(tools.get(KEY)!.current()).toBe(d.tab);
  });

  it("a title that fits the user's filter is in no answer: the opened tab's, a list's, a dialog's words", async () => {
    vi.spyOn(core.filter, "textRules").mockReturnValue([{ name: "r", text: "x", do: "remove" }] as never);
    vi.spyOn(core.filter, "pieces").mockImplementation(async (i) => ({ cuts: i.texts.map((t) => (/Work|User page|secret topic/.test(t) ? [{ start: 0, end: t.length, rule: "r" }] : [])) }));
    const r = await call({ action: "new", url: "https://work.example/page" });
    expect(r.ok).toBe(true);
    expect(dataOf(r)).not.toHaveProperty("title");
    const list = await call({ action: "list", all: true });
    expect(dataOf(list).tabs.length).toBeGreaterThan(1);
    expect(JSON.stringify(list)).not.toMatch(/Work|User page/);
    backend.emit({ kind: "cdp", tabId: dataOf(r).tab, method: "Page.javascriptDialogOpening", params: { type: "alert", message: "secret topic of the day", url: "https://work.example/", hasBrowserHandler: false, defaultPrompt: "" } });
    await new Promise((d) => setTimeout(d, 50));
    const events = await call({ action: "events" });
    expect(JSON.stringify(events)).toContain("alert");
    expect(JSON.stringify(events)).not.toContain("secret topic");
  });

  it("new on an address that is a file: the tab's download, moved into the file folder, is the answer (7.5, 6.9)", async () => {
    const dir = tmpDir("downloads-");
    backend.answer("Page.navigate", (tabId, _sid, params) => {
      const url = (params as { url: string }).url;
      // As the extension plays it (F3): the tab's own Page.downloadWillBegin, then the tied download's start and end.
      backend.emit({ kind: "cdp", tabId, method: "Page.downloadWillBegin", params: { frameId: `T${tabId}`, guid: "G1", url, suggestedFilename: "report.csv" } });
      setTimeout(() => {
        const path = join(dir, "report.csv");
        writeFileSync(path, "a,b;");
        backend.emit({ kind: "download", tabId, id: "41", state: "started", url, name: "report.csv", mime: "text/csv" });
        backend.emit({ kind: "download", tabId, id: "41", state: "done", url, name: "report.csv", mime: "text/csv", size: 4, path });
      }, 20);
      return { frameId: `T${tabId}`, loaderId: "L1", errorText: "net::ERR_ABORTED" };
    });
    const r = await call({ action: "new", url: "https://files.example/report.csv" });
    expect(r.ok).toBe(true);
    const dest = join(core.paths.workspace, "report.csv");
    expect(dataOf(r).download).toEqual({ path: dest, name: "report.csv", size: 4, mime: "text/csv" });
    expect(r.note).toBe("the address was a file, not a page");
    expect(readFileSync(dest, "utf8")).toBe("a,b;");
    expect(r.browser_events).toEqual(expect.arrayContaining([{ download: "report.csv", path: dest, size: 4, tab: dataOf(r).tab }]));
  });

  it("dedicated window: an address the browser calls invalid is bad_request with the address step and the tab it left, not engine_failed (I4)", async () => {
    backend.kind = "pipe";
    backend.answer("Page.navigate", () => { throw new CdpError(SERVER_ERROR, "Cannot navigate to invalid URL"); });
    const r = await call({ action: "new", url: "example.com" });
    expect(r).toMatchObject({ ok: false, cause: "bad_request", error: "Cannot navigate to invalid URL" });
    expect(r).not.toHaveProperty("retry");
    expect(r).not.toHaveProperty("visibility_state");
    const tab = backend.tabList.at(-1)!.tabId;
    expect(r.next_steps).toEqual([expect.stringContaining("Check the address"), `tab ${tab} stays open (browser_tabs close ${tab} closes it).`]);
    expect(JSON.stringify(r.next_steps)).not.toContain("reset");
  });

  it("the extension's answer to the same browser error is the same (I4)", async () => {
    backend.answer("Page.navigate", () => { throw new ExtensionFailure('{"code":-32000,"message":"Cannot navigate to invalid URL"}', {}, "cdp_error"); });
    const r = await call({ action: "new", url: "example.com" });
    expect(r).toMatchObject({ ok: false, cause: "bad_request", error: "Cannot navigate to invalid URL" });
    const tab = backend.tabList.at(-1)!.tabId;
    expect(r.next_steps).toEqual([expect.stringContaining("Check the address"), `tab ${tab} stays open (browser_tabs close ${tab} closes it).`]);
  });

  it("a browser error of another kind is upstream_error, a gone target unreachable; every kind keeps the tab step (I4)", async () => {
    backend.kind = "pipe";
    backend.answer("Page.navigate", () => { throw new CdpError(SERVER_ERROR, "Some other refusal"); });
    const other = await call({ action: "new", url: "https://work.example/" });
    expect(other).toMatchObject({ ok: false, cause: "upstream_error", error: "Some other refusal" });
    expect(other).not.toHaveProperty("retry");
    expect(String((other.next_steps as string[]).at(-1))).toMatch(/^tab \d+ stays open/);
    backend.answer("Page.navigate", () => { throw new CdpError(-32001, "Session with given id not found"); });
    const gone = await call({ action: "new", url: "https://work.example/" });
    expect(gone).toMatchObject({ ok: false, cause: "unreachable" });
    expect(String((gone.next_steps as string[]).at(-1))).toMatch(/^tab \d+ stays open/);
    backend.answer("Page.navigate", () => { throw new Error("socket hang up"); });
    const plain = await call({ action: "new", url: "https://work.example/" });
    expect(plain).toMatchObject({ ok: false, cause: "engine_failed" });
    expect(JSON.stringify(plain.next_steps)).toMatch(/tab \d+ stays open/);
  });

  it("new without a url is bad_request and opens nothing", async () => {
    const r = await call({ action: "new" });
    expect(r).toMatchObject({ ok: false, cause: "bad_request" });
    expect(calls(/^createTab/)).toEqual([]);
  });

  it("use makes an owned tab current; an unowned tab is tab_not_owned", async () => {
    const { ts, tab } = await withTab();
    const second = await ts.session.openTab("https://two.example/");
    expect((await call({ action: "use", tab: second.tabId })).ok).toBe(true);
    expect(ts.current()).toBe(second.tabId);
    const r = await call({ action: "use", tab: 5 });
    expect(r).toMatchObject({ ok: false, cause: "tab_not_owned" });
    expect(ts.current()).toBe(second.tabId);
    expect(tab).not.toBe(second.tabId);
  });

  it("take of the user's tab holds it; of another session's tab without force is tab_not_owned with the force step", async () => {
    expect((await call({ action: "new", url: "https://work.example/" })).ok).toBe(true);
    const r = await call({ action: "take", tab: 5 });
    expect(r).toMatchObject({ ok: true, data: { tab: 5, how: "taken", current: true } });
    expect(r.note).toContain("the user's own");
    expect(tools.get(KEY)!.session.owns(5)).toBe(true);
    expect(tools.get(KEY)!.current()).toBe(5);
    const other = await tools.open({ client: "local|claude-code", name: "other" });
    const mine = await other.session.openTab("https://other.example/");
    const refused = await call({ action: "take", tab: mine.tabId });
    expect(refused).toMatchObject({ ok: false, cause: "tab_not_owned" });
    expect(JSON.stringify(refused.next_steps)).toContain(`browser_tabs take ${mine.tabId} force`);
    expect(other.session.owns(mine.tabId)).toBe(true);
    const forced = await call({ action: "take", tab: mine.tabId, force: true });
    expect(forced.ok).toBe(true);
    expect(forced.note).toContain("another Sonbal session opened this tab");
    expect(tools.get(KEY)!.session.owns(mine.tabId)).toBe(true);
    expect(other.session.owns(mine.tabId)).toBe(false);
  });

  it("release gives a taken tab back and keeps it open", async () => {
    await call({ action: "take", tab: 5 });
    const r = await call({ action: "release", tab: 5 });
    expect(r.ok).toBe(true);
    expect(tools.get(KEY)!.session.owns(5)).toBe(false);
    expect(calls(/^closeTab/)).toEqual([]);
    expect(backend.tabList.some((t) => t.tabId === 5)).toBe(true);
  });

  it("release with no tab gives back every tab the session took and keeps its own tabs", async () => {
    await call({ action: "take", tab: 5 });
    const r = await call({ action: "release" });
    expect(r, JSON.stringify(r)).toMatchObject({ ok: true, data: { released: [5] } });
    expect(tools.get(KEY)!.session.owns(5)).toBe(false);
    expect(backend.tabList.some((t) => t.tabId === 5)).toBe(true);
    expect(await call({ action: "release" })).toMatchObject({ ok: true, data: { released: [] } });
  });

  it("release is bound by the call's timeout_ms: dialogs that never get answered fail it at the limit, and the tab stays (m1)", async () => {
    await call({ action: "take", tab: 5 });
    const ts = tools.get(KEY)!;
    vi.spyOn(ts.session, "beforeDetach").mockReturnValue(new Promise<never>(() => {}));
    const started = Date.now();
    const r = await call({ action: "release", tab: 5, timeout_ms: 150 });
    expect(r).toMatchObject({ ok: false, cause: "unreachable", error: expect.stringContaining("time limit") });
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(ts.session.owns(5)).toBe(true);
  });

  it("close is bound by the call's timeout_ms as well (m1)", async () => {
    const { tab } = await withTab();
    backend.closeTab = (): Promise<never> => new Promise<never>(() => {});
    const r = await call({ action: "close", tab, timeout_ms: 150 });
    expect(r).toMatchObject({ ok: false, cause: "unreachable", error: expect.stringContaining("time limit") });
  });

  it("close closes an owned tab and the session no longer holds it", async () => {
    const { ts, tab } = await withTab();
    const r = await call({ action: "close", tab });
    expect(r.ok).toBe(true);
    expect(calls(/^closeTab/)).toEqual([`closeTab(${tab})`]);
    expect(ts.session.owns(tab)).toBe(false);
    expect(await call({ action: "close", tab: 5 })).toMatchObject({ ok: false, cause: "tab_not_owned" });
    expect(await call({ action: "close" })).toMatchObject({ ok: false, cause: "bad_request" });
  });

  it("reload reloads an owned tab (the current one when none is given)", async () => {
    const { tab } = await withTab();
    expect((await call({ action: "reload", tab })).ok).toBe(true);
    expect((await call({ action: "reload" })).ok).toBe(true);
    expect(backend.sent.filter((c) => c.method === "Page.reload" && c.tabId === tab)).toHaveLength(2);
  });

  it("an unknown action is bad_request", async () => {
    expect(await call({ action: "nope" })).toMatchObject({ ok: false, cause: "bad_request" });
  });
});

describe("browser_tabs show", () => {
  it("extension: activates the tab and focuses its window, says the window may not come forward, logs window.shown", async () => {
    const { tab } = await withTab();
    const win = backend.tabList.find((t) => t.tabId === tab)!.windowId;
    const r = await call({ action: "show", tab });
    expect(r.ok).toBe(true);
    expect(calls(/^updateTab\(\d+, \{"active":true\}\)/)).toEqual([`updateTab(${tab}, {"active":true})`]);
    // A normal window is only focused: nothing changes its size or state (I2).
    expect(calls(/^updateWindow/)).toEqual([`updateWindow(${win}, {"focused":true})`]);
    expect(r.note).toBe(SHOW_NOTE);
    expect(SHOW_NOTE).toMatch(/the window may not have come to the front \(Windows keeps the foreground app\); the user can open it from the taskbar/);
    expect(r.browser_events).toEqual([{ window_shown: tab, front: true }]);
  });

  it("extension: a maximized or full-screen window keeps its state; only a minimized one is restored (I2)", async () => {
    const { tab } = await withTab();
    const win = backend.tabList.find((t) => t.tabId === tab)!.windowId;
    const at = { windowId: win, left: 0, top: 0, width: 1920, height: 1040, focused: false };
    for (const state of ["maximized", "fullscreen"]) {
      backend.windows.set(win, { ...at, state });
      backend.calls.length = 0;
      expect((await call({ action: "show", tab })).ok).toBe(true);
      expect(calls(/^updateWindow/)).toEqual([`updateWindow(${win}, {"focused":true})`]);
      expect(backend.windows.get(win)?.state).toBe(state);
    }
    backend.windows.set(win, { ...at, state: "minimized" });
    backend.calls.length = 0;
    expect((await call({ action: "show", tab })).ok).toBe(true);
    expect(calls(/^updateWindow/)).toEqual([`updateWindow(${win}, {"focused":true,"state":"normal"})`]);
  });

  it("extension: the window focused is the one the browser says the tab is in now, not the one the session last saw (m7)", async () => {
    const { tab } = await withTab();
    // The user dragged the tab into window 9; the session has not heard of it.
    backend.tabList.find((t) => t.tabId === tab)!.windowId = 9;
    expect((await call({ action: "show", tab })).ok).toBe(true);
    expect(calls(/^updateWindow/)).toEqual([`updateWindow(9, {"focused":true})`]);
  });

  it("show is bound by the call's timeout_ms: an activation that never answers fails at the limit (m1)", async () => {
    const { tab } = await withTab();
    backend.updateTab = (): Promise<never> => new Promise<never>(() => {});
    const started = Date.now();
    const r = await call({ action: "show", tab, timeout_ms: 150 });
    expect(r).toMatchObject({ ok: false, cause: "unreachable", error: expect.stringContaining("time limit") });
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  it("pipe: sends Page.bringToFront itself, not the tab activation", async () => {
    backend.kind = "pipe";
    const { tab } = await withTab();
    const before = backend.calls.length;
    const r = await call({ action: "show", tab });
    expect(r.ok).toBe(true);
    const sent = backend.calls.slice(before);
    expect(backend.sent.some((c) => c.method === "Page.bringToFront" && c.tabId === tab)).toBe(true);
    expect(sent.filter((c) => /^updateTab|^updateWindow/.test(c))).toEqual([]);
    expect(r.note).toBe(SHOW_NOTE);
    expect(r.browser_events).toEqual([{ window_shown: tab, front: true }]);
  });

  it("show of a tab the session does not hold is tab_not_owned and sends nothing", async () => {
    await withTab();
    expect(await call({ action: "show", tab: 5 })).toMatchObject({ ok: false, cause: "tab_not_owned" });
    expect(calls(/^updateWindow/)).toEqual([]);
  });
});

describe("browser_tabs without a session", () => {
  it("end, status, events, list and reset on a missing session open nothing and launch no browser", async () => {
    const before = backend.calls.length;
    const end = await call({ action: "end" });
    expect(end).toMatchObject({ ok: true, data: { ended: false } });
    expect(String(end.note)).toMatch(/no browser session/);
    const status = await call({ action: "status" });
    expect(status).toMatchObject({ ok: true, data: { session: null } });
    expect(JSON.stringify(status.next_steps)).toContain("browser_tabs new <url>");
    expect(dataOf(await call({ action: "events" })).events).toEqual([]);
    expect(dataOf(await call({ action: "list" })).tabs).toEqual([]);
    expect(dataOf(await call({ action: "reset" })).engines).toEqual([]);
    expect(tools.get(KEY)).toBeUndefined();
    expect(tools.list()).toEqual([]);
    expect(backend.calls.length).toBe(before);
  });

  it("use, release, close, reload and show on a missing session start no browser and say how to start one (I1)", async () => {
    for (const action of ["use", "close", "reload", "show"]) {
      const r = await call({ action, tab: 5 });
      expect(r, action).toMatchObject({ ok: false, cause: "bad_request", error: expect.stringContaining("no browser session") });
      expect(r.next_steps, action).toEqual([expect.stringContaining("browser_tabs new <url>")]);
    }
    // Without a tab close means the current one, and there is none.
    expect(await call({ action: "close" })).toMatchObject({ ok: true, data: { closed: false }, note: expect.stringContaining("no browser session") });
    // What release asks for is so already.
    expect(await call({ action: "release", tab: 5 })).toMatchObject({ ok: true, data: { released: [] } });
    expect(tools.get(KEY)).toBeUndefined();
    expect(picks).toBe(0);
  });

  it("bad arguments are refused before anything is opened: no session, no browser (I1)", async () => {
    const bad = [{ action: "new" }, { action: "new", url: "" }, { action: "use" }, { action: "take" }, { action: "events", since: -1 }];
    for (const args of bad) {
      expect(await call(args), JSON.stringify(args)).toMatchObject({ ok: false, cause: "bad_request", error: expect.stringContaining("nothing was done") });
    }
    expect(tools.get(KEY)).toBeUndefined();
    expect(picks).toBe(0);
  });

  it("list all still opens the session (it reads the browser's tabs)", async () => {
    expect((await call({ action: "list", all: true })).ok).toBe(true);
    expect(tools.get(KEY)).toBeDefined();
  });

  it("close without a tab closes the session's own current tab, never one taken from the user", async () => {
    const { ts, tab } = await withTab();
    expect(await call({ action: "close" })).toMatchObject({ ok: true, data: { tab } });
    await ts.session.take(5); ts.use(5);
    expect(await call({ action: "close" })).toMatchObject({ ok: false, cause: "bad_request", error: expect.stringContaining("the current one (5) was taken"), next_steps: [expect.stringContaining("tab 5 closes it")] });
    expect(ts.session.owns(5)).toBe(true);
  });

  it("close answers closing, with a hint, while the browser has not reported the tab gone", async () => {
    const { tab } = await withTab();
    backend.closeTab = async (): Promise<void> => {};
    const r = await call({ action: "close", tab });
    expect(r).toMatchObject({ ok: true, data: { tab, closing: true } });
    expect(JSON.stringify(r.hints)).toContain("has not reported");
  }, 10_000);
});

describe("browser_tabs at once", () => {
  it("list shows the session's tabs with how, pop-up with its opener, and the current one", async () => {
    const { ts, tab } = await withTab();
    await ts.session.take(5);
    const r = await call({ action: "list" });
    expect(r.ok).toBe(true);
    const list = dataOf(r).tabs as { tab: number; url: string; title: string; how: string; current: boolean; popup?: boolean; opener?: number }[];
    expect(list.map((t) => t.tab).sort()).toEqual([5, tab].sort());
    expect(list.find((t) => t.tab === tab)).toMatchObject({ url: "https://work.example/", how: "opened", current: true });
    expect(list.find((t) => t.tab === 5)).toMatchObject({ title: "User page", how: "taken", current: false });
  });

  it("list shows the browser's current title, not the blank page's the tab opened with (FC-05)", async () => {
    const { tab } = await withTab();
    const t = backend.tabList.find((x) => x.tabId === tab);
    if (!t) throw new Error("no tab");
    t.title = "Checkout";
    const list = dataOf(await call({ action: "list" })).tabs as { tab: number; title: string }[];
    expect(list.find((x) => x.tab === tab)?.title).toBe("Checkout");
  });

  it("list shows a taken tab's pop-up with its opener", async () => {
    const { ts } = await withTab();
    await ts.session.take(5);
    // The pop-up the taken tab opened, as the session records it (popups.ts adopts it with its opener).
    const internals = ts.session as unknown as { adopt(info: unknown, how: string, target?: string, rel?: { openerTabId?: number; popup?: true }): void };
    internals.adopt(tabOf(301, { url: "https://pop.example/", title: "Pop" }), "taken", "T301", { openerTabId: 5, popup: true });
    const list = dataOf(await call({ action: "list" })).tabs as { tab: number; popup?: boolean; opener?: number; how: string }[];
    expect(list.find((t) => t.tab === 301)).toMatchObject({ popup: true, opener: 5, how: "taken" });
  });

  it("list all lists every tab of the profile with window and owner label; the audit gets the count only", async () => {
    const { ts, tab } = await withTab();
    const r = await call({ action: "list", all: true });
    const list = dataOf(r).tabs as { tab: number; window: number; url: string; owner?: string }[];
    expect(list.find((t) => t.tab === 5)).toMatchObject({ window: 7, url: "https://user.example/" });
    expect(list.find((t) => t.tab === 5)!.owner).toBeUndefined();
    expect(list.find((t) => t.tab === tab)!.owner).toBe(ts.session.label);
    const audit = auditRecord("browser_tabs");
    expect(JSON.stringify(audit)).not.toContain("user.example");
    expect(JSON.stringify(audit)).toContain("2 tabs");
  });

  it("takes the options that shape an answer (fields), not offset", async () => {
    await withTab();
    const r = await call({ action: "list", all: true, fields: ["tab", "url"] });
    expect(r.ok, JSON.stringify(r)).toBe(true);
    for (const t of dataOf(r).tabs as Record<string, unknown>[]) expect(Object.keys(t).sort()).toEqual(["tab", "url"]);
    expect(await call({ action: "list", offset: 2 })).toMatchObject({ ok: false, cause: "bad_request" });
  });

  it("a browser call's audit record carries its phases (browser start, the work)", async () => {
    await withTab();
    await call({ action: "list", all: true });
    const phases = (auditRecord("browser_tabs") as { result?: { phases?: Record<string, number> } }).result?.phases;
    expect(phases).toBeDefined();
    expect(Object.keys(phases!)).toEqual(expect.arrayContaining(["browser_start", "engine"]));
  });

  it("events answers the condensed events after a seq", async () => {
    const { ts } = await withTab();
    ts.session.report("navigation", { tabId: 5, url: "https://a.example/" });
    const all = dataOf(await call({ action: "events" }));
    expect(all.events).toContainEqual({ navigation: "https://a.example/", tab: 5 });
    const last = ts.session.events.last;
    ts.session.report("navigation", { tabId: 5, url: "https://b.example/" });
    const since = dataOf(await call({ action: "events", since: last }));
    expect(since.events).toEqual([{ navigation: "https://b.example/", tab: 5 }]);
    expect(since.last).toBe(ts.session.events.last);
  });

  it("status answers while a call runs, with its label, step, start and limit; its first next step says to check before resending", async () => {
    const g = gate();
    registerHolder(g);
    await withTab();
    const held = call({}, { name: "bt_hold" });
    await vi_waitFor(() => tools.get(KEY)!.queue.status().running !== undefined);
    const r = await call({ action: "status" });
    expect(r.ok).toBe(true);
    const d = dataOf(r);
    expect(d.running).toMatchObject({ label: "bt_hold", step: "holding the line", limit_ms: 9_000 });
    expect(typeof d.running.started).toBe("number");
    expect(d.backend).toBe("Chrome 157 (your browser)");
    expect(d.tabs).toHaveLength(1);
    expect(d.unreceived).toBeInstanceOf(Array);
    expect((r.next_steps as string[])[0]).toBe("Check this before sending anything again after a time-out, still_running or not_executed.");
    g.open();
    expect((await held).ok).toBe(true);
  });

  it("status lists the engines and the link", async () => {
    const { ts } = await withTab();
    ts.engines.set("fake", fakeEngine("fake").proc);
    const d = dataOf(await call({ action: "status" }));
    expect(d.engines).toEqual([{ name: "fake", alive: true }]);
    expect(d.link).toMatchObject({ connected: true });
  });

  it("end closes the tool session and the control session; a waiting call is not_executed", async () => {
    const g = gate();
    registerHolder(g);
    const { ts } = await withTab();
    const first = call({}, { name: "bt_hold" });
    await vi_waitFor(() => ts.queue.status().running !== undefined);
    const waiting = call({}, { name: "bt_hold" });
    await vi_waitFor(() => ts.queue.status().queued.length === 1);
    const engine = fakeEngine("e1");
    ts.engines.set("e1", engine.proc);
    const r = await call({ action: "end" });
    expect(r.ok).toBe(true);
    expect(ts.closed).toBe(true);
    expect(ts.session.live).toBe(false);
    expect(engine.closed).toBe(true);
    expect(await waiting).toMatchObject({ ok: false, cause: "not_executed" });
    g.open();
    await first;
    expect(tools.get(KEY)).toBeUndefined();
  });

  it("reset restarts the session's engines, fails the running engine call, leaves the tabs, logs engine.restarted", async () => {
    const { ts, tab } = await withTab();
    const engine = fakeEngine("agent-browser");
    ts.engines.set("agent-browser", engine.proc);
    toolset.register({
      name: "bt_engine", description: "bt_engine", readOnly: false, input: { ...BROWSER_COMMON_INPUT },
      handler: (a, t) => runBrowserCall(core, t, a, { label: "bt_engine", line: true, needsTab: true }, async () => {
        await engine.running();
        return { data: {} };
      }),
    });
    const running = call({}, { name: "bt_engine" });
    await vi_waitFor(() => engine.waiting);
    const r = await call({ action: "reset" });
    expect(r.ok).toBe(true);
    expect(dataOf(r).engines).toEqual(["agent-browser"]);
    expect(engine.resets).toEqual(["reset by browser_tabs reset"]);
    const failed = await running;
    expect(failed).toMatchObject({ ok: false, cause: "engine_failed" });
    expect(String(failed.error)).toContain("reset by browser_tabs reset");
    expect(ts.session.owns(tab)).toBe(true);
    expect(calls(/^closeTab/)).toEqual([]);
    expect(ts.session.events.since(0).map((e) => e.kind)).toContain("engine.restarted");
  });
});

const vi_waitFor = (f: () => boolean): Promise<void> => vi.waitFor(() => { if (!f()) throw new Error("not yet"); });

/** An engine process that holds a call until it is reset, as agent-browser's daemon and the run child will. */
interface FakeEngine { proc: EngineProc; resets: string[]; closed: boolean; waiting: boolean; running(): Promise<void> }
function fakeEngine(name: string): FakeEngine {
  let fail!: (e: unknown) => void;
  const e: FakeEngine = {
    resets: [] as string[], closed: false, waiting: false,
    running: (): Promise<void> => new Promise<void>((_, rej) => { fail = rej; e.waiting = true; }),
    proc: {
      name,
      alive: () => !e.closed,
      reset: async (reason?: string): Promise<void> => {
        e.resets.push(reason ?? "");
        fail?.(new SonbalError("engine_failed", reason ?? "reset"));
      },
      close: async (): Promise<void> => { e.closed = true; },
    },
  };
  return e;
}

/** The audit record of the last call of `tool`, as written. */
function auditRecord(tool: string): unknown {
  const rows = readAll(core.paths.audit).split("\n").filter((l) => l.trim() !== "").map((l) => JSON.parse(l) as Record<string, unknown>);
  return rows.filter((r) => JSON.stringify(r).includes(tool)).at(-1);
}
