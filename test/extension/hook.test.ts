import { parseHTML } from "linkedom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ControlOps, OFFLINE_DETACH_MS } from "../../extension/src/control.js";
import { HOOK_BRIDGE_ID, HOOK_DIALOG_MS, HOOK_SCRIPT_ID, sitePatterns } from "../../extension/src/hook-sites.js";
import { answerControlRequest, CONTROL_REQUESTS } from "../../extension/src/control-requests.js";
import { DebuggerOps } from "../../extension/src/debugger.js";
import { asHookReport, HOOK_ANNOUNCE, HOOK_ASK, HOOK_MESSAGE, HOOK_READY, HOOK_REPORTS_MAX } from "../../extension/src/hook-channel.js";
import { startBridge } from "../../extension/src/hook-bridge.js";
import { installHook } from "../../extension/src/hook.js";
import { Openers } from "../../extension/src/openers.js";
import { answerDialogs, dialogsSeen } from "../../extension/src/page-scripts.js";
import { BRAND } from "../../src/brand.js";
import { installFakeBrowser, settle, type FakeBrowser } from "./fake-browser.js";

type Msg = Record<string, any>;   // eslint-disable-line @typescript-eslint/no-explicit-any

const OWN = "abcdefghijklmnopabcdefghijklmnop";
const S1 = "0123456789ab";

/** A window as the hook sees it: native-looking dialog functions and open, and its own Function.prototype.toString. */
function fakeWindow(over: Record<string, unknown> = {}, order?: string[]): { win: Record<string, any>; calls: string[] } {   // eslint-disable-line @typescript-eslint/no-explicit-any
  const calls: string[] = [];
  const win: Record<string, any> = {   // eslint-disable-line @typescript-eslint/no-explicit-any
    alert: function alert(m?: unknown): void { calls.push(`alert:${String(m)}`); order?.push("alert"); },
    confirm: function confirm(m?: unknown): boolean { calls.push(`confirm:${String(m)}`); order?.push("confirm"); return false; },
    prompt: function prompt(m?: unknown): string | null { calls.push(`prompt:${String(m)}`); order?.push("prompt"); return "typed"; },
    open: function open(): unknown { calls.push("open"); return null; },
    Function: { prototype: { toString: Function.prototype.toString } },
    URL,
    navigator: { userActivation: { isActive: false } },
    ...over,
  };
  return { win, calls };
}
const reports = (): { out: Msg[]; emit: (j: string) => void } => { const out: Msg[] = []; return { out, emit: (j) => { out.push(JSON.parse(j) as Msg); } }; };

describe("sitePatterns", () => {
  it("gives a registrable domain its own and its subdomains' patterns", () => {
    expect(sitePatterns(["example.com"])).toEqual(["*://example.com/*", "*://*.example.com/*"]);
    expect(sitePatterns(["example.co.kr", "example.com"])).toEqual(["*://example.co.kr/*", "*://*.example.co.kr/*", "*://example.com/*", "*://*.example.com/*"]);
  });
  it("gives a loopback or IP origin its own origin only", () => {
    expect(sitePatterns(["http://127.0.0.1:8731"])).toEqual(["http://127.0.0.1:8731/*"]);
    expect(sitePatterns(["http://localhost:3000", "https://10.0.0.5"])).toEqual(["http://localhost:3000/*", "https://10.0.0.5/*"]);
    expect(sitePatterns(["http://[::1]:9000"])).toEqual(["http://[::1]:9000/*"]);
  });
  it("takes the host of an origin of a domain, drops repeats and what is not a site", () => {
    expect(sitePatterns(["https://Shop.Example.com/path", "shop.example.com", "", "chrome://settings", "not a site", "ftp://example.org"])).toEqual(["*://shop.example.com/*", "*://*.shop.example.com/*"]);
    expect(sitePatterns([])).toEqual([]);
  });
});

