// B4 Task 4: paste. The browser is a FakeBackend whose clipboard writes and reads are lines in `calls`, in order with the
// Input.* commands, so each test reads one list.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CallQueue } from "../../../src/core/calls.js";
import { SonbalError } from "../../../src/core/types.js";
import { SITE_NS } from "../../../src/core/site.js";
import type { ClipboardContent } from "../../../src/core/clipboard.js";
import { CLIPBOARD_LOCK, CLIPBOARD_SYNC_PROBE, pasteText, RESTORE_AFTER_MS } from "../../../src/web/control/clipboard.js";
import { pasteShapedCombo, sendKeys } from "../../../src/web/control/input.js";
import { makeControl } from "../../../src/web/control/diagnose.js";
import { CdpGate } from "../../../src/web/control/gate.js";
import { FOCUS_CLEAR_PROBE, FOCUS_PROBE, VERIFY_PROBE } from "../../../src/web/control/secret-input.js";
import type { SessionKey } from "../../../src/web/control/session.js";
import { ControlSessions } from "../../../src/web/control/sessions.js";
import { ToolSessions, type ToolSession } from "../../../src/web/control/tool-session.js";
import { CdpClient } from "../../helpers/cdp-client.js";
import { fakeClock } from "../../helpers/clock.js";
import { FakeBackend, tabOf } from "../../helpers/fake-backend.js";
import { testCore } from "../../helpers/test-core.js";

type Core = Awaited<ReturnType<typeof testCore>>;
const KEY: SessionKey = { client: "local|claude-code", name: "default" };
const PASSWORD = "Pw-demo-123456";
const EARLIER = "my earlier clipboard words";
const URL = "https://demo.example/login";

let clock: ReturnType<typeof fakeClock>;
let core: Core;
let backend: FakeBackend;
let sessions: ControlSessions;
let gate: CdpGate;
let tools: ToolSessions;
let ts: ToolSession;
let tab: number;

beforeEach(async () => {
  clock = fakeClock();
  backend = new FakeBackend();
  backend.tabList.push(tabOf(5, { url: URL }));
  core = await testCore({ clock });
  sessions = new ControlSessions(core, () => backend);
  gate = new CdpGate(core, (s) => sessions.bySecret(s));
  await gate.listen();
  tools = new ToolSessions(makeControl(core, gate, sessions), { queue: new CallQueue(), unreceived: () => [], core });
  ts = await tools.open(KEY);
  tab = (await ts.session.openTab(URL)).tabId;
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
  await gate.close();
  await core.close();
});

const o = (extra: { signal?: AbortSignal; route?: string | undefined } = {}): Parameters<typeof pasteText>[3] =>
  ({ route: "local", deadline: clock.now() + 600_000, core, ...extra });
/** The ordered record: clipboard lines and the key events as "type code[ m<modifiers>]". */
const trace = (): string[] => backend.calls.flatMap((c) => {
  if (c.startsWith("writeClipboard") || c.startsWith("readClipboard") || (c.startsWith("updateTab") && c.includes("active"))) return [c];
  const m = /^send\(\d+, undefined, "Input.dispatchKeyEvent", (.*)\)$/.exec(c);
  if (!m) return [];
  const p = JSON.parse(m[1]!) as { type: string; code: string; modifiers?: number };
  return [`${p.type} ${p.code}${p.modifiers ? ` m${p.modifiers}` : ""}`];
});
const CTRL_V = ["rawKeyDown ControlLeft", "rawKeyDown KeyV m2", "keyUp KeyV m2", "keyUp ControlLeft"];
const read = (c: ClipboardContent): void => { backend.readClipboard = async () => { backend.calls.push("readClipboard()"); return c; }; };
const writes = (): string[] => backend.calls.filter((c) => c.startsWith("writeClipboard"));

