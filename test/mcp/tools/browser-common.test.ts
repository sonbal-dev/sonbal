// The shared browser-tool runner (B2 Task 6): session keys and the shared-session hint (J13, J23, S10, F4), the envelope
// (browser, condensed events, open dialogs, hints, notes once), the same-call hint, needs_decision answered at once with
// the work's result as the late result, failures with their cause, steps and events (P3, P11), engine_failed with the
// tab's visibility (S3, R2), a busy session (Review Focus 2) and the audit detail. The browser is a FakeBackend; the
// tools are test tools registered on a real Toolset (its tracker makes call ids, same-call hints and late results).
import { AUTOFILL_PROBE } from "../../../src/web/control/autofill.js";
import { readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CallHandle } from "../../../src/core/calls.js";
import type { Clock } from "../../../src/core/types.js";
import { SonbalError } from "../../../src/core/types.js";
import { Session } from "../../../src/mcp/session.js";
import { Toolset, type ToolCtx } from "../../../src/mcp/toolset.js";
import { registerCoreTools } from "../../../src/mcp/tools/index.js";
import {
  BROWSER_COMMON_INPUT, CONVERSATION_META_KEYS, HIDDEN_NOTE, LiveUse, noSessionError, runBrowserCall, sessionKeyOf, SHARED_CONNECTION_CLIENTS,
  type BrowserCallCtx, type BrowserCallOptions, type BrowserResult,
} from "../../../src/mcp/tools/browser/common.js";
import { VERSION } from "../../../src/version.js";
import { CdpError, SERVER_ERROR } from "../../../src/web/control/cdp.js";
import { makeControl } from "../../../src/web/control/diagnose.js";
import { CdpGate } from "../../../src/web/control/gate.js";
import type { SessionKey } from "../../../src/web/control/session.js";
import { ControlSessions } from "../../../src/web/control/sessions.js";
import { ToolSessions, type ToolSession } from "../../../src/web/control/tool-session.js";
import { FakeBackend, tabOf } from "../../helpers/fake-backend.js";
import { readAll, testCore } from "../../helpers/test-core.js";

type Core = Awaited<ReturnType<typeof testCore>>;
type Impl = (x: BrowserCallCtx, a: Record<string, unknown>) => Promise<BrowserResult>;

const clock: Clock = { now: () => Date.now(), sleep: (ms) => new Promise((r) => setTimeout(r, ms)) };
const links = { secretUrl: () => "fake", open: async () => true, adminUrl: () => "fake", approvalUrl: () => "fake" };
const SECRET = "sk-test-browser-secret-0001";
const KEY: SessionKey = { client: "local|claude-code", name: "default" };
const sha8 = (s: string): string => createHash("sha256").update(s).digest("hex").slice(0, 8);
const mcp = (id: string, client = "claude-code"): Session => new Session({ id, client, route: "local", capabilities: {} });
const parsed = (r: CallToolResult): Record<string, unknown> => JSON.parse((r.content[0] as { text: string }).text) as Record<string, unknown>;
const gate = (): { p: Promise<void>; open: () => void } => { let open!: () => void; const p = new Promise<void>((r) => { open = r; }); return { p, open }; };

let core: Core;
let backend: FakeBackend;
let sessions: ControlSessions;
let cdpGate: CdpGate;
let toolset: Toolset;
let tools: ToolSessions;
/** What each test tool does: set per test. */
const impls: Record<string, Impl> = {};
const ran: Record<string, number> = {};

/** A test tool through runBrowserCall: `bt_<name>` with the common input plus `cmd`. */
function register(name: string, o: Omit<BrowserCallOptions, "label">, readOnly = false): void {
  toolset.register({
    name, description: name, readOnly, input: { ...BROWSER_COMMON_INPUT, cmd: { type: "string" } },
    handler: (a, t) => runBrowserCall(core, t, a, { label: name, ...o }, async (x) => {
      ran[name] = (ran[name] ?? 0) + 1;
      return impls[name]!(x, a);
    }),
  });
}