describe("hookSites", () => {
  let b: FakeBrowser;
  let control: ControlOps;
  let sent: Msg[];
  beforeEach(() => {
    b = installFakeBrowser();
    sent = [];
    const link = { sendLarge: (m: unknown) => { sent.push(m as Msg); return true; } };
    control = new ControlOps(link, new DebuggerOps(link, (t) => control.hookDialog(t)), new Openers());
  });
  afterEach(() => { vi.unstubAllGlobals(); });

  it("registers the MAIN hook and the ISOLATED bridge for the sites, at document start in every frame", async () => {
    await control.hookSites(["example.com", "http://127.0.0.1:8731"]);
    const matches = ["*://example.com/*", "*://*.example.com/*", "http://127.0.0.1:8731/*"];
    expect(HOOK_SCRIPT_ID).toBe(`${BRAND.cli}-hook`);
    expect(HOOK_BRIDGE_ID).toBe(`${BRAND.cli}-hook-bridge`);
    // The bridge is registered first: it has to listen before the hook announces its channel.
    expect([...b.contentScripts.values()]).toEqual([
      { id: HOOK_BRIDGE_ID, js: ["hook-bridge.js"], world: "ISOLATED", matches, runAt: "document_start", allFrames: true, matchOriginAsFallback: true, persistAcrossSessions: false },
      { id: HOOK_SCRIPT_ID, js: ["hook.js"], world: "MAIN", matches, runAt: "document_start", allFrames: true, matchOriginAsFallback: true, persistAcrossSessions: false },
    ]);
  });

  it("updates both when the sites change, and unregisters both for an empty list (and an empty list twice is fine)", async () => {
    await control.hookSites(["example.com"]);
    await control.hookSites(["example.org"]);
    expect(b.chrome.scripting.updateContentScripts).toHaveBeenCalledTimes(1);
    expect([...b.contentScripts.values()].map((s) => s.matches)).toEqual([["*://example.org/*", "*://*.example.org/*"], ["*://example.org/*", "*://*.example.org/*"]]);
    expect([...b.contentScripts.values()].map((s) => s.world)).toEqual(["ISOLATED", "MAIN"]);
    await control.hookSites([]);
    expect(b.contentScripts.size).toBe(0);
    await control.hookSites([]);
    expect(b.contentScripts.size).toBe(0);
  });

  it("registers for this browser session only", async () => {
    await control.hookSites(["example.com"]);
    expect([...b.contentScripts.values()].map((s) => s.persistAcrossSessions)).toEqual([false, false]);
  });

  it("removes both scripts when the daemon has been gone for the offline detach time", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    await control.hookSites(["example.com"]);
    control.offline();
    await vi.advanceTimersByTimeAsync(OFFLINE_DETACH_MS - 1);
    expect(b.contentScripts.size).toBe(2);
    await vi.advanceTimersByTimeAsync(2);
    expect(b.contentScripts.size).toBe(0);
    vi.useRealTimers();
  });

  it("removes both scripts on every welcome, also after a short outage: the daemon sends its current sites again", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    await control.hookSites(["example.com"]);
    control.offline();
    await vi.advanceTimersByTimeAsync(5_000);
    control.online();
    // The daemon's own list comes behind the welcome and is applied after the clear.
    const again = control.hookSites(["example.org"]);
    await vi.advanceTimersByTimeAsync(5);
    await again;
    expect([...b.contentScripts.values()].map((s) => s.matches?.[0])).toEqual(["*://example.org/*", "*://example.org/*"]);
    control.online();
    await vi.advanceTimersByTimeAsync(5);
    expect(b.contentScripts.size).toBe(0);
    vi.useRealTimers();
  });

  it("serializes overlapping calls (the last one wins)", async () => {
    const all = [control.hookSites(["a.example.com"]), control.hookSites([]), control.hookSites(["b.example.com"])];
    await Promise.all(all);
    expect([...b.contentScripts.values()].map((s) => s.matches?.[0])).toEqual(["*://b.example.com/*", "*://b.example.com/*"]);
  });

  it("is the daemon's hook.sites request: {} on success, bad_request for a bad list", async () => {
    expect(CONTROL_REQUESTS.has("hook.sites")).toBe(true);
    const link = { sendLarge: (m: unknown) => { sent.push(m as Msg); return true; } };
    await answerControlRequest(control, link, { id: "h1", op: "hook.sites", sites: ["example.com"] });
    await answerControlRequest(control, link, { id: "h2", op: "hook.sites", sites: "example.com" });
    expect(sent).toEqual([{ id: "h1", ok: true, result: {} }, { id: "h2", ok: false, error: { cause: "bad_request", message: "hook.sites needs a list of patterns" } }]);
    expect(b.contentScripts.size).toBe(2);
  });
});

