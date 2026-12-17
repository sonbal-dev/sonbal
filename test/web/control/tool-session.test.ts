// Tool sessions (B2 Task 5): Sonbal's own commands and listeners on a control session (through the per-route rules and
// the send pipeline, P1), the current tab (Review Focus 4), the engine registry, and the end of a tool session with its
// control session (idle, end, daemon stop; not a relay restart: P2). The browser is a FakeBackend; the gate listens on a
// loopback port of its own for the engine-alias case.
import { pathToFileURL } from "node:url";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CallQueue, type CallHandle } from "../../../src/core/calls.js";
import { SonbalError } from "../../../src/core/types.js";
import { CdpError, SERVER_ERROR } from "../../../src/web/control/cdp.js";
import { cdpStatus, makeControl } from "../../../src/web/control/diagnose.js";
import { CdpGate, type Control } from "../../../src/web/control/gate.js";
import { callDetail, SessionQueue } from "../../../src/web/control/queue.js";
import { SESSION_IDLE_MS, SONBAL_CLIENT, type ControlSession, type SessionKey } from "../../../src/web/control/session.js";
import { ControlSessions } from "../../../src/web/control/sessions.js";
import { ToolSession, ToolSessions, type EngineProc } from "../../../src/web/control/tool-session.js";
import { CommandTimeoutError } from "../../../src/web/control/types.js";
import { CdpClient } from "../../helpers/cdp-client.js";
import { fakeClock } from "../../helpers/clock.js";
import { FakeBackend, tabOf } from "../../helpers/fake-backend.js";
import { testCore } from "../../helpers/test-core.js";

type Core = Awaited<ReturnType<typeof testCore>>;

const KEY_A: SessionKey = { client: "local|claude-code", name: "default" };
const KEY_B: SessionKey = { client: "local|claude-code", name: "helper" };

let clock: ReturnType<typeof fakeClock>;
let core: Core;
let backend: FakeBackend;
let sessions: ControlSessions;
let gate: CdpGate;
let control: Control;
let queue: CallQueue;
let tools: ToolSessions;
const clients: CdpClient[] = [];

beforeEach(async () => {
  clock = fakeClock();
  backend = new FakeBackend();
  backend.tabList.push(tabOf(5, { windowId: 7, url: "https://user.example/" }));
  backend.answer("Network.getAllCookies", () => ({ cookies: [
    { name: "w", domain: ".work.example", path: "/" }, { name: "u", domain: ".user.example", path: "/" },
  ] }));
  core = await testCore({ clock });
  sessions = new ControlSessions(core, () => backend);
  gate = new CdpGate(core, (s) => sessions.bySecret(s));
  await gate.listen();
  control = makeControl(core, gate, sessions);
  queue = new CallQueue();
  tools = new ToolSessions(control, { queue, unreceived: () => [], core });
});
afterEach(async () => {
  for (const c of clients.splice(0)) c.close();
  await sessions.close();
  await gate.close();
  await core.close();
});

/** A CallHandle as the tracker makes it: what reached `step`. */
function stubCall(): { handle: CallHandle; steps: string[] } {
  const steps: string[] = [];
  const handle: CallHandle = {
    id: "call_0123456789ab", budget: { waitMs: 20_000, answerMs: 50_000 }, startedAt: Date.now(),
    signal: new AbortController().signal, answered: false,
    step(text) { steps.push(text); },
    extras() {},
    child() { return handle; },
    answerWith() { return false; },
  };
  return { handle, steps };
}

/** A fake engine process: it records its close and reset. */
function fakeEngine(name: string, o: { lastAnswer?: number } = {}): EngineProc & { closed: number; resets: number; running: boolean } {
  const e = {
    name, closed: 0, resets: 0, running: true,
    alive() { return e.running; },
    ...(o.lastAnswer !== undefined ? { lastAnswer: o.lastAnswer } : {}),
    async reset() { e.resets++; },
    async close() { e.closed++; e.running = false; },
  };
  return e;
}

const sentOf = (method: string): { tabId: number; params: unknown }[] => backend.sent.filter((s) => s.method === method).map((s) => ({ tabId: s.tabId, params: s.params }));
const cdp = (tabId: number, method: string, params: Record<string, unknown>, sessionId?: string): void =>
  backend.emit({ kind: "cdp", tabId, method, params, ...(sessionId !== undefined ? { sessionId } : {}) });
const homeFile = (): string => pathToFileURL(join(core.paths.home, "vault", "x")).href;

