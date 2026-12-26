// browser_dialog (B2 Task 12, design 5 7): answering a dialog an `ask` call hit, the session's policy, the list of open
// dialogs, and the per-call on_dialog. The browser is a FakeBackend; the tools that hit dialogs are test tools registered
// through runBrowserCall, so Task 17's `browser` is not needed here (P13).
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Clock } from "../../../src/core/types.js";
import { SonbalError } from "../../../src/core/types.js";
import { Session } from "../../../src/mcp/session.js";
import { Toolset, type ToolCtx } from "../../../src/mcp/toolset.js";
import { registerCoreTools } from "../../../src/mcp/tools/index.js";
import { BROWSER_COMMON_INPUT, runBrowserCall } from "../../../src/mcp/tools/browser/common.js";
import { VERSION } from "../../../src/version.js";
import { makeControl } from "../../../src/web/control/diagnose.js";
import { CdpGate } from "../../../src/web/control/gate.js";
import type { SessionKey } from "../../../src/web/control/session.js";
import { ControlSessions } from "../../../src/web/control/sessions.js";
import { ToolSessions, type EngineProc, type ToolSession } from "../../../src/web/control/tool-session.js";
import { FakeBackend, tabOf } from "../../helpers/fake-backend.js";
import { readAll, testCore } from "../../helpers/test-core.js";

type Core = Awaited<ReturnType<typeof testCore>>;

const clock: Clock = { now: () => Date.now(), sleep: (ms) => new Promise((r) => setTimeout(r, ms)) };
const links = { secretUrl: () => "fake", open: async () => true, adminUrl: () => "fake", approvalUrl: () => "fake" };
const KEY: SessionKey = { client: "local|claude-code", name: "default" };
const mcp = (id: string, client = "claude-code"): Session => new Session({ id, client, route: "local", capabilities: {} });
const parsed = (r: CallToolResult): Record<string, unknown> => JSON.parse((r.content[0] as { text: string }).text) as Record<string, unknown>;

let core: Core;
let backend: FakeBackend;
let sessions: ControlSessions;
let cdpGate: CdpGate;
let toolset: Toolset;
let tools: ToolSessions;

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

async function setup(): Promise<void> {
  backend = new FakeBackend();
  backend.tabList.push(tabOf(5, { windowId: 7, url: "https://user.example/", title: "User page" }));
  core = await testCore({ clock, config: "browser:\n  dialogs:\n    ask_timeout_ms: 1000\n" });
  sessions = new ControlSessions(core, () => backend);
  cdpGate = new CdpGate(core, (s) => sessions.bySecret(s));
  const control = makeControl(core, cdpGate, sessions);
  core.control = control;
  toolset = new Toolset(core);
  registerCoreTools(toolset, core, links, { pid: 1, version: VERSION, started: 0, sessions: () => [] });
  tools = new ToolSessions(control, { queue: core.queue, unreceived: (k) => toolset.calls.unreceived(k), core });
  core.browserTools = tools;
  serveLoad();
}


beforeEach(async () => { await setup(); registerAsker(); });
afterEach(async () => {
  await sessions.close();
  await cdpGate.close();
  await core.close();
});

const ctx = (session: Session, o: Partial<ToolCtx> = {}): ToolCtx => ({ session, requestId: 1, resent: false, ...o });
const call = async (name: string, args: Record<string, unknown>, s: Session): Promise<Record<string, unknown>> =>
  parsed(await toolset.call(name, args, ctx(s)));
const opening = (tab: number, type: string, message: string, defaultPrompt = ""): void =>
  backend.emit({ kind: "cdp", tabId: tab, method: "Page.javascriptDialogOpening", params: { url: "https://work.example/", message, type, hasBrowserHandler: false, defaultPrompt } });
const eventsOf = (kind: string): Record<string, unknown>[] => tools.get(KEY)!.session.events.since(0).filter((e) => e.kind === kind);

async function withTab(): Promise<{ ts: ToolSession; tab: number }> {
  const ts = await tools.open(KEY);
  const tab = await ts.session.openTab("https://work.example/");
  ts.use(tab.tabId);
  return { ts, tab: tab.tabId };
}