describe("the page hook", () => {
  it("reports a pop-up the browser blocked (open returned null), with the user gesture the page had, and returns null", () => {
    const { win, calls } = fakeWindow({ navigator: { userActivation: { isActive: true } } });
    const r = reports();
    installHook(win, r.emit);
    expect(win.open("https://pay.example.com/start", "_blank", "width=400")).toBeNull();
    expect(win.open(new URL("https://pay.example.com/two"))).toBeNull();
    expect(calls).toEqual(["open", "open"]);
    expect(r.out).toEqual([
      { what: "popup.blocked", url: "https://pay.example.com/start", target: "_blank", userGesture: true },
      { what: "popup.blocked", url: "https://pay.example.com/two", target: "", userGesture: true },
    ]);
  });

  it("reports nothing for a pop-up that opened, and wraps the dialogs of the window it opened", () => {
    const child = fakeWindow();
    const { win } = fakeWindow({ open: function open(): unknown { return child.win; } });
    const r = reports();
    installHook(win, r.emit);
    expect(win.open("about:blank")).toBe(child.win);
    expect(r.out).toEqual([]);
    child.win.alert("from the pop-up");
    expect(child.calls).toEqual(["alert:from the pop-up"]);
    expect(r.out).toEqual([{ what: "dialog.called", dialog: { type: "alert", message: "from the pop-up" }, inPopup: true }]);   // marked: it is not the opener's own dialog
  });

  it("pins that userGesture is read before the call (opening uses the activation up)", () => {
    const activation = { isActive: true };
    const { win } = fakeWindow({ navigator: { userActivation: activation }, open: function open(): unknown { activation.isActive = false; return null; } });
    const r = reports();
    installHook(win, r.emit);
    win.open("https://pay.example.com/");
    expect(r.out[0]).toMatchObject({ what: "popup.blocked", userGesture: true });
  });

  it("runs no page code: a page-defined href getter, hasInstance and toString are never called, and reports are bare objects", () => {
    let ran = 0;
    const evil = Object.create(null) as object;
    Object.defineProperty(evil, "href", { get() { ran++; return "x"; } });
    Object.defineProperty(evil, Symbol.hasInstance, { get() { ran++; return () => true; } });
    const { win } = fakeWindow({ URL, open: function open(): unknown { return null; } });
    const origProto = Object.prototype as Record<string, unknown>;
    const r = reports();
    installHook(win, r.emit);
    Object.defineProperty(origProto, "toJSON", { configurable: true, value() { ran++; return "forged"; } });
    try {
      win.open(evil, "t");
      win.open(new URL("https://pay.example.com/two"));
    } finally { delete origProto.toJSON; }
    expect(ran).toBe(0);
    expect(r.out[0]).toMatchObject({ what: "popup.blocked", url: "" });
    expect(r.out[1]).toMatchObject({ url: "https://pay.example.com/two" });
  });

  it("survives a window that is another origin (its dialogs cannot be reached)", () => {
    const cross = new Proxy({}, { get() { throw new Error("SecurityError"); }, getOwnPropertyDescriptor() { throw new Error("SecurityError"); } });
    const { win } = fakeWindow({ open: function open(): unknown { return cross; } });
    installHook(win, () => {});
    expect(win.open("https://other.example.net/")).toBe(cross);
  });

  it("reports a dialog before calling the original, and returns the original's value", () => {
    const order: string[] = [];
    const { win, calls } = fakeWindow({}, order);
    const r = reports();
    installHook(win, (j) => { order.push("report"); r.emit(j); });
    expect(win.confirm("Continue?")).toBe(false);
    expect(win.prompt("Name?", "x")).toBe("typed");
    expect(win.alert(5)).toBeUndefined();
    expect(calls).toEqual(["confirm:Continue?", "prompt:Name?", "alert:5"]);
    expect(r.out.map((x) => x.dialog.message)).toEqual(["Continue?", "Name?", "5"]);
    expect(order).toEqual(["report", "confirm", "report", "prompt", "report", "alert"]);
  });

  it("cuts a long message and never runs a page object's own toString", () => {
    const { win } = fakeWindow();
    const r = reports();
    installHook(win, r.emit);
    let ran = 0;
    win.alert("x".repeat(5000));
    win.alert({ toString() { ran++; return "evil"; } });
    expect(r.out[0]!.dialog.message).toHaveLength(500);
    expect(r.out[1]!.dialog.message).toBe("");
    expect(ran).toBe(1);   // the original's own conversion only (the fake's String(m)); the hook did not add one
  });

  it("a failing emit never reaches the page", () => {
    const { win } = fakeWindow();
    installHook(win, () => { throw new Error("no listener"); });
    expect(win.confirm("still works")).toBe(false);
  });

  it("looks native: the wrappers keep name and length and answer toString with the original's text; no global of its own", () => {
    const { win } = fakeWindow();
    const natives = { alert: win.alert, confirm: win.confirm, prompt: win.prompt, open: win.open };
    const before = Object.getOwnPropertyNames(win).sort();
    installHook(win, () => {});
    expect(Object.getOwnPropertyNames(win).sort()).toEqual(before);
    for (const name of ["alert", "confirm", "prompt", "open"] as const) {
      expect(win[name]).not.toBe(natives[name]);
      expect(win[name].name).toBe(name);
      expect(win[name].length).toBe(natives[name].length);
      expect(win.Function.prototype.toString.call(win[name])).toBe(Function.prototype.toString.call(natives[name]));
    }
    // toString answers for itself too, and still works for any other function.
    expect(win.Function.prototype.toString.call(win.Function.prototype.toString)).toBe(Function.prototype.toString.call(Function.prototype.toString));
    const other = function plain(): number { return 1; };
    expect(win.Function.prototype.toString.call(other)).toBe(Function.prototype.toString.call(other));
    expect(JSON.stringify(Object.getOwnPropertyDescriptor(win, "alert"))).toBe(JSON.stringify({ writable: true, enumerable: true, configurable: true }));
  });

  it("names no product in its code", async () => {
    const { readFileSync } = await import("node:fs");
    for (const f of ["hook.ts", "hook-entry.ts", "hook-bridge.ts", "hook-bridge-entry.ts", "hook-channel.ts"]) {
      const text = readFileSync(new URL(`../../extension/src/${f}`, import.meta.url), "utf8").toLowerCase();
      expect(text.replace(/\/\/.*$/gm, "")).not.toContain(BRAND.cli.toLowerCase());
    }
  });
});