describe("ControlSession.command (P1: the per-route rules, then the send pipeline)", () => {
  it("a method the per-route policy refuses on a tab route (Network.clearBrowserCache, Target.createTarget) is refused for Sonbal too, counted and never sent", async () => {
    const s = await sessions.open(KEY_A);
    const tab = await s.openTab("https://work.example/");
    backend.sent.length = 0;
    for (const method of ["Network.clearBrowserCache", "Target.createTarget"]) {
      const e = await s.command(tab.tabId, method, { url: "https://other.example/" }).catch((x: unknown) => x);
      expect(e).toBeInstanceOf(CdpError);
      expect((e as CdpError).data?.cause).toBe("blocked_by_policy");
      expect((e as CdpError).message).toContain(`'${method}' is not allowed on a page session`);
      expect(sentOf(method)).toEqual([]);
    }
    expect(Object.fromEntries(s.refused)).toEqual({ "Network.clearBrowserCache": 1, "Target.createTarget": 1 });
  });

  it("Network.clearBrowserCookies clears only the owned sites' cookies for Sonbal too, and is never sent", async () => {
    const s = await sessions.open(KEY_A);
    const tab = await s.openTab("https://work.example/");
    backend.sent.length = 0;
    expect(await s.command(tab.tabId, "Network.clearBrowserCookies")).toEqual({});
    expect(sentOf("Network.clearBrowserCookies")).toEqual([]);
    expect(sentOf("Network.deleteCookies").map((x) => (x.params as { name: string }).name)).toEqual(["w"]);
  });

  it("a command that passes reaches the backend on the tab's root (or a child the relay knows), and its answer comes back", async () => {
    const s = await sessions.open(KEY_A);
    const tab = await s.openTab("https://work.example/");
    backend.answer("Runtime.evaluate", (_t, sid) => ({ result: { value: sid ?? "root" } }));
    expect(await s.command(tab.tabId, "Runtime.evaluate", { expression: "1" })).toEqual({ result: { value: "root" } });
    cdp(tab.tabId, "Target.attachedToTarget", { sessionId: "CHILD1", targetInfo: { targetId: "F1", type: "iframe" }, waitingForDebugger: false });
    expect(await s.command(tab.tabId, "Runtime.evaluate", { expression: "1" }, { child: "CHILD1" })).toEqual({ result: { value: "CHILD1" } });
    // A child the relay does not track, and a tab the session does not hold, are tab_not_owned (nothing is sent).
    const before = backend.sent.length;
    await expect(s.command(tab.tabId, "Runtime.evaluate", {}, { child: "NOPE" })).rejects.toMatchObject({ cause: "tab_not_owned" });
    await expect(s.command(5, "Runtime.evaluate", {})).rejects.toMatchObject({ cause: "tab_not_owned" });
    expect(backend.sent.length).toBe(before);
  });

  it("a guard refusal reaches the caller; its steps reach the running call (a refused command is never a step)", async () => {
    const s = await sessions.open(KEY_A);
    const tab = await s.openTab("https://work.example/");
    const seen: { clientId: string; method: string }[] = [];
    s.pipeline.add("guards", (c) => {
      seen.push({ clientId: c.clientId, method: c.method });
      if (c.method === "Input.dispatchMouseEvent" && c.params.x === 999) throw new CdpError(SERVER_ERROR, "refused by a guard", { cause: "blocked_by_policy" });
    });
    const line = new SessionQueue(s, { queue, unreceived: () => [] });
    const call = stubCall();
    const out = await line.run(call.handle, { label: "work" }, async () => {
      await s.command(tab.tabId, "Page.navigate", { url: "https://work.example/next" });
      const refused = await s.command(tab.tabId, "Input.dispatchMouseEvent", { type: "mousePressed", x: 999, y: 1 }).catch((e: unknown) => e);
      expect(refused).toMatchObject({ message: "refused by a guard", data: { cause: "blocked_by_policy" } });
      await s.command(tab.tabId, "Input.dispatchMouseEvent", { type: "mousePressed", x: 10, y: 20 });
      throw new SonbalError("engine_failed", "stop here");
    }).catch((e: unknown) => e);
    expect(seen.every((x) => x.clientId === SONBAL_CLIENT)).toBe(true);
    expect(callDetail(out)?.steps_started.map((x) => x.what)).toEqual(["navigate https://work.example/next", "click 10,20"]);
    expect(call.steps).toEqual(["navigate https://work.example/next", "click 10,20"]);
    expect(sentOf("Input.dispatchMouseEvent").map((x) => (x.params as { x: number }).x)).toEqual([10]);
  });

  it("a tab on a blocked local file refuses Sonbal's commands as it refuses a client's (local_file_blocked)", async () => {
    const s = await sessions.open(KEY_A);
    const tab = await s.openTab("https://work.example/");
    cdp(tab.tabId, "Page.frameNavigated", { frame: { id: "F", loaderId: "L", url: homeFile() }, type: "Navigation" });
    await expect(s.command(tab.tabId, "Page.captureScreenshot", {})).rejects.toMatchObject({ cause: "local_file_blocked" });
    expect(sentOf("Page.captureScreenshot")).toEqual([]);
  });

  it("timeoutMs reaches the backend; a CommandTimeoutError fails only that command and does not mark the tab unresponsive (P20)", async () => {
    const s = await sessions.open(KEY_A);
    const tab = await s.openTab("https://work.example/");
    const send = vi.spyOn(backend, "send");
    backend.answer("Page.captureScreenshot", () => { throw new CommandTimeoutError("Page.captureScreenshot", tab.tabId, 15_000); });
    const e = await s.command(tab.tabId, "Page.captureScreenshot", { format: "png" }, { timeoutMs: 15_000 }).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(CommandTimeoutError);
    expect((e as SonbalError).message).toBe(`the browser did not answer Page.captureScreenshot within 15 s (tab ${tab.tabId})`);
    expect(send).toHaveBeenLastCalledWith(tab.tabId, undefined, "Page.captureScreenshot", { format: "png" }, { timeoutMs: 15_000 });
    expect(s.unresponsiveCause(tab.tabId)).toBeUndefined();
    // Without a bound the backend is called as before (four arguments).
    await s.command(tab.tabId, "Runtime.evaluate", { expression: "1" });
    expect(send.mock.lastCall).toEqual([tab.tabId, undefined, "Runtime.evaluate", { expression: "1" }]);
  });

  it("an ended session refuses Sonbal's commands", async () => {
    const s = await sessions.open(KEY_A);
    const tab = await s.openTab("https://work.example/");
    await s.end();
    await expect(s.command(tab.tabId, "Runtime.evaluate", {})).rejects.toMatchObject({ cause: "bad_request" });
  });
});