async function setup(config?: string, again?: { home: Core["paths"]; backend: FakeBackend }): Promise<void> {
  backend = again?.backend ?? new FakeBackend();
  if (!again) backend.tabList.push(tabOf(5, { windowId: 7, url: "https://user.example/" }));
  core = await testCore({ clock, ...(config !== undefined ? { config } : {}), ...(again ? { home: again.home } : {}) });
  core.redactor.register(SECRET);
  sessions = new ControlSessions(core, () => backend);
  cdpGate = new CdpGate(core, (s) => sessions.bySecret(s));
  const control = makeControl(core, cdpGate, sessions);
  core.control = control;
  toolset = new Toolset(core);
  registerCoreTools(toolset, core, links, { pid: 1, version: VERSION, started: 0, sessions: () => [] });
  tools = new ToolSessions(control, { queue: core.queue, unreceived: (k) => toolset.calls.unreceived(k), core });
  core.browserTools = tools;
  register("bt_line", { line: true, needsTab: false });
  register("bt_tab", { line: true, needsTab: true });
  register("bt_now", { line: false, needsTab: false });
  for (const k of Object.keys(ran)) delete ran[k];
}

const CONFIG = "browser:\n  popups: chrome_default\n";
beforeEach(async () => { await setup(CONFIG); });
afterEach(async () => {
  await sessions.close();
  await cdpGate.close();
  await core.close();
});

const ctx = (session: Session, o: Partial<ToolCtx> = {}): ToolCtx => ({ session, requestId: 1, resent: false, ...o });
const call = async (name: string, args: Record<string, unknown>, session = mcp("s1")): Promise<Record<string, unknown>> =>
  parsed(await toolset.call(name, args, ctx(session)));
/** The default tool session of claude-code with one opened tab. */
async function withTab(): Promise<{ ts: ToolSession; tab: number }> {
  const ts = await tools.open(KEY);
  const tab = await ts.session.openTab("https://work.example/");
  return { ts, tab: tab.tabId };
}

/** A CallHandle as the tracker makes it, its wait budget spent `spentMs` ago from 20 s. */
function stubCall(spentMs = 0): CallHandle {
  const handle: CallHandle = {
    id: `call_${Math.random().toString(16).slice(2, 14).padEnd(12, "0")}`, budget: { waitMs: 20_000, answerMs: 50_000 }, startedAt: Date.now() - spentMs,
    signal: new AbortController().signal, answered: false,
    step() {}, extras() {}, child() { return handle; }, answerWith() { return false; },
  };
  return handle;
}