describe("the bridge and the handshake", () => {
  const CHANNEL = "0123456789abcdef0123456789abcdef";
  const FORGED = "fedcba9876543210fedcba9876543210";
  const popupReport = JSON.stringify({ what: "popup.blocked", url: "u", target: "t", userGesture: true });
  const dialogReport = (m = "m"): string => JSON.stringify({ what: "dialog.called", dialog: { type: "confirm", message: m } });
  const setup = (): { d: any; CE: any; got: Msg[]; fire: (type: string, detail: unknown) => void; start: () => void; hook: (opts?: { channel?: string }) => { asked: () => number; answers: () => number } } => {   // eslint-disable-line @typescript-eslint/no-explicit-any
    const { document: d, window: w } = parseHTML("<html><body></body></html>");
    const CE = w.CustomEvent;
    const got: Msg[] = [];
    const fire = (type: string, detail: unknown): void => { d.dispatchEvent(new CE(type, { detail })); };
    const start = (): void => startBridge(d, () => "https://shop.example.com/pay", (m) => got.push(m as Msg), (t) => new CE(t, { detail: "" }));
    /** A hook as hook-entry makes it: answers ASK at most once, and says READY when it starts. */
    const hook = (opts: { channel?: string } = {}): { asked: () => number; answers: () => number } => {
      let asked = 0, answers = 0, answered = false;
      d.addEventListener(HOOK_ASK, () => { asked++; if (answered) return; answered = true; answers++; fire(HOOK_ANNOUNCE, opts.channel ?? CHANNEL); });
      fire(HOOK_READY, "");
      return { asked: () => asked, answers: () => answers };
    };
    return { d, CE, got, fire, start, hook };
  };

  it("hook first, then the bridge: the bridge asks at its start, binds, and sends well-formed reports with the frame's address", () => {
    const t = setup();
    t.hook();
    t.start();
    t.fire(CHANNEL, popupReport);
    t.fire(CHANNEL, dialogReport());
    t.fire(CHANNEL, JSON.stringify({ what: "dialog.called", dialog: { type: "beforeunload", message: "m" } }));   // not a dialog the hook wraps
    t.fire(CHANNEL, JSON.stringify({ what: "other" }));
    t.fire(CHANNEL, "not json");
    t.fire(CHANNEL, { what: "popup.blocked", url: "u", target: "t", userGesture: true });   // an object, not the hook's string
    t.fire(CHANNEL, "x".repeat(9000));
    t.fire("someotherevent", popupReport);
    expect(t.got).toEqual([
      { type: HOOK_MESSAGE, frameUrl: "https://shop.example.com/pay", report: { what: "popup.blocked", url: "u", target: "t", userGesture: true } },
      { type: HOOK_MESSAGE, frameUrl: "https://shop.example.com/pay", report: { what: "dialog.called", dialog: { type: "confirm", message: "m" } } },
    ]);
  });

  it("bridge first, then the hook: the hook's READY makes the unbound bridge ask, and it binds", () => {
    const t = setup();
    t.start();
    const h = t.hook();
    expect(h.asked()).toBeGreaterThanOrEqual(1);
    t.fire(CHANNEL, dialogReport());
    expect(t.got).toHaveLength(1);
  });

  it("a page's announcement before either script, or while the bridge is not asking, binds nothing", () => {
    const t = setup();
    t.fire(HOOK_ANNOUNCE, FORGED);   // before anything
    t.start();                        // no hook yet: its ASK gets no answer
    t.fire(HOOK_ANNOUNCE, FORGED);   // the bridge is not in its own ASK dispatch
    t.fire(FORGED, popupReport);
    expect(t.got).toEqual([]);
    t.hook();                         // the real hook starts: READY, ASK, the real answer
    t.fire(FORGED, popupReport);
    t.fire(CHANNEL, popupReport);
    expect(t.got).toHaveLength(1);
    expect(t.got[0]!.report).toMatchObject({ what: "popup.blocked" });
  });

  it("a page's ASK after binding is not answered again, its announcement and READY are ignored, and the fixed names carry no reports", () => {
    const t = setup();
    t.hook();
    t.start();
    const before = t.got.length;
    let announces = 0;
    t.d.addEventListener(HOOK_ANNOUNCE, () => { announces++; });
    t.fire(HOOK_ASK, "");
    t.fire(HOOK_READY, "");
    t.fire(HOOK_ANNOUNCE, FORGED);
    t.fire(FORGED, popupReport);
    t.fire(HOOK_ANNOUNCE, popupReport);
    t.fire(HOOK_ASK, popupReport);
    expect(announces).toBe(2);   // the two the page sent itself: the hook answered no ASK
    expect(t.got.length).toBe(before);
    t.fire(CHANNEL, popupReport);
    expect(t.got).toHaveLength(1);
  });

  it("an announcement that is not a channel name starts nothing", () => {
    const t = setup();
    t.hook({ channel: "short" });
    t.start();
    t.fire("short", popupReport);
    expect(t.got).toEqual([]);
  });

  it("passes on at most 50 dialog reports and 50 blocked pop-up reports of one document, separately", () => {
    const t = setup();
    t.hook();
    t.start();
    for (let i = 0; i < 80; i++) t.fire(CHANNEL, dialogReport(`d${i}`));
    for (let i = 0; i < 80; i++) t.fire(CHANNEL, popupReport);
    expect(t.got.filter((m) => m.report.what === "dialog.called")).toHaveLength(HOOK_REPORTS_MAX);
    expect(t.got.filter((m) => m.report.what === "popup.blocked")).toHaveLength(HOOK_REPORTS_MAX);
  });

  it("asHookReport cuts long fields and refuses wrong types", () => {
    expect(asHookReport({ what: "popup.blocked", url: "u".repeat(3000), target: "", userGesture: false })).toMatchObject({ url: "u".repeat(2000) });
    expect(asHookReport({ what: "popup.blocked", url: "u", target: "t", userGesture: "yes" })).toBeUndefined();
    expect(asHookReport([])).toBeUndefined();
    expect(asHookReport(null)).toBeUndefined();
  });
});