describe("ControlSession.listen", () => {
  it("events of the tab reach the listener, other tabs' do not, a blocked-local-file tab delivers nothing, and the off function stops it", async () => {
    const s = await sessions.open(KEY_A);
    const tab = await s.openTab("https://work.example/");
    const other = await s.openTab("https://work.example/other");
    const heard: { method: string; params: unknown; child?: string }[] = [];
    const off = s.listen(tab.tabId, ["Page.downloadWillBegin", "Page.loadEventFired"], (method, params, child) => {
      heard.push({ method, params, ...(child !== undefined ? { child } : {}) });
    });
    cdp(tab.tabId, "Page.downloadWillBegin", { guid: "g1" });
    cdp(tab.tabId, "Page.loadEventFired", { timestamp: 1 }, "CHILD1");
    cdp(tab.tabId, "Network.requestWillBeSent", { requestId: "r" });
    cdp(other.tabId, "Page.downloadWillBegin", { guid: "g2" });
    cdp(5, "Page.downloadWillBegin", { guid: "user" });
    expect(heard).toEqual([
      { method: "Page.downloadWillBegin", params: { guid: "g1" } },
      { method: "Page.loadEventFired", params: { timestamp: 1 }, child: "CHILD1" },
    ]);
    // On a blocked local file the tab shows nothing of its page (J15): the event that set the block is not delivered either.
    cdp(tab.tabId, "Page.frameNavigated", { frame: { id: "F", loaderId: "L", url: homeFile() }, type: "Navigation" });
    cdp(tab.tabId, "Page.downloadWillBegin", { guid: "g3" });
    expect(heard).toHaveLength(2);
    cdp(tab.tabId, "Page.frameNavigated", { frame: { id: "F", loaderId: "L", url: "https://work.example/again" }, type: "Navigation" });
    cdp(tab.tabId, "Page.downloadWillBegin", { guid: "g4" });
    expect(heard.at(-1)).toEqual({ method: "Page.downloadWillBegin", params: { guid: "g4" } });
    off();
    cdp(tab.tabId, "Page.downloadWillBegin", { guid: "g5" });
    expect(heard).toHaveLength(3);
    // A tab the session does not hold cannot be heard.
    expect(() => s.listen(5, ["Page.loadEventFired"], () => {})).toThrow(expect.objectContaining({ cause: "tab_not_owned" }) as Error);
  });

  it("a listener that throws is logged and the others still hear the event", async () => {
    const s = await sessions.open(KEY_A);
    const tab = await s.openTab("https://work.example/");
    const heard: string[] = [];
    s.listen(tab.tabId, ["Page.loadEventFired"], () => { throw new Error("listener broke"); });
    s.listen(tab.tabId, ["Page.loadEventFired"], (m) => heard.push(m));
    cdp(tab.tabId, "Page.loadEventFired", {});
    expect(heard).toEqual(["Page.loadEventFired"]);
  });
});

