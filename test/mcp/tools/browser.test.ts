// browser (B2 Task 17, design 5 7.1): agent-browser command lines, one (`cmd`) or a list (`cmds`, at most 50, stopping at
// the first failure); every line is parsed before anything runs; the commands the daemon takes itself (screenshot,
// download, dialog, open, eval, tab) never reach the engine; a long text output is paged like a document. The engine is
// test/fixtures/fake-agent-browser.mjs run by node, on the session's real engine alias of a real CDP gate; the browser is
// a FakeBackend.
import { spawn } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Clock } from "../../../src/core/types.js";
import { Session } from "../../../src/mcp/session.js";
import { Toolset, type ToolCtx } from "../../../src/mcp/toolset.js";
import { registerCoreTools } from "../../../src/mcp/tools/index.js";
import { BROWSER_COMMON_INPUT } from "../../../src/mcp/tools/browser/common.js";
import { VERSION } from "../../../src/version.js";
import { makeControl } from "../../../src/web/control/diagnose.js";
import { agentBrowserOf, type AbSpawn } from "../../../src/web/control/engines/agent-browser.js";
import { CdpGate } from "../../../src/web/control/gate.js";
import { CHALLENGE_STEP } from "../../../src/web/control/navigate.js";
import type { SessionKey } from "../../../src/web/control/session.js";
import { ControlSessions } from "../../../src/web/control/sessions.js";
import { ToolSessions, type ToolSession } from "../../../src/web/control/tool-session.js";
import { FakeBackend, tabOf } from "../../helpers/fake-backend.js";
import { readAll, testCore } from "../../helpers/test-core.js";
import { tmpDir } from "../../helpers/tmp-dir.js";

type Core = Awaited<ReturnType<typeof testCore>>;
type Step = { stdout?: string | object; stderr?: string; code?: number; delayMs?: number; hang?: true };

const FAKE = fileURLToPath(new URL("../../fixtures/fake-agent-browser.mjs", import.meta.url));
const clock: Clock = { now: () => Date.now(), sleep: (ms) => new Promise((r) => setTimeout(r, ms)) };
const links = { secretUrl: () => "fake", open: async () => true, adminUrl: () => "fake", approvalUrl: () => "fake" };
const KEY: SessionKey = { client: "local|claude-code", name: "default" };
const OK = (data: object = {}): Step => ({ stdout: { success: true, data, error: null } });
const FAIL = (error: string): Step => ({ stdout: { success: false, data: null, error }, code: 1 });
const mcp = (id: string, client = "claude-code"): Session => new Session({ id, client, route: "local", capabilities: {} });
const parsed = (r: CallToolResult): Record<string, unknown> => JSON.parse((r.content[0] as { text: string }).text) as Record<string, unknown>;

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
/** How often a session asked for a backend (a browser start, when the extension is away). */
let picks = 0;
/** Runs after the fake engine's process for a verb exits (the page's reaction to a click, say). */
let afterVerb: Record<string, () => void> = {};
/** The answer of Runtime.evaluate for an expression a test names (eval); anything else is the page probe or the dpr. */
let evaluated: (expression: string) => unknown = () => undefined;
/** What the page shows to navigateTab's probe (title, text, url). */
let shows: () => { title: string; text: string; url?: string } = () => ({ title: "Work", text: "Hello", url: "https://work.example/" });

function serve(): void {
  backend.answer("Page.navigate", (tabId, _sid, params) => {
    const url = (params as { url: string }).url;
    backend.emit({ kind: "cdp", tabId, method: "Page.lifecycleEvent", params: { name: "load", loaderId: "L1" } });
    const t = backend.tabList.find((x) => x.tabId === tabId);
    if (t) t.url = url;
    return { frameId: `T${tabId}`, loaderId: "L1" };
  });
  backend.answer("Runtime.evaluate", (_tab, _sid, params) => {
    const expression = String((params as { expression?: string }).expression ?? "");
    const mine = evaluated(expression);
    if (mine !== undefined) return mine;
    if (expression.includes("devicePixelRatio")) return { result: { type: "number", value: 1 } };
    const v = shows();
    return { result: { type: "object", value: { title: v.title, url: v.url ?? "https://work.example/", text: v.text, length: v.text.length } } };
  });
  backend.answer("Page.getLayoutMetrics", () => ({
    cssVisualViewport: { pageX: 0, pageY: 0, clientWidth: 1280, clientHeight: 900, scale: 1 },
    cssLayoutViewport: { pageX: 0, pageY: 0, clientWidth: 1280, clientHeight: 900 },
    cssContentSize: { x: 0, y: 0, width: 1280, height: 900 },
  }));
  backend.answer("Page.captureScreenshot", () => ({ data: png(1280, 900).toString("base64") }));
}

beforeEach(async () => {
  backend = new FakeBackend();
  backend.tabList.push(tabOf(5, { windowId: 7, url: "https://user.example/", title: "User page" }));
  core = await testCore({ clock, config: "browser:\n  dialogs:\n    ask_timeout_ms: 1500\n" });
  picks = 0;
  sessions = new ControlSessions(core, () => { picks++; return backend; });
  cdpGate = new CdpGate(core, (s) => sessions.bySecret(s));
  await cdpGate.listen();
  const control = makeControl(core, cdpGate, sessions);
  core.control = control;
  toolset = new Toolset(core);
  registerCoreTools(toolset, core, links, { pid: 1, version: VERSION, started: 0, sessions: () => [] });
  tools = new ToolSessions(control, { queue: core.queue, unreceived: (k) => toolset.calls.unreceived(k), core });
  core.browserTools = tools;
  scratch = tmpDir("browser-tool-");
  afterVerb = {};
  evaluated = () => undefined;
  shows = () => ({ title: "Work", text: "Hello", url: "https://work.example/" });
  serve();
  toolset.register({ name: "bt_now", description: "bt_now", readOnly: true, input: {}, handler: async () => ({ ok: true, data: "now" }) });
});
afterEach(async () => {
  await sessions.close();
  await cdpGate.close();
  await core.close();
});