describe("the service worker takes the hook's messages", () => {
  let b: FakeBrowser;
  let control: ControlOps;
  let dbg: DebuggerOps;
  let sent: Msg[];
  let readerTabs: Set<number>;
  const dialog = (message: string, type = "confirm"): unknown => ({ type: HOOK_MESSAGE, frameUrl: "https://claimed.example.com/", report: { what: "dialog.called", dialog: { type, message } } });
  const popup = (): unknown => ({ type: HOOK_MESSAGE, frameUrl: "https://claimed.example.com/", report: { what: "popup.blocked", url: "https://pay.example.com/", target: "_blank", userGesture: false } });
  const from = (tabId: number, url = "https://shop.example.com/pay"): { id: string; url: string; tab: { id: number } } => ({ id: OWN, url, tab: { id: tabId } });
  const events = (): Msg[] => sent.filter((m) => m.kind === "hook");

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
    b = installFakeBrowser();
    sent = [];
    const link = { sendLarge: (m: unknown) => { sent.push(m as Msg); return true; } };
    dbg = new DebuggerOps(link, (t) => control.hookDialog(t));
    readerTabs = new Set();
    control = new ControlOps(link, dbg, new Openers(), { owns: (id) => readerTabs.has(id), ownsWindow: () => false });
  });
  afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });
  const inPopup = (message: string): unknown => ({ type: HOOK_MESSAGE, frameUrl: "https://claimed.example.com/", report: { what: "dialog.called", dialog: { type: "confirm", message }, inPopup: true } });

  async function attachedTab(): Promise<number> {
    const w = b.userWindow();
    const t = [...b.tabs.values()].find((x) => x.windowId === w)!;
    await dbg.attach(t.id);
    return t.id;
  }

  it("sends a hook event for an attached, owned tab: the frame address is the browser's, not the page's claim", async () => {
    const id = await attachedTab();
    expect(control.onHookMessage(popup(), from(id, "https://shop.example.com/pay?x=1"))).toBe(true);
    expect(control.onHookMessage(dialog("Really?"), from(id))).toBe(true);
    expect(events()).toEqual([
      { op: "ev", kind: "hook", tabId: id, frameUrl: "https://shop.example.com/pay?x=1", what: "popup.blocked", url: "https://pay.example.com/", target: "_blank", userGesture: false },
      { op: "ev", kind: "hook", tabId: id, frameUrl: "https://shop.example.com/pay", what: "dialog.called", dialog: { type: "confirm", message: "Really?", frameUrl: "https://shop.example.com/pay" } },
    ]);
  });

  it("drops a message from another extension, from a page without a tab (a sender the browser did not make) or of the wrong shape", async () => {
    const id = await attachedTab();
    expect(control.onHookMessage(popup(), { id: "someotherextensionidxxxxxxxxxxxxx", tab: { id } })).toBe(false);
    expect(control.onHookMessage(popup(), { id: OWN })).toBe(false);
    expect(control.onHookMessage(popup(), { tab: { id } })).toBe(false);
    expect(control.onHookMessage({ type: "status" }, from(id))).toBe(false);
    expect(control.onHookMessage({ type: HOOK_MESSAGE, report: { what: "popup.blocked" } }, from(id))).toBe(false);
    expect(control.onHookMessage("popup.blocked", from(id))).toBe(false);
    expect(events()).toEqual([]);
    expect(control.hookDialog(id)).toBeUndefined();
  });

  it("sends no event for a tab that is not attached, one the user paused, but keeps its last dialog for 30 s (memory only)", async () => {
    const w = b.userWindow();
    const user = [...b.tabs.values()].find((x) => x.windowId === w)!.id;
    expect(control.onHookMessage(popup(), from(user))).toBe(true);
    expect(control.onHookMessage(dialog("first"), from(user))).toBe(true);
    expect(control.onHookMessage(dialog("second"), from(user))).toBe(true);
    expect(events()).toEqual([]);
    expect(control.hookDialog(user)).toEqual({ type: "confirm", message: "second", frameUrl: "https://shop.example.com/pay" });
    await vi.advanceTimersByTimeAsync(HOOK_DIALOG_MS - 1);
    expect(control.hookDialog(user)).toMatchObject({ message: "second" });
    await vi.advanceTimersByTimeAsync(2);
    expect(control.hookDialog(user)).toBeUndefined();
    // Paused: attached but refused.
    const id = await attachedTab();
    control.sessions([{ sessionId: S1, label: "cli", tabs: [id] }]);
    await control.pause(S1);
    sent.length = 0;
    expect(control.onHookMessage(popup(), from(id))).toBe(true);
    expect(events()).toEqual([]);
  });

  it("sends no event for an attached tab the Reader owns (a read tab)", async () => {
    const id = await attachedTab();
    readerTabs.add(id);
    expect(control.onHookMessage(popup(), from(id))).toBe(true);
    expect(control.onHookMessage(dialog("read"), from(id))).toBe(true);
    expect(events()).toEqual([]);
  });

  it("names a frame with no address of its own (about:blank, srcdoc, data:) by its site", async () => {
    const id = await attachedTab();
    for (const url of ["about:blank", "about:srcdoc", "data:text/html,x"]) control.onHookMessage(popup(), { id: OWN, url, origin: "https://shop.example.com", tab: { id } });
    expect(events().map((e) => e.frameUrl)).toEqual(["https://shop.example.com", "https://shop.example.com", "https://shop.example.com"]);
  });

  it("files a dialog the opener's wrapper reported for its popup under the popup tab, never as the opener's own dialog.called", async () => {
    const opener = await attachedTab();
    const popupTab = b.openPopup(opener, "about:blank");
    await settle();
    control.onHookMessage(inPopup("from the pop-up"), from(opener));
    expect(control.hookDialog(opener)).toBeUndefined();
    expect(control.hookDialog(popupTab.id)).toEqual({ type: "confirm", message: "from the pop-up", frameUrl: "about:blank" });
    // The pop-up was armed (its opener is owned), so the event is the pop-up's.
    expect(events().map((e) => [e.tabId, e.dialog.message])).toEqual([[popupTab.id, "from the pop-up"]]);
    // The popup's own hook reports the same dialog: one dialog, one event.
    control.onHookMessage(dialog("from the pop-up"), from(popupTab.id, "https://shop.example.com/pop"));
    expect(events()).toHaveLength(1);
    // Own report first, the opener's copy after: also one.
    control.onHookMessage(dialog("again"), from(popupTab.id));
    control.onHookMessage(inPopup("again"), from(opener));
    expect(events().map((e) => e.dialog.message)).toEqual(["from the pop-up", "again"]);
  });

  it("keeps a popup dialog in an opener slot when no opened tab is known, and the popup tab finds it", async () => {
    const opener = await attachedTab();
    control.onHookMessage(inPopup("early"), from(opener));
    expect(control.hookDialog(opener)).toBeUndefined();
    expect(events()).toEqual([]);
    const popupTab = b.openPopup(opener, "about:blank");
    await settle();
    expect(control.hookDialog(popupTab.id)).toMatchObject({ message: "early" });
  });

  it("purges the records of tabs nobody reads after 30 s, by a timer", async () => {
    for (let t = 1; t <= 5; t++) control.onHookMessage(dialog(`d${t}`), from(t));
    expect(control.hookRecords()).toBe(5);
    await vi.advanceTimersByTimeAsync(HOOK_DIALOG_MS + 5);
    expect(control.hookRecords()).toBe(0);
  });

  it("DebuggerOps' attach reports a dialog the hook saw before the attach when Page.enable stays silent (a dialog stands open)", async () => {
    const w = b.userWindow();
    const tab = [...b.tabs.values()].find((x) => x.windowId === w)!;
    control.onHookMessage(dialog("Are you sure?"), from(tab.id, tab.url));
    b.debugger.sendHandler = (_t, method) => (method === "Page.enable" ? new Promise(() => {}) : {});
    const p = dbg.attach(tab.id);
    await vi.advanceTimersByTimeAsync(400);
    expect(await p).toMatchObject({ blocked: { dialog: { type: "confirm", message: "Are you sure?" } } });
  });

  it("forgets a tab's record when the tab closes", async () => {
    const w = b.userWindow();
    const tab = [...b.tabs.values()].find((x) => x.windowId === w)!;
    control.onHookMessage(dialog("kept"), from(tab.id));
    expect(control.hookDialog(tab.id)).toBeDefined();
    b.closeTab(tab.id);
    expect(control.hookDialog(tab.id)).toBeUndefined();
  });

  it("keeps at most 200 tabs' records", () => {
    for (let t = 1; t <= 205; t++) control.onHookMessage(dialog(`d${t}`), from(t));
    expect(control.hookDialog(1)).toBeUndefined();
    expect(control.hookDialog(6)).toBeDefined();
    expect(control.hookDialog(205)).toBeDefined();
  });
});