/** A test tool in the line: opens a dialog of args.type in the current tab and returns once it is closed, saying how. */
function registerAsker(): void {
  toolset.register({
    name: "bd_ask", description: "bd_ask", readOnly: false, input: { ...BROWSER_COMMON_INPUT, type: { type: "string" } },
    handler: (a, t) => runBrowserCall(core, t, a, { label: "bd_ask", line: true, needsTab: true, limitMs: 20_000 }, async (x) => {
      opening(x.tab!, typeof a.type === "string" ? a.type : "confirm", "Sure?");
      const s = x.ts.session;
      while (s.dialogs.open().length > 0) await new Promise((r) => setTimeout(r, 10));
      const closed = s.events.since(0).filter((e) => e.kind === "dialog.closed").at(-1);
      return { data: { closed: closed?.answeredBy, result: closed?.result } };
    }),
  });
  toolset.register({ name: "bd_now", description: "bd_now", readOnly: true, input: {}, handler: async () => ({ ok: true, data: "now" }) });
}

describe("browser_dialog", () => {
  it("is registered, not read-only", () => {
    expect(toolset.list(mcp("s1")).find((t) => t.name === "browser_dialog")).toMatchObject({ name: "browser_dialog" });
  });

  it("a call with on_dialog ask answers needs_decision at once; answer (accept false) answers it as the call's dialog and names the call; the result comes as late_results", async () => {
    const { ts } = await withTab();
    const s = mcp("s1");
    const asked = await call("bd_ask", { on_dialog: "ask" }, s);
    expect(asked).toMatchObject({ ok: false, cause: "needs_decision", call_id: expect.any(String), dialog: { type: "confirm", message: "Sure?" } });
    const id = (asked.dialog as { dialog_id: string }).dialog_id;
    // The call still holds the line while the answer arrives, and the answer does not wait for it.
    expect(ts.queue.status().running).toMatchObject({ label: "bd_ask" });
    const r = await call("browser_dialog", { action: "answer", dialog_id: id, accept: false }, s);
    expect(r).toMatchObject({ ok: true, data: { dialog_id: id, accept: false, call_id: asked.call_id } });
    expect(JSON.stringify(r)).toContain(`call ${String(asked.call_id)} goes on; its result comes with your next call as late_results, or call_result`);
    expect(eventsOf("dialog.closed")).toMatchObject([{ answeredBy: "browser_dialog", result: false }]);
    await vi.waitFor(() => { expect(toolset.calls.get(String(asked.call_id))?.finished).toBeDefined(); });
    const next = await call("bd_now", {}, s);
    expect(next.late_results).toEqual([expect.objectContaining({ call_id: asked.call_id, tool: "bd_ask", ok: true, summary: expect.stringContaining("browser_dialog") })]);
  });

  it("with no answer within ask_timeout_ms the kind's default answers, and the event says so", async () => {
    await withTab();
    const s = mcp("s1");
    const asked = await call("bd_ask", { on_dialog: "ask", type: "confirm" }, s);
    expect(asked.cause).toBe("needs_decision");
    await vi.waitFor(() => { expect(eventsOf("dialog.closed")).toHaveLength(1); }, { timeout: 4_000 });
    expect(eventsOf("dialog.closed")[0]).toMatchObject({ answeredBy: "automatically", result: true });
    expect(eventsOf("dialog.closed")[0]!.answered).toMatch(/^automatically \(accept\) after 1\.\d s, no client answered/);
  });

  it("policy changes the next dialog's answer; null puts a kind back to the config", async () => {
    await withTab();
    const s = mcp("s1");
    const set = await call("browser_dialog", { action: "policy", policy: { confirm: "dismiss", prompt: { text: "typed" } } }, s);
    expect(set).toMatchObject({ ok: true, data: { policy: { confirm: "dismiss", prompt: { text: "typed" } } } });
    const r = await call("bd_ask", { type: "confirm" }, s);
    expect(r).toMatchObject({ ok: true, data: { closed: "automatically", result: false } });
    await call("browser_dialog", { action: "policy", policy: { confirm: null } }, s);
    const again = await call("bd_ask", { type: "confirm" }, s);
    expect(again).toMatchObject({ ok: true, data: { result: true } });
  });

  it("a bad policy is bad_request and changes nothing", async () => {
    const s = mcp("s1");
    expect(await call("browser_dialog", { action: "policy", policy: { alert: "maybe" } }, s)).toMatchObject({ ok: false, cause: "bad_request" });
    expect(await call("browser_dialog", { action: "policy", policy: { whatever: "accept" } }, s)).toMatchObject({ ok: false, cause: "bad_request" });
    expect(await call("browser_dialog", { action: "policy" }, s)).toMatchObject({ ok: false, cause: "bad_request" });
    // Refused before anything is opened: no session, no browser (I1).
    expect(tools.get(KEY)).toBeUndefined();
  });

  it("policy on a missing session starts no browser: it says the session comes first (I1)", async () => {
    const r = await call("browser_dialog", { action: "policy", policy: { confirm: "dismiss" } }, mcp("s1"));
    expect(r).toMatchObject({ ok: false, cause: "bad_request", error: expect.stringContaining("no browser session") });
    expect(r.next_steps).toEqual([expect.stringContaining("browser_tabs new <url>")]);
    expect(tools.get(KEY)).toBeUndefined();
  });

  it("answer needs a dialog_id and accept; an unknown dialog or no session is bad_request, and no session is not opened", async () => {
    const s = mcp("s1");
    expect(await call("browser_dialog", { action: "answer", dialog_id: "dlg_9", accept: true }, s)).toMatchObject({ ok: false, cause: "bad_request" });
    expect(tools.get(KEY)).toBeUndefined();
    await withTab();
    expect(await call("browser_dialog", { action: "answer", accept: true }, s)).toMatchObject({ ok: false, cause: "bad_request", error: expect.stringContaining("dialog_id") });
    expect(await call("browser_dialog", { action: "answer", dialog_id: "dlg_9" }, s)).toMatchObject({ ok: false, cause: "bad_request", error: expect.stringContaining("accept") });
    expect(await call("browser_dialog", { action: "answer", dialog_id: "dlg_9", accept: true }, s)).toMatchObject({ ok: false, cause: "bad_request", error: expect.stringContaining("dlg_9") });
  });

  it("list shows the open dialogs; with no session it is empty and opens none", async () => {
    const s = mcp("s1");
    expect(await call("browser_dialog", { action: "list" }, s)).toMatchObject({ ok: true, data: { dialogs: [] } });
    expect(tools.get(KEY)).toBeUndefined();
    const { ts, tab } = await withTab();
    ts.session.dialogs.setSessionPolicy({ alert: "ask" });
    opening(tab, "alert", "Hello");
    const r = await call("browser_dialog", { action: "list" }, s);
    expect(dataOf(r).dialogs).toEqual([{ dialog_id: expect.any(String), tab, type: "alert", message: "Hello", frame: "https://work.example/", opened_ms_ago: expect.any(Number) }]);
  });

  it("answer text goes to a prompt", async () => {
    const { ts, tab } = await withTab();
    ts.session.dialogs.setSessionPolicy({ prompt: "ask" });
    opening(tab, "prompt", "Name?", "dflt");
    const id = ts.session.dialogs.open()[0]!.id;
    const r = await call("browser_dialog", { action: "answer", dialog_id: id, accept: true, text: "Ada" }, mcp("s1"));
    expect(r.ok).toBe(true);
    expect(backend.sent.find((c) => c.method === "Page.handleJavaScriptDialog")?.params).toEqual({ accept: true, promptText: "Ada" });
  });

  it("on_dialog code on a tool that does not run code is bad_request", async () => {
    expect(await call("browser_shot", { on_dialog: "code" }, mcp("s1"))).toMatchObject({ ok: false, cause: "bad_request", error: expect.stringContaining("browser_run only") });
  });

  it("a step of a sequence that hits an ask dialog answers needs_decision naming the step; the whole sequence's answer is the late result", async () => {
    await withTab();
    const s = mcp("s1");
    const first = await call("sequence", { calls: [{ tool: "bd_now" }, { tool: "bd_ask", args: { on_dialog: "ask" } }] }, s);
    expect(first).toMatchObject({ ok: false, cause: "needs_decision", step: "step 2/2: bd_ask", call_id: expect.any(String), dialog: { type: "confirm" } });
    expect(toolset.calls.get(String(first.call_id))!.tool).toBe("sequence");
    const r = await call("browser_dialog", { action: "answer", dialog_id: (first.dialog as { dialog_id: string }).dialog_id, accept: true }, s);
    expect(r).toMatchObject({ ok: true, data: { call_id: first.call_id } });
    await vi.waitFor(() => { expect(toolset.calls.get(String(first.call_id))?.finished).toBeDefined(); });
    const next = await call("bd_now", {}, s);
    expect(next.late_results).toEqual([expect.objectContaining({ call_id: first.call_id, tool: "sequence", ok: true })]);
    const whole = await call("call_result", { call_id: first.call_id }, s);
    expect(whole).toMatchObject({ ok: true, ran: 2 });
    expect((whole.data as any[])[1]).toMatchObject({ tool: "bd_ask", ok: true, data: { closed: "browser_dialog", result: true } });
  });
});

const dataOf = (r: Record<string, unknown>): Record<string, any> => r.data as Record<string, any>;
