// Sonbal's own commands for a quiet tab (B4 Task 8, design 5 9.3): the AX snapshot with @refs over the root and its cross-origin
// frames, click / fill / press / scroll / get text from those refs, and the no-debugger comparison. None of them enables
// Runtime or evaluates in a context: the page cannot tell a debugger is there. The browser is a FakeBackend.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SITE_NS } from "../../../src/core/site.js";
import { compareWithoutDebugger, quietSnapshot, runQuiet } from "../../../src/web/control/quiet-commands.js";
import { FOCUS_CLEAR_PROBE, FOCUS_PROBE, VERIFY_PROBE } from "../../../src/web/control/secret-input.js";
import { makeControl } from "../../../src/web/control/diagnose.js";
import { CdpGate } from "../../../src/web/control/gate.js";
import { parseCommand } from "../../../src/web/control/engines/ab-command.js";
import type { SessionKey } from "../../../src/web/control/session.js";
import { ControlSessions } from "../../../src/web/control/sessions.js";
import { ToolSessions, type ToolSession } from "../../../src/web/control/tool-session.js";
import type { Snapshot } from "../../../src/web/page-snapshot.js";
import { FakeBackend, tabOf } from "../../helpers/fake-backend.js";
import { testCore } from "../../helpers/test-core.js";

type Core = Awaited<ReturnType<typeof testCore>>;
const KEY: SessionKey = { client: "local|claude-code", name: "default" };
const PASSWORD = "Pw-demo-123456";

let core: Core;
let backend: FakeBackend;
let sessions: ControlSessions;
let gate: CdpGate;
let tools: ToolSessions;
let ts: ToolSession;
let tab: number;
let typed = "";

const ax = (nodes: [string, string, string | undefined, number | undefined, string[]][]): object => ({
  nodes: nodes.map(([id, role, name, backendDOMNodeId, childIds]) => ({
    nodeId: id, ignored: false, role: { type: "role", value: role }, ...(name !== undefined ? { name: { type: "computedString", value: name } } : {}),
    ...(backendDOMNodeId !== undefined ? { backendDOMNodeId } : {}), childIds,
    ...(id !== "1" ? { parentId: "1" } : {}),
  })),
});
const sent = (method: string): typeof backend.sent => backend.sent.filter((c) => c.method === method);
const run = (line: string, o: { route?: string } = {}): ReturnType<typeof runQuiet> =>
  runQuiet(ts, tab, parseCommand(line), { deadline: Date.now() + 30_000, route: o.route ?? "local", core });

beforeEach(async () => {
  backend = new FakeBackend();
  core = await testCore();
  sessions = new ControlSessions(core, () => backend);
  gate = new CdpGate(core, (s) => sessions.bySecret(s));
  await gate.listen();
  tools = new ToolSessions(makeControl(core, gate, sessions), { queue: core.queue, unreceived: () => [], core });
  ts = await tools.open(KEY);
  tab = (await ts.session.openTab("https://work.example/")).tabId;
  backend.emit({ kind: "cdp", tabId: tab, method: "Target.attachedToTarget", params: { sessionId: "c1", targetInfo: { targetId: "F1", type: "iframe", url: "https://login.example/f" }, waitingForDebugger: false } });
  typed = "";
  backend.answer("Accessibility.getFullAXTree", (_t, sid) => (sid === "c1"
    ? ax([["1", "RootWebArea", "Frame", 1, ["2"]], ["2", "textbox", "Code", 20, []]])
    : ax([["1", "RootWebArea", "Page", 1, ["2", "3"]], ["2", "button", "Go", 10, []], ["3", "StaticText", "hello", undefined, []]])));
  backend.answer("DOM.getBoxModel", (_t, _s, p) => ((p as { backendNodeId: number }).backendNodeId === 99
    ? { model: { content: [100, 200, 300, 200, 300, 300, 100, 300] } }
    : { model: { content: [10, 20, 30, 20, 30, 40, 10, 40] } }));
  backend.answer("DOM.getFrameOwner", () => ({ backendNodeId: 99 }));
  backend.answer("DOM.resolveNode", () => ({ object: { objectId: "OBJ1" } }));
  backend.answer("Runtime.callFunctionOn", () => ({ result: { type: "string", value: "node text" } }));
  backend.answer("Runtime.evaluate", (_t, _s, p) => {
    const expr = (p as { expression: string }).expression;
    if (expr === FOCUS_PROBE || expr === FOCUS_CLEAR_PROBE) return { result: { value: { tag: "INPUT", type: "password", editable: true, frame: false, hasFocus: true, origin: "https://work.example", cleared: true } } };
    if (expr === VERIFY_PROBE) return { result: { value: { frame: false, hasFocus: true, value: typed } } };
    return { result: { type: "string", value: "page text" } };
  });
  backend.answer("Page.getLayoutMetrics", () => ({ cssVisualViewport: { pageX: 0, pageY: 0, clientWidth: 1000, clientHeight: 600, scale: 1 } }));
  backend.answer("Input.insertText", (_t, _s, p) => { typed += (p as { text: string }).text; return {}; });
  await core.vault.set(SITE_NS, "demo", "password", PASSWORD, { source: "tool", secret: true });
  backend.sent.length = 0;
});
afterEach(async () => {
  await sessions.close();
  await gate.close();
  await core.close();
});