describe("the hook in a read tab (the dialog answering of reads stays as it is)", () => {
  afterEach(() => { vi.unstubAllGlobals(); });
  const readWindow = (): { win: Record<string, any>; calls: string[] } => {   // eslint-disable-line @typescript-eslint/no-explicit-any
    const w = fakeWindow();
    vi.stubGlobal("window", w.win);
    return w;
  };

  it("W6's answerDialogs first, then the hook: confirm still answers true, dialogsSeen lists it, and the call is reported", () => {
    const { win, calls } = readWindow();
    answerDialogs("__k");
    const r = reports();
    installHook(win, r.emit);
    expect(win.confirm("Continue?")).toBe(true);
    expect(win.prompt("Name?", "dflt")).toBe("dflt");
    win.alert("hi");
    expect(dialogsSeen("__k")).toEqual([{ type: "confirm", message: "Continue?" }, { type: "prompt", message: "Name?" }, { type: "alert", message: "hi" }]);
    expect(calls).toEqual([]);   // no native dialog was shown
    expect(r.out.map((x) => x.dialog.type)).toEqual(["confirm", "prompt", "alert"]);   // the bridge's report from a read tab is dropped by the service worker (not attached)
  });

  it("the hook first, then W6's answerDialogs: W6's functions replace the wrapper, confirm answers true and dialogsSeen lists it", () => {
    const { win, calls } = readWindow();
    const r = reports();
    installHook(win, r.emit);
    answerDialogs("__k");
    expect(win.confirm("Continue?")).toBe(true);
    expect(win.prompt("Name?", "dflt")).toBe("dflt");
    win.alert("hi");
    expect(dialogsSeen("__k")).toEqual([{ type: "confirm", message: "Continue?" }, { type: "prompt", message: "Name?" }, { type: "alert", message: "hi" }]);
    expect(calls).toEqual([]);
    expect(r.out).toEqual([]);
  });

  it("answerDialogs run twice with the hook between keeps working (a second injection changes nothing)", () => {
    const { win } = readWindow();
    answerDialogs("__k");
    installHook(win, () => {});
    const confirm = win.confirm;
    answerDialogs("__k");
    expect(win.confirm).toBe(confirm);
    expect(win.confirm("again")).toBe(true);
    expect(dialogsSeen("__k")).toEqual([{ type: "confirm", message: "again" }]);
  });
});