describe("sessionKeyOf", () => {
  const live = (): LiveUse => new LiveUse({ metaKeys: ["conversationId"] });

  it("F4's lists: no conversation key; claude-ai and the local-agent-mode- prefix share their connection", () => {
    expect(CONVERSATION_META_KEYS).toEqual([]);
    expect(SHARED_CONNECTION_CLIENTS).toEqual(["claude-ai", "local-agent-mode-"]);
    const l = new LiveUse();
    expect(l.sharedClient("claude-ai")).toBe(true);
    expect(l.sharedClient("local-agent-mode-sonbal")).toBe(true);
    expect(l.sharedClient("claude-ai-x")).toBe(false);
    expect(l.sharedClient("claude-code")).toBe(false);
    // With F4's empty key list a conversation-looking _meta value names nothing.
    expect(sessionKeyOf(mcp("s1"), undefined, { conversationId: "conv-1" }, l).key).toEqual(KEY);
  });

  it("the name wins; a conversation id gives c-<hash>; none gives default", () => {
    const l = live();
    expect(sessionKeyOf(mcp("s1"), "work", { conversationId: "conv-1" }, l)).toEqual({ key: { client: "local|claude-code", name: "work" } });
    expect(sessionKeyOf(mcp("s1"), undefined, { conversationId: "conv-1" }, l)).toEqual({ key: { client: "local|claude-code", name: `c-${sha8("conv-1")}` } });
    expect(sessionKeyOf(mcp("s2"), undefined, { progressToken: 1 }, l)).toEqual({ key: KEY });
    expect(sessionKeyOf(mcp("s3"), undefined, undefined, live())).toEqual({ key: KEY });
  });

  it("a second conversation on one connection gives the hint once per conversation", () => {
    const l = live();
    const s = mcp("s1");
    const hint = (conv: string): string | undefined => sessionKeyOf(s, undefined, { conversationId: conv }, l).hint;
    expect(hint("conv-1")).toBeUndefined();
    expect(hint("conv-2")).toMatch(/^Other conversations or connections may share this browser session's tabs: pass a session name \(session: "w-[0-9a-f]{6}"\)\.$/);
    expect(hint("conv-2")).toBeUndefined();
    expect(hint("conv-1")).toMatch(/^Other conversations/);
    expect(hint("conv-1")).toBeUndefined();
    // A given name never gets it.
    expect(sessionKeyOf(s, "mine", { conversationId: "conv-3" }, l).hint).toBeUndefined();
  });

  it("a second live connection of the same client on default gives the hint once", () => {
    const l = live();
    expect(sessionKeyOf(mcp("s1"), undefined, undefined, l).hint).toBeUndefined();
    expect(sessionKeyOf(mcp("s2"), undefined, undefined, l).hint).toMatch(/^Other conversations/);
    expect(sessionKeyOf(mcp("s2"), undefined, undefined, l).hint).toBeUndefined();
    // Another client's default is another browser session: nothing shared.
    expect(sessionKeyOf(mcp("s3", "codex"), undefined, undefined, l).hint).toBeUndefined();
    // Past 30 minutes the earlier use no longer counts.
    const t0 = Date.now();
    const l2 = live();
    expect(sessionKeyOf(mcp("a"), undefined, undefined, l2, t0).hint).toBeUndefined();
    expect(sessionKeyOf(mcp("b"), undefined, undefined, l2, t0 + 30 * 60_000 + 1).hint).toBeUndefined();
  });

  it("a shared-connection client gets the hint once per connection", () => {
    const l = new LiveUse();
    const s = mcp("d1", "local-agent-mode-sonbal");
    expect(sessionKeyOf(s, undefined, undefined, l).hint).toMatch(/^Other conversations/);
    expect(sessionKeyOf(s, undefined, undefined, l).hint).toBeUndefined();
    expect(sessionKeyOf(mcp("d2", "claude-ai"), undefined, undefined, l).hint).toMatch(/^Other conversations/);
  });
});

describe("runBrowserCall: the envelope", () => {
  it("the envelope carries browser, condensed events, open dialogs (frame from frameUrl) and hints; notes appear once", async () => {
    const { ts, tab } = await withTab();
    const s = ts.session;
    s.addNote("The dedicated window opened in front of your windows.");
    // A dialog that stays open: the session asks for alerts, and it opened before the call (no call to hand it to).
    s.dialogs.setSessionPolicy({ alert: "ask" });
    backend.emit({ kind: "cdp", tabId: tab, method: "Page.javascriptDialogOpening", params: { url: "https://work.example/frame", message: "Hello", type: "alert", hasBrowserHandler: false, defaultPrompt: "" } });
    impls.bt_line = async (x) => {
      x.ts.session.report("popup.blocked", { tabId: tab, url: "https://ads.example/pop", userGesture: false });
      return { data: { done: true }, hints: ["the tool's own hint"], note: "a note of the tool", images: [{ mime: "image/png", base64: "aGVsbG8=" }] };
    };
    const r = await toolset.call("bt_line", {}, ctx(mcp("s1")));
    const env = parsed(r);
    expect(env).toMatchObject({
      ok: true, data: { done: true }, browser: backend.label,
      browser_events: [{ popup_blocked: "https://ads.example/pop", in: `tab ${tab}`, user_gesture: false }],
      open_dialogs: [{ dialog_id: expect.any(String), tab, type: "alert", message: "Hello", frame: "https://work.example/frame" }],
      hints: [
        "The dedicated window opened in front of your windows.",
        "Pop-ups are blocked for ads.example: browser.popups is chrome_default.",
        "the tool's own hint",
      ],
      note: "a note of the tool",
    });
    expect(r.content[1]).toEqual({ type: "image", data: "aGVsbG8=", mimeType: "image/png" });
    // The note was given once; no events in the next answer means no browser_events at all.
    impls.bt_line = async () => ({ data: 1 });
    const next = await call("bt_line", { cmd: "again" });
    expect(next.hints).toEqual([]);
    expect(next).not.toHaveProperty("browser_events");
  });

  it("a site rule's recipes come as a hint once per session and host, after the tool's own hints (Task 22, P30)", async () => {
    core.webRules.add("tip_site", "id: tip_site\nmatch:\n  hosts: [work.example]\nbrowser:\n  recipes: Click the green button first.\n");
    const { ts, tab: work } = await withTab();
    const plain = (await ts.session.openTab("https://plain.example/")).tabId;
    impls.bt_tab = async () => ({ data: 1, hints: ["the tool's own hint"] });
    const tip = "Tips for work.example: Click the green button first.";
    expect((await call("bt_tab", { tab: work })).hints).toEqual(["the tool's own hint", tip]);
    expect((await call("bt_tab", { tab: work, cmd: "again" })).hints).toEqual(["the tool's own hint"]);
    expect((await call("bt_tab", { tab: plain })).hints).toEqual(["the tool's own hint"]);
    // Another browser session has its own once.
    const other = await tools.open({ client: "local|claude-code", name: "w-2" });
    await other.session.openTab("https://work.example/");
    expect((await call("bt_tab", { session: "w-2" })).hints).toEqual(["the tool's own hint", tip]);
  });

  it("an answer with no open dialog has no open_dialogs", async () => {
    await withTab();
    impls.bt_now = async () => ({ data: "x" });
    const env = await call("bt_now", {});
    expect(env).toMatchObject({ ok: true, data: "x", hints: [] });
    expect(env).not.toHaveProperty("open_dialogs");
  });

  it("needsTab resolves the current tab; a closed one gives way with a hint", async () => {
    const { ts, tab } = await withTab();
    const second = await ts.session.openTab("https://work.example/two");
    ts.use(second.tabId);
    ts.use(tab);
    impls.bt_tab = async (x) => ({ data: x.tab });
    expect(await call("bt_tab", { cmd: "one" })).toMatchObject({ ok: true, data: tab });
    await backend.closeTab(tab);
    backend.emit({ kind: "tab", what: "removed", tab: tabOf(tab) });
    await vi.waitFor(() => expect(ts.session.owns(tab)).toBe(false));
    const env = await call("bt_tab", { cmd: "two" });
    expect(env).toMatchObject({ ok: true, data: second.tabId, hints: [`tab ${tab} was closed; using tab ${second.tabId} (browser_tabs use <n> to choose)`] });
  });

  it("a second identical non-read call within 30 s carries call.same's hint and still runs", async () => {
    await withTab();
    impls.bt_line = async () => ({ data: "ran" });
    const first = await call("bt_line", { cmd: "click @e1" });
    expect(first).toMatchObject({ ok: true, hints: [] });
    const second = await call("bt_line", { cmd: "click @e1" });
    expect(ran.bt_line).toBe(2);
    expect(second.ok).toBe(true);
    // Given once, though both the runner and the toolset add it.
    expect(second.hints).toEqual([expect.stringMatching(/^The same call (?:ended \d+ s ago|is running) \(call_id call_[0-9a-f]{12}\)/)]);
  });

  it("bad common arguments are refused before anything runs", async () => {
    impls.bt_line = async () => ({ data: 1 });
    expect(await call("bt_line", { session: "no spaces" })).toMatchObject({ ok: false, cause: "bad_request", error: expect.stringContaining("session must be") });
    expect(await call("bt_line", { on_dialog: "code" })).toMatchObject({ ok: false, cause: "bad_request", error: expect.stringContaining("browser_run only") });
    expect(await call("bt_line", { on_dialog: { txt: "x" } })).toMatchObject({ ok: false, cause: "bad_request" });
    expect(await call("bt_line", { timeout_ms: 0 })).toMatchObject({ ok: false, cause: "bad_request", error: expect.stringContaining("timeout_ms") });
    expect(ran.bt_line).toBeUndefined();
  });
});

describe("runBrowserCall: a session kept from before a daemon restart", () => {
  it("a call that needs a session takes the kept one back instead of answering that there is none", async () => {
    register("bt_kept", { line: true, needsTab: true, whenMissing: () => { throw noSessionError("bt_kept"); } });
    impls.bt_kept = async (x) => ({ data: { tab: x.tab } });
    const { tab } = await withTab();
    // The daemon restarts: the browser and its tabs stay, the session's ownership is in kv.
    const kept = backend;
    await sessions.close();
    await cdpGate.close();
    const home = core.paths;
    await core.close();
    await setup(CONFIG, { home, backend: kept });
    await sessions.restore();
    register("bt_kept", { line: true, needsTab: true, whenMissing: () => { throw noSessionError("bt_kept"); } });
    const r = await call("bt_kept", {});
    expect(r.ok).toBe(true);
    expect(r.data).toEqual({ tab });
  });

  it("a session name that is not open is answered with those of the same app that are", async () => {
    await withTab();
    const open = tools.list()[0]!.session.key;
    register("bt_kept", { line: true, needsTab: true, whenMissing: () => { throw noSessionError("bt_kept"); } });
    impls.bt_kept = async () => ({ data: {} });
    const r = await call("bt_kept", { session: "other-name" });
    expect(r.ok).toBe(false);
    expect(String(r.error)).toContain('no browser session "other-name"');
    expect(String(r.next_steps)).toContain(`session: "${open.name}"`);
    expect(tools.list()).toHaveLength(1);
  });

  it("with nothing kept the call still answers that there is no session, and starts nothing", async () => {
    register("bt_kept", { line: true, needsTab: true, whenMissing: () => { throw noSessionError("bt_kept"); } });
    impls.bt_kept = async () => ({ data: {} });
    const r = await call("bt_kept", {});
    expect(r.ok).toBe(false);
    expect(String(r.error)).toMatch(/no browser session yet/);
    expect(tools.list()).toEqual([]);
  });
});

describe("runBrowserCall: needs_decision", () => {
  it("needs_decision answers now with call_id; the work's result comes as the late result", async () => {
    const { tab } = await withTab();
    const answered = gate();
    impls.bt_line = async (x) => {
      backend.emit({ kind: "cdp", tabId: tab, method: "Page.javascriptDialogOpening", params: { url: "https://work.example/", message: "Pay now?", type: "confirm", hasBrowserHandler: false, defaultPrompt: "" } });
      await answered.p;
      return { data: `paid after ${x.ts.session.dialogs.open().length} open` };
    };
    const s1 = mcp("s1");
    const env = await call("bt_line", { on_dialog: "ask" }, s1);
    expect(env).toMatchObject({
      ok: false, cause: "needs_decision", call_id: expect.stringMatching(/^call_[0-9a-f]{12}$/),
      dialog: { dialog_id: expect.any(String), tab, type: "confirm", message: "Pay now?", frame: "https://work.example/" },
      browser_events: [{ dialog: "confirm", message: "Pay now?", tab }],
      ask_timeout_s: 60, next_steps: ["browser_dialog answer {dialog_id, accept}"],
    });
    const ts = tools.get(KEY)!;
    await ts.session.dialogs.answer((env.dialog as { dialog_id: string }).dialog_id, { accept: true });
    answered.open();
    await vi.waitFor(() => { expect(toolset.calls.get(String(env.call_id))?.finished).toBeDefined(); });
    const next = await call("bt_now", {}, s1);
    expect(next.late_results).toEqual([expect.objectContaining({ call_id: env.call_id, tool: "bt_line", ok: true, summary: expect.stringContaining("paid after 0 open") })]);
  });

  it("without a call handle (the CLI) needs_decision is the answer and the work goes on in the line", async () => {
    const { ts, tab } = await withTab();
    const answered = gate();
    let finished = false;
    const env = await runBrowserCall(core, ctx(mcp("cli")), { on_dialog: "ask", session: "default" }, { label: "cli", line: true, needsTab: false }, async () => {
      backend.emit({ kind: "cdp", tabId: tab, method: "Page.javascriptDialogOpening", params: { url: "https://work.example/", message: "Sure?", type: "confirm", hasBrowserHandler: false, defaultPrompt: "" } });
      await answered.p;
      finished = true;
      return { data: 1 };
    });
    expect(env).toMatchObject({ ok: false, cause: "needs_decision", dialog: { type: "confirm", message: "Sure?" } });
    // timeout_ms bounds the call when the tool gives no limit of its own (30 s by default).
    expect(ts.queue.status().running).toMatchObject({ label: "cli", limit_ms: 30_000 });
    answered.open();
    await vi.waitFor(() => { expect(finished).toBe(true); });
  });
});

describe("runBrowserCall: failures", () => {
  it("a failure carries steps_started and browser_events; an unknown error is engine_failed", async () => {
    const { tab } = await withTab();
    backend.answer("Runtime.evaluate", () => ({ result: { value: "visible" } }));
    impls.bt_tab = async (x) => {
      await x.ts.session.command(x.tab!, "Page.navigate", { url: "https://work.example/a" });
      x.ts.session.report("navigation", { tabId: x.tab, url: "https://work.example/a" });
      throw new Error("socket hang up");
    };
    const env = await call("bt_tab", {});
    expect(env).toMatchObject({
      ok: false, cause: "engine_failed", error: "socket hang up", retry: true,
      steps_started: [{ what: "navigate https://work.example/a", at: expect.any(Number) }],
      browser_events: [{ navigation: "https://work.example/a", tab }],
    });
  });

  it("a SonbalError keeps its cause and next steps, a CdpError maps by data.cause; neither is engine_failed", async () => {
    await withTab();
    impls.bt_line = async () => { throw new SonbalError("tab_not_owned", "tab 9 is not held", { next_steps: ["browser_tabs take 9 force"] }); };
    expect(await call("bt_line", {})).toMatchObject({ ok: false, cause: "tab_not_owned", next_steps: ["browser_tabs take 9 force"], steps_started: [], browser_events: [] });
    impls.bt_line = async () => { throw new CdpError(SERVER_ERROR, "refused", { cause: "blocked_by_policy" }); };
    const env = await call("bt_line", { cmd: "x" });
    expect(env).toMatchObject({ ok: false, cause: "blocked_by_policy", error: "refused", steps_started: [], browser_events: [] });
    expect(env).not.toHaveProperty("visibility_state");
    // A CdpError without a cause is the browser's answer to a command of Sonbal's own, mapped by its meaning (I4): no
    // engine ran, so it is never engine_failed, has no retry and no visibility probe.
    impls.bt_line = async () => { throw new CdpError(SERVER_ERROR, "Target closed"); };
    const gone = await call("bt_line", { cmd: "y" });
    expect(gone).toMatchObject({ ok: false, cause: "unreachable", error: "Target closed" });
    expect(gone).not.toHaveProperty("retry");
    expect(gone).not.toHaveProperty("visibility_state");
    impls.bt_line = async () => { throw new CdpError(-32602, "Invalid parameters"); };
    expect(await call("bt_line", { cmd: "z" })).toMatchObject({ ok: false, cause: "bad_request", error: "Invalid parameters" });
  });

  it("a CdpError naming a tab the session no longer holds is tab_not_owned (I4)", async () => {
    const { tab } = await withTab();
    impls.bt_tab = async (x) => {
      await x.ts.session.release(x.tab!);
      throw new CdpError(-32602, "No target with given id found");
    };
    const r = await call("bt_tab", { tab });
    expect(r).toMatchObject({ ok: false, cause: "tab_not_owned", error: "No target with given id found" });
    expect(r.next_steps).toEqual([expect.stringContaining("browser_tabs list")]);
  });

  it("the tool's own argument check runs before anything is opened: a bad argument opens no session (I1)", async () => {
    let checked = 0;
    toolset.register({
      name: "bt_checked", description: "bt_checked", readOnly: false, input: { ...BROWSER_COMMON_INPUT, cmd: { type: "string" } },
      handler: (a, t) => runBrowserCall(core, t, a, {
        label: "bt_checked", line: true, needsTab: false,
        check: () => { checked++; if (a.cmd !== "ok") throw new SonbalError("bad_request", "cmd must be ok; nothing was done."); },
      }, async () => ({ data: "ran" })),
    });
    const r = await call("bt_checked", { cmd: "no" });
    expect(r).toMatchObject({ ok: false, cause: "bad_request", error: "cmd must be ok; nothing was done." });
    expect(tools.get(KEY)).toBeUndefined();
    expect(await call("bt_checked", { cmd: "ok" })).toMatchObject({ ok: true, data: "ran" });
    expect(checked).toBe(2);
  });

  it("a call waiting in line when its session ends answers not_executed; its fn never runs (P11)", async () => {
    const { ts } = await withTab();
    const hold = gate();
    const first = runBrowserCall(core, ctx(mcp("s1"), { call: stubCall() }), {}, { label: "first", line: true, needsTab: false }, async () => { await hold.p; return { data: 1 }; });
    await vi.waitFor(() => { expect(ts.queue.status().running).toMatchObject({ label: "first" }); });
    let secondRan = false;
    const second = runBrowserCall(core, ctx(mcp("s1"), { call: stubCall() }), {}, { label: "second", line: true, needsTab: false }, async () => { secondRan = true; return { data: 2 }; });
    await vi.waitFor(() => { expect(ts.queue.status().queued).toHaveLength(1); });
    const ending = ts.session.end();
    expect(await second).toMatchObject({
      ok: false, cause: "not_executed", error: "browser session default ended before the call started; nothing was done.", steps_started: [],
    });
    expect(secondRan).toBe(false);
    hold.open();
    await first;
    await ending;
  });

  it("engine_failed on a hidden tab carries visibility_state hidden, browser_tabs show <tab> and the R2 sentence; on a visible tab only visibility_state and the reset and status steps", async () => {
    const { tab } = await withTab();
    impls.bt_tab = async () => { throw new Error("click timed out"); };
    backend.answer("Runtime.evaluate", () => ({ result: { value: "hidden" } }));
    const hidden = await call("bt_tab", {});
    expect(hidden).toMatchObject({ ok: false, cause: "engine_failed", visibility_state: "hidden", retry: true, hints: [HIDDEN_NOTE] });
    expect(hidden.next_steps).toEqual([
      expect.stringContaining("browser_tabs reset"), expect.stringContaining("browser_tabs status"), expect.stringContaining(`browser_tabs show ${tab}`),
    ]);
    // The visibility probe ran inside the call (the autofill guard's evaluate is another one): before the line turned focus emulation off.
    const order = backend.sent.filter((x) => (x.method === "Runtime.evaluate" && (x.params as { expression?: string }).expression !== AUTOFILL_PROBE) || (x.method === "Emulation.setFocusEmulationEnabled" && (x.params as { enabled?: boolean }).enabled === false));
    expect(order.map((x) => x.method)).toEqual(["Runtime.evaluate", "Emulation.setFocusEmulationEnabled"]);
    backend.answer("Runtime.evaluate", () => ({ result: { value: "visible" } }));
    const visible = await call("bt_tab", { cmd: "again" });
    expect(visible).toMatchObject({ ok: false, cause: "engine_failed", visibility_state: "visible" });
    expect(visible.next_steps).toEqual([expect.stringContaining("browser_tabs reset"), expect.stringContaining("browser_tabs status")]);
    expect(visible).not.toHaveProperty("hints");
    expect(JSON.stringify(visible)).not.toContain("covered or minimized");
  });

  it("an engine failure that says retrying will not help keeps retry false", async () => {
    await withTab();
    impls.bt_tab = async () => { throw new SonbalError("engine_failed", "the agent-browser binary does not match the pinned hash", { retry: false }); };
    backend.answer("Runtime.evaluate", () => ({ result: { value: "visible" } }));
    expect(await call("bt_tab", {})).toMatchObject({ ok: false, cause: "engine_failed", retry: false, visibility_state: "visible" });
  });
});

describe("runBrowserCall: a busy session (Review Focus 2)", () => {
  it("a long call holds session A's line: A's next call answers not_executed after its 20 s wait and never runs; line: false and session B run at once", async () => {
    await withTab();
    const hold = gate();
    let longRan = false;
    const opt = (label: string, line = true): BrowserCallOptions => ({ label, line, needsTab: false });
    // The long call (a 70 s browser_run in the spec's case): it holds the line until released.
    const long = runBrowserCall(core, ctx(mcp("s1"), { call: stubCall() }), {}, opt("browser_run"), async () => { longRan = true; await hold.p; return { data: "long" }; });
    await vi.waitFor(() => { expect(longRan).toBe(true); });
    // Its wait budget is 20 s, 19.9 of which are spent already: it leaves the line 0.1 s later.
    let waitedRan = false;
    const waited = await runBrowserCall(core, ctx(mcp("s1"), { call: stubCall(19_900) }), {}, opt("browser_shot"), async () => { waitedRan = true; return { data: "shot" }; });
    expect(waited).toMatchObject({ ok: false, cause: "not_executed", error: "browser session default was busy for 20 s; nothing was done." });
    expect(waitedRan).toBe(false);
    // An at-once action of A answers while the line is held.
    const now = await runBrowserCall(core, ctx(mcp("s1"), { call: stubCall() }), {}, opt("browser_tabs status", false), async (x) => ({ data: x.ts.queue.status().running?.label }));
    expect(now).toMatchObject({ ok: true, data: "browser_run" });
    // Session B has its own line.
    const other = await runBrowserCall(core, ctx(mcp("s1"), { call: stubCall() }), { session: "other" }, opt("browser_shot"), async () => ({ data: "b ran" }));
    expect(other).toMatchObject({ ok: true, data: "b ran" });
    hold.open();
    expect(await long).toMatchObject({ ok: true, data: "long" });
  });

  it("a call whose session ends while it runs has its answer rendered masked; the values go after it (B3 M6)", async () => {
    const held = "typed-value-for-m6-test";
    impls.bt_line = async (x) => {
      x.ts.secrets.hold(held, "entered");
      await x.ts.session.end();
      return { data: `the page said ${held}` };
    };
    const out = await call("bt_line", {});
    expect(JSON.stringify(out)).not.toContain(held);
    expect(JSON.stringify(out)).toContain("the page said ***");
    // Rendered: the session's hold is let go.
    expect(core.redactor.redact(held)).toBe(held);
  });

  it("a hub job's start limit (startBy) bounds the session's open: still opening then is not_executed, and the open goes on (B5 M4)", async () => {
    const real = tools.open.bind(tools);
    const slow = gate();
    tools.open = async (k, c) => { await slow.p; return real(k, c); };
    let workRan = false;
    const out = await runBrowserCall(core, ctx(mcp("s1"), { call: stubCall(), startBy: Date.now() + 50 }), {}, { label: "bt", line: true, needsTab: false }, async () => { workRan = true; return { data: "ran" }; });
    expect(out).toMatchObject({ ok: false, cause: "not_executed" });
    expect(String(out.error)).toMatch(/still starting after \d+ s, so the call did not start; nothing was done/);
    expect(workRan).toBe(false);
    // The open was not cut off: once it is done the session is there for the next call.
    slow.open();
    await vi.waitFor(() => expect(tools.get(KEY)).toBeDefined());
    tools.open = real;
    // Local calls have no start limit.
    expect(await runBrowserCall(core, ctx(mcp("s1")), {}, { label: "bt", line: true, needsTab: false }, async () => ({ data: "ran" }))).toMatchObject({ ok: true, data: "ran" });
  });

  it("the call's limit is the tool's limitMs, else timeout_ms; the deadline counts from the start of the work", async () => {
    const { ts } = await withTab();
    const limits: (number | undefined)[] = [];
    const seen = async (x: BrowserCallCtx): Promise<BrowserResult> => { limits.push(ts.queue.status().running?.limit_ms); return { data: x.deadline - Date.now() }; };
    const a = await runBrowserCall(core, ctx(mcp("s1")), { timeout_ms: 5000 }, { label: "a", line: true, needsTab: false }, seen);
    const b = await runBrowserCall(core, ctx(mcp("s1")), { timeout_ms: 5000 }, { label: "b", line: true, needsTab: false, limitMs: 3 * 5000 }, seen);
    expect(limits).toEqual([5000, 15_000]);
    expect(a.data as number).toBeGreaterThan(4000);
    expect(b.data as number).toBeGreaterThan(14_000);
  });
});

describe("runBrowserCall: the audit detail", () => {
  const records = (): Record<string, unknown>[] => readAll(core.paths.audit).split("\n").filter((l) => l.trim() !== "").map((l) => JSON.parse(l) as Record<string, unknown>);

  it("the audit record has the tab address, the command as given and the condensed events, redacted", async () => {
    const { tab } = await withTab();
    impls.bt_tab = async (x) => {
      x.ts.session.report("navigation", { tabId: x.tab, url: `https://work.example/?k=${SECRET}` });
      return { data: { typed: SECRET } };
    };
    const env = await call("bt_tab", { cmd: `fill @e1 "${SECRET}"`, tab });
    expect(env.ok).toBe(true);
    const rec = records().find((r) => r.tool === "bt_tab")!;
    expect(rec.request).toEqual({ method: "bt_tab", url: "https://work.example/" });
    const body = rec.body as { sent: Record<string, unknown>; received: { summary: string; browser_events: Record<string, unknown>[] } };
    // Exactly the arguments as given: no default is added (timeout_ms has none in the schema).
    expect(body.sent).toEqual({ cmd: expect.stringMatching(/^fill @e1 "\*+/), tab });
    expect(body.received.browser_events).toEqual([{ navigation: expect.stringMatching(/^https:\/\/work\.example\/\?k=\*+/), tab }]);
    expect(body.received.summary).toContain("typed");
    expect(readAll(core.paths.audit)).not.toContain(SECRET);
  });

  it("with audit.writes summary the record keeps the request but no body", async () => {
    writeFileSync(core.paths.config, "browser:\n  popups: chrome_default\naudit:\n  writes: summary\n");
    core.config.reload();
    const { tab } = await withTab();
    impls.bt_tab = async () => ({ data: "x" });
    await call("bt_tab", { cmd: "click @e2", tab });
    const rec = records().find((r) => r.tool === "bt_tab")!;
    expect(rec.request).toEqual({ method: "bt_tab", url: "https://work.example/" });
    expect(rec).not.toHaveProperty("body");
    expect(readFileSync(core.paths.config, "utf8")).toContain("summary");
  });

  it("a failure is audited with its cause and summary", async () => {
    await withTab();
    impls.bt_line = async () => { throw new SonbalError("tab_not_owned", "tab 9 is not held"); };
    await call("bt_line", { cmd: "click" });
    const rec = records().find((r) => r.tool === "bt_line")!;
    expect(rec.result).toMatchObject({ ok: false, cause: "tab_not_owned" });
    expect((rec.body as { received: { summary: string } }).received.summary).toBe("tab_not_owned: tab 9 is not held");
    expect(rec.request).toEqual({ method: "bt_line", url: "" });
  });
});