describe("pasteText", () => {
  it("paste writes then presses Ctrl+V", async () => {
    backend.tabList.find((t) => t.tabId === tab)!.active = true;
    const r = await pasteText(ts, tab, "hello", o());
    expect(trace()).toEqual(['writeClipboard("hello")', ...CTRL_V]);
    expect(r).toMatchObject({ length: 5, activated: false });
  });

  it("activates the tab", async () => {
    const r = await pasteText(ts, tab, "hello", o());
    const t = trace();
    expect(t[0]).toBe(`updateTab(${tab}, {"active":true})`);
    expect(t[1]).toBe('writeClipboard("hello")');
    expect(backend.calls.some((c) => c.startsWith("updateWindow"))).toBe(false);
    expect(ts.session.events.since(0).filter((e) => e.kind === "tab.activated")).toMatchObject([{ tab, why: "paste" }]);
    expect(r.activated).toBe(true);
  });

  it("two pastes keep their own text", async () => {
    const ts2 = await tools.open({ client: "local|other", name: "b" });
    const tab2 = (await ts2.session.openTab(URL)).tabId;
    for (const t of backend.tabList) t.active = true;
    backend.onWrite = () => new Promise((r) => setImmediate(r));
    await Promise.all([pasteText(ts, tab, "one", o()), pasteText(ts2, tab2, "two", o())]);
    expect(trace()).toEqual(['writeClipboard("one")', ...CTRL_V, 'writeClipboard("two")', ...CTRL_V]);
    expect(CLIPBOARD_LOCK).toBeDefined();
  });

  it("the tab is activated under the lock: the second paste's activation comes after the first one's Ctrl+V", async () => {
    const ts2 = await tools.open({ client: "local|other", name: "b" });
    const tab2 = (await ts2.session.openTab(URL)).tabId;
    backend.onWrite = () => new Promise((r) => setImmediate(r));
    await Promise.all([pasteText(ts, tab, "one", o()), pasteText(ts2, tab2, "two", o())]);
    expect(trace()).toEqual([`updateTab(${tab}, {"active":true})`, 'writeClipboard("one")', ...CTRL_V, `updateTab(${tab2}, {"active":true})`, 'writeClipboard("two")', ...CTRL_V]);
  });

  it("a failed write sends no key", async () => {
    backend.tabList.find((t) => t.tabId === tab)!.active = true;
    backend.onWrite = () => { throw new Error("no clipboard today"); };
    await expect(pasteText(ts, tab, "hello", o())).rejects.toThrow("no clipboard today");
    expect(backend.sent.filter((s) => s.method.startsWith("Input."))).toEqual([]);
  });

  it("plain paste untouched", async () => {
    backend.tabList.find((t) => t.tabId === tab)!.active = true;
    read({ kind: "text", text: EARLIER });
    const r = await pasteText(ts, tab, "hello", o());
    expect(trace()).toEqual(['writeClipboard("hello")', ...CTRL_V]);
    expect(r.clipboard).toBeUndefined();
    expect(r.hints.join(" ")).not.toMatch(/clipboard/i);
  });
});

describe("pasteText on a remote desktop (FC-06)", () => {
  const CRD = "https://remotedesktop.google.com/access/session/abc";
  /** The order of the clipboard writes, the sync nudges and the V key down. */
  const order = (): string[] => backend.calls.flatMap((c) => {
    if (c.startsWith("writeClipboard")) return [c];
    if (c.includes('"Runtime.evaluate"') && c.includes(JSON.stringify(CLIPBOARD_SYNC_PROBE).slice(1, 40))) return ["sync"];
    if (/"Input.dispatchKeyEvent".*"rawKeyDown".*"KeyV"/.test(c)) return ["V"];
    return [];
  });
  const onCrd = (): void => {
    const t = backend.tabList.find((x) => x.tabId === tab)!;
    t.url = CRD;
    t.active = true;
  };

  it("a plain paste nudges the remote desktop's clipboard sync between the write and Ctrl+V", async () => {
    onCrd();
    await pasteText(ts, tab, "hello", o());
    expect(order()).toEqual(['writeClipboard("hello")', "sync", "V"]);
  });

  it("a secret paste nudges again after the restore, so the remote clipboard gets the earlier text back", async () => {
    onCrd();
    read({ kind: "text", text: EARLIER });
    await pasteText(ts, tab, "{{secret:demo.password}}", o());
    expect(order()).toEqual([`writeClipboard("${PASSWORD}")`, "sync", "V", `writeClipboard("${EARLIER}")`, "sync"]);
  });

  it("another site gets no nudge", async () => {
    backend.tabList.find((t) => t.tabId === tab)!.active = true;
    await pasteText(ts, tab, "hello", o());
    expect(order()).toEqual(['writeClipboard("hello")', "V"]);
  });
});