describe("the hook's script (hook.js): answers the bridge's ASK once with a random channel, reports on it", () => {
  afterEach(() => { vi.unstubAllGlobals(); vi.resetModules(); });
  const run = async (): Promise<{ d: any; CE: any; events: { type: string; detail: unknown }[]; win: Record<string, any> }> => {   // eslint-disable-line @typescript-eslint/no-explicit-any
    const { document, window: lw } = parseHTML("<html><body></body></html>");
    const events: { type: string; detail: unknown }[] = [];
    const { win } = fakeWindow();
    vi.stubGlobal("window", win);
    vi.stubGlobal("document", document);
    vi.stubGlobal("EventTarget", lw.EventTarget);
    vi.stubGlobal("CustomEvent", lw.CustomEvent);
    for (const t of [HOOK_ANNOUNCE, HOOK_READY]) document.addEventListener(t, (e: unknown) => { const ev = e as { type: string; detail: unknown }; events.push({ type: ev.type, detail: ev.detail }); });
    await import("../../extension/src/hook-entry.js");
    return { d: document, CE: lw.CustomEvent, events, win };
  };

  it("says READY with no name at its start, and gives the name only as the answer to an ASK", async () => {
    const { d, CE, events } = await run();
    expect(events).toEqual([{ type: HOOK_READY, detail: "" }]);
    d.dispatchEvent(new CE(HOOK_ASK, { detail: "" }));
    expect(events).toHaveLength(2);
    expect(events[1]!.type).toBe(HOOK_ANNOUNCE);
    expect(events[1]!.detail).toMatch(/^[0-9a-f]{32}$/);
  });

  it("answers at most once: a later ASK (a page's) gets nothing", async () => {
    const { d, CE, events } = await run();
    d.dispatchEvent(new CE(HOOK_ASK, { detail: "" }));
    d.dispatchEvent(new CE(HOOK_ASK, { detail: "" }));
    expect(events.filter((e) => e.type === HOOK_ANNOUNCE)).toHaveLength(1);
  });

  it("works with a real bridge in either start order, and reports on the announced channel", async () => {
    const { d, CE, win } = await run();   // the hook is first
    const got: Msg[] = [];
    startBridge(d, () => "https://x.example.com/", (m) => got.push(m as Msg), (t) => new CE(t, { detail: "" }));
    win.confirm("hello");
    expect(got.map((m) => m.report)).toEqual([{ what: "dialog.called", dialog: { type: "confirm", message: "hello" } }]);
  });

  it("makes a new channel name for each document", async () => {
    const name = async (): Promise<unknown> => { const { d, CE, events } = await run(); d.dispatchEvent(new CE(HOOK_ASK, { detail: "" })); return events.find((e) => e.type === HOOK_ANNOUNCE)!.detail; };
    const a = await name();
    vi.resetModules();
    expect(await name()).not.toBe(a);
  });
});
