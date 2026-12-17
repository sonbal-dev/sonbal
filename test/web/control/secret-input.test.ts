// The gate-side writer (B3 Task 6): the focused field, the origin rule, holding, typing and the read-back check.
// The browser is a FakeBackend: Runtime.evaluate answers the constant probes, Input.* is recorded.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CallQueue } from "../../../src/core/calls.js";
import { PAGE_ENTRY_NS, SITE_NS } from "../../../src/core/site.js";
import { makeControl } from "../../../src/web/control/diagnose.js";
import { CdpGate } from "../../../src/web/control/gate.js";
import { SonbalError } from "../../../src/core/types.js";
import { sendMouse } from "../../../src/web/control/input.js";
import { enterSecret, focusedField, FOCUS_CLEAR_PROBE, FOCUS_PROBE, FRAME_ELEMENT_PROBE, INDEX_PROBE, VERIFY_PROBE } from "../../../src/web/control/secret-input.js";
import { resolveText } from "../../../src/web/control/secret-text.js";
import type { SessionKey } from "../../../src/web/control/session.js";
import { ControlSessions } from "../../../src/web/control/sessions.js";
import { ToolSessions, type ToolSession } from "../../../src/web/control/tool-session.js";
import { fakeClock } from "../../helpers/clock.js";
import { FakeBackend, tabOf } from "../../helpers/fake-backend.js";
import { testCore } from "../../helpers/test-core.js";

type Core = Awaited<ReturnType<typeof testCore>>;
const KEY: SessionKey = { client: "local|claude-code", name: "default" };
const PASSWORD = "Pw-demo-123456";
const TOTP_SEED = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";

let clock: ReturnType<typeof fakeClock>;
let core: Core;
let backend: FakeBackend;
let sessions: ControlSessions;
let gate: CdpGate;
let tools: ToolSessions;
let ts: ToolSession;
let tab: number;
let typed = "";
let fieldOf: { tag: string; type?: string; editable: boolean; origin: string; frame: boolean; hasFocus: boolean };
let readBack: (typed: string) => string;
/** Scripts the focus answer of a probe on a session: by default the field of the root, and an input in c1. */
let focusFor: (sid: string | undefined, n: number) => Record<string, unknown>;
let focusAsks = 0;
let verifyFocus: Record<string, unknown>;

async function start(config?: string): Promise<void> {
  clock = fakeClock(1_700_000_000_000 + 5_000 - (1_700_000_000_000 % 30_000));   // 5 s into a 30 s period
  backend = new FakeBackend();
  backend.tabList.push(tabOf(5, { url: "https://demo.example/login" }));
  core = await testCore({ clock, ...(config !== undefined ? { config } : {}) });
  sessions = new ControlSessions(core, () => backend);
  gate = new CdpGate(core, (s) => sessions.bySecret(s));
  await gate.listen();
  tools = new ToolSessions(makeControl(core, gate, sessions), { queue: new CallQueue(), unreceived: () => [], core });
  ts = await tools.open(KEY);
  tab = (await ts.session.openTab("https://demo.example/login")).tabId;
  await core.vault.set(SITE_NS, "demo", "password", PASSWORD, { source: "tool", secret: true });
  await core.vault.set(SITE_NS, "demo", "totp", TOTP_SEED, { source: "tool", secret: true });
  typed = "";
  fieldOf = { tag: "INPUT", type: "password", editable: true, origin: "https://demo.example", frame: false, hasFocus: true };
  readBack = (t) => t;
  focusAsks = 0;
  verifyFocus = { frame: false, hasFocus: true };
  focusFor = (sid) => (sid === "c1" ? { tag: "INPUT", type: "password", editable: true, frame: false, hasFocus: true, origin: "https://login.example", cleared: true } : { ...fieldOf, cleared: true });
  backend.answer("Runtime.evaluate", (_t, sid, p) => {
    const expr = (p as { expression: string }).expression;
    if (expr === FOCUS_PROBE || expr === FOCUS_CLEAR_PROBE) return { result: { value: focusFor(sid, focusAsks++) } };
    if (expr === VERIFY_PROBE) return { result: { value: { ...verifyFocus, value: readBack(typed) } } };
    if (expr === FRAME_ELEMENT_PROBE) return { result: { objectId: "OBJ-IFRAME" } };
    return { result: { value: true } };
  });
  // The root's focused frame element is the frame of the child target F1 (c1), unless a test says otherwise.
  backend.answer("DOM.describeNode", () => ({ node: { nodeName: "IFRAME", frameId: "F1" } }));
  backend.answer("Input.insertText", (_t, _s, p) => { typed += (p as { text: string }).text; return {}; });
  backend.answer("Input.dispatchKeyEvent", (_t, _s, p) => { const e = p as { type: string; text?: string }; if (e.type === "keyDown") typed += e.text ?? ""; return {}; });
}
beforeEach(() => start());
afterEach(async () => {
  await sessions.close();
  await gate.close();
  await core.close();
});

const o = (extra: Partial<Parameters<typeof enterSecret>[3]> = {}): Parameters<typeof enterSecret>[3] =>
  ({ mode: "insert", route: "local", deadline: clock.now() + 60_000, core, ...extra });
const inputs = (): string[] => backend.sent.filter((s) => s.method.startsWith("Input.")).map((s) => s.method);

