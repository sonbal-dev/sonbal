// sonbal.fill in browser_run (B3 Task 8): the child asks the daemon to type {{secret:}} names into the locator's field;
// the daemon maps the page's target id to a tab the session owns and the gate types. The child (the real bundle with a
// stand-in playwright-core) never gets a value, and plain Playwright input refuses placeholders.
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { ChildProcess } from "node:child_process";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { Session } from "../../../src/mcp/session.js";
import { liveUseOf, sessionKeyOf } from "../../../src/mcp/tools/browser/common.js";
import { runHostOf } from "../../../src/web/control/engines/run-host.js";
import { SITE_NS } from "../../../src/core/site.js";
import { sessionHelpers } from "../../../src/mcp/tools/browser/run.js";
import { FOCUS_CLEAR_PROBE, FOCUS_PROBE, VERIFY_PROBE } from "../../../src/web/control/secret-input.js";
import { REMOTE_CLIPBOARD_HINT } from "../../../src/web/control/clipboard.js";
import { buildRunChild, runRig, writeFakePlaywright, type RunRig } from "../../helpers/browser-run.js";
import { tmpDir } from "../../helpers/tmp-dir.js";
import { readAll } from "../../helpers/test-core.js";

const PASSWORD = "Pw-demo-123456";
let script = "";
let fakeDir = "";
beforeAll(() => {
  script = buildRunChild();
  fakeDir = writeFakePlaywright(join(tmpDir("browser-run-secret-fake-"), "playwright-core"));
});

let rig: RunRig;
let tab = 0;
let typed = "";
beforeEach(async () => {
  rig = await runRig({ childScript: script, playwrightDir: fakeDir });
  tab = (await rig.withTab()).tab;
  typed = "";
  await rig.core.vault.set(SITE_NS, "demo", "password", PASSWORD, { source: "tool", secret: true });
  rig.backend.answer("Runtime.evaluate", (_t, _s, p) => {
    const expr = (p as { expression: string }).expression;
    const field = { tag: "INPUT", type: "password", editable: true, frame: false, hasFocus: true, origin: "https://demo.example", cleared: true };
    if (expr === FOCUS_PROBE || expr === FOCUS_CLEAR_PROBE) return { result: { value: field } };
    if (expr === VERIFY_PROBE) return { result: { value: { frame: false, hasFocus: true, value: typed } } };
    return { result: { value: "visible" } };
  });
  rig.backend.answer("Input.insertText", (_t, _s, p) => { typed += (p as { text: string }).text; return {}; });
  rig.backend.answer("Page.getFrameTree", () => ({ frameTree: { frame: { id: "MAIN", loaderId: "L1", securityOrigin: "https://demo.example" } } }));
});
afterEach(async () => { vi.restoreAllMocks(); await rig.close(); });