describe("pasteText by platform", () => {
  const as = (ua: string): void => { backend.version = () => ({ product: "Chrome/157.0.7000.12", version: "157.0.7000.12", userAgent: ua }); };
  beforeEach(() => { backend.tabList.find((t) => t.tabId === tab)!.active = true; });

  it("on a Mac the paste key is Cmd+V (Meta, modifiers 4)", async () => {
    as("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Chrome/157.0.0.0");
    await pasteText(ts, tab, "hello", o());
    expect(trace()).toEqual(['writeClipboard("hello")', "rawKeyDown MetaLeft", "rawKeyDown KeyV m4", "keyUp KeyV m4", "keyUp MetaLeft"]);
  });

  const keyV = (): Record<string, unknown> => backend.sent.filter((c) => c.method === "Input.dispatchKeyEvent").map((c) => c.params as Record<string, unknown>).find((p) => p.code === "KeyV" && p.type !== "keyUp")!;

  it("on a Mac the V key down carries commands: [paste] (Chrome runs no editing shortcut for synthesized keys otherwise)", async () => {
    as("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Chrome/157.0.0.0");
    await pasteText(ts, tab, "hello", o());
    expect(keyV()).toMatchObject({ type: "rawKeyDown", modifiers: 4, commands: ["paste"] });
  });

  it("elsewhere the V key down has no commands", async () => {
    as("Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/157.0.0.0");
    await pasteText(ts, tab, "hello", o());
    expect(keyV().commands).toBeUndefined();
  });

  describe("a Mac paste into a text field is read back", () => {
    let values: string[];
    beforeEach(() => {
      as("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Chrome/157.0.0.0");
      values = [];
      backend.answer("Runtime.evaluate", (_t, _s, p) => {
        const expr = (p as { expression: string }).expression;
        if (expr === FOCUS_PROBE || expr === FOCUS_CLEAR_PROBE) return { result: { value: { frame: false, hasFocus: true, tag: "INPUT", type: "text", editable: true } } };
        if (expr === VERIFY_PROBE) return { result: { value: { frame: false, hasFocus: true, value: values.shift() ?? "" } } };
        return { result: { value: true } };
      });
    });

    it("nothing landed: verified is false, with a hint, and it is not reported as success", async () => {
      values = ["abc", "abc"];
      const r = await pasteText(ts, tab, "hello", o());
      expect(r.verified).toBe(false);
      expect(r.hints.join(" ")).toMatch(/nothing landed/);
    });

    it("something landed: verified is true", async () => {
      values = ["abc", "abchello"];
      const r = await pasteText(ts, tab, "hello", o());
      expect(r.verified).toBe(true);
    });

    it("a secret paste says so too, and the field's text is in no answer", async () => {
      values = ["user-typed-text", "user-typed-text"];
      read({ kind: "text", text: EARLIER });
      const r = await pasteText(ts, tab, "{{secret:demo.password}}", o());
      expect(r).toMatchObject({ verified: false, clipboard: "restored" });
      expect(JSON.stringify(r)).not.toContain("user-typed-text");
    });
  });

  it("on Windows and Linux it is Ctrl+V, picked by the browser's platform and not the daemon's", async () => {
    as("Mozilla/5.0 (X11; Linux x86_64) Chrome/157.0.0.0");
    await pasteText(ts, tab, "hello", o());
    expect(trace().slice(1)).toEqual(CTRL_V);
  });

  it("a secret off Windows says that no history exclusion exists; on Windows it does not", async () => {
    await pasteText(ts, tab, "x", o());
    as("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Chrome/157.0.0.0");
    const mac = await pasteText(ts, tab, "{{secret:demo.password}}", o());
    expect(mac.hints.join(" ")).toMatch(/kept out of clipboard history/);
    as("Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/157.0.0.0");
    const win = await pasteText(ts, tab, "{{secret:demo.password}}", o());
    expect(win.hints.join(" ")).not.toMatch(/kept out of clipboard history/);
  });
});