const logFile = (): string => join(scratch, "calls.jsonl");
const setScript = (script: Record<string, Step[]>): void => {
  writeFileSync(join(scratch, "script.json"), JSON.stringify(script));
  writeFileSync(join(scratch, "script.json.used"), "{}");
};
/** What the fake engine was run with, in order. */
const runs = (): { argv: string[]; verb: string }[] =>
  (existsSync(logFile()) ? readFileSync(logFile(), "utf8").trim().split("\n").filter(Boolean) : []).map((l) => JSON.parse(l) as { argv: string[]; verb: string });
const verbs = (): string[] => runs().map((c) => c.verb);
/** The fake engine under node in place of the binary; `afterVerb` runs when a verb's process exits. */
const spawnFake: AbSpawn = (_file, args, options) => {
  const child = spawn(process.execPath, [FAKE, ...args], { ...options, env: { ...options.env, FAKE_AB_LOG: logFile(), FAKE_AB_SCRIPT: join(scratch, "script.json") } });
  const at = args.indexOf("--idle-timeout");
  const verb = at >= 0 ? args[at + 2] : undefined;
  child.once("exit", () => { if (verb !== undefined) afterVerb[verb]?.(); });
  return child;
};
const bin = async (): Promise<{ bin: string; version: string; pinned: boolean }> => ({ bin: "agent-browser-under-test", version: "0.44.0", pinned: true });

/** The default tool session with one opened tab (current) and the fake engine registered. */
async function withTab(): Promise<{ ts: ToolSession; tab: number }> {
  const ts = await tools.open(KEY);
  const tab = await ts.session.openTab("https://work.example/");
  ts.use(tab.tabId);
  agentBrowserOf(ts, core, { bin, spawn: spawnFake });
  backend.sent.length = 0;
  return { ts, tab: tab.tabId };
}

const ctx = (session: Session, o: Partial<ToolCtx> = {}): ToolCtx => ({ session, requestId: 1, resent: false, ...o });
const raw = (args: Record<string, unknown>, s: Session = mcp("s1"), name = "browser"): Promise<CallToolResult> => toolset.call(name, args, ctx(s));
const call = async (args: Record<string, unknown>, s: Session = mcp("s1"), name = "browser"): Promise<Record<string, unknown>> => parsed(await raw(args, s, name));
const dataOf = (r: Record<string, unknown>): Record<string, any> => r.data as Record<string, any>;