describe("browser_run: sonbal.fill", () => {
  it("the daemon types into the owned tab of the page's target; the child and the answer never hold the value", async () => {
    const r = await rig.raw({ code: 'return await sonbal.fill(page.locator("#p"), "{{secret:demo.password}}")' });
    const text = (r.content[0] as { text: string }).text;
    expect(JSON.parse(text)).toMatchObject({ ok: true, data: { entered: ["demo.password"], origin: "https://demo.example", verified: true } });
    expect(typed).toBe(PASSWORD);
    const inserts = rig.backend.sent.filter((s) => s.method === "Input.insertText");
    expect(inserts.map((s) => s.tabId)).toEqual([tab]);
    expect(text).not.toContain(PASSWORD);
    expect(JSON.stringify(rig.backend.sent.filter((s) => s.method !== "Input.insertText"))).not.toContain(PASSWORD);
    // The code's own Playwright input is refused, and nothing reaches the field.
    const before = typed;
    expect(await rig.call({ code: 'await page.fill("#p", "{{secret:demo.password}}")' })).toMatchObject({ ok: false, cause: "bad_request", error: expect.stringContaining("sonbal.fill(locator, text)") });
    expect(typed).toBe(before);
  });

  it("a target id the session does not own is tab_not_owned, and nothing is typed", async () => {
    const ts = rig.tools.get({ client: "local|claude-code", name: "default" })!;
    const helpers = sessionHelpers(rig.core, { ts } as never, tab, 0);
    const cx = { signal: new AbortController().signal, deadline: Date.now() + 10_000, images: [] };
    await expect(helpers.fill!({ text: "{{secret:demo.password}}", targetId: "NOT-OURS" }, cx)).rejects.toMatchObject({ cause: "tab_not_owned" });
    await expect(helpers.fill!({ text: "{{secret:demo.password}}" }, cx)).rejects.toMatchObject({ cause: "bad_request" });
    expect(typed).toBe("");
  });

  it("the value appears 0 times in what crosses the IPC to and from the child", async () => {
    const sent: string[] = [];
    // `send` is an own property of each forked child, set up by Node: wrap it when the child spawns, and read what it
    // sends to the daemon from its "message" events.
    const emit = ChildProcess.prototype.emit;
    vi.spyOn(ChildProcess.prototype, "emit").mockImplementation(function (this: ChildProcess, event: string | symbol, ...a: unknown[]) {
      if (event === "message") sent.push(JSON.stringify(a[0]));
      if (event === "spawn" && typeof this.send === "function") {
        const own = this.send.bind(this) as (...x: unknown[]) => boolean;
        this.send = ((...x: unknown[]) => { sent.push(JSON.stringify(x[0])); return own(...x); }) as never;
      }
      return (emit as (...x: unknown[]) => boolean).call(this, event, ...a);
    } as never);
    const r = await rig.call({ code: 'return await sonbal.fill(page.locator("#p"), "{{secret:demo.password}}")' });
    expect(r).toMatchObject({ ok: true, data: { verified: true } });
    expect(sent.some((m) => m.includes('"type":"run"'))).toBe(true);
    expect(sent.some((m) => m.includes('"type":"helper-result"'))).toBe(true);
    expect(sent.filter((m) => m.includes(PASSWORD))).toEqual([]);
  });

  it("a hub (remote) route cannot type a site entry through sonbal.fill (J16): bad_request, nothing typed", async () => {
    const remote = new Session({ id: "s-remote", client: "claude-code", route: "remote", capabilities: {} });
    const key = sessionKeyOf(remote, "default", undefined, liveUseOf(rig.core)).key;
    const ts = await rig.tools.open(key);
    ts.use((await ts.session.openTab("https://work.example/")).tabId);
    runHostOf(ts, rig.core, { childScript: script, playwrightDir: async () => fakeDir, tmpRoot: rig.tmpRoot });
    rig.backend.sent.length = 0;
    const r = await rig.call({ code: 'return await sonbal.fill(page.locator("#p"), "{{secret:demo.password}}")', session: "default" }, remote);
    expect(r).toMatchObject({ ok: false, cause: "bad_request", error: expect.stringContaining("(J16)") });
    expect(rig.backend.sent.filter((s) => s.method === "Input.insertText")).toEqual([]);
    expect(typed).toBe("");
  });
});