describe("pasteText with a secret", () => {
  beforeEach(() => { backend.tabList.find((t) => t.tabId === tab)!.active = true; });

  it("holds the value before the write and keeps it out of every answer", async () => {
    const report = vi.spyOn(ts.session, "report");
    let heldAtWrite = -1;
    backend.onWrite = (text) => { if (text === PASSWORD) heldAtWrite = ts.secrets.size; };
    const r = await pasteText(ts, tab, "{{secret:demo.password}}", o());
    expect(heldAtWrite).toBe(1);
    expect(r).toMatchObject({ entered: ["demo.password"], origin: "https://demo.example" });
    for (const seen of [JSON.stringify(r), JSON.stringify(ts.session.events.since(0)), JSON.stringify(report.mock.calls)]) expect(seen).not.toContain(PASSWORD);
    expect(report).toHaveBeenCalledWith("secret.entered", expect.objectContaining({ names: ["demo.password"] }));
  });

  it("a secret goes to the OS writer (the write says secret)", async () => {
    const seen: Array<{ secret?: true }> = [];
    backend.onWrite = (_t, w) => { seen.push({ ...(w.secret ? { secret: true as const } : {}) }); };
    read({ kind: "text", text: EARLIER });
    await pasteText(ts, tab, "{{secret:demo.password}}", o());
    expect(seen.map((s) => s.secret === true)).toEqual([true, true]);   // the value, then the restore (final review I3: a secret write too)
  });

  it("refuses a site secret from a hub route, reading and writing nothing", async () => {
    read({ kind: "text", text: EARLIER });
    await expect(pasteText(ts, tab, "{{secret:demo.password}}", o({ route: "attached" }))).rejects.toMatchObject({ cause: "bad_request" });
    expect(trace()).toEqual([]);
    expect(ts.secrets.size).toBe(0);
  });

  it("is judged by the focused frame's origin", async () => {
    await core.close();
    await sessions.close();
    await gate.close();
    // check_origin on, and the entry names another origin
    const { testCore: mk } = await import("../../helpers/test-core.js");
    core = await mk({ clock, config: "browser:\n  secrets:\n    check_origin: true\n" });
    sessions = new ControlSessions(core, () => backend);
    gate = new CdpGate(core, (s) => sessions.bySecret(s));
    await gate.listen();
    tools = new ToolSessions(makeControl(core, gate, sessions), { queue: new CallQueue(), unreceived: () => [], core });
    ts = await tools.open(KEY);
    tab = (await ts.session.openTab("https://evil.example/login")).tabId;
    backend.tabList.find((t) => t.tabId === tab)!.active = true;
    await core.vault.set(SITE_NS, "demo", "password", PASSWORD, { source: "tool", secret: true });
    await core.vault.set(SITE_NS, "demo", "origins", "https://demo.example", { source: "tool", secret: false });
    await expect(pasteText(ts, tab, "{{secret:demo.password}}", o())).rejects.toMatchObject({ cause: "origin_mismatch" });
    expect(trace()).toEqual([]);
    expect(ts.secrets.size).toBe(0);
  });

  it("secret paste restores text", async () => {
    read({ kind: "text", text: EARLIER });
    const t0 = clock.now();
    let restoredAt = 0;
    backend.onWrite = (text) => { if (text === EARLIER) restoredAt = clock.now(); };
    const r = await pasteText(ts, tab, "{{secret:demo.password}}", o());
    expect(trace()).toEqual(["readClipboard()", `writeClipboard(${JSON.stringify(PASSWORD)})`, ...CTRL_V, `writeClipboard(${JSON.stringify(EARLIER)})`]);
    expect(restoredAt - t0).toBeGreaterThanOrEqual(RESTORE_AFTER_MS);
    expect(r.clipboard).toBe("restored");
    for (const seen of [JSON.stringify(r), JSON.stringify(ts.session.events.since(0))]) expect(seen).not.toContain(EARLIER);
    expect(r.hints.join(" ")).not.toContain(EARLIER);
  });

  it.each([
    ["an image", { kind: "other", types: ["image/png"] } as ClipboardContent],
    ["files", { kind: "other", types: ["Files"] } as ClipboardContent],
    ["an unreadable clipboard", { kind: "unreadable", why: "x" } as ClipboardContent],
    ["an empty clipboard", { kind: "empty" } as ClipboardContent],
  ])("secret paste clears after %s", async (_n, content) => {
    read(content);
    const r = await pasteText(ts, tab, "{{secret:demo.password}}", o());
    expect(writes().at(-1)).toBe('writeClipboard("")');
    expect(r.clipboard).toBe("cleared");
    if (content.kind !== "empty") expect(r.hints.join(" ")).toMatch(/image or files/);
  });

  it("clears when the backend has no readClipboard", async () => {
    const r = await pasteText(ts, tab, "{{secret:demo.password}}", o());
    expect(writes().at(-1)).toBe('writeClipboard("")');
    expect(r.clipboard).toBe("cleared");
    expect(r.hints.join(" ")).toMatch(/image or files/);
  });

  it("restore after an abort", async () => {
    read({ kind: "text", text: EARLIER });
    const ac = new AbortController();
    backend.onWrite = (text) => { if (text === PASSWORD) ac.abort(new Error("stopped")); };
    await expect(pasteText(ts, tab, "{{secret:demo.password}}", o({ signal: ac.signal }))).rejects.toThrow("stopped");
    expect(writes().at(-1)).toBe(`writeClipboard(${JSON.stringify(EARLIER)})`);
    expect(backend.sent.filter((s) => s.method.startsWith("Input."))).toEqual([]);
  });

  it("an abort during a slow secret write: the restore starts only after the write has settled", async () => {
    read({ kind: "text", text: EARLIER });
    const ac = new AbortController();
    const order: string[] = [];
    backend.onWrite = async (text) => {
      if (text === PASSWORD) {
        ac.abort(new Error("stopped"));
        await new Promise((r) => setTimeout(r, 30));   // the writer is still running when the abort lands
        order.push("secret write settled");
      } else order.push(`write ${text === "" ? "clear" : "restore"}`);
    };
    await expect(pasteText(ts, tab, "{{secret:demo.password}}", o({ signal: ac.signal }))).rejects.toThrow("stopped");
    expect(order).toEqual(["secret write settled", "write restore"]);
  });

  it("a restore is not made when the secret was never written (the call's time ran out first)", async () => {
    backend.readClipboard = async () => { backend.calls.push("readClipboard()"); clock.advance(10_000); return { kind: "other", types: ["image/png"] }; };
    await expect(pasteText(ts, tab, "{{secret:demo.password}}", { route: "local", deadline: clock.now() + 5_000, core })).rejects.toMatchObject({ cause: "unreachable" });
    expect(writes()).toEqual([]);
  });

  it("the earlier text is in no audit record, blob or log (success, and a clear that fails)", async () => {
    const { existsSync, readdirSync, readFileSync } = await import("node:fs");
    const { join } = await import("node:path");
    const dump = (dir: string): string => (existsSync(dir) ? readdirSync(dir, { recursive: true }).map((f) => { try { return readFileSync(join(dir, String(f)), "utf8"); } catch { return ""; } }).join("\n") : "");
    const kept = (): string => [dump(core.paths.audit), dump(core.paths.auditBlobs), dump(core.paths.logs)].join("\n");
    read({ kind: "text", text: EARLIER });
    await pasteText(ts, tab, "{{secret:demo.password}}", o());
    let pasted = false;
    backend.answer("Input.dispatchKeyEvent", () => { pasted = true; return {}; });
    backend.onWrite = (text) => { if (pasted) throw new Error(`write of ${text.length} failed`); };
    const e = await pasteText(ts, tab, "{{secret:demo.password}}", o()).catch((x: unknown) => x as Error);
    expect(String((e as Error).message)).not.toContain(EARLIER);
    expect(JSON.stringify((e as SonbalError).extra ?? {})).not.toContain(EARLIER);
    expect(kept()).not.toContain(EARLIER);
    expect(kept()).not.toContain(PASSWORD);
  });

  it("a format that is not text is cleared with a hint that says so", async () => {
    read({ kind: "other", types: ["custom"] });
    const r = await pasteText(ts, tab, "{{secret:demo.password}}", o());
    expect(r.clipboard).toBe("cleared");
    expect(r.hints.join(" ")).toMatch(/another format that is not text/);
  });

  it("restore after a failed Ctrl+V", async () => {
    read({ kind: "text", text: EARLIER });
    backend.answer("Input.dispatchKeyEvent", () => { throw new Error("key refused"); });
    await expect(pasteText(ts, tab, "{{secret:demo.password}}", o())).rejects.toThrow("key refused");
    expect(writes().at(-1)).toBe(`writeClipboard(${JSON.stringify(EARLIER)})`);
  });

  it("restore fails: the clipboard is cleared instead", async () => {
    read({ kind: "text", text: EARLIER });
    backend.onWrite = (text) => { if (text === EARLIER) throw new Error("cannot restore"); };
    const r = await pasteText(ts, tab, "{{secret:demo.password}}", o());
    expect(writes().slice(-2)).toEqual([`writeClipboard(${JSON.stringify(EARLIER)})`, 'writeClipboard("")']);
    expect(r.clipboard).toBe("cleared");
  });

  it("every write after the paste fails: three tries, then unreachable", async () => {
    read({ kind: "text", text: EARLIER });
    let pasted = false;
    backend.answer("Input.dispatchKeyEvent", () => { pasted = true; return {}; });
    backend.onWrite = (text) => { if (pasted) throw new Error(`write ${text.length} failed`); };
    clock.slept.length = 0;
    await expect(pasteText(ts, tab, "{{secret:demo.password}}", o())).rejects.toMatchObject({ cause: "unreachable", message: expect.stringContaining("may still hold the secret") });
    expect(writes().filter((w) => w === 'writeClipboard("")')).toHaveLength(3);
    expect(clock.slept.filter((ms) => ms === 200)).toHaveLength(2);
    expect(ts.session.events.since(0).some((e) => e.kind === "input.sent")).toBe(true);
  });
});

