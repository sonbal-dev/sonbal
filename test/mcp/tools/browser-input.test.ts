// browser_input (B4 Task 5): the tool through runBrowserCall over a FakeBackend. The input itself is Task 3 and 4's;
// here: the arguments, the answer's shape, the hints, the audit's `sent`, and the secret and clipboard answers.
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ClipboardContent } from "../../../src/core/clipboard.js";
import type { Clock } from "../../../src/core/types.js";
import { SITE_NS } from "../../../src/core/site.js";
import { Session } from "../../../src/mcp/session.js";
import { Toolset, type ToolCtx } from "../../../src/mcp/toolset.js";
import { registerCoreTools } from "../../../src/mcp/tools/index.js";
import { browserAvailable, liveUseOf, sessionKeyOf } from "../../../src/mcp/tools/browser/common.js";
import { browserSpec, registerBrowserTools } from "../../../src/mcp/tools/browser/index.js";
import { inputSpec } from "../../../src/mcp/tools/browser/input.js";
import { VERSION } from "../../../src/version.js";
import { makeControl } from "../../../src/web/control/diagnose.js";
import { CdpGate } from "../../../src/web/control/gate.js";
import { FOCUS_CLEAR_PROBE, FOCUS_PROBE, VERIFY_PROBE } from "../../../src/web/control/secret-input.js";
import type { SessionKey } from "../../../src/web/control/session.js";
import { ControlSessions } from "../../../src/web/control/sessions.js";
import { ToolSessions, type ToolSession } from "../../../src/web/control/tool-session.js";
import { FakeBackend, tabOf } from "../../helpers/fake-backend.js";
import { readAll, testCore } from "../../helpers/test-core.js";

type Core = Awaited<ReturnType<typeof testCore>>;
const clock: Clock = { now: () => Date.now(), sleep: (ms) => new Promise((r) => setTimeout(r, ms)) };
const links = { secretUrl: () => "fake", open: async () => true, adminUrl: () => "fake", approvalUrl: () => "fake" };
const KEY: SessionKey = { client: "local|claude-code", name: "default" };
const PASSWORD = "Pw-demo-123456";
const EARLIER = "my earlier clipboard words";
const URL = "https://demo.example/login";
const NOTE = "on a remote desktop this arrives as real input on that PC";
const mcp = (id: string): Session => new Session({ id, client: "claude-code", route: "local", capabilities: {} });
const parsed = (r: CallToolResult): Record<string, unknown> => JSON.parse((r.content[0] as { text: string }).text) as Record<string, unknown>;

let core: Core;
let backend: FakeBackend;
let sessions: ControlSessions;
let cdpGate: CdpGate;
let toolset: Toolset;
let tools: ToolSessions;

beforeEach(async () => {
  backend = new FakeBackend();
  backend.tabList.push(tabOf(5, { url: URL, active: true }));
  core = await testCore({ clock });
  sessions = new ControlSessions(core, () => backend);
  cdpGate = new CdpGate(core, (s) => sessions.bySecret(s));
  const control = makeControl(core, cdpGate, sessions);
  core.control = control;
  toolset = new Toolset(core);
  registerCoreTools(toolset, core, links, { pid: 1, version: VERSION, started: 0, sessions: () => [] });
  tools = new ToolSessions(control, { queue: core.queue, unreceived: (k) => toolset.calls.unreceived(k), core });
  core.browserTools = tools;
  await core.vault.set(SITE_NS, "demo", "password", PASSWORD, { source: "tool", secret: true });
  backend.answer("Runtime.evaluate", (_t, _s, p) => {
    const expr = (p as { expression: string }).expression;
    if (expr === FOCUS_PROBE || expr === FOCUS_CLEAR_PROBE) return { result: { value: { frame: false, hasFocus: true, tag: "CANVAS", editable: false } } };
    if (expr === VERIFY_PROBE) return { result: { value: { frame: false, hasFocus: true, value: "" } } };
    return { result: { value: true } };
  });
});
afterEach(async () => {
  await sessions.close();
  await cdpGate.close();
  await core.close();
});

const call = async (args: Record<string, unknown>, s: Session = mcp("s1")): Promise<Record<string, unknown>> =>
  parsed(await toolset.call("browser_input", args, { session: s, requestId: 1, resent: false } as ToolCtx));
async function withTab(): Promise<ToolSession> {
  const ts = await tools.open(KEY);
  ts.use((await ts.session.openTab(URL)).tabId);
  return ts;
}
const read = (c: ClipboardContent): void => { backend.readClipboard = async () => c; };
/** The audit records of the tool's calls, read back as one text. */
const auditText = (): string => readAll(core.paths.audit);

