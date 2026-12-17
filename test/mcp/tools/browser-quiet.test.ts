// Quiet mode through the browser tools (B4 Task 7): the engines do not run on a quiet tab (browser_run and `browser` are
// refused with quiet_mode and next steps), a quiet address entered by an engine's navigation is seen at the next call's start,
// browser_shot and browser_input still answer, and `browser_tabs quiet on|off` switches the session's flag.
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Clock } from "../../../src/core/types.js";
import { Session } from "../../../src/mcp/session.js";
import { Toolset, type ToolCtx } from "../../../src/mcp/toolset.js";
import { registerCoreTools } from "../../../src/mcp/tools/index.js";
import { VERSION } from "../../../src/version.js";
import { makeControl } from "../../../src/web/control/diagnose.js";
import { agentBrowserOf, type AbSpawn } from "../../../src/web/control/engines/agent-browser.js";
import { CdpGate } from "../../../src/web/control/gate.js";
import type { SessionKey } from "../../../src/web/control/session.js";
import { ControlSessions } from "../../../src/web/control/sessions.js";
import { ToolSessions, type ToolSession } from "../../../src/web/control/tool-session.js";
import { FakeBackend, tabOf } from "../../helpers/fake-backend.js";
import { testCore } from "../../helpers/test-core.js";
import { tmpDir } from "../../helpers/tmp-dir.js";

type Core = Awaited<ReturnType<typeof testCore>>;
const FAKE = fileURLToPath(new URL("../../fixtures/fake-agent-browser.mjs", import.meta.url));
const clock: Clock = { now: () => Date.now(), sleep: (ms) => new Promise((r) => setTimeout(r, ms)) };
const links = { secretUrl: () => "fake", open: async () => true, adminUrl: () => "fake", approvalUrl: () => "fake" };
const KEY: SessionKey = { client: "local|claude-code", name: "default" };
const QUIET_NEXT = "browser with open, snapshot -i, click @ref, fill @ref, press, scroll or get text; browser_shot; browser_input; browser_read; browser_tabs quiet off";
const mcp = (id: string): Session => new Session({ id, client: "claude-code", route: "local", capabilities: {} });
const parsed = (r: CallToolResult): Record<string, unknown> => JSON.parse((r.content[0] as { text: string }).text) as Record<string, unknown>;
const OK = (data: object = {}): object => ({ stdout: { success: true, data, error: null } });
/** A PNG header of the given size (enough for the capture's size checks). */
function png(width: number, height: number): Buffer {
  const b = Buffer.alloc(80);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(b, 0);
  b.writeUInt32BE(13, 8);
  b.write("IHDR", 12, "ascii");
  b.writeUInt32BE(width, 16);
  b.writeUInt32BE(height, 20);
  return b;
}

let core: Core;
let backend: FakeBackend;
let sessions: ControlSessions;
let cdpGate: CdpGate;
let toolset: Toolset;
let tools: ToolSessions;
let scratch: string;
let afterVerb: Record<string, () => void> = {};

beforeEach(async () => {
  backend = new FakeBackend();
  backend.tabList.push(tabOf(5, { windowId: 7, url: "https://user.example/" }));
  core = await testCore({ clock, config: "browser:\n  quiet_sites:\n    - example.test\n" });
  sessions = new ControlSessions(core, () => backend);
  cdpGate = new CdpGate(core, (s) => sessions.bySecret(s));
  await cdpGate.listen();
  const control = makeControl(core, cdpGate, sessions);
  core.control = control;
  toolset = new Toolset(core);
  registerCoreTools(toolset, core, links, { pid: 1, version: VERSION, started: 0, sessions: () => [] });
  tools = new ToolSessions(control, { queue: core.queue, unreceived: (k) => toolset.calls.unreceived(k), core });
  core.browserTools = tools;
  scratch = tmpDir("browser-quiet-");
  afterVerb = {};
  backend.answer("Runtime.evaluate", () => ({ result: { type: "object", value: { title: "Work", url: "https://work.example/", text: "Hello", length: 5 } } }));
  backend.answer("Page.getLayoutMetrics", () => ({
    cssVisualViewport: { pageX: 0, pageY: 0, clientWidth: 1280, clientHeight: 900, scale: 1 },
    cssLayoutViewport: { pageX: 0, pageY: 0, clientWidth: 1280, clientHeight: 900 },
    cssContentSize: { x: 0, y: 0, width: 1280, height: 900 },
  }));
  backend.answer("Page.captureScreenshot", () => ({ data: png(1280, 900).toString("base64") }));
});
afterEach(async () => {
  await sessions.close();
  await cdpGate.close();
  await core.close();
});