describe("ToolSession.resolveTab (Review Focus 4)", () => {
  it("an owned explicit tab works and becomes current; an unowned one is tab_not_owned with the take step", async () => {
    const ts = await tools.open(KEY_A);
    const a = await ts.session.openTab("https://work.example/a");
    const b = await ts.session.openTab("https://work.example/b");
    expect(ts.resolveTab(b.tabId)).toEqual({ tab: b.tabId });
    expect(ts.current()).toBe(b.tabId);
    expect(ts.resolveTab(undefined)).toEqual({ tab: b.tabId });
    ts.use(a.tabId);
    expect(ts.resolveTab(undefined)).toEqual({ tab: a.tabId });
    let e: unknown;
    try { ts.resolveTab(5); } catch (x) { e = x; }
    expect(e).toMatchObject({ cause: "tab_not_owned", message: `tab 5 is not held by the browser session "${ts.session.label}"` });
    // Tab 5 is the user's: taking it needs no force (m8).
    expect((e as SonbalError).extra.next_steps?.[0]).toContain("browser_tabs take 5 takes the user's tab");
    expect(JSON.stringify((e as SonbalError).extra.next_steps)).not.toContain("force");
    expect(() => ts.use(5)).toThrow(expect.objectContaining({ cause: "tab_not_owned" }) as Error);
    // Another session's tab: force, naming that session.
    const other = await tools.open({ ...KEY_A, name: "other" });
    const theirs = await other.session.openTab("https://work.example/theirs");
    let held: unknown;
    try { ts.resolveTab(theirs.tabId); } catch (x) { held = x; }
    expect((held as SonbalError).extra.next_steps?.[0]).toContain(`browser_tabs take ${theirs.tabId} force moves it here from the session "${other.session.label}"`);
    // Nothing of the refusals changed the current tab.
    expect(ts.current()).toBe(a.tabId);
  });

  it("a closed current tab gives the most recently used remaining tab, with the hint; none left is bad_request with browser_tabs new", async () => {
    const ts = await tools.open(KEY_A);
    const a = await ts.session.openTab("https://work.example/a");
    const b = await ts.session.openTab("https://work.example/b");
    const c = await ts.session.openTab("https://work.example/c");
    ts.resolveTab(a.tabId);
    ts.resolveTab(c.tabId);
    ts.resolveTab(b.tabId);
    // The user closes the current tab (b) by hand: the last used remaining one is c, not a (older) or a newer tab.
    await backend.closeTab(b.tabId);
    backend.emit({ kind: "tab", what: "removed", tab: tabOf(b.tabId) });
    await vi.waitFor(() => expect(ts.session.owns(b.tabId)).toBe(false));
    expect(ts.current()).toBeUndefined();
    expect(ts.resolveTab(undefined)).toEqual({ tab: c.tabId, hint: `tab ${b.tabId} was closed; using tab ${c.tabId} (browser_tabs use <n> to choose)` });
    // The fallback is the current tab now: the hint is said once.
    expect(ts.resolveTab(undefined)).toEqual({ tab: c.tabId });
    for (const t of [a, c]) {
      await backend.closeTab(t.tabId);
      backend.emit({ kind: "tab", what: "removed", tab: tabOf(t.tabId) });
    }
    await vi.waitFor(() => expect(ts.session.ownedTabs()).toEqual([]));
    let e: unknown;
    try { ts.resolveTab(undefined); } catch (x) { e = x; }
    expect(e).toMatchObject({ cause: "bad_request", message: "the session has no open tab" });
    expect((e as SonbalError).extra.next_steps).toEqual(["browser_tabs new <url> opens one."]);
  });

  it("with no current tab yet it takes a tab of the session without a hint, its own tab before a pop-up", async () => {
    const ts = await tools.open(KEY_A);
    const a = await ts.session.openTab("https://work.example/a");
    backend.tabList.push(tabOf(300, { url: "https://work.example/popup", openerTabId: a.tabId }));
    backend.emit({ kind: "tab", what: "created", tab: tabOf(300, { url: "https://work.example/popup", openerTabId: a.tabId }), armed: { targetId: "T300", armed: true } });
    await vi.waitFor(() => expect(ts.session.owns(300)).toBe(true));
    expect(ts.resolveTab(undefined)).toEqual({ tab: a.tabId });
  });
});