// Final whole-branch review (I1, I2, I3, I4, I7, M1, M2).
describe("pasteText: final review fixes", () => {
  beforeEach(() => { for (const t of backend.tabList) t.active = true; });
  const MAC = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Chrome/157.0.0.0";
  const keyDowns = (): number => backend.sent.filter((s) => s.method === "Input.dispatchKeyEvent").length;
  /** The focus probe from now on says the focus is inside a frame the tab does not hold (the focus moved). */
  const focusMoves = (): void => {
    backend.answer("Runtime.evaluate", (_t, _s, p) => {
      const expr = (p as { expression: string }).expression;
      if (expr === FOCUS_PROBE || expr === FOCUS_CLEAR_PROBE) return { result: { value: { frame: true, index: 0, hasFocus: true, tag: "IFRAME", editable: false } } };
      return { result: { value: true } };
    });
  };

  it("I1: the focus moves between the secret write and Ctrl+V: no Ctrl+V, the clipboard is put back, bad_request", async () => {
    read({ kind: "text", text: EARLIER });
    backend.onWrite = (text) => { if (text === PASSWORD) focusMoves(); };
    await expect(pasteText(ts, tab, "{{secret:demo.password}}", o())).rejects.toMatchObject({ cause: "bad_request", message: expect.stringContaining("focus moved before the paste") });
    expect(keyDowns()).toBe(0);
    expect(writes()).toEqual([`writeClipboard(${JSON.stringify(PASSWORD)})`, `writeClipboard(${JSON.stringify(EARLIER)})`]);
  });

  it("I1: the focus moves while the paste waits for the lock: nothing is written or pressed", async () => {
    read({ kind: "text", text: EARLIER });
    const release = await CLIPBOARD_LOCK.acquire();
    const p = pasteText(ts, tab, "{{secret:demo.password}}", o()).catch((e: unknown) => e);
    await new Promise((r) => setTimeout(r, 30));   // judged against the field before the lock
    focusMoves();
    release();
    expect(await p).toMatchObject({ cause: "bad_request", message: expect.stringContaining("focus moved before the paste") });
    expect(writes()).toEqual([]);
    expect(keyDowns()).toBe(0);
  });

  it("I2: another session's Ctrl+V during a secret paste waits for the lock: it lands only after the restore", async () => {
    read({ kind: "text", text: EARLIER });
    const ts2 = await tools.open({ client: "local|other", name: "b" });
    const tab2 = (await ts2.session.openTab(URL)).tabId;
    let other: Promise<unknown> | undefined;
    backend.onWrite = (text) => { if (text === PASSWORD) other = sendKeys(ts2, tab2, { combo: "Ctrl+V", mode: "physical" }, { deadline: clock.now() + 600_000 }); };
    await pasteText(ts, tab, "{{secret:demo.password}}", o());
    await other;
    expect(trace().filter((l) => !l.startsWith("updateTab"))).toEqual(["readClipboard()", `writeClipboard(${JSON.stringify(PASSWORD)})`, ...CTRL_V, `writeClipboard(${JSON.stringify(EARLIER)})`, ...CTRL_V]);
  });

  it("I2: Shift+Insert and commands paste are paste-shaped too; Ctrl+A is not", () => {
    expect(pasteShapedCombo({ combo: "Ctrl+V", mode: "physical" })).toBe(true);
    expect(pasteShapedCombo({ combo: "Meta+V", mode: "text" })).toBe(true);
    expect(pasteShapedCombo({ combo: ["Ctrl+A", "Shift+Insert"], mode: "physical" })).toBe(true);
    expect(pasteShapedCombo({ combo: "Enter", mode: "physical", commands: ["paste"] })).toBe(true);
    expect(pasteShapedCombo({ combo: "Ctrl+A", mode: "physical" })).toBe(false);
    expect(pasteShapedCombo({ text: "v", mode: "text" })).toBe(false);
  });

  it("I2: a client's Ctrl+V through the gate is refused while a secret is on the clipboard, and allowed after", async () => {
    read({ kind: "text", text: EARLIER });
    const ts2 = await tools.open({ client: "local|other", name: "b" });
    const tab2 = (await ts2.session.openTab(URL)).tabId;
    const alias = ts2.alias("agent-browser");
    const c = await CdpClient.connect(alias.ws);
    try {
      const { sessionId } = (await c.send("Target.attachToTarget", { targetId: ts2.session.ownedTabs().find((t) => t.tabId === tab2)!.targetId, flatten: true })) as { sessionId: string };
      const ctrlV = { type: "rawKeyDown", key: "v", code: "KeyV", windowsVirtualKeyCode: 86, modifiers: 2 };
      let during: Promise<unknown> | undefined;
      let shiftInsert: Promise<unknown> | undefined;
      let keyUp: Promise<unknown> | undefined;
      // The client's keys arrive while the secret write is still going (the secret is on the clipboard).
      backend.onWrite = async (text) => {
        if (text !== PASSWORD) return;
        during = c.send("Input.dispatchKeyEvent", ctrlV, sessionId).then(() => "sent", (e: Error) => e.message);
        shiftInsert = c.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Insert", code: "Insert", modifiers: 8 }, sessionId).then(() => "sent", (e: Error) => e.message);
        keyUp = c.send("Input.dispatchKeyEvent", { type: "keyUp", key: "v", code: "KeyV", modifiers: 2 }, sessionId).then(() => "sent", (e: Error) => e.message);
        await Promise.all([during, shiftInsert, keyUp]);
      };
      const r = await pasteText(ts, tab, "{{secret:demo.password}}", o());
      expect(r.clipboard).toBe("restored");
      expect(await during).toMatch(/a secret paste is in progress/);
      expect(await shiftInsert).toMatch(/a secret paste is in progress/);
      expect(await keyUp).toBe("sent");
      expect(await c.send("Input.dispatchKeyEvent", ctrlV, sessionId).then(() => "sent", (e: Error) => e.message)).toBe("sent");
    } finally {
      c.close();
    }
  });

  it("I3: the restore is a secret write (kept out of clipboard history, on stdin only)", async () => {
    const seen: Array<{ text: string; secret: boolean }> = [];
    backend.onWrite = (text, w) => { seen.push({ text, secret: w.secret === true }); };
    read({ kind: "text", text: EARLIER });
    await pasteText(ts, tab, "{{secret:demo.password}}", o());
    expect(seen).toEqual([{ text: PASSWORD, secret: true }, { text: EARLIER, secret: true }]);
  });

  it("I4: on a Mac the clipboard is restored before the field is read back", async () => {
    backend.version = () => ({ product: "Chrome/157.0.7000.12", version: "157.0.7000.12", userAgent: MAC });
    const order: string[] = [];
    backend.answer("Runtime.evaluate", (_t, _s, p) => {
      const expr = (p as { expression: string }).expression;
      if (expr === FOCUS_PROBE || expr === FOCUS_CLEAR_PROBE) return { result: { value: { frame: false, hasFocus: true, tag: "INPUT", type: "text", editable: true } } };
      if (expr === VERIFY_PROBE) { order.push("readback"); return { result: { value: { frame: false, hasFocus: true, value: order.length > 2 ? "abc•" : "abc" } } }; }
      return { result: { value: true } };
    });
    backend.onWrite = (text) => { order.push(text === PASSWORD ? "secret" : "restore"); };
    read({ kind: "text", text: EARLIER });
    await pasteText(ts, tab, "{{secret:demo.password}}", o());
    expect(order).toEqual(["readback", "secret", "restore", "readback"]);
  });

  it("M1: a secret paste answers verified false and readback none, on a Mac too where the text did land", async () => {
    const win = await pasteText(ts, tab, "{{secret:demo.password}}", o());
    expect(win).toMatchObject({ verified: false, readback: "none" });
    backend.version = () => ({ product: "Chrome/157.0.7000.12", version: "157.0.7000.12", userAgent: MAC });
    const values = ["abc", "abc-landed"];
    backend.answer("Runtime.evaluate", (_t, _s, p) => {
      const expr = (p as { expression: string }).expression;
      if (expr === FOCUS_PROBE || expr === FOCUS_CLEAR_PROBE) return { result: { value: { frame: false, hasFocus: true, tag: "INPUT", type: "text", editable: true } } };
      if (expr === VERIFY_PROBE) return { result: { value: { frame: false, hasFocus: true, value: values.shift() ?? "" } } };
      return { result: { value: true } };
    });
    const mac = await pasteText(ts, tab, "{{secret:demo.password}}", o());
    expect(mac).toMatchObject({ verified: false, readback: "none" });
  });

  it("I7: every secret paste answer says the remote PC's clipboard may keep it; a plain paste does not", async () => {
    const plain = await pasteText(ts, tab, "hello", o());
    expect(plain.hints.join(" ")).not.toMatch(/remote desktop/);
    const r = await pasteText(ts, tab, "{{secret:demo.password}}", o());
    expect(r.hints.join(" ")).toMatch(/remote desktop client copies the clipboard to the remote PC/);
    expect(r.hints.join(" ")).toMatch(/physical/);
  });

  it("M2: an aborted plain paste lets go of the lock only after its write has settled", async () => {
    const ac = new AbortController();
    const order: string[] = [];
    backend.onWrite = async () => {
      ac.abort(new Error("stopped"));
      await new Promise((r) => setTimeout(r, 30));
      order.push("write settled");
    };
    await expect(pasteText(ts, tab, "hello", o({ signal: ac.signal }))).rejects.toThrow("stopped");
    order.push("call ended");
    expect(order).toEqual(["write settled", "call ended"]);
  });
});