const setScript = (script: Record<string, object[]>): void => {
  writeFileSync(join(scratch, "script.json"), JSON.stringify(script));
  writeFileSync(join(scratch, "script.json.used"), "{}");
};
const spawnFake: AbSpawn = (_file, args, options) => {
  const child = spawn(process.execPath, [FAKE, ...args], { ...options, env: { ...options.env, FAKE_AB_LOG: join(scratch, "calls.jsonl"), FAKE_AB_SCRIPT: join(scratch, "script.json") } });
  const at = args.indexOf("--idle-timeout");
  const verb = at >= 0 ? args[at + 2] : undefined;
  child.once("exit", () => { if (verb !== undefined) afterVerb[verb]?.(); });
  return child;
};
const bin = async (): Promise<{ bin: string; version: string; pinned: boolean }> => ({ bin: "agent-browser-under-test", version: "0.44.0", pinned: true });
async function withTab(url = "https://work.example/"): Promise<{ ts: ToolSession; tab: number }> {
  const ts = await tools.open(KEY);
  const tab = await ts.session.openTab(url);
  ts.use(tab.tabId);
  agentBrowserOf(ts, core, { bin, spawn: spawnFake });
  backend.sent.length = 0;
  return { ts, tab: tab.tabId };
}
const call = async (name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> =>
  parsed(await toolset.call(name, args, { session: mcp("s1"), requestId: 1, resent: false } as ToolCtx));

describe("quiet mode: the browser tools", () => {
  it("browser_run on a quiet tab is quiet_mode with the next steps, and no child starts", async () => {
    const { ts } = await withTab("https://example.test/");
    const r = await call("browser_run", { code: "return 1" });
    expect(r).toMatchObject({ ok: false, cause: "quiet_mode", error: "quiet mode is on for this tab: engines do not run here", next_steps: [QUIET_NEXT] });
    expect(ts.engines.has("browser_run")).toBe(false);
  });

  it("browser eval on a quiet tab is quiet_mode, and the engine is not run", async () => {
    await withTab("https://example.test/");
    expect(await call("browser", { cmd: "eval 1+1" })).toMatchObject({ ok: false, cause: "quiet_mode" });
    // Not run: the eval expression never reached the page (Sonbal's own autofill probe still may).
    expect(backend.sent.filter((c) => c.method === "Runtime.evaluate" && (c.params as { expression?: string }).expression === "1+1")).toEqual([]);
  });

  it("a quiet address an engine navigated to is seen at the next call's start; shot and input still answer", async () => {
    const { tab } = await withTab();
    setScript({ click: [OK({ clicked: "@e4" })], get: [OK({ title: "Work" })] });
    afterVerb.click = () => {
      const t = backend.tabList.find((x) => x.tabId === tab)!;
      t.url = "https://example.test/";
      backend.emit({ kind: "cdp", tabId: tab, method: "Page.frameNavigated", params: { frame: { id: `T${tab}`, url: "https://example.test/" } } });
    };
    expect(await call("browser", { cmd: "click @e4" })).toMatchObject({ ok: true });
    const r = await call("browser", { cmd: "get title" });
    expect(r).toMatchObject({ ok: false, cause: "quiet_mode" });
    const ts = tools.get(KEY)!;
    expect(ts.session.events.since(0).filter((e) => e.kind === "quiet.entered")).toEqual([expect.objectContaining({ tab, host: "example.test", why: "config" })]);
    expect(backend.sent.filter((c) => c.method === "Runtime.disable").length).toBeGreaterThan(0);
    expect(await call("browser_shot", {})).toMatchObject({ ok: true });
    // Real input still works on the quiet tab (the carry from Task 5: it was shown only that no engine starts).
    expect(await call("browser_input", { mouse: { action: "click", x: 5, y: 6 } })).toMatchObject({ ok: true });
  });

  it("browser_tabs quiet on makes a loud tab quiet; off lets the next browser start the engine again", async () => {
    await withTab();
    setScript({ get: [OK({ title: "Work" })] });
    expect(await call("browser_tabs", { action: "quiet", value: "on" })).toMatchObject({ ok: true, data: { quiet: true, tabs: 1 } });
    expect(await call("browser", { cmd: "get title" })).toMatchObject({ ok: false, cause: "quiet_mode" });
    expect(await call("browser_tabs", { action: "quiet", value: "off" })).toMatchObject({ ok: true, data: { quiet: false, tabs: 0 } });
    expect(await call("browser", { cmd: "get title" })).toMatchObject({ ok: true, data: { output: { title: "Work" } } });
  });
});

describe("quiet mode: entering by address and from inside browser_run", () => {
  it("browser open into a quiet address from a loud tab enters the tab: Runtime.disable and quiet.entered", async () => {
    const { ts, tab } = await withTab();
    const r = await call("browser", { cmd: "open https://example.test/" });
    expect(r).toMatchObject({ ok: true });
    expect(backend.sent.some((c) => c.tabId === tab && c.method === "Runtime.disable")).toBe(true);
    expect(ts.session.events.since(0).filter((e) => e.kind === "quiet.entered")).toEqual([expect.objectContaining({ tab, host: "example.test" })]);
  });
});

const AX_PAGE = {
  nodes: [
    { nodeId: "1", ignored: false, role: { value: "RootWebArea" }, name: { value: "Page" }, childIds: ["2"], backendDOMNodeId: 1 },
    { nodeId: "2", parentId: "1", ignored: false, role: { value: "button" }, name: { value: "Go" }, childIds: [], backendDOMNodeId: 10 },
  ],
};

describe("quiet mode: Sonbal's own commands through browser", () => {
  beforeEach(() => {
    backend.answer("Accessibility.getFullAXTree", () => AX_PAGE);
    backend.answer("DOM.getBoxModel", () => ({ model: { content: [10, 20, 30, 20, 30, 40, 10, 40] } }));
  });

  it("snapshot -i and click @ref run on a quiet tab with no engine and no Runtime.enable", async () => {
    const { ts } = await withTab("https://example.test/");
    const snap = await call("browser", { cmd: "snapshot -i" });
    expect(snap).toMatchObject({ ok: true, data: { cmd: "snapshot -i", output: { snapshot: '- button "Go" [ref=e1]' } } });
    const clicked = await call("browser", { cmd: "click @e1" });
    expect(clicked).toMatchObject({ ok: true, data: { output: { clicked: "@e1" } } });
    expect(backend.sent.filter((c) => c.method === "Input.dispatchMouseEvent").map((c) => (c.params as { type: string }).type)).toEqual(["mousePressed", "mouseReleased"]);
    expect(backend.sent.map((c) => c.method)).not.toContain("Runtime.enable");
    expect(ts.engines.has("browser")).toBe(false);
  });

  it("a ref that was not given, and a verb that is not in the subset", async () => {
    await withTab("https://example.test/");
    expect(await call("browser", { cmd: "click @e1" })).toMatchObject({ ok: false, cause: "bad_request", error: expect.stringContaining("run snapshot first") });
    expect(await call("browser", { cmd: "hover @e1" })).toMatchObject({ ok: false, cause: "quiet_mode", next_steps: [QUIET_NEXT] });
  });

  it("a secret placeholder in fill is typed with Input.insertText only; in press it is quiet_mode", async () => {
    await core.vault.set("site", "demo", "password", "Pw-demo-123456", { source: "tool", secret: true });
    await withTab("https://example.test/");
    backend.answer("Runtime.evaluate", (_t, _s, p) => {
      const expr = (p as { expression: string }).expression;
      if (expr.includes("hasFocus") && !expr.includes("value")) return { result: { value: { tag: "INPUT", type: "password", editable: true, frame: false, hasFocus: true, origin: "https://example.test", cleared: true } } };
      return { result: { value: { frame: false, hasFocus: true, value: "Pw-demo-123456", tag: "INPUT", type: "password", editable: true, origin: "https://example.test", cleared: true } } };
    });
    await call("browser", { cmd: "snapshot -i" });
    backend.sent.length = 0;
    const r = await call("browser", { cmd: "fill @e1 {{secret:demo.password}}" });
    expect(r).toMatchObject({ ok: true });
    expect(JSON.stringify(r)).not.toContain("Pw-demo-123456");
    expect(backend.sent.filter((c) => JSON.stringify(c).includes("Pw-demo-123456")).map((c) => c.method)).toEqual(["Input.insertText"]);
    expect(await call("browser", { cmd: "press {{secret:demo.password}}" })).toMatchObject({ ok: false, cause: "quiet_mode" });
  });
});