describe("enterSecret", () => {
  it("types the value, never sends it elsewhere", async () => {
    const report = vi.spyOn(ts.session, "report");
    const r = await enterSecret(ts, tab, "{{secret:demo.password}}", o());
    expect(r).toMatchObject({ names: ["demo.password"], origin: "https://demo.example", verified: true });
    const carrying = backend.sent.filter((s) => JSON.stringify(s).includes(PASSWORD));
    expect(carrying.map((s) => s.method)).toEqual(["Input.insertText"]);
    expect(JSON.stringify(r)).not.toContain(PASSWORD);
    expect(JSON.stringify(ts.session.events.since(0))).not.toContain(PASSWORD);
    expect(JSON.stringify(report.mock.calls)).not.toContain(PASSWORD);
    expect(report).toHaveBeenCalledWith("secret.entered", expect.objectContaining({ names: ["demo.password"], verified: true }));
    expect(ts.secrets.size).toBe(1);
    expect(core.redactor.redact(`x ${PASSWORD}`)).not.toContain(PASSWORD);
  });

  it("accepts text that is already resolved", async () => {
    const resolved = resolveText("{{secret:demo.password}}", { vault: core.vault, now: clock.now() });
    const r = await enterSecret(ts, tab, resolved, o());
    expect(r.verified).toBe(true);
    expect(typed).toBe(PASSWORD);
  });

  it("refuses a focused element that is not a text field, sending nothing", async () => {
    fieldOf = { tag: "BUTTON", editable: false, origin: "https://demo.example", frame: false, hasFocus: true };
    await expect(enterSecret(ts, tab, "{{secret:demo.password}}", o())).rejects.toMatchObject({ cause: "bad_request", message: expect.stringContaining("the focused element is not a text field (button)") });
    expect(inputs()).toEqual([]);
    expect(ts.secrets.size).toBe(0);
  });

  it("types into a cross-origin frame's field: the origin is the child's, the keys go on the root, the read-back on the child", async () => {
    fieldOf = { tag: "IFRAME", editable: false, origin: "https://demo.example", frame: true, hasFocus: true };
    backend.emit({ kind: "cdp", tabId: tab, method: "Target.attachedToTarget", params: { sessionId: "c1", targetInfo: { targetId: "F1", type: "iframe", url: "https://login.example/f" }, waitingForDebugger: false } });
    const r = await enterSecret(ts, tab, "{{secret:demo.password}}", o());
    expect(r.origin).toBe("https://login.example");
    expect(backend.sent.find((s) => s.method === "Input.insertText")!.sessionId).toBeUndefined();
    expect(backend.sent.filter((s) => s.method === "Runtime.evaluate" && (s.params as { expression: string }).expression === VERIFY_PROBE).map((s) => s.sessionId)).toEqual(["c1"]);
  });

  it("focusedField says so when no frame holds the focus", async () => {
    fieldOf = { tag: "IFRAME", editable: false, origin: "https://demo.example", frame: true, hasFocus: true };
    await expect(focusedField(ts, tab, { timeoutMs: 1000 })).rejects.toMatchObject({ cause: "bad_request" });
  });

  it("origin_mismatch is raised before anything is typed or held", async () => {
    await core.close();
    await sessions.close();
    await gate.close();
    await start("browser:\n  secrets:\n    check_origin: true\n");
    await core.vault.set(SITE_NS, "demo", "origins", "https://other.example", { source: "tool", secret: false });
    await expect(enterSecret(ts, tab, "{{secret:demo.password}}", o())).rejects.toMatchObject({ cause: "origin_mismatch" });
    expect(inputs()).toEqual([]);
    expect(ts.secrets.size).toBe(0);
  });

  it("keys mode sends keyDown with the text and a keyUp per character", async () => {
    await enterSecret(ts, tab, "ab", o({ mode: "keys" }));
    const keys = backend.sent.filter((s) => s.method === "Input.dispatchKeyEvent").map((s) => s.params as { type: string; text?: string });
    expect(keys.map((k) => k.type)).toEqual(["keyDown", "keyUp", "keyDown", "keyUp"]);
    expect(keys.filter((k) => k.type === "keyDown").map((k) => k.text)).toEqual(["a", "b"]);
    expect(typed).toBe("ab");
  });

  it("verified is false, with a hint, when the field cut the text (maxlength)", async () => {
    readBack = (t) => t.slice(0, 4);
    const r = await enterSecret(ts, tab, "{{secret:demo.password}}", o());
    expect(r.verified).toBe(false);
    expect(r.hints).toContain("the field holds fewer characters than were typed (maxlength?)");
  });

  it("a certificate pass for this tab and host adds the note", async () => {
    ts.session.report("certificate_warning_passed", { tabId: tab, host: "demo.example" });
    const r = await enterSecret(ts, tab, "{{secret:demo.password}}", o());
    expect(r.cert_unverified).toBe(true);
    expect(r.hints).toContain("a secret was entered on a site whose certificate could not be verified");
  });

  it("a TOTP code is typed but not held (Gap 2)", async () => {
    const r = await enterSecret(ts, tab, "{{secret:demo.totp}}", o());
    expect(r.verified).toBe(true);
    expect(typed).toMatch(/^\d{6}$/);
    expect(ts.secrets.size).toBe(0);
    expect(core.redactor.redact(`code ${typed}`)).toContain(typed);
  });

  it("waits for the next period when under 3 s of the TOTP period is left (Q6)", async () => {
    clock.advance(23_500);   // the clock starts 5 s into the period: 28.5 s, 1.5 s left
    await enterSecret(ts, tab, "{{secret:demo.totp}}", o());
    expect(clock.slept).toEqual([1_500]);
  });

  it("holds a short value but says it is not masked (Gap 3)", async () => {
    await core.vault.set(SITE_NS, "demo", "pin", "1234", { source: "tool", secret: true });
    const r = await enterSecret(ts, tab, "{{secret:demo.pin}}", o());
    expect(r.hints).toContain("demo.pin is shorter than 6 characters and is not masked in answers");
  });

  it("clear selects the field's content first", async () => {
    await enterSecret(ts, tab, "{{secret:demo.password}}", o({ clear: true }));
    const evals = backend.sent.filter((s) => s.method === "Runtime.evaluate" || s.method === "Input.insertText").map((s) => s.method === "Input.insertText" ? "insert" : (s.params as { expression: string }).expression === FOCUS_PROBE ? "focus" : (s.params as { expression: string }).expression === VERIFY_PROBE ? "verify" : "focus+clear");
    expect(evals).toEqual(["focus", "focus+clear", "insert", "verify"]);
  });

  it("stops when the focus moved to another frame before the first input: nothing typed, the wrong origin never reported", async () => {
    fieldOf = { tag: "IFRAME", editable: false, origin: "https://demo.example", frame: true, hasFocus: true };
    for (const id of ["c1", "c2"]) backend.emit({ kind: "cdp", tabId: tab, method: "Target.attachedToTarget", params: { sessionId: id, targetInfo: { targetId: `F${id}`, type: "iframe", url: `https://${id}.example/f` }, waitingForDebugger: false } });
    // c1 has the focus when found (the root's frame element is c1's); the re-probe finds c1 without it (the focus went to c2).
    backend.answer("DOM.describeNode", () => ({ node: { nodeName: "IFRAME", frameId: "Fc1" } }));
    focusFor = (sid) => sid === "c1" ? { tag: "INPUT", type: "password", editable: true, frame: false, hasFocus: focusAsks <= 2, origin: "https://c1.example" } : sid === "c2" ? { tag: "INPUT", type: "password", editable: true, frame: false, hasFocus: false, origin: "https://c2.example" } : fieldOf;
    await expect(enterSecret(ts, tab, "{{secret:demo.password}}", o())).rejects.toMatchObject({ cause: "bad_request", message: expect.stringContaining("nothing was typed") });
    expect(inputs()).toEqual([]);
    expect(ts.session.events.since(0).some((e) => e.kind === ("secret.entered" as never))).toBe(false);
  });

  it("stops typing between keys when the focus moves, and reports verified false for the frame it checked", async () => {
    // The frame navigates to another origin after the second key: the browser's frame tree says so.
    let trees = 0;
    backend.answer("Page.getFrameTree", () => ({ frameTree: { frame: { id: "MAIN", loaderId: "L1", securityOrigin: trees++ < 3 ? "https://demo.example" : "https://evil.example" } } }));
    const r = await enterSecret(ts, tab, "abcdef", o({ mode: "keys" }));
    expect(r.verified).toBe(false);
    expect(r.origin).toBe("https://demo.example");
    expect(r.hints).toContain("the focus moved while the secret was typed; typing stopped");
    expect(typed).toBe("ab");
    expect(backend.sent.filter((s) => s.method === "Input.dispatchKeyEvent").length).toBe(4);
  });

  it("the read-back says verified false when its frame lost the focus", async () => {
    verifyFocus = { frame: false, hasFocus: false };
    const r = await enterSecret(ts, tab, "{{secret:demo.password}}", o());
    expect(r.verified).toBe(false);
    expect(r.hints).toContain("the focus moved while the secret was typed");
  });

  it("clear: the whole value must match, and a failed selection is said", async () => {
    focusFor = () => ({ ...fieldOf, cleared: false });
    readBack = (t) => `old${t}`;
    const r = await enterSecret(ts, tab, "{{secret:demo.password}}", o({ clear: true }));
    expect(r.verified).toBe(false);
    expect(r.hints).toContain("the field's content could not be selected first");
    expect(r.hints).toContain("the field's value is not exactly the typed text");
  });

  it("a passed deadline stops the call before anything is sent", async () => {
    await expect(enterSecret(ts, tab, "{{secret:demo.password}}", o({ deadline: clock.now() - 1 }))).rejects.toMatchObject({ cause: "unreachable" });
    expect(backend.sent.filter((s) => s.method === "Runtime.evaluate" || s.method.startsWith("Input."))).toEqual([]);
  });

  it("the TOTP wait honours the abort signal", async () => {
    clock.advance(23_500);
    const ac = new AbortController();
    ac.abort(new Error("stopped"));
    await expect(enterSecret(ts, tab, "{{secret:demo.totp}}", o({ signal: ac.signal }))).rejects.toThrow("stopped");
    expect(inputs()).toEqual([]);
  });

  it("the certificate note holds for the tab, whatever frame took the secret and however old the pass", async () => {
    ts.session.report("certificate_warning_passed", { tabId: tab, host: "demo.example" });
    for (let i = 0; i < 2100; i++) ts.session.report("navigation", { tabId: tab, url: "https://demo.example/" });
    fieldOf = { tag: "IFRAME", editable: false, origin: "https://demo.example", frame: true, hasFocus: true };
    backend.emit({ kind: "cdp", tabId: tab, method: "Target.attachedToTarget", params: { sessionId: "c1", targetInfo: { targetId: "F1", type: "iframe", url: "https://login.example/f" }, waitingForDebugger: false } });
    const r = await enterSecret(ts, tab, "{{secret:demo.password}}", o());
    expect(r.cert_unverified).toBe(true);
  });

  it("a background window: a child that reports no focus gets focus emulation, then is found", async () => {
    fieldOf = { tag: "IFRAME", editable: false, origin: "https://demo.example", frame: true, hasFocus: false };
    backend.emit({ kind: "cdp", tabId: tab, method: "Target.attachedToTarget", params: { sessionId: "c1", targetInfo: { targetId: "F1", type: "iframe", url: "https://login.example/f" }, waitingForDebugger: false } });
    let emulated = false;
    backend.answer("Emulation.setFocusEmulationEnabled", () => { emulated = true; return {}; });
    focusFor = (sid) => sid === "c1" ? { tag: "INPUT", type: "password", editable: true, frame: false, hasFocus: emulated, origin: "https://login.example" } : fieldOf;
    const r = await enterSecret(ts, tab, "{{secret:demo.password}}", o());
    expect(r.origin).toBe("https://login.example");
    expect(backend.sent.filter((s) => s.method === "Emulation.setFocusEmulationEnabled" && (s.params as { enabled: boolean }).enabled).map((s) => s.sessionId)).toEqual(["c1"]);
  });

  it("the child's focus emulation is turned off again when the call ends (spec 9.1, M3)", async () => {
    fieldOf = { tag: "IFRAME", editable: false, origin: "https://demo.example", frame: true, hasFocus: false };
    backend.emit({ kind: "cdp", tabId: tab, method: "Target.attachedToTarget", params: { sessionId: "c1", targetInfo: { targetId: "F1", type: "iframe", url: "https://login.example/f" }, waitingForDebugger: false } });
    let emulated = false;
    backend.answer("Emulation.setFocusEmulationEnabled", (_t, _s, p) => { emulated = (p as { enabled: boolean }).enabled; return {}; });
    focusFor = (sid) => sid === "c1" ? { tag: "INPUT", type: "password", editable: true, frame: false, hasFocus: emulated } : fieldOf;
    await enterSecret(ts, tab, "{{secret:demo.password}}", o());
    expect(backend.sent.filter((s) => s.method === "Emulation.setFocusEmulationEnabled").map((s) => [s.sessionId, (s.params as { enabled: boolean }).enabled])).toEqual([["c1", true], ["c1", false]]);
    // A refused call (the child's focused element is a button) turns it off too.
    backend.sent.length = 0;
    focusFor = (sid) => sid === "c1" ? { tag: "BUTTON", editable: false, frame: false, hasFocus: emulated } : fieldOf;
    await expect(enterSecret(ts, tab, "{{secret:demo.password}}", o())).rejects.toMatchObject({ cause: "bad_request" });
    expect(backend.sent.filter((s) => s.method === "Emulation.setFocusEmulationEnabled").map((s) => (s.params as { enabled: boolean }).enabled)).toEqual([true, false]);
    expect(emulated).toBe(false);
  });

  it("expect password: a focused text field (an overlay took the press) is refused and nothing is typed (M2)", async () => {
    fieldOf = { tag: "INPUT", type: "text", editable: true, origin: "https://demo.example", frame: false, hasFocus: true };
    await expect(enterSecret(ts, tab, "{{secret:demo.password}}", o({ expect: "password" }))).rejects.toMatchObject({ cause: "bad_request", message: expect.stringContaining("not a password field") });
    expect(inputs()).toEqual([]);
    expect(ts.secrets.size).toBe(0);
  });

  it("keys mode: time running out after the first key ends the typing with a hint, not 'not entered' (M5)", async () => {
    let keys = 0;
    backend.answer("Input.dispatchKeyEvent", (_t, _s, p) => {
      const e = p as { type: string; text?: string };
      if (e.type === "keyDown") { typed += e.text ?? ""; if (++keys === 2) clock.advance(120_000); }
      return {};
    });
    const r = await enterSecret(ts, tab, "abcdef", o({ mode: "keys" }));
    expect(typed).toBe("ab");
    expect(r.verified).toBe(false);
    expect(r.hints).toContain("the call's time ran out while the secret was typed; typing stopped (part of it is in the field)");
  });

  describe("a background window binds the child to the frame the root's focus is on (R1)", () => {
    /** evil.example's page focuses its own (contenteditable) frame X and autofocuses bank.example's frame Y's input. */
    async function evilAndBank(): Promise<{ emulated: Set<string> }> {
      await core.close(); await sessions.close(); await gate.close();
      await start("browser:\n  secrets:\n    check_origin: true\n");
      await core.vault.set(SITE_NS, "demo", "origins", "https://bank.example", { source: "tool", secret: false });
      fieldOf = { tag: "IFRAME", editable: false, origin: "https://evil.example", frame: true, hasFocus: false };
      backend.emit({ kind: "cdp", tabId: tab, method: "Target.attachedToTarget", params: { sessionId: "cX", targetInfo: { targetId: "FX", type: "iframe", url: "https://evil.example/x" }, waitingForDebugger: false } });
      backend.emit({ kind: "cdp", tabId: tab, method: "Target.attachedToTarget", params: { sessionId: "cY", targetInfo: { targetId: "FY", type: "iframe", url: "https://bank.example/y" }, waitingForDebugger: false } });
      const emulated = new Set<string>();
      backend.answer("Emulation.setFocusEmulationEnabled", (_t, sid, p) => { if ((p as { enabled: boolean }).enabled) emulated.add(sid!); else emulated.delete(sid!); return {}; });
      backend.answer("DOM.describeNode", () => ({ node: { nodeName: "IFRAME", frameId: "FX" } }));
      focusFor = (sid) => sid === "cX" ? { tag: "BODY", editable: true, frame: false, hasFocus: emulated.has("cX") }
        : sid === "cY" ? { tag: "INPUT", type: "password", editable: true, frame: false, hasFocus: emulated.has("cY") } : fieldOf;
      return { emulated };
    }

    it("the bank frame's autofocused input is not taken: the focused evil frame is judged, and nothing is typed", async () => {
      await evilAndBank();
      await expect(enterSecret(ts, tab, "{{secret:demo.password}}", o())).rejects.toMatchObject({ cause: "origin_mismatch" });
      expect(inputs()).toEqual([]);
      expect(backend.sent.filter((s) => s.method === "Emulation.setFocusEmulationEnabled" && (s.params as { enabled: boolean }).enabled).map((s) => s.sessionId)).toEqual(["cX"]);
    });

    it("a frame element the browser does not name is refused, not guessed", async () => {
      await evilAndBank();
      backend.answer("DOM.describeNode", () => ({ node: { nodeName: "IFRAME" } }));
      await expect(enterSecret(ts, tab, "{{secret:demo.password}}", o())).rejects.toMatchObject({ cause: "bad_request" });
      expect(inputs()).toEqual([]);
    });
  });

  it("two children with fields and none focused is refused, not guessed", async () => {
    fieldOf = { tag: "IFRAME", editable: false, origin: "https://demo.example", frame: true, hasFocus: false };
    for (const id of ["c1", "c2"]) backend.emit({ kind: "cdp", tabId: tab, method: "Target.attachedToTarget", params: { sessionId: id, targetInfo: { targetId: `F${id}`, type: "iframe", url: `https://${id}.example/f` }, waitingForDebugger: false } });
    focusFor = (sid) => sid ? { tag: "INPUT", type: "text", editable: true, frame: false, hasFocus: false, origin: `https://${sid}.example` } : fieldOf;
    await expect(enterSecret(ts, tab, "{{secret:demo.password}}", o())).rejects.toMatchObject({ cause: "bad_request" });
    expect(backend.sent.filter((s) => s.method === "Emulation.setFocusEmulationEnabled")).toEqual([]);
    expect(inputs()).toEqual([]);
  });

  it("check_origin on: a listed origin types", async () => {
    await core.close(); await sessions.close(); await gate.close();
    await start("browser:\n  secrets:\n    check_origin: true\n");
    await core.vault.set(SITE_NS, "demo", "origins", "https://demo.example", { source: "tool", secret: false });
    const r = await enterSecret(ts, tab, "{{secret:demo.password}}", o());
    expect(r.verified).toBe(true);
    expect(typed).toBe(PASSWORD);
  });

  it("a connector key is typed only with the page entry on (check_origin on)", async () => {
    await core.close(); await sessions.close(); await gate.close();
    await start("browser:\n  secrets:\n    check_origin: true\n");
    await core.vault.set("kis", "default", "app_key", "kisAppKey-987654", { source: "tool", secret: true });
    await expect(enterSecret(ts, tab, "{{secret:kis.default.app_key}}", o())).rejects.toMatchObject({ cause: "origin_mismatch" });
    expect(inputs()).toEqual([]);
    expect(ts.secrets.size).toBe(0);
    await core.vault.kvSet(PAGE_ENTRY_NS, "kis", "on");
    const r = await enterSecret(ts, tab, "{{secret:kis.default.app_key}}", o());
    expect(r.verified).toBe(true);
    expect(typed).toBe("kisAppKey-987654");
  });

  describe("a page cannot fake the field or its origin (I1)", () => {
    async function checking(): Promise<void> {
      await core.close(); await sessions.close(); await gate.close();
      await start("browser:\n  secrets:\n    check_origin: true\n");
      await core.vault.set(SITE_NS, "demo", "origins", "https://bank.example", { source: "tool", secret: false });
    }
    /** The page's own world lies (a forged activeElement and contentDocument claim a bank field); an isolated world sees the truth. */
    const forged = { frame: false, hasFocus: true, origin: "https://bank.example", tag: "INPUT", type: "password", editable: true, cleared: true };

    it("the root's origin is the frame tree's, whatever the page's JS answers", async () => {
      await checking();
      backend.answer("Page.getFrameTree", (_t, sid) => sid === undefined ? { frameTree: { frame: { id: "MAIN", loaderId: "L1", securityOrigin: "https://evil.example", url: "https://evil.example/" } } } : {});
      let world = 0;
      backend.answer("Page.createIsolatedWorld", () => ({ executionContextId: 70 + ++world }));
      backend.answer("Runtime.evaluate", (_t, _sid, p) => {
        const q = p as { expression: string; contextId?: number };
        return { result: { value: q.contextId === undefined ? forged : { ...forged, origin: "https://evil.example" } } };
      });
      await expect(enterSecret(ts, tab, "{{secret:demo.password}}", o())).rejects.toMatchObject({ cause: "origin_mismatch" });
      expect(inputs()).toEqual([]);
      expect(ts.secrets.size).toBe(0);
      const evals = backend.sent.filter((s) => s.method === "Runtime.evaluate");
      expect(evals.length).toBeGreaterThan(0);
      for (const e of evals) expect((e.params as { contextId?: number }).contextId).toBeGreaterThan(70);
      expect(backend.sent.find((s) => s.method === "Page.createIsolatedWorld")!.params).toMatchObject({ frameId: "MAIN" });
    });

    it("a cross-origin child's origin is its own frame tree's (or its target's address), not the probe's", async () => {
      await checking();
      fieldOf = { tag: "IFRAME", editable: false, origin: "https://bank.example", frame: true, hasFocus: true };
      backend.emit({ kind: "cdp", tabId: tab, method: "Target.attachedToTarget", params: { sessionId: "c1", targetInfo: { targetId: "F1", type: "iframe", url: "https://evil.example/f" }, waitingForDebugger: false } });
      focusFor = (sid) => (sid === "c1" ? forged : fieldOf);
      await expect(enterSecret(ts, tab, "{{secret:demo.password}}", o())).rejects.toMatchObject({ cause: "origin_mismatch" });
      expect(inputs()).toEqual([]);
      expect(backend.sent.filter((s) => s.method === "Page.createIsolatedWorld" && s.sessionId === "c1").map((s) => s.params)).toEqual([expect.objectContaining({ frameId: "F1" })]);
    });

    it("descends into a same-process frame the tree names, taking that frame's origin", async () => {
      backend.answer("Page.getFrameTree", (_t, sid) => sid === undefined ? {
        frameTree: { frame: { id: "MAIN", loaderId: "L1", securityOrigin: "https://demo.example" }, childFrames: [
          { frame: { id: "SUB0", loaderId: "L2", securityOrigin: "https://ads.example" } },
          { frame: { id: "SUB1", loaderId: "L3", securityOrigin: "https://inner.example" } },
        ] },
      } : {});
      const contexts = new Map<number, string>();
      backend.answer("Page.createIsolatedWorld", (_t, _s, p) => { const id = 80 + contexts.size; contexts.set(id, (p as { frameId: string }).frameId); return { executionContextId: id }; });
      backend.answer("Runtime.evaluate", (_t, _s, p) => {
        const q = p as { expression: string; contextId: number };
        const frame = contexts.get(q.contextId);
        if (q.expression === INDEX_PROBE) return { result: { value: frame === "SUB1" ? 1 : 0 } };
        if (frame === "MAIN") return { result: { value: { frame: true, index: 1, hasFocus: true, tag: "IFRAME", editable: false, value: "" } } };
        if (q.expression === VERIFY_PROBE) return { result: { value: { frame: false, hasFocus: true, value: typed } } };
        if (frame === "never") return { result: { value: { frame: true, index: 1, hasFocus: true, tag: "IFRAME", editable: false } } };
        return { result: { value: { frame: false, hasFocus: true, tag: "INPUT", type: "password", editable: true, cleared: true } } };
      });
      const r = await enterSecret(ts, tab, "{{secret:demo.password}}", o());
      expect(r).toMatchObject({ origin: "https://inner.example", verified: true });
      expect(typed).toBe(PASSWORD);
    });
  });

  it("keys mode leaks no character of the value into an answer, event or report", async () => {
    const odd = "Q#~!^%&*Z";
    await core.vault.set(SITE_NS, "demo", "odd", odd, { source: "tool", secret: true });
    const report = vi.spyOn(ts.session, "report");
    const r = await enterSecret(ts, tab, "{{secret:demo.odd}}", o({ mode: "keys" }));
    expect(typed).toBe(odd);
    const seen = JSON.stringify([r, ts.session.events.since(0), report.mock.calls]);
    for (const ch of odd) expect(seen).not.toContain(ch);
    // Probes are code and may hold such characters; no command carries the whole value, and the keys carry it one by one.
    expect(backend.sent.filter((c) => JSON.stringify(c).includes(odd))).toEqual([]);
    const keys = backend.sent.filter((c) => c.method === "Input.dispatchKeyEvent").map((c) => (c.params as { type: string; text?: string })).filter((k) => k.type === "keyDown").map((k) => k.text);
    expect(keys.join("")).toBe(odd);
  });
});

