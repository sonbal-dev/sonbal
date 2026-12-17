// The quiet-mode comparison through the browser tools (B4 Task 8): a bot check or block that stays on a quiet address is also
// tried in a tab the debugger is never attached to. The words stay neutral (Q6). The comparison is bound by the call's timeout_ms:
// what is left of it after the page's own wait, and the client's cancel. The clock is fake (the bot-check wait costs 30 s).
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { Session } from "../../../src/mcp/session.js";
import { Toolset, type ToolCtx } from "../../../src/mcp/toolset.js";
import { registerCoreTools } from "../../../src/mcp/tools/index.js";
import { VERSION } from "../../../src/version.js";
import { makeControl } from "../../../src/web/control/diagnose.js";
import { CdpGate } from "../../../src/web/control/gate.js";
import type { SessionKey } from "../../../src/web/control/session.js";
import { ControlSessions } from "../../../src/web/control/sessions.js";
import { ToolSessions, type ToolSession } from "../../../src/web/control/tool-session.js";
import { fakeClock } from "../../helpers/clock.js";
import { FakeBackend, tabOf } from "../../helpers/fake-backend.js";
import { testCore } from "../../helpers/test-core.js";

type Core = Awaited<ReturnType<typeof testCore>>;
const links = { secretUrl: () => "fake", open: async () => true, adminUrl: () => "fake", approvalUrl: () => "fake" };
const KEY: SessionKey = { client: "local|claude-code", name: "default" };
const mcp = (id: string): Session => new Session({ id, client: "claude-code", route: "local", capabilities: {} });
const parsed = (r: CallToolResult): Record<string, unknown> => JSON.parse((r.content[0] as { text: string }).text) as Record<string, unknown>;
const NORMAL = { url: "https://example.test/gate", html: "<html></html>", shadowRoots: 0, title: "Shop", contentType: "text/html", text: "Welcome to the shop. ".repeat(20), status: 200, images: 0 };

let core: Core;
let backend: FakeBackend;
let sessions: ControlSessions;
let cdpGate: CdpGate;
let toolset: Toolset;
let tools: ToolSessions;

beforeEach(async () => {
  backend = new FakeBackend();
  backend.tabList.push(tabOf(5, { windowId: 7, url: "https://user.example/" }));
  core = await testCore({ clock: fakeClock(), config: "browser:\n  quiet_sites:\n    - example.test\n" });
  sessions = new ControlSessions(core, () => backend);
  cdpGate = new CdpGate(core, (s) => sessions.bySecret(s));
  await cdpGate.listen();
  const control = makeControl(core, cdpGate, sessions);
  core.control = control;
  toolset = new Toolset(core);
  registerCoreTools(toolset, core, links, { pid: 1, version: VERSION, started: 0, sessions: () => [] });
  tools = new ToolSessions(control, { queue: core.queue, unreceived: (k) => toolset.calls.unreceived(k), core });
  core.browserTools = tools;
  backend.answer("Page.getLayoutMetrics", () => ({ cssVisualViewport: { pageX: 0, pageY: 0, clientWidth: 1280, clientHeight: 900, scale: 1 } }));
  backend.answer("Page.captureScreenshot", () => ({ data: Buffer.from("x").toString("base64") }));
  backend.snapshotAnswer = () => ({ main: NORMAL, frames: [] });
});
afterEach(async () => {
  await sessions.close();
  await cdpGate.close();
  await core.close();
});