describe("browser_input", () => {
  it("is registered, not read-only, and listed as the other browser tools are (browserSpec)", async () => {
    const spec = browserSpec(inputSpec(core));
    expect(spec.readOnly).toBe(false);
    expect(spec.listed).toBeTypeOf("function");   // (core, session): a hub asks its HubBrowsers, a PC browserAvailable
    const fresh = new Toolset(core);
    registerBrowserTools(fresh, core);
    // Registered through browserSpec: use() and a direct call reach it; the list shows it only while a browser is available.
    expect(parsed(await fresh.call("browser_input", {}, { session: mcp("s1"), requestId: 1, resent: false } as ToolCtx))).toMatchObject({ cause: "bad_request" });
  });

  it.each([
    ["none", {}],
    ["two", { mouse: { x: 1, y: 1, action: "click" }, keys: { text: "a", mode: "text" } }],
    ["keys and paste", { keys: { text: "a", mode: "text" }, paste: { text: "a" } }],
  ])("one of mouse, keys, paste: %s is bad_request before a session opens", async (_n, args) => {
    expect(await call(args)).toMatchObject({ ok: false, cause: "bad_request", error: expect.stringContaining("exactly one of mouse, keys and paste") });
    expect(tools.get(KEY)).toBeUndefined();
    expect(backend.calls.filter((c) => c.startsWith("send("))).toEqual([]);
  });

  it("mouse click: sent, action, events, and the remote-desktop note", async () => {
    await withTab();
    const r = await call({ mouse: { x: 10, y: 20, action: "click" } });
    expect(r).toMatchObject({ ok: true, data: { sent: "mouse", action: "click", events: 2 }, note: NOTE });
  });

  it("a point given in the last screenshot's px goes to the same place of the page, also after a scroll", async () => {
    await withTab();
    const metrics = (pageY: number) => ({ cssVisualViewport: { pageX: 0, pageY, clientWidth: 1000, clientHeight: 800 }, visualViewport: { clientWidth: 1500 }, cssContentSize: { width: 1000, height: 4000 } });
    backend.answer("Page.getLayoutMetrics", () => metrics(100));
    expect(await call({ mouse: { x: 1, y: 1, action: "click", in: "image" } })).toMatchObject({ ok: false, error: expect.stringContaining("no screenshot") });
    const head = Buffer.alloc(40); head.writeUInt32BE(0x89504e47, 0); head.write("IHDR", 12, "ascii"); head.writeUInt32BE(1500, 16); head.writeUInt32BE(1200, 20);
    backend.answer("Page.captureScreenshot", () => ({ data: head.toString("base64") }));
    parsed(await toolset.call("browser_shot", {}, { session: mcp("s1"), requestId: 2, resent: false } as ToolCtx));
    backend.answer("Page.getLayoutMetrics", () => metrics(140));
    expect(await call({ mouse: { x: 300, y: 600, action: "click", in: "image" } })).toMatchObject({ ok: true, data: { at: { x: 200, y: 360 } } });
    expect(await call({ mouse: { x: 300, y: 15, action: "click", in: "image" } })).toMatchObject({ ok: false, error: expect.stringContaining("not in the visible part") });
    expect(await call({ mouse: { x: 300, y: 15, action: "click", in: "px" } })).toMatchObject({ ok: false, cause: "bad_request" });
  });

  it("keys physical with korean: the hint names assume and browser_shot; the answer has events and typed", async () => {
    await withTab();
    const r = await call({ keys: { text: "한a", mode: "physical", korean: "2beolsik", assume: "english" } });
    expect(r).toMatchObject({ ok: true, data: { sent: "keys", mode: "physical", events: expect.any(Number), typed: expect.any(Number) }, note: NOTE });
    const hints = (r.hints as string[]).join(" ");
    expect(hints).toContain("assumed english");
    expect(hints).toContain("browser_shot");
  });

  it("plain text keys are audited as typed", async () => {
    await withTab();
    await call({ keys: { text: "hello", mode: "text" } });
    expect(auditText()).toContain("hello");
  });

  it("secret keys: entered, verified false, readback none; the audit holds the placeholder and the value 0 times", async () => {
    await withTab();
    const r = await call({ keys: { text: "{{secret:demo.password}}", mode: "physical" } });
    expect(r).toMatchObject({ ok: true, data: { sent: "keys", mode: "physical", entered: ["demo.password"], verified: false, readback: "none" }, note: NOTE });
    const sentKeys = backend.sent.filter((s) => s.method === "Input.dispatchKeyEvent");
    expect(sentKeys.length).toBeGreaterThan(0);
    expect(JSON.stringify(r)).not.toContain(PASSWORD);
    const audit = auditText();
    expect(audit).toContain("{{secret:demo.password}}");
    expect(audit.split(PASSWORD)).toHaveLength(1);
  });

  it("keys with plain and placeholder text mixed: every character goes in as keys, the answer and the audit hold no value", async () => {
    await withTab();
    const r = await call({ keys: { text: "a {{secret:demo.password}} b", mode: "physical" } });
    expect(r).toMatchObject({ ok: true, data: { sent: "keys", entered: ["demo.password"] } });
    expect(backend.sent.filter((s) => s.method === "Input.dispatchKeyEvent").length).toBeGreaterThan(PASSWORD.length);
    expect(JSON.stringify(r)).not.toContain(PASSWORD);
    expect(auditText().split(PASSWORD)).toHaveLength(1);
  });

  it("a hub route (remote) cannot type a site secret by keys or paste (J16): bad_request and nothing is sent or written", async () => {
    const remote = new Session({ id: "s-remote", client: "claude-code", route: "remote", capabilities: {} });
    const ts = await tools.open(sessionKeyOf(remote, "default", undefined, liveUseOf(core)).key);
    ts.use((await ts.session.openTab(URL)).tabId);
    backend.calls.length = 0;
    backend.sent.length = 0;
    for (const args of [{ keys: { text: "a {{secret:demo.password}}", mode: "physical" } }, { paste: { text: "a {{secret:demo.password}}" } }]) {
      expect(await call({ ...args, session: "default" }, remote)).toMatchObject({ ok: false, cause: "bad_request", error: expect.stringContaining("(J16)") });
    }
    expect(backend.sent.filter((s) => s.method.startsWith("Input."))).toEqual([]);
    expect(backend.calls.filter((c) => c.startsWith("writeClipboard"))).toEqual([]);
  });

  it("a placeholder in a combo is bad_request and nothing is sent", async () => {
    await withTab();
    backend.calls.length = 0;
    const r = await call({ keys: { combo: "Ctrl+{{secret:demo.password}}", mode: "physical" } });
    expect(r).toMatchObject({ ok: false, cause: "bad_request" });
    expect(backend.calls.filter((c) => c.startsWith("send("))).toEqual([]);
  });

  it("works on a tab with no engine started (a quiet tab needs none)", async () => {
    const ts = await withTab();
    expect(await call({ mouse: { x: 1, y: 2, action: "move" } })).toMatchObject({ ok: true });
    expect(ts.session.events.since(0).some((e) => e.kind === "input.sent")).toBe(true);
  });

  it("without a session the tool answers with the step that starts one (no browser started)", async () => {
    expect(await call({ mouse: { x: 1, y: 2, action: "click" } })).toMatchObject({ ok: false, cause: "bad_request", next_steps: [expect.stringContaining("browser_tabs new")] });
  });

  describe("paste", () => {
    it("a plain paste: length, activated, no clipboard field, and the text is audited as given", async () => {
      await withTab();
      read({ kind: "text", text: EARLIER });
      const r = await call({ paste: { text: "hello world" } });
      expect(r).toMatchObject({ ok: true, data: { sent: "paste", length: 11, activated: expect.any(Boolean) }, note: NOTE });
      expect(r.data).not.toHaveProperty("clipboard");
      expect(auditText()).toContain("hello world");
    });

    it("a paste with plain and placeholder text mixed writes the whole text and holds no value in the answer", async () => {
      await withTab();
      read({ kind: "text", text: EARLIER });
      const r = await call({ paste: { text: "x {{secret:demo.password}} y" } });
      expect(r).toMatchObject({ ok: true, data: { sent: "paste", entered: ["demo.password"], clipboard: "restored" } });
      expect(backend.calls).toContain(`writeClipboard(${JSON.stringify(`x ${PASSWORD} y`)})`);
      expect(JSON.stringify(r)).not.toContain(PASSWORD);
      expect(auditText().split(PASSWORD)).toHaveLength(1);
    });

    it("a secret paste: entered, origin, clipboard restored; neither the value nor the earlier text is in the answer or the audit", async () => {
      await withTab();
      read({ kind: "text", text: EARLIER });
      const r = await call({ paste: { text: "{{secret:demo.password}}" } });
      expect(r).toMatchObject({ ok: true, data: { sent: "paste", entered: ["demo.password"], origin: expect.any(String), clipboard: "restored", verified: false, readback: "none" } });   // final review M1
      expect((r as { hints?: string[] }).hints?.join(" ")).toMatch(/remote desktop client copies the clipboard/);   // final review I7
      expect(JSON.stringify(r)).not.toContain(PASSWORD);
      expect(JSON.stringify(r)).not.toContain(EARLIER);
      const audit = auditText();
      expect(audit.split(PASSWORD)).toHaveLength(1);
      expect(audit).not.toContain(EARLIER);
    });

    it("a secret paste over an image: the clipboard is cleared and the hint says why", async () => {
      await withTab();
      read({ kind: "other", types: ["image/png"] });
      const r = await call({ paste: { text: "{{secret:demo.password}}" } });
      expect(r).toMatchObject({ ok: true, data: { clipboard: "cleared" } });
      expect((r.hints as string[]).join(" ")).toMatch(/image or files/);
    });

    it("a clipboard that could not be cleared: the failure keeps steps_started through the tool layer", async () => {
      await withTab();
      read({ kind: "text", text: EARLIER });
      let pasted = false;
      backend.answer("Input.dispatchKeyEvent", () => { pasted = true; return {}; });
      backend.onWrite = (text) => { if (pasted) throw new Error(`write ${text.length} failed`); };
      const r = await call({ paste: { text: "{{secret:demo.password}}" } });
      expect(r).toMatchObject({ ok: false, cause: "unreachable", error: expect.stringContaining("may still hold the secret"), steps_started: expect.any(Array) });
      expect((r.steps_started as unknown[]).length).toBeGreaterThan(0);
      expect(JSON.stringify(r)).not.toContain(PASSWORD);
    });
  });
});