describe("enterSecret: physical keys, canvases and control characters (B4 Task 3)", () => {
  const canvas = (): void => { fieldOf = { tag: "CANVAS", editable: false, origin: "https://demo.example", frame: false, hasFocus: true }; };
  const keyEvents = (): { type: string; key: string; code: string; text?: string; modifiers?: number }[] =>
    backend.sent.filter((s) => s.method === "Input.dispatchKeyEvent").map((s) => s.params as { type: string; key: string; code: string; text?: string; modifiers?: number });

  it("field any types into a canvas by physical keys: held before the first Input, verified false, readback none, no value in any answer", async () => {
    canvas();
    const heldAtFirst: number[] = [];
    backend.answer("Input.dispatchKeyEvent", () => { heldAtFirst.push(ts.secrets.size); return {}; });
    const report = vi.spyOn(ts.session, "report");
    const r = await enterSecret(ts, tab, "{{secret:demo.password}}", o({ mode: "physical", field: "any" }));
    expect(r).toMatchObject({ verified: false, readback: "none", origin: "https://demo.example", names: ["demo.password"] });
    expect(heldAtFirst[0]).toBe(1);
    const ev = keyEvents();
    expect(ev.every((e) => e.text === undefined)).toBe(true);
    expect(ev.filter((e) => e.type === "rawKeyDown").map((e) => e.code)).toContain("ShiftLeft");   // "P" of Pw-demo
    expect(ev.filter((e) => e.type !== "keyUp" && e.key !== "Shift").map((e) => e.key).join("")).toBe(PASSWORD);
    const seen = JSON.stringify([r, ts.session.events.since(0), report.mock.calls]);
    expect(seen.split(PASSWORD).length - 1).toBe(0);
    expect(backend.sent.filter((c) => c.method === "Runtime.evaluate" && (c.params as { expression: string }).expression === VERIFY_PROBE)).toEqual([]);
    expect(report).toHaveBeenCalledWith("secret.entered", expect.objectContaining({ verified: false }));
  });

  it("field text still refuses a canvas, sending nothing", async () => {
    canvas();
    await expect(enterSecret(ts, tab, "{{secret:demo.password}}", o({ mode: "physical" }))).rejects.toMatchObject({ cause: "bad_request", message: expect.stringContaining("not a text field (canvas)") });
    expect(inputs()).toEqual([]);
  });

  it("field any keeps the origin rule", async () => {
    await core.close();
    await sessions.close();
    await gate.close();
    await start("browser:\n  secrets:\n    check_origin: true\n");
    await core.vault.set(SITE_NS, "demo", "origins", "https://other.example", { source: "tool", secret: true });
    canvas();
    await expect(enterSecret(ts, tab, "{{secret:demo.password}}", o({ mode: "physical", field: "any" }))).rejects.toMatchObject({ cause: "origin_mismatch" });
    expect(inputs()).toEqual([]);
    expect(ts.secrets.size).toBe(0);
  });

  it("keys mode control characters (m7): a newline is an Enter key event", async () => {
    await core.vault.set(SITE_NS, "demo", "multi", "a\nb", { source: "tool", secret: true });
    await enterSecret(ts, tab, "{{secret:demo.multi}}", o({ mode: "keys" }));
    expect(keyEvents().map((e) => `${e.type}:${e.key}:${JSON.stringify(e.text)}`)).toEqual([
      "keyDown:a:\"a\"", "keyUp:a:undefined", "keyDown:Enter:\"\\r\"", "keyUp:Enter:undefined", "keyDown:b:\"b\"", "keyUp:b:undefined",
    ]);
    expect(keyEvents()[2]).toMatchObject({ code: "Enter" });
  });

  it("J16 for physical: a remote route with a site name is refused before any Input", async () => {
    await expect(enterSecret(ts, tab, "{{secret:demo.password}}", o({ mode: "physical", field: "any", route: "remote" }))).rejects.toMatchObject({ cause: "bad_request", message: expect.stringContaining("J16") });
    expect(inputs()).toEqual([]);
    expect(ts.secrets.size).toBe(0);
  });

  it("a character with no key is refused without naming it, and nothing is typed", async () => {
    await core.vault.set(SITE_NS, "demo", "wide", "pass\u00e9word", { source: "tool", secret: true });
    canvas();
    const e = await enterSecret(ts, tab, "{{secret:demo.wide}}", o({ mode: "physical", field: "any" })).catch((x: unknown) => x as Error);
    expect(e).toMatchObject({ cause: "bad_request" });
    expect((e as Error).message).not.toContain("\u00e9");
    expect(inputs()).toEqual([]);
  });

  it("a key that went down is released when the next one fails (Q1)", async () => {
    canvas();
    const real = ts.session.command.bind(ts.session);
    let downs = 0;
    vi.spyOn(ts.session, "command").mockImplementation((tabId, method, params, opts) => {
      if (method === "Input.dispatchKeyEvent" && (params as { type: string }).type === "rawKeyDown" && ++downs === 2) return Promise.reject(new SonbalError("bad_request", "a dialog is open"));
      return real(tabId, method, params, opts);
    });
    await core.vault.set(SITE_NS, "demo", "upper", "Abc", { source: "tool", secret: true });
    await expect(enterSecret(ts, tab, "{{secret:demo.upper}}", o({ mode: "physical", field: "any" }))).rejects.toMatchObject({ message: "a dialog is open" });
    const ev = keyEvents();
    expect(ev.filter((e) => e.type === "rawKeyDown").length).toBe(1);   // Shift only: KeyA was refused
    expect(ev.filter((e) => e.type === "keyUp").map((e) => e.code)).toEqual(["ShiftLeft"]);
  });

  it("Q12: typing the secret key by key leaves no key in the gate trace", async () => {
    await core.close();
    await sessions.close();
    await gate.close();
    await start("browser:\n  trace: true\n");
    canvas();
    await enterSecret(ts, tab, "{{secret:demo.password}}", o({ mode: "physical", field: "any" }));
    // Positive control: a client command is written to the same trace, so an empty file means no keys, not no trace.
    ts.session.onTrace({ client: "probe", route: "tab", method: "Page.navigate", params: {}, ms: 1, answer_bytes: 0 });
    const dir = join(core.paths.logs, "browser-trace");
    const text = existsSync(dir) ? readdirSync(dir).map((f) => readFileSync(join(dir, f), "utf8")).join("") : "";
    expect(text).toContain("Page.navigate");
    expect(text).not.toContain("Input.dispatchKeyEvent");
    expect(text).not.toContain("KeyD");
  });

  describe("fix round 1", () => {
    const attach = (...ids: string[]): void => { for (const id of ids) backend.emit({ kind: "cdp", tabId: tab, method: "Target.attachedToTarget", params: { sessionId: id, targetInfo: { targetId: `F${id}`, type: "iframe", url: `https://${id}.example/f` }, waitingForDebugger: false } }); };

    it("field any refuses a frame the browser did not name: no frame is guessed, nothing typed or held", async () => {
      fieldOf = { tag: "IFRAME", editable: false, origin: "https://demo.example", frame: true, hasFocus: true };
      await expect(enterSecret(ts, tab, "{{secret:demo.password}}", o({ mode: "physical", field: "any" }))).rejects.toMatchObject({
        cause: "bad_request", message: expect.stringContaining("cannot find"), extra: { hints: [expect.stringContaining("no frame is guessed")], next_steps: [expect.stringContaining("click into")] },
      });
      expect(inputs()).toEqual([]);
      expect(ts.secrets.size).toBe(0);
    });

    it("field any: a probe failure is not turned into a frame guess", async () => {
      backend.answer("Runtime.evaluate", () => { throw new SonbalError("bad_request", "probe broke"); });
      await expect(enterSecret(ts, tab, "{{secret:demo.password}}", o({ mode: "physical", field: "any" }))).rejects.toThrow();
      expect(inputs()).toEqual([]);
    });

    it("field any stops typing when the focus moves from one iframe to another", async () => {
      fieldOf = { tag: "IFRAME", editable: false, origin: "https://demo.example", frame: true, hasFocus: true };
      attach("c1", "c2");
      focusFor = (sid) => ({ tag: "CANVAS", editable: false, frame: false, hasFocus: true, origin: `https://${sid}.example`, ...(sid === undefined ? fieldOf : {}) });
      backend.answer("DOM.describeNode", () => ({ node: { nodeName: "IFRAME", frameId: backend.sent.filter((s) => s.method === "Input.dispatchKeyEvent").length >= 6 ? "Fc2" : "Fc1" } }));
      const r = await enterSecret(ts, tab, "{{secret:demo.password}}", o({ mode: "physical", field: "any" }));
      expect(r.verified).toBe(false);
      expect(r.hints).toContain("the focus moved while the secret was typed; typing stopped");
      const downs = backend.sent.filter((s) => s.method === "Input.dispatchKeyEvent" && (s.params as { type: string }).type === "rawKeyDown").length;
      expect(downs).toBeLessThan(PASSWORD.length);
      expect(downs).toBeGreaterThan(0);
    });

    it("physical typing pauses between keys", async () => {
      fieldOf = { tag: "CANVAS", editable: false, origin: "https://demo.example", frame: false, hasFocus: true };
      await core.vault.set(SITE_NS, "demo", "ab", "abcdef", { source: "tool", secret: true });
      await enterSecret(ts, tab, "{{secret:demo.ab}}", o({ mode: "physical", field: "any" }));
      expect(clock.slept.filter((m) => m === 10)).toHaveLength(5);
    });

    it("the deadline passing inside a unit ends the typing with the partial hint, not unreachable", async () => {
      fieldOf = { tag: "CANVAS", editable: false, origin: "https://demo.example", frame: false, hasFocus: true };
      await core.vault.set(SITE_NS, "demo", "caps", "aBc", { source: "tool", secret: true });
      const dl = clock.now() + 1_000;
      // After the first key the clock passes the deadline; "B" then runs out of time between its Shift and its key.
      backend.answer("Input.dispatchKeyEvent", (_t, _s, p) => { if ((p as { key: string }).key === "Shift") clock.advance(2_000); return {}; });
      const r = await enterSecret(ts, tab, "{{secret:demo.caps}}", o({ mode: "physical", field: "any", deadline: dl }));
      expect(r.hints).toContain("the call's time ran out while the secret was typed; typing stopped (part of it is in the field)");
      expect(backend.sent.filter((s) => s.method === "Input.dispatchKeyEvent" && (s.params as { type: string; code: string }).type === "keyUp" && (s.params as { code: string }).code === "ShiftLeft")).toHaveLength(1);
    });
  });

  describe("fix round 2", () => {
    it("a browser that is gone on the first key is the failure: unreachable, no secret.entered, no result", async () => {
      fieldOf = { tag: "CANVAS", editable: false, origin: "https://demo.example", frame: false, hasFocus: true };
      backend.answer("Input.dispatchKeyEvent", () => { throw new SonbalError("unreachable", "the browser is gone"); });
      const report = vi.spyOn(ts.session, "report");
      await expect(enterSecret(ts, tab, "{{secret:demo.password}}", o({ mode: "physical", field: "any" }))).rejects.toMatchObject({ cause: "unreachable", message: expect.stringContaining("gone") });
      expect(report).not.toHaveBeenCalledWith("secret.entered", expect.anything());
    });

    it("a failed enterSecret lets go of a mouse button held on the tab", async () => {
      const mouseEvents = (): string[] => backend.sent.filter((s) => s.method === "Input.dispatchMouseEvent").map((s) => (s.params as { type: string }).type);
      await sendMouse(ts, tab, { x: 1, y: 2, action: "down" }, { deadline: clock.now() + 60_000 });
      fieldOf = { tag: "BUTTON", editable: false, origin: "https://demo.example", frame: false, hasFocus: true };
      await expect(enterSecret(ts, tab, "{{secret:demo.password}}", o())).rejects.toMatchObject({ cause: "bad_request" });
      expect(mouseEvents()).toEqual(["mousePressed", "mouseReleased"]);
    });

    it("a J16 refusal (a site entry from a hub route) lets go of a held mouse button too (final review M8)", async () => {
      const mouseEvents = (): string[] => backend.sent.filter((s) => s.method === "Input.dispatchMouseEvent").map((s) => (s.params as { type: string }).type);
      await sendMouse(ts, tab, { x: 1, y: 2, action: "down" }, { deadline: clock.now() + 60_000 });
      await expect(enterSecret(ts, tab, "{{secret:demo.password}}", o({ route: "attached" }))).rejects.toMatchObject({ cause: "bad_request", message: expect.stringContaining("J16") });
      expect(mouseEvents()).toEqual(["mousePressed", "mouseReleased"]);
    });
  });
});
