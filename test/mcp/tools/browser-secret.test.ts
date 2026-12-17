// {{secret:}} in the browser tool (B3 Task 7): resolved once in the daemon, focus through the engine, the value typed by the
// gate. The engine is the fake agent-browser; the browser is a FakeBackend whose Runtime.evaluate answers the constant probes.
import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SITE_NS } from "../../../src/core/site.js";
import type { Clock } from "../../../src/core/types.js";
import { Session } from "../../../src/mcp/session.js";
import { Toolset, type ToolCtx } from "../../../src/mcp/toolset.js";
import { liveUseOf, sessionKeyOf } from "../../../src/mcp/tools/browser/common.js";
import { registerCoreTools } from "../../../src/mcp/tools/index.js";
import { VERSION } from "../../../src/version.js";
import { makeControl } from "../../../src/web/control/diagnose.js";
import { agentBrowserOf, type AbSpawn } from "../../../src/web/control/engines/agent-browser.js";
import { CdpGate } from "../../../src/web/control/gate.js";
import { FOCUS_CLEAR_PROBE, FOCUS_PROBE, VERIFY_PROBE } from "../../../src/web/control/secret-input.js";
import type { SessionKey } from "../../../src/web/control/session.js";
import { ControlSessions } from "../../../src/web/control/sessions.js";
import { ToolSessions } from "../../../src/web/control/tool-session.js";
import { FakeBackend, tabOf } from "../../helpers/fake-backend.js";
import { testCore } from "../../helpers/test-core.js";
import { tmpDir } from "../../helpers/tmp-dir.js";

type Core = Awaited<ReturnType<typeof testCore>>;

const FAKE = fileURLToPath(new URL("../../fixtures/fake-agent-browser.mjs", import.meta.url));
const clock: Clock = { now: () => Date.now(), sleep: (ms) => new Promise((r) => setTimeout(r, ms)) };
const links = { secretUrl: () => "fake", open: async () => true, adminUrl: () => "fake", approvalUrl: () => "fake" };
const KEY: SessionKey = { client: "local|claude-code", name: "default" };
const PASSWORD = "Pw-demo-123456";
const mcp = (id: string, route: "local" | "remote" | "attached" = "local"): Session => new Session({ id, client: "claude-code", route, capabilities: {} });
const parsed = (r: CallToolResult): Record<string, unknown> => JSON.parse((r.content[0] as { text: string }).text) as Record<string, unknown>;

let core: Core;
let backend: FakeBackend;
let sessions: ControlSessions;
let cdpGate: CdpGate;
let toolset: Toolset;
let tools: ToolSessions;
let scratch: string;
let typed = "";

beforeEach(async () => {
  backend = new FakeBackend();
  backend.tabList.push(tabOf(5, { windowId: 7, url: "https://user.example/", title: "User page" }));
  core = await testCore({ clock });
  sessions = new ControlSessions(core, () => backend);
  cdpGate = new CdpGate(core, (s) => sessions.bySecret(s));
  await cdpGate.listen();
  const control = makeControl(core, cdpGate, sessions);
  core.control = control;
  toolset = new Toolset(core);
  registerCoreTools(toolset, core, links, { pid: 1, version: VERSION, started: 0, sessions: () => [] });
  tools = new ToolSessions(control, { queue: core.queue, unreceived: (k) => toolset.calls.unreceived(k), core });
  core.browserTools = tools;
  scratch = tmpDir("browser-secret-");
  typed = "";
  await core.vault.set(SITE_NS, "demo", "password", PASSWORD, { source: "tool", secret: true });
  await core.vault.set(SITE_NS, "demo", "username", "ada-demo-user", { source: "tool", secret: true });
  backend.answer("Page.navigate", (tabId, _sid, params) => {
    backend.emit({ kind: "cdp", tabId, method: "Page.lifecycleEvent", params: { name: "load", loaderId: "L1" } });
    const t = backend.tabList.find((x) => x.tabId === tabId);
    if (t) t.url = (params as { url: string }).url;
    return { frameId: `T${tabId}`, loaderId: "L1" };
  });
  backend.answer("Runtime.evaluate", (_t, _s, p) => {
    const expr = (p as { expression: string }).expression;
    const field = { tag: "INPUT", type: "password", editable: true, frame: false, hasFocus: true, origin: "https://demo.example", cleared: true };
    if (expr === FOCUS_PROBE || expr === FOCUS_CLEAR_PROBE) return { result: { value: field } };
    if (expr === VERIFY_PROBE) return { result: { value: { frame: false, hasFocus: true, value: typed } } };
    return { result: { type: "object", value: { title: "Work", url: "https://demo.example/login", text: "Hello", length: 5 } } };
  });
  backend.answer("Input.insertText", (_t, _s, p) => { typed += (p as { text: string }).text; return {}; });
  backend.answer("Input.dispatchKeyEvent", (_t, _s, p) => { const e = p as { type: string; text?: string }; if (e.type === "keyDown") typed += e.text ?? ""; return {}; });
});
afterEach(async () => {
  await sessions.close();
  await cdpGate.close();
  await core.close();
});

const logFile = (): string => join(scratch, "calls.jsonl");
/** What the engine was run with, apart from the tab pin it puts before a command. */
const runs = (): { argv: string[]; verb: string }[] =>
  (existsSync(logFile()) ? readFileSync(logFile(), "utf8").trim().split("\n").filter(Boolean) : []).map((l) => JSON.parse(l) as { argv: string[]; verb: string }).filter((x) => x.argv.at(-2) !== "tab");
const spawnFake: AbSpawn = (_file, args, options) =>
  spawn(process.execPath, [FAKE, ...args], { ...options, env: { ...options.env, FAKE_AB_LOG: logFile(), FAKE_AB_SCRIPT: join(scratch, "script.json") } });