describe("the end of a tool session (P2)", () => {
  it("a tool session closes its engines when its control session ends by idle, end or daemon stop", async () => {
    // end
    const ts1 = await tools.open(KEY_A);
    const e1 = fakeEngine("agent-browser");
    ts1.engines.set(e1.name, e1);
    await ts1.session.end();
    expect(e1.closed).toBe(1);
    expect(ts1.closed).toBe(true);
    expect(tools.get(KEY_A)).toBeUndefined();
    // A new open makes a new tool session for the new control session.
    const ts2 = await tools.open(KEY_A);
    expect(ts2).not.toBe(ts1);
    expect(await tools.open(KEY_A)).toBe(ts2);
    // idle: engine traffic never counts, so 30 min with no tool call ends it
    const e2 = fakeEngine("browser_run");
    ts2.engines.set(e2.name, e2);
    clock.advance(SESSION_IDLE_MS);
    await sessions.sweep();
    expect(e2.closed).toBe(1);
    expect(tools.list()).toEqual([]);
    // daemon stop: the session is let go (its tabs stay), and its engines are closed before close() answers
    const ts3 = await tools.open(KEY_B);
    const tab = await ts3.session.openTab("https://work.example/");
    const e3 = fakeEngine("agent-browser");
    ts3.engines.set(e3.name, e3);
    await sessions.close();
    expect(e3.closed).toBe(1);
    expect(backend.calls).not.toContain(`closeTab(${tab.tabId})`);
  });

  it("restart --relay is not an end: the engines stay; an engine whose close fails does not keep the others open", async () => {
    const ts = await tools.open(KEY_A);
    const ok = fakeEngine("browser_run");
    const bad = fakeEngine("agent-browser");
    bad.close = async () => { bad.closed++; throw new Error("close failed"); };
    ts.engines.set(bad.name, bad);
    ts.engines.set(ok.name, ok);
    await sessions.restart({ relay: true });
    expect(ok.closed + bad.closed).toBe(0);
    await ts.session.end();
    expect([ok.closed, bad.closed]).toEqual([1, 1]);
    expect(ts.engines.size).toBe(0);
    // Closing again is the same close.
    await ts.close();
    expect([ok.closed, bad.closed]).toEqual([1, 1]);
  });

  it("close drops the engine aliases and ends the engine connections on them; the user's own client stays", async () => {
    const ts = await tools.open(KEY_A);
    await ts.session.openTab("https://work.example/");
    const alias = ts.alias("agent-browser");
    expect(ts.alias("agent-browser")).toEqual(alias);
    const engineConn = await CdpClient.connect(alias.ws);
    const userConn = await CdpClient.connect(gate.endpoint(ts.session.secret).ws);
    clients.push(engineConn, userConn);
    const engineClosed = new Promise<number>((resolve) => engineConn.ws.once("close", (code) => resolve(code)));
    await ts.close();
    expect(await engineClosed).toBe(1001);
    expect(userConn.ws.readyState).toBe(userConn.ws.OPEN);
    // The alias opens nothing any more.
    await expect(CdpClient.connect(alias.ws)).rejects.toThrow("unexpected response 404");
    expect(() => ts.alias("browser_run")).toThrow(expect.objectContaining({ cause: "bad_request" }) as Error);
  });
});

describe("the engine registry", () => {
  it("engine status lists a registered fake engine as {name, alive, last_answer}", async () => {
    const ts = await tools.open(KEY_A);
    const e = fakeEngine("agent-browser", { lastAnswer: 1_700_000_000_123 });
    ts.engines.set(e.name, e);
    expect(control.engineStatus(ts.session)).toEqual([{ name: "agent-browser", alive: true, last_answer: 1_700_000_000_123 }]);
    e.running = false;
    const status = await cdpStatus(control, 0, { probeMs: 50 });
    const d = status.sessions.find((x) => x.id === ts.session.id)!.diagnosis;
    expect(d.engines).toEqual([{ name: "agent-browser", alive: false, last_answer: 1_700_000_000_123 }]);
    expect(d.next_steps.some((x) => x.includes("The engine agent-browser is not running"))).toBe(true);
    // Another session's engines are its own.
    const other = await sessions.open(KEY_B);
    expect(control.engineStatus(other)).toEqual([]);
  });

  it("a ToolSession made by hand works without a gate until an engine asks for an alias", async () => {
    const s: ControlSession = await sessions.open(KEY_A);
    const ts = new ToolSession(s, new SessionQueue(s, { queue, unreceived: () => [] }), { core });
    expect(() => ts.alias("agent-browser")).toThrow(expect.objectContaining({ cause: "unreachable" }) as Error);
    await ts.close();
  });
});