const shows = (title: string, text: string): void => {
  backend.answer("Runtime.evaluate", () => ({ result: { type: "object", value: { title, url: "https://example.test/gate", text, length: text.length } } }));
};
const botCheck = (): void => shows("Just a moment...", "Verify you are human");
async function withTab(url: string): Promise<{ ts: ToolSession; tab: number }> {
  const ts = await tools.open(KEY);
  const tab = await ts.session.openTab(url);
  ts.use(tab.tabId);
  backend.sent.length = 0;
  return { ts, tab: tab.tabId };
}
const call = async (name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> =>
  parsed(await toolset.call(name, args, { session: mcp("s1"), requestId: 1, resent: false } as ToolCtx));
const compared = (): boolean => backend.calls.some((c) => c.startsWith("createTab(") && c.includes('"attach":false'));

describe("quiet mode: the comparison without the debugger", () => {
  it("a quiet open that lands on a bot check carries compare: ok, in neutral words, and the comparison tab is closed", async () => {
    const { tab } = await withTab("https://example.test/");
    botCheck();
    const r = await call("browser", { cmd: "open https://example.test/gate", timeout_ms: 60_000 });
    expect(r).toMatchObject({ ok: true, data: { output: { needs_user: true, compare: { without_debugger: "ok" } } } });
    expect(JSON.stringify(r)).not.toMatch(/debugger caused|debugger's doing|not judged to be/i);
    expect(compared()).toBe(true);
    expect(backend.calls.some((c) => c.startsWith("closeTab("))).toBe(true);
    expect(backend.sent.filter((c) => c.tabId !== tab)).toEqual([]);
  });

  it("the dedicated window cannot: without_debugger unavailable, and nothing is opened", async () => {
    await withTab("https://example.test/");
    botCheck();
    backend.kind = "pipe";
    const r = await call("browser", { cmd: "open https://example.test/gate", timeout_ms: 60_000 });
    expect(r).toMatchObject({ ok: true, data: { output: { needs_user: true, compare: { without_debugger: "unavailable", detail: "the dedicated window has no tab without the debugger" } } } });
    expect(compared()).toBe(false);
  });

  it("with the default timeout_ms the comparison still runs: it starts when the bot check is first seen, beside the wait", async () => {
    await withTab("https://example.test/");
    botCheck();
    const r = await call("browser", { cmd: "open https://example.test/gate" });
    expect(r).toMatchObject({ ok: true, data: { output: { needs_user: true, compare: { without_debugger: "ok" } } } });
    expect(compared()).toBe(true);
  });

  it("with too little timeout_ms for the comparison it is skipped, with a hint to give more time", async () => {
    await withTab("https://example.test/");
    botCheck();
    const r = await call("browser", { cmd: "open https://example.test/gate", timeout_ms: 2_000 });
    expect(r).toMatchObject({ ok: true, data: { output: { needs_user: true } } });
    expect(JSON.stringify((r.data as { output: object }).output)).not.toContain("compare");
    expect(compared()).toBe(false);
    expect(JSON.stringify(r.hints)).toMatch(/timeout_ms/);
  });

  it("a page that is a network block (not a bot check) on a quiet address is compared too", async () => {
    await withTab("https://example.test/");
    shows("Blocked", "Your IP address has been blocked.");
    const r = await call("browser", { cmd: "open https://example.test/gate", timeout_ms: 60_000 });
    expect(r).toMatchObject({ ok: true, data: { output: { compare: { without_debugger: "ok" } } } });
  });

  it("a normal page on a quiet address is not compared", async () => {
    await withTab("https://example.test/");
    shows("Shop", "Welcome to the shop.");
    await call("browser", { cmd: "open https://example.test/gate", timeout_ms: 60_000 });
    expect(compared()).toBe(false);
  });

  it("browser_tabs new onto a quiet address that is a bot check is compared too", async () => {
    await withTab("https://work.example/");
    botCheck();
    const r = await call("browser_tabs", { action: "new", url: "https://example.test/gate", timeout_ms: 60_000 });
    expect(r).toMatchObject({ ok: true, data: { needs_user: true, compare: { without_debugger: "ok" } } });
    expect(compared()).toBe(true);
  });

  it("a loud page gets no comparison", async () => {
    await withTab("https://work.example/");
    botCheck();
    const r = await call("browser", { cmd: "open https://work.example/gate", timeout_ms: 60_000 });
    expect(JSON.stringify(r)).not.toContain("without_debugger");
    expect(compared()).toBe(false);
  });
});