const bin = async (): Promise<{ bin: string; version: string; pinned: boolean }> => ({ bin: "agent-browser-under-test", version: "0.44.0", pinned: true });

async function withTab(): Promise<void> {
  const ts = await tools.open(KEY);
  const tab = await ts.session.openTab("https://demo.example/login");
  ts.use(tab.tabId);
  agentBrowserOf(ts, core, { bin, spawn: spawnFake });
  backend.sent.length = 0;
}
const ctx = (session: Session): ToolCtx => ({ session, requestId: 1, resent: false });
const call = async (args: Record<string, unknown>, s: Session = mcp("s1")): Promise<Record<string, unknown>> => parsed(await toolset.call("browser", args, ctx(s)));
const inputs = (): string[] => backend.sent.filter((s) => s.method.startsWith("Input.")).map((s) => s.method);

describe("browser: secret placeholders", () => {
  it("the engine never gets the value: it focuses the field, the gate types", async () => {
    await withTab();
    const line = 'fill @e5 "{{secret:demo.password}}"';
    const r = await call({ cmd: line });
    expect(r).toMatchObject({ ok: true, data: { cmd: line, output: { entered: ["demo.password"], origin: "https://demo.example", verified: true } } });
    expect(runs().map((x) => x.argv.slice(-2))).toEqual([["focus", "@e5"]]);
    expect(JSON.stringify(runs())).not.toContain(PASSWORD);
    expect(JSON.stringify(runs())).not.toContain("secret:");
    expect(typed).toBe(PASSWORD);
    expect(backend.sent.filter((s) => JSON.stringify(s).includes(PASSWORD)).map((s) => s.method)).toEqual(["Input.insertText"]);
    expect(JSON.stringify(r)).not.toContain(PASSWORD);
    expect(core.redactor.redact(`x ${PASSWORD}`)).not.toContain(PASSWORD);
  });

  it("type goes key by key, keyboard type needs no focus command", async () => {
    await withTab();
    const r = await call({ cmds: ['type @e2 --clear -- "{{secret:demo.username}}"', 'keyboard type "{{secret:demo.password}}"'] });
    expect(r).toMatchObject({ ok: true, data: { ran: 2 } });
    expect(runs().map((x) => x.argv.slice(-2))).toEqual([["focus", "@e2"]]);
    expect(inputs().every((m) => m === "Input.dispatchKeyEvent")).toBe(true);
    expect(typed).toBe(`ada-demo-user${PASSWORD}`);
  });

  it("--delay is accepted and ignored, with a hint", async () => {
    await withTab();
    const r = await call({ cmd: 'type @e2 --delay 50 "{{secret:demo.username}}"' });
    expect(r.ok).toBe(true);
    expect(JSON.stringify(r.hints)).toContain("--delay");
    expect(runs().map((x) => x.argv.slice(-2))).toEqual([["focus", "@e2"]]);
  });

  it("an unknown second name types nothing and focuses nothing", async () => {
    await withTab();
    const r = await call({ cmd: 'fill @e5 "{{secret:demo.password}}{{secret:demo.nope}}"' });
    expect(r).toMatchObject({ ok: false, cause: "secret_not_found" });
    expect(JSON.stringify(r)).toContain("demo.nope");
    expect(runs()).toEqual([]);
    expect(inputs()).toEqual([]);
  });

  it("a refused placeholder anywhere in cmds runs nothing (the check is before the run)", async () => {
    await withTab();
    const r = await call({ cmds: ["get title", 'click "{{secret:a.b}}"'] });
    expect(r).toMatchObject({ ok: false, cause: "bad_request", error: expect.stringContaining("line 2") });
    expect(runs()).toEqual([]);
  });

  it("a name that is not stored on line 2 stops the list there: ran 1", async () => {
    await withTab();
    const r = await call({ cmds: ["get title", 'fill @e5 "{{secret:demo.nope}}"'] });
    expect(r).toMatchObject({ ok: false, cause: "secret_not_found", ran: 1, stopped_at: 1 });
  });

  it("the audit keeps the line with the placeholder, never the value", async () => {
    await withTab();
    await call({ cmd: 'fill @e5 "{{secret:demo.password}}"' });
    const rows = JSON.stringify(await core.audit.query({ limit: 20 }));
    expect(rows).toContain("{{secret:demo.password}}");
    expect(rows).toContain("https://demo.example");
    expect(rows).not.toContain(PASSWORD);
    // The entry itself is recorded: which name went to which origin.
    const entered = (await core.audit.query({ limit: 50 })).filter((x) => JSON.stringify(x).includes("secret.entered"));
    expect(entered.length).toBeGreaterThan(0);
    expect(JSON.stringify(entered)).toContain("demo.password");
    expect(JSON.stringify(entered)).toContain("https://demo.example");
  });

  it("a site placeholder from a hub route is refused before it is resolved (J16)", async () => {
    // The remote client has a browser session of its own (its client key differs), with a tab and the engine.
    const remote = mcp("s-remote", "remote");
    const key = sessionKeyOf(remote, "default", undefined, liveUseOf(core)).key;
    const ts = await tools.open(key);
    ts.use((await ts.session.openTab("https://demo.example/login")).tabId);
    agentBrowserOf(ts, core, { bin, spawn: spawnFake });
    backend.sent.length = 0;
    const r = await call({ cmd: 'fill @e5 "{{secret:demo.password}}"', session: "default" }, remote);
    expect(r).toMatchObject({ ok: false, cause: "bad_request", error: expect.stringContaining("(J16)") });
    expect(inputs()).toEqual([]);
    expect(runs()).toEqual([]);
    expect(inputs()).toEqual([]);
  });
});