describe("quietSnapshot", () => {
  it("numbers refs over frames: a root button and a child textbox; the child's ref names its session", async () => {
    const r = await quietSnapshot(ts, tab, { interactive: true });
    expect(r.text).toBe('- button "Go" [ref=e1]\n- textbox "Code" [ref=e2]');
    expect(r.refs.get("e1")).toEqual({ backendNodeId: 10 });
    expect(r.refs.get("e2")).toEqual({ child: "c1", backendNodeId: 20 });
  });

  it("the full tree keeps the text nodes and refs only the controls", async () => {
    const r = await quietSnapshot(ts, tab, { interactive: false });
    expect(r.text).toContain('- button "Go" [ref=e1]');
    expect(r.text).toContain('- text: "hello"');
    expect(r.text).not.toMatch(/hello.*\[ref=/);
  });
});

describe("runQuiet", () => {
  it("sends no Runtime.enable and no isolated world, and every Runtime.evaluate has no contextId", async () => {
    await run("snapshot -i");
    await run("click @e1");
    await run('fill @e2 "x"');
    await run("press Enter");
    await run("scroll down");
    await run("get text @e1");
    await run("get text");
    const methods = backend.sent.map((c) => c.method);
    expect(methods).not.toContain("Runtime.enable");
    expect(methods).not.toContain("Page.createIsolatedWorld");
    for (const c of sent("Runtime.evaluate")) expect(c.params).not.toHaveProperty("contextId");
    expect(methods).toContain("Input.dispatchMouseEvent");
    expect(methods).toContain("Input.dispatchKeyEvent");
  });

  it("click: scrolls the node into view and clicks the centre of its box with no hold", async () => {
    await run("snapshot -i");
    backend.sent.length = 0;
    const r = await run("click @e1");
    expect(r.output).toContain("@e1");
    expect(backend.sent.map((c) => c.method).slice(0, 2)).toEqual(["DOM.scrollIntoViewIfNeeded", "DOM.getBoxModel"]);
    expect(sent("DOM.scrollIntoViewIfNeeded")[0]!.params).toEqual({ backendNodeId: 10 });
    const mouse = sent("Input.dispatchMouseEvent").map((c) => c.params as { type: string; x: number; y: number });
    expect(mouse.map((m) => m.type)).toEqual(["mousePressed", "mouseReleased"]);
    expect(mouse[0]).toMatchObject({ x: 20, y: 30 });
  });

  it("click on a cross-origin frame's node adds the frame element's offset in the page", async () => {
    await run("snapshot -i");
    backend.sent.length = 0;
    await run("click @e2");
    expect(sent("DOM.scrollIntoViewIfNeeded")[0]!.sessionId).toBe("c1");
    expect(sent("DOM.getFrameOwner")[0]).toMatchObject({ sessionId: undefined, params: { frameId: "F1" } });
    const press = sent("Input.dispatchMouseEvent")[0]!;
    expect(press.sessionId).toBeUndefined();
    expect(press.params).toMatchObject({ x: 120, y: 230 });
  });

  it("fill on a cross-origin frame's field: DOM.focus and Input.insertText go to the child", async () => {
    await run("snapshot -i");
    backend.sent.length = 0;
    await run('fill @e2 "hello"');
    expect(sent("DOM.focus")[0]).toMatchObject({ sessionId: "c1", params: { backendNodeId: 20 } });
    expect(sent("Input.insertText")[0]).toMatchObject({ sessionId: "c1", params: { text: "hello" } });
    expect(sent("DOM.resolveNode")[0]).toMatchObject({ sessionId: "c1" });
    expect(sent("Runtime.callFunctionOn")[0]!.params).toMatchObject({ objectId: "OBJ1" });
    expect(backend.sent.map((c) => c.method).indexOf("DOM.focus")).toBeLessThan(backend.sent.map((c) => c.method).indexOf("Input.insertText"));
  });

  it("fill a placeholder: the value reaches only Input.insertText, and is held first", async () => {
    await run("snapshot -i");
    backend.sent.length = 0;
    const r = await run("fill @e1 {{secret:demo.password}}");
    expect(sent("DOM.focus")).toHaveLength(1);
    expect(backend.sent.filter((c) => JSON.stringify(c).includes(PASSWORD)).map((c) => c.method)).toEqual(["Input.insertText"]);
    expect(ts.secrets.size).toBe(1);
    expect(JSON.stringify(r)).not.toContain(PASSWORD);
    expect(core.redactor.redact(`x ${PASSWORD}`)).not.toContain(PASSWORD);
  });

  it("a placeholder from a remote route is refused before anything is focused", async () => {
    await run("snapshot -i");
    backend.sent.length = 0;
    await expect(run("fill @e1 {{secret:demo.password}}", { route: "remote" })).rejects.toBeTruthy();
    expect(backend.sent.filter((c) => c.method === "DOM.focus" || c.method === "Input.insertText")).toEqual([]);
  });

  it("press sends the key; scroll sends a wheel at the viewport centre; get text reads the node or the page", async () => {
    await run("snapshot -i");
    backend.sent.length = 0;
    await run("press Enter");
    expect(sent("Input.dispatchKeyEvent").map((c) => (c.params as { key: string }).key)).toEqual(["Enter", "Enter"]);
    await run("scroll down 120");
    expect(sent("Input.dispatchMouseEvent").at(-1)!.params).toMatchObject({ type: "mouseWheel", x: 500, y: 300, deltaX: 0, deltaY: 120 });
    await run("scroll left");
    expect(sent("Input.dispatchMouseEvent").at(-1)!.params).toMatchObject({ type: "mouseWheel", deltaX: -300, deltaY: 0 });
    const node = await run("get text @e1");
    expect(node.data).toMatchObject({ text: "node text" });
    expect(sent("Runtime.callFunctionOn").at(-1)!.params).toMatchObject({ objectId: "OBJ1" });
    const page = await run("get text");
    expect(page.data).toMatchObject({ text: "page text" });
    expect(sent("Runtime.evaluate").at(-1)!.params).toMatchObject({ expression: expect.stringContaining("document.body.innerText") });
  });

  it("a ref the last quiet snapshot did not give is bad_request: run snapshot first", async () => {
    await expect(run("click @e1")).rejects.toMatchObject({ cause: "bad_request", message: expect.stringContaining("run snapshot first") });
    await run("snapshot -i");
    await expect(run("click @e9")).rejects.toMatchObject({ cause: "bad_request", message: expect.stringContaining("run snapshot first: refs come from the quiet snapshot") });
  });

  it("a node that is gone after a snapshot is the same bad_request", async () => {
    await run("snapshot -i");
    backend.answer("DOM.scrollIntoViewIfNeeded", () => { throw new Error("Could not find node with given id"); });
    await expect(run("click @e1")).rejects.toMatchObject({ cause: "bad_request", message: expect.stringContaining("run snapshot first") });
  });

  it("other verbs and a selector that is not a ref are quiet_mode with the next steps", async () => {
    await run("snapshot -i");
    for (const line of ["eval 1", "hover @e1", "click #go", "fill #q x"]) {
      await expect(run(line)).rejects.toMatchObject({ cause: "quiet_mode", extra: { next_steps: [expect.stringContaining("browser_tabs quiet off")] } });
    }
  });
});

describe("compareWithoutDebugger", () => {
  const page = (o: Partial<Snapshot>): Snapshot => ({ url: "https://work.example/gate", html: "<html></html>", shadowRoots: 0, title: "Shop", contentType: "text/html", text: "Welcome to the shop. ".repeat(20), status: 200, images: 0, ...o }) as Snapshot;

  it("a normal page without the debugger is ok; the tab was made without attach and is closed", async () => {
    backend.snapshotAnswer = () => ({ main: page({}), frames: [] });
    const r = await compareWithoutDebugger(ts, "https://work.example/gate", {});
    expect(r.without_debugger).toBe("ok");
    expect(JSON.stringify(r)).not.toMatch(/caused|fault/i);
    expect(backend.calls.some((c) => c.startsWith("createTab(") && c.includes('"attach":false'))).toBe(true);
    expect(backend.calls.some((c) => c.startsWith("closeTab("))).toBe(true);
    // Nothing of CDP went to the comparison tab.
    expect(backend.sent.filter((c) => c.tabId !== tab)).toEqual([]);
  });

  it("a bot check there too is blocked, and the tab is still closed", async () => {
    backend.snapshotAnswer = () => ({ main: page({ title: "Just a moment...", text: "Verify you are human" }), frames: [] });
    const r = await compareWithoutDebugger(ts, "https://work.example/gate", { timeoutMs: 1_200 });
    expect(r.without_debugger).toBe("blocked");
    expect(backend.calls.some((c) => c.startsWith("closeTab("))).toBe(true);
  });

  it("the dedicated window has no such tab: unavailable", async () => {
    backend.kind = "pipe";
    const r = await compareWithoutDebugger(ts, "https://work.example/gate", {});
    expect(r).toEqual({ without_debugger: "unavailable", detail: "the dedicated window has no tab without the debugger" });
    expect(backend.calls.filter((c) => c.includes('"attach":false'))).toEqual([]);
  });

  it("an address that is not http(s) is not opened", async () => {
    expect((await compareWithoutDebugger(ts, "file:///x", {})).without_debugger).toBe("unavailable");
    expect(backend.calls.filter((c) => c.includes('"attach":false'))).toEqual([]);
  });
});

describe("runQuiet: the secret fill and a vanished frame", () => {
  it("a secret fill may use an isolated world (F5, ruling Q3) but sends no Runtime.enable and adds no page hook", async () => {
    await run("snapshot -i");
    backend.sent.length = 0;
    const hooked = [...backend.hooked];
    await run("fill @e1 {{secret:demo.password}}");
    const methods = backend.sent.map((c) => c.method);
    expect(methods).toContain("Page.createIsolatedWorld");
    expect(methods).not.toContain("Runtime.enable");
    expect(methods).not.toContain("Page.addScriptToEvaluateOnNewDocument");
    expect(backend.hooked).toEqual(hooked);
    // A context id is only ever one an isolated world gave.
    const worlds = new Set(backend.sent.filter((c) => c.method === "Page.createIsolatedWorld").length > 0 ? [9001, 9002, 9003, 9004, 9005, 9006, 9007, 9008, 9009, 9010] : []);
    for (const c of sent("Runtime.evaluate")) {
      const id = (c.params as { contextId?: number }).contextId;
      if (id !== undefined) expect(worlds.has(id)).toBe(true);
    }
  });

  it("a ref in a frame that has gone away is the same bad_request: run snapshot first", async () => {
    await run("snapshot -i");
    backend.emit({ kind: "cdp", tabId: tab, method: "Target.detachedFromTarget", params: { sessionId: "c1" } });
    await expect(run("click @e2")).rejects.toMatchObject({ cause: "bad_request", message: expect.stringContaining("run snapshot first") });
    await expect(run('fill @e2 "x"')).rejects.toMatchObject({ cause: "bad_request", message: expect.stringContaining("run snapshot first") });
  });

  it("open is not one of runQuiet's verbs (the browser tool opens through quietOpen)", async () => {
    await expect(run("open https://work.example/x")).rejects.toMatchObject({ cause: "quiet_mode" });
  });
});

describe("compareWithoutDebugger: closing and cancelling", () => {
  const ok = { url: "https://work.example/gate", html: "<html></html>", shadowRoots: 0, title: "Shop", contentType: "text/html", text: "Welcome to the shop. ".repeat(20), status: 200, images: 0 } as Snapshot;

  it("a close that fails is tried once more", async () => {
    backend.snapshotAnswer = () => ({ main: ok, frames: [] });
    const real = backend.closeTab.bind(backend);
    let n = 0;
    backend.closeTab = async (id) => { n++; if (n === 1) throw new Error("busy"); return real(id); };
    const r = await compareWithoutDebugger(ts, "https://work.example/gate", {});
    expect(n).toBe(2);
    expect(r.without_debugger).toBe("ok");
    expect(r.hint).toBeUndefined();
  });

  it("a close that fails twice says which tab is left open", async () => {
    backend.snapshotAnswer = () => ({ main: ok, frames: [] });
    backend.closeTab = async () => { throw new Error("busy"); };
    const r = await compareWithoutDebugger(ts, "https://work.example/gate", {});
    expect(r.without_debugger).toBe("ok");
    expect(r.hint).toMatch(/window.*left open|left open.*window/i);
    expect(r.hint).toMatch(/\b1\d\d\b/);
  });

  it("a cancel stops it: unavailable, and the tab is closed", async () => {
    backend.snapshotAnswer = () => ({ main: ok, frames: [] });
    const c = new AbortController();
    c.abort();
    const r = await compareWithoutDebugger(ts, "https://work.example/gate", { signal: c.signal });
    expect(r.without_debugger).toBe("unavailable");
    expect(backend.calls.some((x) => x.startsWith("closeTab("))).toBe(true);
  });
});