describe("browser: the tool", () => {
  it("is registered, not read-only, with the common input and the view options it takes", () => {
    const t = toolset.list(mcp("s1")).find((x) => x.name === "browser") as { name: string; inputSchema: { properties: Record<string, unknown> }; annotations?: { readOnlyHint?: boolean } } | undefined;
    expect(t).toBeDefined();
    const props = Object.keys(t!.inputSchema.properties);
    expect(props).toEqual(expect.arrayContaining(["cmd", "cmds", ...Object.keys(BROWSER_COMMON_INPUT), "max_chars", "offset", "save"]));
    expect(props).not.toContain("where");
    expect(t!.annotations?.readOnlyHint).not.toBe(true);
  });

  it("one cmd answers {cmd, output} with the engine's data, on the session's current tab", async () => {
    const { ts, tab } = await withTab();
    setScript({ get: [OK({ title: "Work" })] });
    const r = await call({ cmd: "get title" });
    expect(r).toMatchObject({ ok: true, data: { cmd: "get title", output: { title: "Work" } } });
    const target = ts.session.ownedTabs().find((t) => t.tabId === tab)!.targetId;
    expect(verbs()).toEqual(["tab", "get"]);
    expect(runs()[0]!.argv.slice(-2)).toEqual(["tab", target]);
  });

  it("exactly one of cmd or cmds: both, neither, an empty list and a non-string line are bad_request, and nothing is opened", async () => {
    for (const a of [{}, { cmd: "get title", cmds: ["get url"] }, { cmds: [] }, { cmds: ["get title", 3] }, { cmd: "" }]) {
      expect(await call(a)).toMatchObject({ ok: false, cause: "bad_request" });
    }
    expect(tools.get(KEY)).toBeUndefined();
    expect(picks).toBe(0);
  });

  it("cmds of 3 stop at the failing second: ran 1, stopped_at 1, and the third is never spawned", async () => {
    await withTab();
    setScript({ get: [OK({ title: "Work" })], click: [FAIL("Unknown ref: e9")] });
    const r = await call({ cmds: ["get title", "click @e9", "get url"] });
    // The first failure fails the call (ok false), with what ran and the failed command's result.
    expect(r).toMatchObject({
      ok: false, cause: "upstream_error", error: "command 2 of 3 (click @e9) failed: Unknown ref: e9; the last one was not run",
      ran: 1, stopped_at: 1,
      results: [
        { i: 0, cmd: "get title", ok: true, output: { title: "Work" } },
        { i: 1, cmd: "click @e9", ok: false, error: "Unknown ref: e9", cause: "upstream_error" },
      ],
    });
    expect(verbs()).toEqual(["tab", "get", "click"]);
  });

  it("a failed cmds list keeps the images, hints and next steps of the commands before the failure", async () => {
    await withTab();
    setScript({ click: [FAIL("Unknown ref: e9")] });
    const res = await raw({ cmds: ["screenshot", "click @e9"] });
    const r = parsed(res);
    expect(r).toMatchObject({ ok: false, ran: 1, stopped_at: 1, results: [{ i: 0, cmd: "screenshot", ok: true, images: 1 }, { i: 1, ok: false }] });
    expect(res.content.filter((c) => c.type === "image")).toHaveLength(1);
    expect(JSON.stringify(r)).not.toContain("base64");
  });

  it("the last command failing says nothing was left out", async () => {
    await withTab();
    setScript({ get: [OK({ title: "Work" })], click: [FAIL("Unknown ref: e9")] });
    const r = await call({ cmds: ["get title", "click @e9"] });
    expect(r).toMatchObject({ ok: false, error: "command 2 of 2 (click @e9) failed: Unknown ref: e9", ran: 1, stopped_at: 1 });
  });

  it("a sequence stops at a browser step whose cmds stopped: the step after it (a send using its values) never runs", async () => {
    await withTab();
    setScript({ get: [OK({ title: "Work" })], click: [FAIL("Unknown ref: e9")] });
    let sent = 0;
    toolset.register({ name: "bt_send", description: "bt_send", readOnly: false, input: { v: { type: "string" } }, handler: async () => { sent++; return { ok: true, data: "sent" }; } });
    const r = await call({ calls: [
      { tool: "browser", args: { cmds: ["get title", "click @e9"] } },
      { tool: "bt_send", args: { v: "$0.data.results.0.output.title" } },
    ] }, mcp("s1"), "sequence");
    expect(r).toMatchObject({ ok: false, ran: 1, stopped_at: 0 });
    expect(sent).toBe(0);
    expect((r.data as Record<string, unknown>[])[1]).toMatchObject({ tool: "bt_send", cause: "not_executed" });
  });

  it("51 cmds → bad_request, nothing run", async () => {
    await withTab();
    const r = await call({ cmds: Array.from({ length: 51 }, () => "get title") });
    expect(r).toMatchObject({ ok: false, cause: "bad_request" });
    expect(String(r.error)).toContain("50");
    expect(runs()).toEqual([]);
    expect(backend.sent).toEqual([]);
  });

  it("a parse error in the last line sends nothing", async () => {
    await withTab();
    const r = await call({ cmds: ["get title", "click @e1", 'fill @e2 "unclosed'] });
    expect(r).toMatchObject({ ok: false, cause: "bad_request" });
    expect(String(r.error)).toMatch(/line 3: unclosed quote at column 10/);
    expect(runs()).toEqual([]);
    expect(backend.sent).toEqual([]);
  });

  it("a refused command anywhere (a global flag, batch, close, state, auth) sends nothing", async () => {
    await withTab();
    for (const line of ["get title --headed", 'batch "click @e1"', "close", "state save ./auth.json", "auth save me --password x"]) {
      const r = await call({ cmds: ["get title", line] });
      expect(r, line).toMatchObject({ ok: false, cause: "bad_request" });
      expect(String(r.error), line).toContain("line 2");
    }
    expect(runs()).toEqual([]);
  });

  it("screenshot returns an image block, not an engine call", async () => {
    const { tab } = await withTab();
    const res = await raw({ cmd: "screenshot" });
    const r = parsed(res);
    expect(r).toMatchObject({ ok: true, data: { cmd: "screenshot", output: { tab, width: 1280, height: 900, scale: 1, dpr: 1 } } });
    expect(res.content.filter((c) => c.type === "image")).toHaveLength(1);
    expect(backend.sent.map((c) => c.method)).toContain("Page.captureScreenshot");
    expect(runs()).toEqual([]);
  });

  it("download clicks, then waits, and returns the moved file", async () => {
    const { tab } = await withTab();
    const dir = tmpDir("downloads-");
    setScript({ click: [OK({ clicked: "@e4" })] });
    afterVerb.click = () => {
      setTimeout(() => {
        const path = join(dir, "report.csv");
        writeFileSync(path, "a,b;");
        backend.emit({ kind: "download", tabId: tab, id: "77", state: "started", url: "https://files.example/report.csv", name: "report.csv", mime: "text/csv" });
        backend.emit({ kind: "download", tabId: tab, id: "77", state: "done", url: "https://files.example/report.csv", name: "report.csv", mime: "text/csv", size: 4, path });
      }, 30);
    };
    const r = await call({ cmd: "download @e4" });
    const dest = join(core.paths.workspace, "report.csv");
    expect(r).toMatchObject({ ok: true, data: { cmd: "download @e4", output: { downloaded: { path: dest, name: "report.csv", size: 4, mime: "text/csv" } } } });
    expect(readFileSync(dest, "utf8")).toBe("a,b;");
    expect(verbs()).toEqual(["tab", "click"]);
    expect(runs()[1]!.argv.slice(-2)).toEqual(["click", "@e4"]);
  });

  it("download with no download coming fails at timeout_ms, naming the tab", async () => {
    const { tab } = await withTab();
    setScript({ get: [OK({ title: "Work" })], click: [OK({ clicked: "@e4" })] });
    const start = Date.now();
    const r = await call({ cmds: ["get title", "download @e4"], timeout_ms: 4000 });
    // In cmds the command's own bound ends the wait (the call's limit is 2 x 4 s): it says which tab, and the list stops there.
    expect(r).toMatchObject({ ok: false, cause: "unreachable", ran: 1, stopped_at: 1 });
    expect((r.results as Record<string, unknown>[])[1]).toMatchObject({ ok: false, cause: "unreachable", error: expect.stringContaining(`tab ${tab}`) });
    expect(Date.now() - start).toBeLessThan(10_000);
  });

  it("eval of a throwing expression returns TypeError: … from exceptionDetails", async () => {
    await withTab();
    evaluated = (e) => (e === "null.x" ? {
      result: { type: "object", subtype: "error", description: "TypeError: Cannot read properties of null (reading 'x')\n    at <anonymous>:1:6" },
      exceptionDetails: { text: "Uncaught", exception: { type: "object", subtype: "error", description: "TypeError: Cannot read properties of null (reading 'x')\n    at <anonymous>:1:6" } },
    } : undefined);
    const r = await call({ cmd: "eval null.x" });
    expect(r).toMatchObject({ ok: false });
    expect(String(r.error)).toMatch(/^TypeError: Cannot read properties of null \(reading 'x'\)/);
    expect(String(r.error)).not.toContain("Uncaught");
    const sent = backend.sent.find((c) => c.method === "Runtime.evaluate" && (c.params as { expression: string }).expression === "null.x");
    expect(sent?.params).toMatchObject({ expression: "null.x", returnByValue: true, awaitPromise: true });
    expect(runs()).toEqual([]);
  });

  it("eval answers the value in Sonbal's shape", async () => {
    await withTab();
    evaluated = (e) => (e === "1 + 1" ? { result: { type: "number", value: 2 } } : undefined);
    expect(await call({ cmd: 'eval "1 + 1"' })).toMatchObject({ ok: true, data: { cmd: 'eval "1 + 1"', output: { result: 2 } } });
  });

  it("set viewport is Sonbal's own: Chrome gets it and no engine runs; reset takes it back; a bad size sends nothing", async () => {
    await withTab();
    const sent = (): unknown[] => backend.sent.filter((c) => c.method.startsWith("Emulation.") && !c.method.includes("Focus")).map((c) => [c.method.slice(10), c.params]);
    expect(await call({ cmd: "set viewport 390 844" })).toMatchObject({ ok: true, data: { output: { width: 390, height: 844 } } });
    expect(sent()).toEqual([["setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 0, mobile: false }]]);
    expect(await call({ cmd: "set viewport 390 844 3" })).toMatchObject({ ok: true, data: { output: { scale: 3 } } });
    expect(await call({ cmd: "set viewport reset" })).toMatchObject({ ok: true });
    expect(sent().slice(2)).toEqual([["clearDeviceMetricsOverride", {}], ["setTouchEmulationEnabled", { enabled: false }], ["setUserAgentOverride", { userAgent: "" }]]);
    backend.sent.length = 0;
    expect(await call({ cmd: "set viewport 390" })).toMatchObject({ ok: false, cause: "bad_request", error: expect.stringContaining("a width and a height") });
    expect(sent()).toEqual([]);
    expect(runs()).toEqual([]);
  });

  it("screenshot <selector> pictures that element alone, wherever the page is scrolled, and says a path is not written", async () => {
    await withTab();
    setScript({ get: [OK({ x: 10, y: -20, width: 50, height: 25 })] });
    backend.answer("Page.getLayoutMetrics", () => ({ cssVisualViewport: { pageX: 0, pageY: 300, clientWidth: 1280, clientHeight: 900 }, cssContentSize: { width: 1280, height: 3000 } }));
    const clips: unknown[] = [];
    backend.answer("Page.captureScreenshot", (_t, _s, p) => { clips.push((p as { clip?: unknown }).clip); return { data: png(50, 25).toString("base64") }; });
    const r = await call({ cmd: "screenshot #b out.png" });
    expect(r).toMatchObject({ ok: true, data: { output: { width: 50, height: 25 } } });
    expect(clips).toEqual([{ x: 10, y: 280, width: 50, height: 25, scale: 1 }]);
    expect((r.hints as string[]).join()).toContain("out.png was not written");
  });

  it("after frame <sel>, wait and eval go to the engine, which knows the frame; frame main or a new page ends that", async () => {
    await withTab();
    evaluated = () => ({ result: { type: "number", value: 1 } });
    setScript({ frame: [OK()], wait: [OK()], eval: [OK({ result: 7 })], reload: [OK()] });
    expect(await call({ cmds: ["frame #fr", "wait #in", "eval 1", "frame main", "eval 1", "frame #fr", "reload", "eval 1"] })).toMatchObject({ ok: true });
    expect(verbs().filter((v) => v !== "tab")).toEqual(["frame", "wait", "eval", "frame", "frame", "reload"]);
  });

  it("a snapshot comes without its refs map, which only repeats its text", async () => {
    await withTab();
    setScript({ snapshot: [OK({ origin: "o", refs: { e1: { role: "button", name: "Go" } }, removedRefs: [], snapshot: '- button "Go" [ref=e1]' })] });
    expect((await call({ cmd: "snapshot -i" })).data).toEqual({ cmd: "snapshot -i", output: { origin: "o", snapshot: '- button "Go" [ref=e1]' } });
  });

  it("a wait is read as it is meant, and one that ran out says what did not come and what is like it", async () => {
    await withTab();
    const asked: string[] = [];
    evaluated = (expression) => { asked.push(expression); return expression.includes("querySelectorAll(controls") ? { result: { type: "object", value: [{ text: "저장 중", kind: "div" }] } } : { result: { type: "boolean", value: false } }; };
    const r = await call({ cmd: "wait text 저장됨 --timeout 50" });
    expect(r).toMatchObject({ ok: false, error: expect.stringContaining('text "저장됨" did not come') });
    expect((r.next_steps as string[])[0]).toContain("저장 중");
    expect(asked[0]).toContain("저장됨");
  });

  it("a click that leads elsewhere waits for the new page and says where; one that does not adds nothing", async () => {
    const { ts, tab } = await withTab();
    const main = ts.session.ownedTabs().find((t) => t.tabId === tab)?.targetId;
    setScript({ click: [OK({ clicked: "@e1" }), OK({ clicked: "@e2" })] });
    const go = setInterval(() => {
      if (!verbs().includes("click")) return;
      clearInterval(go);
      backend.emit({ kind: "cdp", tabId: tab, method: "Page.frameRequestedNavigation", params: { frameId: main, url: "https://work.example/next", disposition: "currentTab" } });
      setTimeout(() => backend.emit({ kind: "cdp", tabId: tab, method: "Page.frameNavigated", params: { frame: { id: main, url: "https://work.example/next" } } }), 200);
    }, 5);
    expect((await call({ cmd: "click @e1" })).data).toMatchObject({ output: { clicked: "@e1", now_at: "https://work.example/next" } });
    expect((await call({ cmd: "click @e2" })).data).toEqual({ cmd: "click @e2", output: { clicked: "@e2" } });
  });

  it("a click in an app that only changes the address says where; one that lands on a bot check says so; a missed name points at the text", async () => {
    const { ts, tab } = await withTab();
    const main = ts.session.ownedTabs().find((t) => t.tabId === tab)?.targetId;
    setScript({ click: [OK({ clicked: "@e1" }), OK({ clicked: "@e2" })], find: [FAIL('70 elements have role "button", but none match name "삭제". Names seen: "닫기"')] });
    afterVerb.click = () => backend.emit({ kind: "cdp", tabId: tab, method: "Page.navigatedWithinDocument", params: { frameId: main, url: "https://work.example/item/3" } });
    const app = await call({ cmd: "click @e1" });
    expect(app).toMatchObject({ data: { output: { now_at: "https://work.example/item/3" } } });
    expect(app.hints).toEqual([]);
    shows = () => ({ title: "Just a moment...", text: "Verify you are human by completing the action below.", url: "https://work.example/search" });
    afterVerb.click = () => backend.emit({ kind: "cdp", tabId: tab, method: "Page.frameNavigated", params: { frame: { id: main, url: "https://work.example/search" } } });
    expect((await call({ cmd: "click @e2" })).hints).toEqual([expect.stringContaining("bot check")]);
    expect((await call({ cmd: 'find role button click --name "삭제"' })).next_steps).toEqual([expect.stringContaining('find text "삭제" click'), expect.any(String)]);
  });

  /** The page asks for a file as the click runs (what Chrome reports while the file window is held back). */
  const asksForFile = (tab: number, mode = "selectSingle"): void => {
    afterVerb.click = () => { if (backend.sent.some((x) => x.method === "Page.setInterceptFileChooserDialog" && (x.params as { enabled: boolean }).enabled)) backend.emit({ kind: "cdp", tabId: tab, method: "Page.fileChooserOpened", params: { mode, backendNodeId: 77, frameId: "F" } }); };
  };
  const intercepts = (): unknown[] => backend.sent.filter((x) => x.method === "Page.setInterceptFileChooserDialog").map((x) => (x.params as { enabled: boolean }).enabled);

  it("a click that asks for a file says so, opens no window, and leaves the tab's own clicks as they were", async () => {
    const { tab } = await withTab();
    asksForFile(tab);
    setScript({ click: [OK({ clicked: "#fb" })] });
    const r = await call({ cmd: "click \"#fb\"" });
    expect(r).toMatchObject({ ok: true, data: { output: { clicked: "#fb", file_window: "asked for, not opened" } } });
    expect((r.hints as string[]).join(" ")).toContain("upload");
    expect(intercepts()).toEqual([true, false]);
  });

  it("upload on a button gives the files to the field its click asks for; one that asks for none says so", async () => {
    const { tab } = await withTab();
    const file = join(scratch, "a.csv");
    writeFileSync(file, "x");
    asksForFile(tab);
    setScript({ upload: [FAIL("not_file_input: #fb is a button"), FAIL("not_file_input: #no is a button")], click: [OK({ clicked: "#fb" }), OK({ clicked: "#no" })] });
    expect(await call({ cmd: `upload "#fb" '${file}'` })).toMatchObject({ ok: true, data: { output: { selector: "#fb", uploaded: 1 } } });
    expect(backend.sent.find((x) => x.method === "DOM.setFileInputFiles")!.params).toMatchObject({ files: [file], backendNodeId: 77 });
    afterVerb = {};
    expect(await call({ cmd: `upload "#no" '${file}'` })).toMatchObject({ ok: false, error: expect.stringContaining("asked for no file") });
    expect(intercepts()).toEqual([true, false, true, false]);
  });

  it("scroll until runs in the page, goes on where a stretch ended, and says when the end does not show the text", async () => {
    await withTab();
    const states = [{ state: "more", steps: 3, idle: 400 }, { state: "found", steps: 2 }, { state: "end", steps: 6 }];
    const asked: string[] = [];
    evaluated = (e) => { if (!e.includes("endMs")) return undefined; asked.push(e); return { result: { type: "object", value: states.shift() } }; };
    expect(await call({ cmd: 'scroll until "Order 73"' })).toMatchObject({ ok: true, data: { output: { found: "Order 73", scrolls: 5 } } });
    expect(asked[1]).toContain(", 400, ");
    expect(await call({ cmd: "scroll until gone" })).toMatchObject({ ok: false, error: expect.stringContaining("scrolled to its end") });
    expect(verbs()).toEqual([]);
  });

  it("in a Google sheet typing goes key by key, and in its editors a Ctrl+Alt shortcut is followed by a Shift", async () => {
    const { tab } = await withTab();
    const { ts } = { ts: await tools.open(KEY) };
    const open = "https://docs.google.com/spreadsheets/create";
    backend.emit({ kind: "cdp", tabId: tab, method: "Page.frameNavigated", params: { frame: { id: "M", url: open } } });
    // The editor changed its address without a navigation: only the browser's list knows.
    backend.tabList.find((t) => t.tabId === tab)!.url = "https://docs.google.com/spreadsheets/d/1AbCdEfGhIjKlMnOpQrStUvWxYz/edit?gid=0#gid=0";
    expect(ts.session.owned().find((t) => t.tabId === tab)!.url).toBe(open);
    setScript({ press: [OK({ pressed: "Control+Alt+2" }), OK({ pressed: "Shift" }), OK({ pressed: "Enter" })] });
    expect(await call({ cmds: ["keyboard type \"배 3\"", "press Control+Alt+2", "press Enter"] })).toMatchObject({ ok: true, data: { ran: 3, results: [{ output: { typed: "배 3" } }, {}, {}] } });
    expect(backend.sent.filter((x) => x.method === "Input.dispatchKeyEvent" && (x.params as { type: string }).type === "keyDown").map((x) => (x.params as { text?: string }).text)).toEqual(["배", " ", "3"]);
    expect(runs().filter((x) => x.verb === "press").map((x) => x.argv.at(-1))).toEqual(["Control+Alt+2", "Shift", "Enter"]);
  });

  it("browser_read gives an open Google sheet as its CSV; an export that is a web page falls back to the page, and says so", async () => {
    const { tab } = await withTab();
    const page = "https://docs.google.com/spreadsheets/d/1AbCdEfGhIjKlMnOpQrStUvWxYz/edit?gid=5#gid=5";
    backend.emit({ kind: "cdp", tabId: tab, method: "Page.frameNavigated", params: { frame: { id: "M", url: page } } });
    backend.tabList.find((t) => t.tabId === tab)!.url = page;
    let mime = "text/csv";
    backend.answer("Network.loadNetworkResource", () => ({ resource: { success: true, httpStatusCode: 200, headers: { "content-type": mime }, stream: "S" } }));
    backend.answer("IO.read", () => ({ data: "a,b\r\n1,2", base64Encoded: false, eof: true }));
    const r = await call({}, mcp("s1"), "browser_read");
    expect(r).toMatchObject({ ok: true, data: "a,b\n1,2", format: "csv", final_url: page });
    expect(backend.sent.find((x) => x.method === "Network.loadNetworkResource")!.params).toMatchObject({ url: expect.stringContaining("/export?format=csv&gid=5") });
    mime = "text/html";
    const f = await call({}, mcp("s1"), "browser_read");
    if (f.ok === true) expect((f.notes as string[])[0]).toContain("export of the file could not be read");
    else expect(String(f.error)).not.toContain("export");
  });

  it("browser_read and browser_shot with a url open it in a new tab first, also without a session", async () => {
    for (const [tool, url] of [["browser_read", "http://127.0.0.1:9/a"], ["browser_shot", "http://127.0.0.1:9/b"]] as const) {
      const before = backend.tabList.length;
      await call({ url }, mcp(tool), tool);
      expect(backend.sent.filter((x) => x.method === "Page.navigate").map((x) => (x.params as { url: string }).url), tool).toContain(url);
      expect(backend.tabList.length, tool).toBe(before + 1);
      await call({ url }, mcp(tool), tool);   // the same address again: the tab it is open in
      expect(backend.tabList.length, tool).toBe(before + 1);
      const both = await call({ url, tab: 1 }, mcp(tool), tool);
      expect(both, `${tool}: the address wins over the tab`).not.toMatchObject({ cause: "bad_request" });
      expect(backend.tabList.length, tool).toBe(before + 1);
    }
  });

  it("a timeout over the most is taken as the most, with a hint", async () => {
    await withTab();
    const r = await call({ cmd: "get title", timeout_ms: 320_000 });
    expect(r).toMatchObject({ ok: true });
    expect((r.hints as string[])[0]).toContain("320000 was taken as 300000");
  });

  it("a find by text that found nothing names what is like it, without what the context filter takes out", async () => {
    await withTab();
    setScript({ find: [FAIL("No element found by text '변동성 카드'. Verify the selector, role, or name is correct and the element exists in the DOM.")] });
    evaluated = (e) => (e.includes('"변동성 카드"') ? { result: { type: "object", value: [{ text: "총선 변동성", kind: "a" }, { text: "변동성 비중", kind: "tab" }] } } : undefined);
    core.filter.textRules = () => [{ name: "정치", text: "선거", do: "remove" }] as never;
    core.filter.pieces = async ({ texts }) => ({ cuts: texts.map((t) => (t.includes("총선") ? [{ start: 0, end: t.length, rule: "정치" }] : [])) });
    const r = await call({ cmd: 'find text "변동성 카드" click' });
    expect(r).toMatchObject({ ok: false, cause: "upstream_error" });
    expect((r.next_steps as string[])[0]).toBe('Shown on the page and like it: tab "변동성 비중".');
  });

  it("open follows the bot-check rule (Task 9): it waits for the check to clear, never clicks, and no engine runs", async () => {
    const { tab } = await withTab();
    const start = Date.now();
    shows = () => (Date.now() - start < 1_500
      ? { title: "Just a moment...", text: "Checking your browser before accessing the site.", url: "https://work.example/shop" }
      : { title: "Shop", text: "Welcome to the shop", url: "https://work.example/shop" });
    const r = await call({ cmd: "open https://work.example/shop" });
    expect(r).toMatchObject({ ok: true, data: { cmd: "open https://work.example/shop", output: { tab, url: "https://work.example/shop", title: "Shop", challenge: "waited" } } });
    expect(backend.sent.find((c) => c.method === "Page.navigate")?.params).toEqual({ url: "https://work.example/shop" });
    expect(backend.sent.filter((c) => c.method.startsWith("Input."))).toEqual([]);
    expect(runs()).toEqual([]);
    expect(CHALLENGE_STEP).toBe("waiting for the bot check to clear (up to 30 s)");
  });

  it("open (goto) on an address that is a file answers the tab's download (waitDownload)", async () => {
    const { tab } = await withTab();
    const dir = tmpDir("downloads-");
    backend.answer("Page.navigate", (tabId, _sid, params) => {
      const url = (params as { url: string }).url;
      backend.emit({ kind: "cdp", tabId, method: "Page.downloadWillBegin", params: { frameId: `T${tabId}`, guid: "G1", url, suggestedFilename: "data.csv" } });
      setTimeout(() => {
        const path = join(dir, "data.csv");
        writeFileSync(path, "1,2");
        backend.emit({ kind: "download", tabId, id: "42", state: "started", url, name: "data.csv", mime: "text/csv" });
        backend.emit({ kind: "download", tabId, id: "42", state: "done", url, name: "data.csv", mime: "text/csv", size: 3, path });
      }, 20);
      return { frameId: `T${tabId}`, loaderId: "L1", errorText: "net::ERR_ABORTED" };
    });
    const r = await call({ cmd: "goto https://files.example/data.csv" });
    expect(r).toMatchObject({ ok: true, data: { output: { tab, download: { name: "data.csv", size: 3 } } }, note: "the address was a file, not a page" });
  });

  it("open on a session with no tab yet opens one (and starts the session)", async () => {
    const r = await call({ cmd: "open https://work.example/first" });
    expect(r).toMatchObject({ ok: true, data: { output: { tab: expect.any(Number), title: "Work" } } });
    expect(backend.sent.find((c) => c.method === "Page.navigate")?.params).toEqual({ url: "https://work.example/first" });
    const ts = tools.get(KEY)!;
    expect(ts.current()).toBe(dataOf(r).output.tab);
  });

  it("a command that needs a tab on a missing session starts no browser and says how to start one", async () => {
    const r = await call({ cmd: "snapshot -i" });
    expect(r).toMatchObject({ ok: false, cause: "bad_request", error: expect.stringContaining("no browser session") });
    expect(r.next_steps).toEqual([expect.stringContaining("browser_tabs new <url>")]);
    expect(tools.get(KEY)).toBeUndefined();
    expect(picks).toBe(0);
  });

  it("tab list, tab <n> and tab new use Sonbal's tab numbers and the session's current tab", async () => {
    const { ts, tab } = await withTab();
    const second = (await ts.session.openTab("https://work.example/two")).tabId;
    const r = await call({ cmds: ["tab list", `tab ${second}`] });
    expect(r.ok).toBe(true);
    const [list, sw] = dataOf(r).results as Record<string, any>[];
    expect((list!.output.tabs as { tab: number }[]).map((t) => t.tab).sort()).toEqual([tab, second].sort());
    expect(sw).toMatchObject({ ok: true, output: { tab: second, current: true } });
    expect(ts.current()).toBe(second);
    expect(await call({ cmd: "tab t1" })).toMatchObject({ ok: false, cause: "bad_request" });
    const made = await call({ cmd: "tab new https://work.example/three" });
    expect(made).toMatchObject({ ok: true, data: { output: { url: "https://work.example/" } } });
    expect(ts.current()).toBe(dataOf(made).output.tab);
    expect(runs()).toEqual([]);
  });

  it("a tab switch moves the next engine command to that tab", async () => {
    const { ts } = await withTab();
    const second = (await ts.session.openTab("https://work.example/two")).tabId;
    setScript({ get: [OK({ title: "Two" })] });
    const r = await call({ cmds: [`tab ${second}`, "get title"] });
    expect(r.ok).toBe(true);
    const target = ts.session.ownedTabs().find((t) => t.tabId === second)!.targetId;
    expect(runs().map((x) => x.argv.slice(-2))).toEqual([["tab", target], ["get", "title"]]);
  });

  it("upload with a relative path sends the engine its absolute workspace path (P15)", async () => {
    await withTab();
    writeFileSync(join(core.paths.workspace, "a.txt"), "x");
    setScript({ upload: [OK({ uploaded: ["a.txt"] })] });
    const r = await call({ cmd: "upload @e3 a.txt" });
    expect(r.ok).toBe(true);
    expect(runs().at(-1)!.argv.slice(-3)).toEqual(["upload", "@e3", join(core.paths.workspace, "a.txt")]);
  });

  it("pdf goes to the engine", async () => {
    await withTab();
    setScript({ pdf: [OK({ path: "page.pdf" })] });
    expect(await call({ cmd: "pdf page.pdf" })).toMatchObject({ ok: true });
    expect(verbs()).toEqual(["tab", "pdf"]);
  });

  it("an engine failure is engine_failed with the stderr tail and the tab's visibility, completed by the runner", async () => {
    await withTab();
    setScript({ get: [{ stdout: "", stderr: "boom: the daemon died\n", code: 3 }] });
    const r = await call({ cmd: "get title" });
    expect(r).toMatchObject({ ok: false, cause: "engine_failed", stderr_tail: ["boom: the daemon died"], visibility_state: expect.any(String) });
  });

  it("an engine failure in cmds fails the call with the results so far", async () => {
    await withTab();
    setScript({ get: [OK({ title: "Work" })], click: [{ stdout: "", stderr: "crash\n", code: 3 }] });
    const r = await call({ cmds: ["get title", "click @e1", "get url"] });
    expect(r).toMatchObject({ ok: false, cause: "engine_failed", ran: 1, stopped_at: 1, results: [{ i: 0, ok: true }, { i: 1, ok: false, cause: "engine_failed" }] });
    expect(verbs()).toEqual(["tab", "get", "click"]);
  });

  it("the context filter: a snapshot and an eval lose what fits a rule, a screenshot is painted over only while it is taken, the audit keeps it", async () => {
    const { tab } = await withTab();
    core.filter.textRules = () => [{ name: "정치", text: "선거", do: "remove" }] as never;
    core.filter.pieces = async ({ texts }) => ({ cuts: texts.map((t) => (t.includes("총선") ? [{ start: 0, end: t.length, rule: "정치" }] : [])) });
    setScript({ snapshot: [OK({ snapshot: '- link "총선 소식" [ref=e1]\n- link "요리" [ref=e2]' })] });
    const snap = await call({ cmd: "snapshot -i" });
    expect(dataOf(snap).output.snapshot).toBe('- link "요리" [ref=e2]');
    expect(JSON.stringify(snap)).not.toContain("총선");
    expect(readAll(core.paths.audit)).toContain("총선 소식");
    evaluated = (e) => (e.includes("titles") ? { result: { type: "object", value: ["총선 소식", "요리"] } } : undefined);
    expect(dataOf(await call({ cmd: "eval titles()" })).output).toEqual({ result: ["", "요리"] });
    const steps: string[] = [];
    backend.answer("Page.getFrameTree", () => ({ frameTree: { frame: { id: `T${tab}` } } }));
    evaluated = (e) => {
      if (!e.includes("__shotMask")) return undefined;
      const known = e.includes('"총선 소식"');
      steps.push(e.startsWith("(function") ? "install" : e.includes(".show(") ? "show" : known ? "hide" : "look");
      return { result: { value: e.includes(".hide(") && !known ? ["총선 소식"] : true } };
    };
    backend.answer("Page.captureScreenshot", () => { steps.push("capture"); return { data: png(1280, 900).toString("base64") }; });
    expect(await call({ cmd: "screenshot" })).toMatchObject({ ok: true });
    expect(steps).toEqual(["install", "look", "hide", "capture", "show"]);
  });

  it("a snapshot just under max_chars comes as text too, never as a cut string of escaped JSON", async () => {
    await withTab();
    const text = '- link "Item name" [ref=e1]\n'.repeat(110);
    setScript({ snapshot: [OK({ origin: "https://work.example/", refs: {}, snapshot: text })] });
    const r = await call({ cmd: "snapshot -i", max_chars: 3800 });
    expect(r.truncated).toBeUndefined();
    expect(text.startsWith((r.data as string).slice(0, 500))).toBe(true);
  });

  it("a 100,000-char snapshot is paged with next_offset, and the next part comes from call_result", async () => {
    await withTab();
    const para = "- generic [ref=e1]: lorem ipsum dolor sit amet\n";
    let text = "";
    while (text.length < 100_000) text += para;
    const refs = Object.fromEntries(Array.from({ length: 2000 }, (_, i) => [`e${i}`, { role: "generic", name: "lorem" }]));
    setScript({ snapshot: [OK({ origin: "https://work.example/", refs, snapshot: text })] });
    const s = mcp("s1");
    const first = await call({ cmd: "snapshot" }, s);
    expect(first.ok).toBe(true);
    expect(first.cmd).toBe("snapshot");
    const page = first.page as { offset: number; next_offset: number; total_chars: number; hint: string };
    expect(page).toMatchObject({ offset: 0, total_chars: text.length });
    expect(page.next_offset).toBeGreaterThan(0);
    expect(typeof first.data).toBe("string");
    expect(text.startsWith(first.data as string)).toBe(true);
    const id = /call_result \{"call_id": "(call_[0-9a-f]+)"/.exec(page.hint)?.[1];
    expect(id).toBeDefined();
    const next = await call({ call_id: id, offset: page.next_offset }, s, "call_result");
    expect(next.ok).toBe(true);
    expect((next.page as { offset: number }).offset).toBe(page.next_offset);
    expect(text.slice(page.next_offset).startsWith(next.data as string)).toBe(true);
    // The engine ran once: the next part is the kept answer, not a new snapshot.
    expect(verbs().filter((v) => v === "snapshot")).toHaveLength(1);
  });

  it("progress shows step 2/3: click @e12", async () => {
    const { ts } = await withTab();
    setScript({ get: [OK({ title: "Work" })], click: [{ ...OK({ clicked: "@e12" }), delayMs: 1_000 }] });
    const running = call({ cmds: ["get title", "click @e12", "get url"] });
    await vi.waitFor(() => { expect(ts.queue.status().running?.step).toBe("step 2/3: click @e12"); }, { timeout: 5_000 });
    expect((await running).ok).toBe(true);
  });

  it("timeout_ms 5000 with 3 cmds gives status a limit of 15 s", async () => {
    const { ts } = await withTab();
    setScript({ get: [{ ...OK({ title: "Work" }), delayMs: 800 }] });
    const running = call({ cmds: ["get title", "get title", "get title"], timeout_ms: 5000 });
    await vi.waitFor(() => { expect(ts.queue.status().running).toMatchObject({ label: "browser", limit_ms: 15_000 }); }, { timeout: 5_000 });
    expect((await running).ok).toBe(true);
  });

  it("each command is bounded by timeout_ms: a hanging engine command fails at its own bound", async () => {
    await withTab();
    setScript({ get: [{ hang: true }] });
    const start = Date.now();
    const r = await call({ cmds: ["get title", "get url"], timeout_ms: 1_000 });
    expect(r).toMatchObject({ ok: false, cause: "engine_failed" });
    // The bound is the command's 1000 ms less what resolving its tab took.
    expect(String(r.error)).toMatch(/did not answer within (?:9\d\d|1000) ms/);
    expect(Date.now() - start).toBeLessThan(5_000);
  });
});

describe("browser: dialogs", () => {
  /** An eval that opens a confirm in the page and returns once it is closed. */
  function confirmOnEval(tab: number, ts: ToolSession): void {
    evaluated = (e) => {
      if (e !== "confirm('Sure?')") return undefined;
      backend.emit({ kind: "cdp", tabId: tab, method: "Page.javascriptDialogOpening", params: { url: "https://work.example/", message: "Sure?", type: "confirm", hasBrowserHandler: false, defaultPrompt: "" } });
      return (async () => {
        while (ts.session.dialogs.open().length > 0) await new Promise((r) => setTimeout(r, 10));
        const closed = ts.session.events.since(0).filter((x) => x.kind === "dialog.closed").at(-1);
        return { result: { type: "boolean", value: closed?.result === true } };
      })();
    };
  }

  it("dialog accept answers the tab's open dialog (Task 12's answer); with none it is bad_request naming the tab", async () => {
    const { ts, tab } = await withTab();
    expect(await call({ cmd: "dialog accept" })).toMatchObject({ ok: false, cause: "bad_request", error: `no dialog is open in tab ${tab}; nothing was done.` });
    ts.session.dialogs.setSessionPolicy({ prompt: "ask" });
    backend.emit({ kind: "cdp", tabId: tab, method: "Page.javascriptDialogOpening", params: { url: "https://work.example/", message: "Name?", type: "prompt", hasBrowserHandler: false, defaultPrompt: "" } });
    const id = ts.session.dialogs.open()[0]!.id;
    const r = await call({ cmd: 'dialog accept "Ada"' });
    expect(r).toMatchObject({ ok: true, data: { cmd: 'dialog accept "Ada"', output: { dialog_id: id, accept: true } } });
    expect(backend.sent.find((c) => c.method === "Page.handleJavaScriptDialog")?.params).toEqual({ accept: true, promptText: "Ada" });
    expect(runs()).toEqual([]);
  });

  it("dialog dismiss answers at once while an ask call holds the line, and names the waiting call", async () => {
    const { ts, tab } = await withTab();
    confirmOnEval(tab, ts);
    const s = mcp("s1");
    const asked = await call({ cmd: `eval "confirm('Sure?')"`, on_dialog: "ask" }, s);
    expect(asked).toMatchObject({ ok: false, cause: "needs_decision", call_id: expect.any(String), dialog: { type: "confirm", message: "Sure?" } });
    expect(ts.queue.status().running).toMatchObject({ label: "browser" });
    const r = await call({ cmd: "dialog dismiss" }, s);
    expect(r).toMatchObject({ ok: true, data: { output: { accept: false, call_id: asked.call_id } } });
    await vi.waitFor(() => { expect(toolset.calls.get(String(asked.call_id))?.finished).toBeDefined(); });
    const late = await call({ call_id: asked.call_id }, s, "call_result");
    expect(late).toMatchObject({ ok: true, data: { output: { result: false } } });
  });

  it("a browser step of a sequence that hits an ask dialog answers needs_decision naming the step; the whole sequence's answer is the late result (P13)", async () => {
    const { ts, tab } = await withTab();
    confirmOnEval(tab, ts);
    const s = mcp("s1");
    const first = await call({ calls: [{ tool: "bt_now" }, { tool: "browser", args: { cmd: `eval "confirm('Sure?')"`, on_dialog: "ask" } }] }, s, "sequence");
    expect(first).toMatchObject({ ok: false, cause: "needs_decision", step: "step 2/2: browser", call_id: expect.any(String), dialog: { type: "confirm" } });
    expect(toolset.calls.get(String(first.call_id))!.tool).toBe("sequence");
    const r = await call({ action: "answer", dialog_id: (first.dialog as { dialog_id: string }).dialog_id, accept: true }, s, "browser_dialog");
    expect(r).toMatchObject({ ok: true, data: { call_id: first.call_id } });
    await vi.waitFor(() => { expect(toolset.calls.get(String(first.call_id))?.finished).toBeDefined(); });
    const next = await call({}, s, "bt_now");
    expect(next.late_results).toEqual([expect.objectContaining({ call_id: first.call_id, tool: "sequence", ok: true })]);
    const whole = await call({ call_id: first.call_id }, s, "call_result");
    expect(whole).toMatchObject({ ok: true, ran: 2 });
    expect((whole.data as any[])[1]).toMatchObject({ tool: "browser", ok: true, data: { cmd: `eval "confirm('Sure?')"`, output: { result: true } } });
  });
});