// B4 Task 6: sonbal.keys, sonbal.paste and sonbal.setEditorText with a placeholder or into an editor the page does not know.
describe("browser_run: the editorText and input helpers", () => {
  const SECRET = "{{secret:demo.password}}";
  const LOCAL = { t: { session: { info: { route: "local" } } } };
  const cx = () => ({ signal: new AbortController().signal, deadline: Date.now() + 10_000, images: [] });
  const helpersOf = (route = "local") => {
    const ts = rig.tools.get({ client: "local|claude-code", name: "default" })!;
    return { ts, helpers: sessionHelpers(rig.core, { ts, t: { session: { info: { route } } } } as never, tab, 0), targetId: ts.session.ownedTabs().find((t) => t.tabId === tab)!.targetId };
  };
  const sentText = (): string => JSON.stringify(rig.backend.sent);
  /** The page's answers for an editor test: a frame tree of `origin`, a node for the selector, and the read-back text. */
  const editorPage = (o: { origin?: string; back?: () => string; page?: unknown; node?: number; focusOnNode?: boolean } = {}) => {
    const origin = o.origin ?? "https://demo.example";
    rig.backend.answer("Page.getFrameTree", () => ({ frameTree: { frame: { id: "MAIN", loaderId: "L1", securityOrigin: origin } } }));
    rig.backend.answer("DOM.getDocument", () => ({ root: { nodeId: 1 } }));
    rig.backend.answer("DOM.querySelector", () => ({ nodeId: o.node ?? 7 }));
    rig.backend.answer("DOM.resolveNode", () => ({ object: { objectId: "OBJ1" } }));
    // The focus check asks whether the node holds document.activeElement; the editor function answers the page's result.
    rig.backend.answer("Runtime.callFunctionOn", (_t, _s, p) => ({ result: { value: (p as { functionDeclaration: string }).functionDeclaration.includes("this.contains") ? (o.focusOnNode ?? true) : o.page ?? { editor: "monaco", back: PASSWORD } } }));
    rig.backend.answer("Runtime.evaluate", (_t, _s, p) => {
      const expr = (p as { expression: string }).expression;
      const field = { tag: "TEXTAREA", editable: true, frame: false, hasFocus: true, origin };
      if (expr === FOCUS_PROBE || expr === FOCUS_CLEAR_PROBE) return { result: { value: field } };
      if (expr === VERIFY_PROBE) return { result: { value: { frame: false, hasFocus: true, value: typed } } };
      if (o.back !== undefined && expr.includes('"selector"')) return { result: { value: o.back() } };
      return { result: { value: "visible" } };
    });
  };

  it("input: a plain keys send, a held click and a paste give browser_input's answers on the page's tab", async () => {
    const { helpers, targetId } = helpersOf();
    editorPage();
    const k = await helpers.input!({ tab: targetId, keys: { text: "ab", mode: "physical" } }, cx());
    expect(k).toMatchObject({ sent: "keys", mode: "physical", events: expect.any(Number) });
    const m = await helpers.input!({ tab: targetId, mouse: { x: 5, y: 6, action: "click", hold_ms: 120 } }, cx());
    expect(m).toMatchObject({ sent: "mouse", action: "click" });
    const p = await helpers.input!({ tab: targetId, paste: { text: "hello" } }, cx());
    expect(p).toMatchObject({ sent: "paste", length: 5 });
    expect(rig.backend.calls).toContain(`writeClipboard("hello")`);
    // Not a tab of this session, and none of the three: refused.
    await expect(helpers.input!({ tab: "NOT-OURS", keys: { text: "a", mode: "text" } }, cx())).rejects.toMatchObject({ cause: "tab_not_owned" });
    await expect(helpers.input!({ tab: targetId }, cx())).rejects.toMatchObject({ cause: "bad_request" });
  });

  it("keys with plain and placeholder text mixed: the daemon types all of it, and the answer names the entry, never the value", async () => {
    editorPage();
    const r = await rig.raw({ code: `return await sonbal.keys({ text: "a ${SECRET} b", mode: "physical" })` });
    const text = (r.content[0] as { text: string }).text;
    expect(JSON.parse(text)).toMatchObject({ ok: true, data: { sent: "keys", entered: ["demo.password"], origin: "https://demo.example" } });
    expect(text).not.toContain(PASSWORD);
    expect(rig.backend.sent.filter((s) => s.method === "Input.dispatchKeyEvent").length).toBeGreaterThan(PASSWORD.length);
  });

  it("paste with plain and placeholder text mixed: the clipboard gets the whole text, the earlier text is put back, the answer holds no value", async () => {
    editorPage();
    rig.backend.readClipboard = async () => ({ kind: "text", text: "earlier words" });
    const r = await rig.raw({ code: `return await sonbal.paste("x ${SECRET} y")` });
    const text = (r.content[0] as { text: string }).text;
    expect(JSON.parse(text)).toMatchObject({ ok: true, data: { sent: "paste", entered: ["demo.password"], clipboard: "restored" } });
    expect(rig.backend.calls).toContain(`writeClipboard(${JSON.stringify(`x ${PASSWORD} y`)})`);
    expect(rig.backend.calls).toContain(`writeClipboard("earlier words")`);
    expect(text).not.toContain(PASSWORD);
    expect(text).not.toContain("earlier words");
  });

  it("editorText paste: focuses the selector's node, selects all, pastes, reads back; verified says the text came through", async () => {
    const { helpers, targetId } = helpersOf();
    let shown = "";
    editorPage({ back: () => shown });
    rig.backend.onWrite = (t) => { shown = t; };
    const r = await helpers.editorText!({ mode: "paste", selector: "#e", text: "hello\nworld", targetId }, cx());
    expect(r).toEqual({ editor: "paste", length: 11, verified: true });
    const order = rig.backend.sent.map((s) => s.method);
    expect(order.indexOf("DOM.focus")).toBeGreaterThanOrEqual(0);
    expect(rig.backend.sent.find((s) => s.method === "DOM.focus")).toMatchObject({ tabId: tab, params: { nodeId: 7 } });
    expect(order.indexOf("DOM.focus")).toBeLessThan(order.indexOf("Input.dispatchKeyEvent"));
    expect(rig.backend.calls).toContain(`writeClipboard(${JSON.stringify("hello\nworld")})`);
    // A page that changed the text: not verified.
    shown = "";
    rig.backend.onWrite = (t) => { shown = `${t}!`; };
    expect(await helpers.editorText!({ mode: "paste", selector: "#e", text: "abc", targetId }, cx())).toMatchObject({ editor: "paste", length: 4, verified: false });
  });

  it("editorText paste: an element the page could not focus (focused false) is clicked at its centre after DOM.focus", async () => {
    const { helpers, targetId } = helpersOf();
    editorPage({ back: () => "abc" });
    rig.backend.answer("DOM.getBoxModel", () => ({ model: { content: [10, 20, 30, 20, 30, 40, 10, 40] } }));
    expect(await helpers.editorText!({ mode: "paste", selector: "#wrap", text: "abc", focused: false, targetId }, cx())).toMatchObject({ editor: "paste", verified: true });
    const pressed = rig.backend.sent.find((s) => s.method === "Input.dispatchMouseEvent" && (s.params as { type: string }).type === "mousePressed")!;
    expect(pressed.params).toMatchObject({ x: 20, y: 30 });
    expect(rig.backend.sent.findIndex((s) => s.method === "DOM.focus")).toBeLessThan(rig.backend.sent.indexOf(pressed));
  });

  it("editorText: a selector that matches nothing (in the top frame) is bad_request, and nothing is pasted", async () => {
    const { helpers, targetId } = helpersOf();
    editorPage({ node: 0 });
    await expect(helpers.editorText!({ mode: "paste", selector: "#in-a-frame", text: "x", targetId }, cx())).rejects.toMatchObject({ cause: "bad_request", message: expect.stringContaining("top frame") });
    await expect(helpers.editorText!({ selector: "#m", text: SECRET, targetId }, cx())).rejects.toMatchObject({ cause: "bad_request" });
    expect(rig.backend.sent.filter((s) => s.method === "Runtime.callFunctionOn")).toEqual([]);
    expect(rig.backend.calls.filter((c) => c.startsWith("writeClipboard"))).toEqual([]);
    // Neither a secret nor mode paste: refused.
    await expect(helpers.editorText!({ selector: "#m", text: "plain", targetId }, cx())).rejects.toMatchObject({ cause: "bad_request" });
  });

  it("editorText with a secret: the value is held before it goes in, is only the callFunctionOn argument, and is in no answer, event or audit", async () => {
    const { ts, helpers, targetId } = helpersOf();
    let heldAtCall = -1;
    editorPage();
    rig.backend.answer("Runtime.callFunctionOn", () => { heldAtCall = ts.secrets.size; return { result: { value: { editor: "monaco", back: PASSWORD } } }; });
    rig.backend.answer("Runtime.callFunctionOn", (_t, _s, p) => { if ((p as { functionDeclaration: string }).functionDeclaration.includes("this.contains")) return { result: { value: true } }; heldAtCall = ts.secrets.size; return { result: { value: { editor: "monaco", back: PASSWORD } } }; });
    const r = await rig.raw({ code: `return await sonbal.setEditorText("${SECRET}", { selector: "#m" })` });
    const text = (r.content[0] as { text: string }).text;
    expect(JSON.parse(text)).toMatchObject({ ok: true, data: { editor: "monaco", length: SECRET.length, verified: true } });   // the placeholder's length, never the secret's (final review I5)
    expect(Object.keys(JSON.parse(text).data).sort()).toEqual(["editor", "length", "verified"]);
    expect(heldAtCall).toBeGreaterThan(0);
    const call = rig.backend.sent.find((s) => s.method === "Runtime.callFunctionOn")!;
    expect(rig.backend.sent.filter((s) => s.method === "Runtime.callFunctionOn")).toHaveLength(1);
    expect(call.params).toMatchObject({ objectId: "OBJ1", arguments: [{ value: { text: PASSWORD, selector: "#m" } }] });
    expect((call.params as { functionDeclaration: string }).functionDeclaration).not.toContain(PASSWORD);
    // The value is nowhere else the daemon sent, said or recorded.
    expect(JSON.stringify(rig.backend.sent.filter((s) => s !== call))).not.toContain(PASSWORD);
    expect(text).not.toContain(PASSWORD);
    expect(JSON.stringify(ts.session.events.since(0))).not.toContain(PASSWORD);
    expect(readAll(rig.core.paths.audit).split(PASSWORD)).toHaveLength(1);
    void helpers; void targetId;
  });

  it("editorText with a secret judges the origin of the top frame: another site's secret is refused and nothing is held or sent", async () => {
    writeFileSync(rig.core.paths.config, "browser:\n  secrets:\n    check_origin: true\n");
    rig.core.config.reload();
    await rig.core.vault.set(SITE_NS, "demo", "origins", "https://demo.example", { source: "tool", secret: false });
    const { ts, helpers, targetId } = helpersOf();
    editorPage({ origin: "https://evil.example" });
    await expect(helpers.editorText!({ selector: "#m", text: SECRET, targetId }, cx())).rejects.toMatchObject({ cause: "origin_mismatch" });
    expect(ts.secrets.size).toBe(0);
    expect(rig.backend.sent.filter((s) => s.method === "Runtime.callFunctionOn")).toEqual([]);
  });

  it("editorText with a secret into an editor the page does not know: pasted, read back, the clipboard put back; the answer holds the three fields and the clipboard", async () => {
    const { helpers, targetId } = helpersOf();
    let shown = "";
    editorPage({ page: { editor: "unknown", focused: true }, back: () => shown });
    // The editor takes the first write (the paste); the restore of the earlier clipboard text is not the editor's.
    rig.backend.onWrite = (t) => { if (shown === "") shown = t; };
    rig.backend.readClipboard = async () => ({ kind: "text", text: "earlier words" });
    const r = await helpers.editorText!({ selector: "#m", text: SECRET, targetId }, cx());
    expect(r).toEqual({ editor: "paste", length: SECRET.length, verified: true, clipboard: "restored", hints: [REMOTE_CLIPBOARD_HINT] });   // final review I5, I7
    expect(JSON.stringify(r)).not.toContain(PASSWORD);
    expect(rig.backend.calls).toContain(`writeClipboard("earlier words")`);
  });

  it("no selector: a secret allowed for the focused iframe's origin is not written into the top page (judged on the top frame, whose focus is required)", async () => {
    writeFileSync(rig.core.paths.config, "browser:\n  secrets:\n    check_origin: true\n");
    rig.core.config.reload();
    await rig.core.vault.set(SITE_NS, "demo", "origins", "https://demo.example", { source: "tool", secret: false });
    const { ts, helpers, targetId } = helpersOf();
    editorPage({ origin: "https://evil.example" });
    // The top page is evil.example; the focus is in its iframe of demo.example (a frame of the same process).
    rig.backend.answer("Page.getFrameTree", () => ({ frameTree: { frame: { id: "MAIN", loaderId: "L1", securityOrigin: "https://evil.example" }, childFrames: [{ frame: { id: "CH", loaderId: "L2", securityOrigin: "https://demo.example" } }] } }));
    let rootWorld: number | undefined;
    rig.backend.answer("Runtime.evaluate", (_t, _s, p) => {
      const { expression, contextId } = p as { expression: string; contextId?: number };
      if (expression === FOCUS_PROBE || expression === FOCUS_CLEAR_PROBE) {
        rootWorld ??= contextId;
        return { result: { value: contextId === rootWorld ? { frame: true, index: 0, hasFocus: true } : { tag: "TEXTAREA", editable: true, frame: false, hasFocus: true } } };
      }
      return { result: { value: 0 } };
    });
    await expect(helpers.editorText!({ text: SECRET, targetId }, cx())).rejects.toMatchObject({ cause: "bad_request", message: expect.stringContaining("top frame") });
    expect(rig.backend.sent.filter((s) => s.method === "Runtime.callFunctionOn")).toEqual([]);
    expect(ts.secrets.size).toBe(0);
  });

  it("a navigation between resolving the node and the call (the frame's loader changed): nothing is called", async () => {
    const { helpers, targetId } = helpersOf();
    editorPage();
    let n = 0;
    rig.backend.answer("Page.getFrameTree", () => ({ frameTree: { frame: { id: "MAIN", loaderId: `L${++n}`, securityOrigin: "https://demo.example" } } }));
    await expect(helpers.editorText!({ selector: "#m", text: SECRET, targetId }, cx())).rejects.toMatchObject({ cause: "bad_request", message: expect.stringContaining("navigated") });
    expect(rig.backend.sent.filter((s) => s.method === "Runtime.callFunctionOn" && !(s.params as { functionDeclaration: string }).functionDeclaration.includes("this.contains"))).toEqual([]);
  });

  it("an unverified secret answer carries the editor hint, and no value", async () => {
    editorPage({ page: { editor: "monaco", back: "other text" } });
    const r = await rig.call({ code: `return await sonbal.setEditorText("${SECRET}", { selector: "#m" })` });
    expect(r).toMatchObject({ ok: true, data: { editor: "monaco", verified: false, hint: expect.stringContaining("site's own API") } });
    expect(JSON.stringify(r)).not.toContain(PASSWORD);
  });

  it("the input helper carries browser_input's remote-desktop note", async () => {
    const { helpers, targetId } = helpersOf();
    editorPage();
    expect(await helpers.input!({ tab: targetId, mouse: { x: 1, y: 2, action: "move" } }, cx())).toMatchObject({ notes: [expect.stringContaining("remote desktop")] });
  });

  it("focused false and the element has no box: refused with the reason, nothing pasted", async () => {
    const { helpers, targetId } = helpersOf();
    editorPage({ back: () => "abc" });
    rig.backend.answer("DOM.getBoxModel", () => ({}));
    await expect(helpers.editorText!({ mode: "paste", selector: "#wrap", text: "abc", focused: false, targetId }, cx())).rejects.toMatchObject({ cause: "bad_request", message: expect.stringContaining("no box") });
    expect(rig.backend.calls.filter((c) => c.startsWith("writeClipboard"))).toEqual([]);
  });

  it("an unknown editor whose focus is not on the selector's node: refused before the paste", async () => {
    const { helpers, targetId } = helpersOf();
    editorPage({ page: { editor: "unknown", focused: true }, focusOnNode: false });
    await expect(helpers.editorText!({ selector: "#m", text: SECRET, targetId }, cx())).rejects.toMatchObject({ cause: "bad_request", message: expect.stringContaining("focus is not on the element") });
    expect(rig.backend.calls.filter((c) => c.startsWith("writeClipboard"))).toEqual([]);
  });

  it("a hub route (remote) cannot put a site secret through keys, paste or setEditorText (J16): bad_request, nothing typed, pasted or called", async () => {
    const remote = new Session({ id: "s-remote2", client: "claude-code", route: "remote", capabilities: {} });
    const key = sessionKeyOf(remote, "default", undefined, liveUseOf(rig.core)).key;
    const ts = await rig.tools.open(key);
    ts.use((await ts.session.openTab("https://work.example/")).tabId);
    runHostOf(ts, rig.core, { childScript: script, playwrightDir: async () => fakeDir, tmpRoot: rig.tmpRoot });
    editorPage();
    rig.backend.sent.length = 0;
    rig.backend.calls.length = 0;
    for (const code of [`return await sonbal.keys({ text: "${SECRET}", mode: "physical" })`, `return await sonbal.paste("a ${SECRET}")`, `return await sonbal.setEditorText("${SECRET}", { selector: "#m" })`]) {
      expect(await rig.call({ code, session: "default" }, remote)).toMatchObject({ ok: false, cause: "bad_request", error: expect.stringContaining("(J16)") });
    }
    expect(rig.backend.sent.filter((s) => ["Input.dispatchKeyEvent", "Input.insertText", "Runtime.callFunctionOn"].includes(s.method))).toEqual([]);
    expect(rig.backend.calls.filter((c) => c.startsWith("writeClipboard"))).toEqual([]);
  });
});
