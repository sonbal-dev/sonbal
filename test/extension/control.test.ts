import { readFileSync } from "node:fs";
import { parseHTML } from "linkedom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ControlOps, DEFAULT_ANSWERS, DEFAULT_WINDOW_BOUNDS, newWindowBounds, OFFLINE_DETACH_MS, PERMISSION_RULES_KEY, STARTUP_ONLINE_MS } from "../../extension/src/control.js";
import type { LinkWelcome } from "../../extension/src/connection.js";
import { answerControlRequest } from "../../extension/src/control-requests.js";
import { DebuggerOps } from "../../extension/src/debugger.js";
import { Openers } from "../../extension/src/openers.js";
import { Reader, TEXT } from "../../extension/src/reader.js";
import type { Answer, ReadReq, WindowInfo } from "../../src/web/extension/wire.js";
import { EXTENSION_BASE, FAKE_DOWNLOADS_DIR, installFakeBrowser, settle, type FakeBrowser, type FakeTab } from "./fake-browser.js";

type Msg = Record<string, any>;   // eslint-disable-line @typescript-eslint/no-explicit-any

const ADMIN = "http://127.0.0.1:7662";
const PAGE = "https://news.example.com/a";
const POP1 = "https://ads.example.org/one";
const POP2 = "https://ads.example.org/two";
const HTML = `<html><head><title>A</title></head><body><p>An article about something. ${"It goes on for a while. ".repeat(10)}</p></body></html>`;
const S1 = "0123456789ab", S2 = "ba9876543210";

let b: FakeBrowser;
let sent: Msg[];
let link: { sendLarge(m: unknown): boolean };
let dbg: DebuggerOps;
let openers: Openers;
let control: ControlOps;
let reader: Reader | undefined;
let rlink: ReturnType<typeof readerLink>;

function readerLink() {
  const l = {
    welcome: { op: "welcome", admin_origins: [ADMIN], build: "0.1.0", tabs: 4 } as LinkWelcome | undefined,
    answers: [] as Answer[],
    sent: [] as Msg[],
    answer(a: Answer): boolean { l.answers.push(a); return true; },
    send(m: unknown): boolean { l.sent.push(m as Msg); return true; },
  };
  return l;
}

const events = (kind: string): Msg[] => sent.filter((m) => m.op === "ev" && m.kind === kind);
const userTabOf = (windowId: number): FakeTab => [...b.tabs.values()].find((t) => t.windowId === windowId)!;
/** A tab of `windowId` showing `url` (set as is: no navigation). */
async function tabAt(windowId: number, url: string): Promise<FakeTab> {
  const t = await b.chrome.tabs.create({ windowId, url: "about:blank", active: false });
  const ft = b.tabs.get(t.id)!;
  ft.url = url;
  return ft;
}
const order = (...fns: { mock: { invocationCallOrder: number[] } }[]): number[] => fns.map((f) => f.mock.invocationCallOrder[0]!);
const increasing = (xs: number[]): boolean => xs.every((x, i) => i === 0 || xs[i - 1]! < x);
/** The fake debugger's handleJavaScriptDialog calls: "tab[/session]" -> params. */
const handled = (): [string, unknown][] => b.debugger.log.filter((c) => c.method === "Page.handleJavaScriptDialog").map((c) => [`${c.tabId}${c.sessionId ? "/" + c.sessionId : ""}`, c.params]);

async function runUntil(done: () => boolean, maxMs = 60_000): Promise<void> {
  const start = Date.now();
  while (!done() && Date.now() - start < maxMs) await vi.advanceTimersByTimeAsync(10);
  await settle();
}
const readReq = (over: Partial<ReadReq> = {}): ReadReq => ({ url: PAGE, timeout_ms: 30_000, max_bytes: 10 * 1024 * 1024, exclude: [], ...over });
const answerOf = (id: string): Answer | undefined => rlink.answers.find((a) => a.id === id);

/** A ControlOps and, with `withReader`, a Reader sharing one Openers, wired as background.ts wires them. */
function setup(withReader = false): void {
  // Each setup's own list: the listeners of an earlier setup (a "stopped worker") stay registered on the fakes.
  const out: Msg[] = [];
  sent = out;
  link = { sendLarge: (m) => { out.push(m as Msg); return true; } };
  dbg = new DebuggerOps(link, () => undefined);
  openers = new Openers();
  reader = undefined;
  control = new ControlOps(link, dbg, openers, { owns: (id) => reader?.owns(id) ?? false, ownsWindow: (id) => reader?.ownsWindow(id) ?? false, tookDownload: (id) => reader?.tookDownload(id) ?? false });
  rlink = readerLink();
  if (withReader) reader = new Reader(rlink, { openers, control });
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
  b = installFakeBrowser();
  setup();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("clipboard.write: the offscreen document", () => {
  let contexts: unknown[];
  let createDocument: ReturnType<typeof vi.fn>;
  let sendMessage: ReturnType<typeof vi.fn>;
  beforeEach(() => {
    contexts = [];
    createDocument = vi.fn(async () => { contexts.push({ contextType: "OFFSCREEN_DOCUMENT" }); });
    sendMessage = vi.fn(async () => ({ ok: true }));
    const c = globalThis.chrome as unknown as Record<string, any>;   // eslint-disable-line @typescript-eslint/no-explicit-any
    c.offscreen = { createDocument, Reason: { CLIPBOARD: "CLIPBOARD" } };
    c.runtime.getContexts = vi.fn(async () => contexts);
    c.runtime.sendMessage = sendMessage;
    c.runtime.ContextType = { OFFSCREEN_DOCUMENT: "OFFSCREEN_DOCUMENT" };
  });
  const write = (id: string, text: unknown): Promise<void> => answerControlRequest(control, link, { id, op: "clipboard.write", text });

  it("creates the document once for two writes and posts each text", async () => {
    await write("c1", "one");
    await write("c2", "");
    expect(createDocument).toHaveBeenCalledTimes(1);
    expect(createDocument).toHaveBeenCalledWith(expect.objectContaining({ url: "offscreen.html", reasons: ["CLIPBOARD"] }));
    expect(sendMessage.mock.calls.map((c) => (c[0] as { text: string }).text)).toEqual(["one", ""]);
    expect(sent.filter((m) => m.ok === true).map((m) => m.id)).toEqual(["c1", "c2"]);
  });

  it("two writes at once make one document", async () => {
    await Promise.all([write("c1", "a"), write("c2", "b")]);
    expect(createDocument).toHaveBeenCalledTimes(1);
  });

  it("a document that says it could not copy is an error answer, and a missing text is a bad request", async () => {
    sendMessage.mockResolvedValueOnce({ ok: false, error: "copy was refused" });
    await write("c3", "x");
    expect(sent.find((m) => m.id === "c3")).toMatchObject({ ok: false, error: { message: expect.stringContaining("copy was refused") } });
    await write("c4", 5);
    expect(sent.find((m) => m.id === "c4")).toMatchObject({ ok: false, error: { cause: "bad_request" } });
  });
});

describe("ControlOps: tabs", () => {
  it("tabsCreate in a new window: an unfocused window inside the last focused one, made blank, attached and armed, then sent to the address; no placeholder is left", async () => {
    const userWin = b.userWindow();
    Object.assign(b.windows.get(userWin)!, { left: 100, top: 50, width: 1200, height: 800 });
    b.web.set(PAGE, { html: HTML });
    const r = await control.tabsCreate({ url: PAGE, newWindow: { focused: false } });
    expect(b.chrome.windows.create).toHaveBeenCalledWith({ url: "about:blank", focused: false, left: 140, top: 90, width: 1120, height: 720 });
    // window, then attach, then Page.enable (armed), then the navigation
    const enable = b.debugger.sendCommand.mock.invocationCallOrder[b.debugger.sendCommand.mock.calls.findIndex((c) => c[1] === "Page.enable")]!;
    const [created, attached, navigated] = order(b.chrome.windows.create, b.debugger.attach, b.chrome.tabs.update);
    expect(increasing([created!, attached!, enable, navigated!])).toBe(true);
    expect(b.chrome.tabs.update).toHaveBeenCalledWith(r.tabId, { url: PAGE });
    expect(r).toMatchObject({ url: PAGE, armed: { targetId: `TARGET-${r.tabId}`, armed: true }, targetId: `TARGET-${r.tabId}` });
    await vi.advanceTimersByTimeAsync(100);
    expect([...b.tabs.values()].filter((t) => t.windowId === r.windowId).map((t) => t.url)).toEqual([PAGE]);
    expect(b.windows.get(userWin)!.focused).toBe(true);   // the user's window keeps the focus
    expect(b.chrome.windows.update).not.toHaveBeenCalled();
    expect(control.owns(r.tabId)).toBe(true);
    expect(control.ownsWindow(r.windowId)).toBe(true);
    expect(control.ownsWindow(userWin)).toBe(false);
  });

  it("tabsCreate without a window opens a new unfocused one too, never a tab in the user's window", async () => {
    const userWin = b.userWindow();
    const r = await control.tabsCreate({ url: PAGE });
    expect(r.windowId).not.toBe(userWin);
    expect(b.chrome.windows.create).toHaveBeenCalledWith(expect.objectContaining({ url: "about:blank", focused: false }));
    expect(b.chrome.tabs.create).not.toHaveBeenCalled();
  });

  it("tabsCreate with windowId: a blank inactive tab there, then arm, then navigate", async () => {
    const userWin = b.userWindow();
    const first = await control.tabsCreate({ url: PAGE, newWindow: { focused: false } });
    const r = await control.tabsCreate({ url: POP1, windowId: first.windowId });
    expect(b.chrome.tabs.create).toHaveBeenCalledWith({ windowId: first.windowId, url: "about:blank", active: false });
    const creates = b.chrome.tabs.create.mock.invocationCallOrder[0]!;
    const attach = b.debugger.attach.mock.invocationCallOrder[1]!;
    const nav = b.chrome.tabs.update.mock.invocationCallOrder[1]!;
    expect(increasing([creates, attach, nav])).toBe(true);
    expect(b.chrome.tabs.update.mock.calls[1]).toEqual([r.tabId, { url: POP1 }]);
    expect(r).toMatchObject({ windowId: first.windowId, url: POP1, armed: { armed: true } });
    expect(b.windows.get(userWin)!.focused).toBe(true);
  });

  it("a window that comes after the daemon gave the request up is closed again, whenever the cancel arrives; a tab too, and nothing else", async () => {
    const userWin = b.userWindow();
    const create = (id: string, more: object = {}): Promise<void> => answerControlRequest(control, link, { id, op: "tabs.create", url: PAGE, ...more } as never);
    const mine = (): number[] => [...b.windows.keys()].filter((w) => w !== userWin);
    // The window takes longer than the daemon waits.
    const real = b.chrome.windows.create.getMockImplementation()!;
    let go!: () => void;
    b.chrome.windows.create.mockImplementationOnce(async (o) => { await new Promise<void>((r) => { go = r; }); return real(o); });
    const slow = create("r1", { newWindow: { focused: false } });
    await settle();
    control.cancel("r1");
    go();
    await slow;
    expect(mine()).toEqual([]);
    expect(b.debugger.attach).not.toHaveBeenCalled();
    // The cancel and the answer cross on their way.
    await create("r2", { newWindow: { focused: false } });
    expect(mine()).toHaveLength(1);
    control.cancel("r2");
    await settle();
    expect(mine()).toEqual([]);
    // Another request's window stays, and of a tab in a window only the tab goes.
    await create("r3", { newWindow: { focused: false } });
    const kept = mine();
    await create("r4", { windowId: kept[0] });
    control.cancel("r4");
    control.cancel("r9");
    await settle();
    expect(mine()).toEqual(kept);
    expect([...b.tabs.values()].filter((t) => t.windowId === kept[0])).toHaveLength(1);
    // The link to the daemon is gone while a window is being made: nobody will ever own it.
    b.chrome.windows.create.mockImplementationOnce(async (o) => { await new Promise<void>((r) => { go = r; }); return real(o); });
    const lost = create("r5", { newWindow: { focused: false } });
    await settle();
    control.stopPasses();
    go();
    await lost;
    expect(mine()).toEqual(kept);
  });

  it("tabsCreate with attach false (the quiet-mode comparison): no debugger at any point, the page opens at once, the tab is a control tab so tab.snapshot may read it", async () => {
    const userWin = b.userWindow();
    const r = await control.tabsCreate({ url: PAGE, attach: false });
    expect(b.debugger.attach).not.toHaveBeenCalled();
    expect(b.debugger.sendCommand).not.toHaveBeenCalled();
    expect(b.chrome.tabs.update).toHaveBeenCalledWith(r.tabId, { url: PAGE });
    expect(r).toMatchObject({ url: PAGE });
    expect(r).not.toHaveProperty("armed");
    expect(control.owns(r.tabId)).toBe(true);
    expect(b.windows.get(userWin)!.focused).toBe(true);
  });

  it("a tabs.create request with attach false reaches tabsCreate as attach false; without it the tab is attached", async () => {
    b.userWindow();
    const ops = { tabsCreateFor: vi.fn(async () => ({ tabId: 1 })) } as unknown as ControlOps;
    const out: Msg[] = [];
    const l = { sendLarge: (m: unknown) => { out.push(m as Msg); return true; } };
    await answerControlRequest(ops, l, { id: 1, op: "tabs.create", url: PAGE, attach: false } as never);
    await answerControlRequest(ops, l, { id: 2, op: "tabs.create", url: PAGE } as never);
    expect((ops.tabsCreateFor as unknown as ReturnType<typeof vi.fn>).mock.calls).toEqual([[1, { url: PAGE, attach: false }], [2, { url: PAGE }]]);
  });

  it("tabsCreate whose attach fails closes its window again and fails with the attach's cause", async () => {
    b.userWindow();
    const before = b.windows.size;
    b.debugger.attachFailures = ["Cannot access a chrome:// URL"];
    await expect(control.tabsCreate({ url: PAGE })).rejects.toMatchObject({ cause: "unattachable" });
    expect(b.windows.size).toBe(before);
  });

  it("tabsUpdate, tabsReload and tabsClose arm an unattached tab first (a beforeunload must reach CDP); a mute alone attaches nothing", async () => {
    const userWin = b.userWindow();
    const tab = userTabOf(userWin);
    const other = await tabAt(userWin, "https://example.com/");
    control.sessions([{ sessionId: S1, label: "cli / default", tabs: [tab.id, other.id] }]);
    const muted = await control.tabsUpdate(other.id, { muted: true });
    expect(muted).toMatchObject({ tabId: other.id, muted: true });
    expect(b.debugger.attach).not.toHaveBeenCalled();

    await control.tabsUpdate(tab.id, { url: PAGE });
    expect(b.debugger.attach.mock.invocationCallOrder[0]!).toBeLessThan(b.chrome.tabs.update.mock.invocationCallOrder[1]!);
    expect(dbg.attached()).toContain(tab.id);
    await dbg.detach(tab.id);

    await control.tabsReload(tab.id);
    expect(b.debugger.attach.mock.invocationCallOrder[1]!).toBeLessThan(b.chrome.tabs.reload.mock.invocationCallOrder[0]!);
    await dbg.detach(tab.id);

    const removes = vi.spyOn(b.chrome.tabs, "remove");
    await control.tabsClose(tab.id);
    expect(b.debugger.attach.mock.invocationCallOrder[2]!).toBeLessThan(removes.mock.invocationCallOrder[0]!);
    expect(b.tabs.has(tab.id)).toBe(false);
  });

  it("a tab opened by an attached tab is armed at once and reported, once for both browser events", async () => {
    const userWin = b.userWindow();
    const opener = userTabOf(userWin);
    await dbg.attach(opener.id);
    b.web.set(POP1, { html: "<p>ad</p>" });
    const pop = b.openPopup(opener.id, POP1);   // tabs.onCreated, then webNavigation.onCreatedNavigationTarget
    await settle();
    expect(b.debugger.calls("attach")).toEqual([`${opener.id}`, `${pop.id}`]);
    expect(events("tab")).toEqual([{
      op: "ev", kind: "tab", what: "created", via: "tabs.onCreated",
      tab: expect.objectContaining({ tabId: pop.id, openerTabId: opener.id, windowId: userWin }),
      armed: { targetId: `TARGET-${pop.id}`, armed: true }, armedInMs: expect.any(Number),
    }]);
    expect(control.owns(pop.id)).toBe(true);
  });

  it("the same through webNavigation first, de-duplicated: one attach, one report via webNavigation", async () => {
    const userWin = b.userWindow();
    const opener = userTabOf(userWin);
    await dbg.attach(opener.id);
    const t = await b.chrome.tabs.create({ windowId: userWin, url: "about:blank", active: false });
    b.chrome.webNavigation.onCreatedNavigationTarget.emit({ sourceTabId: opener.id, sourceFrameId: 0, tabId: t.id, url: POP1, timeStamp: 0 });
    b.chrome.tabs.onCreated.emit({ ...t, openerTabId: opener.id, pendingUrl: POP1 });
    await settle();
    expect(b.debugger.calls("attach")).toEqual([`${opener.id}`, `${t.id}`]);
    expect(events("tab").map((e) => [e.via, e.tab.tabId, e.armed?.armed])).toEqual([["webNavigation", t.id, true]]);
  });

  it("a tab whose opener is not attached (nor control's) is reported, not armed", async () => {
    const userWin = b.userWindow();
    const opener = userTabOf(userWin);
    b.web.set(POP1, { html: "<p>ad</p>" });
    const pop = b.openPopup(opener.id, POP1);
    await settle();
    expect(b.debugger.attach).not.toHaveBeenCalled();
    expect(events("tab")).toEqual([{ op: "ev", kind: "tab", what: "created", via: "tabs.onCreated", tab: expect.objectContaining({ tabId: pop.id, openerTabId: opener.id }) }]);
    expect(control.owns(pop.id)).toBe(false);
  });

  it("a control tab's removal is reported", async () => {
    b.userWindow();
    const r = await control.tabsCreate({ url: PAGE });
    b.closeTab(r.tabId);
    expect(events("tab").filter((e) => e.what === "removed")).toEqual([{ op: "ev", kind: "tab", what: "removed", tab: expect.objectContaining({ tabId: r.tabId, url: PAGE }) }]);
    expect(control.owns(r.tabId)).toBe(false);
  });

  it("tabs.list {all: false} hides chrome://, chrome-extension://, devtools:// and the Web Store; all: true lists them, marked attachable: false", async () => {
    const userWin = b.userWindow();
    const hidden = ["chrome://settings/", "chrome-extension://abcdefgh/page.html", "devtools://devtools/bundled/inspector.html", "https://chromewebstore.google.com/detail/x", "https://chrome.google.com/webstore/detail/x"];
    for (const u of hidden) await tabAt(userWin, u);
    const page = await tabAt(userWin, "https://example.com/");
    await dbg.attach(page.id);
    const shown = await control.tabsList({ all: false });
    expect(shown.map((t) => t.url)).toEqual(["https://user.example.net/", "https://example.com/"]);
    expect(shown.find((t) => t.tabId === page.id)).toMatchObject({ targetId: `TARGET-${page.id}`, attachable: true, windowId: userWin, muted: false });
    const all = await control.tabsList({ all: true });
    expect(all).toHaveLength(7);
    for (const u of hidden) expect(all.find((t) => t.url === u)).toMatchObject({ attachable: false });
    expect(all.find((t) => t.url === "https://chrome.google.com/")?.attachable ?? true).toBe(true);
  });

  it("webNavigation.onErrorOccurred on an attached tab gives ev nav_error; on a user's tab nothing", async () => {
    const userWin = b.userWindow();
    const user = userTabOf(userWin);
    const tab = await tabAt(userWin, "https://example.com/");
    await dbg.attach(tab.id);
    b.chrome.webNavigation.onErrorOccurred.emit({ tabId: tab.id, frameId: 0, url: "https://gone.example/", error: "net::ERR_NAME_NOT_RESOLVED", timeStamp: 0 });
    b.chrome.webNavigation.onErrorOccurred.emit({ tabId: user.id, frameId: 0, url: "https://gone.example/", error: "net::ERR_NAME_NOT_RESOLVED", timeStamp: 0 });
    expect(events("nav_error")).toEqual([{ op: "ev", kind: "nav_error", tabId: tab.id, frameId: 0, url: "https://gone.example/", error: "net::ERR_NAME_NOT_RESOLVED" }]);
  });
});

describe("ControlOps: tab.snapshot (B2 Task 18)", () => {
  const FILE_FRAME = "file:///home/someone/private.html";
  async function ownedPage(): Promise<number> {
    b.userWindow();
    b.web.set(PAGE, { html: HTML, frames: [{ url: "https://ads.example.org/slot", html: "<p>ad</p>" }, { url: FILE_FRAME, html: "<p>HOME FILE</p>" }] });
    const r = await control.tabsCreate({ url: PAGE, newWindow: { focused: false } });
    await vi.advanceTimersByTimeAsync(100);
    return r.tabId;
  }

  it("runs executeScript with allFrames on an owned tab (no CDP) and answers the main frame and the frames; a file: frame is dropped unless allowed", async () => {
    const id = await ownedPage();
    b.debugger.sendCommand.mockClear();
    const r = await control.tabSnapshot(id, false);
    expect(b.chrome.scripting.executeScript).toHaveBeenCalledWith(expect.objectContaining({ target: { tabId: id, allFrames: true } }));
    expect(b.debugger.sendCommand).not.toHaveBeenCalled();
    expect(r.main.url).toBe(PAGE);
    expect(r.frames.map((f) => f.url)).toEqual(["https://ads.example.org/slot"]);
    expect(JSON.stringify(r)).not.toContain("HOME FILE");
    expect((await control.tabSnapshot(id, true)).frames.map((f) => f.url)).toEqual(["https://ads.example.org/slot", FILE_FRAME]);
  });

  it("a tab whose main frame is on a file: address is not read without allowFile (J15, P16)", async () => {
    const FILE_MAIN = "file:///home/someone/main.html";
    b.userWindow();
    b.web.set(FILE_MAIN, { html: "<html><body><p>HOME MAIN</p></body></html>" });
    const r = await control.tabsCreate({ url: FILE_MAIN, newWindow: { focused: false } });
    await vi.advanceTimersByTimeAsync(100);
    await expect(control.tabSnapshot(r.tabId, false)).rejects.toThrow();
    expect((await control.tabSnapshot(r.tabId, true)).main.url).toBe(FILE_MAIN);
  });

  it("refuses a tab no control session holds, and a paused session's tab", async () => {
    const userWin = b.userWindow();
    const mine = await tabAt(userWin, "https://example.com/");
    b.chrome.scripting.executeScript.mockClear();
    await expect(control.tabSnapshot(mine.id, false)).rejects.toMatchObject({ cause: "bad_request" });
    expect(b.chrome.scripting.executeScript).not.toHaveBeenCalled();
    await answerControlRequest(control, link, { id: "u", op: "tab.snapshot", tabId: mine.id });
    expect(sent.find((m) => m.id === "u")).toMatchObject({ ok: false, error: { cause: "bad_request" } });
  });

  it("answers over the link as {main, frames}", async () => {
    const id = await ownedPage();
    await answerControlRequest(control, link, { id: "s", op: "tab.snapshot", tabId: id });
    expect(sent.find((m) => m.id === "s")).toMatchObject({ ok: true, result: { main: { url: PAGE }, frames: [{ url: "https://ads.example.org/slot" }] } });
  });
});

describe("ControlOps: windows", () => {
  it("windowsGet gives bounds and state, undefined for a window that is gone; windowsUpdate focuses only when asked", async () => {
    const userWin = b.userWindow();
    const r = await control.tabsCreate({ url: PAGE });
    expect(await control.windowsGet(r.windowId)).toMatchObject({ windowId: r.windowId, focused: false, width: 1200, height: 720 });
    expect(await control.windowsGet(99_999)).toBeUndefined();
    const moved = await control.windowsUpdate(r.windowId, { left: 10, top: 20, width: 900, height: 700, state: "normal" });
    expect(moved).toMatchObject({ left: 10, top: 20, width: 900, height: 700, state: "normal", focused: false });
    expect(b.windows.get(userWin)!.focused).toBe(true);
    await control.windowsUpdate(r.windowId, { focused: true });
    expect(b.windows.get(r.windowId)!.focused).toBe(true);
  });

  describe("newWindowBounds", () => {
    const win = (o: Partial<WindowInfo>): WindowInfo => ({ windowId: 1, left: 100, top: 50, width: 1200, height: 800, state: "normal", focused: true, ...o });
    const overlap = (a: WindowInfo, nb: { left: number; top: number; width: number; height: number }): number => {
      const w = Math.max(0, Math.min(a.left + a.width, nb.left + nb.width) - Math.max(a.left, nb.left));
      const h = Math.max(0, Math.min(a.top + a.height, nb.top + nb.height) - Math.max(a.top, nb.top));
      return (w * h) / (nb.width * nb.height);
    };
    it("lies inside the last focused window, 40 px from each edge", () => {
      expect(newWindowBounds(win({}))).toEqual({ left: 140, top: 90, width: 1120, height: 720 });
    });
    it("never covers the whole of that window, a maximized one included, so nothing in it (a video) stops as if hidden", () => {
      // The browser moves a window that leaves the screen back onto it: what counts is what it covers after that.
      const screen = { left: 0, top: 0, width: 2560, height: 1392 };
      const onScreen = (n: { left: number; top: number; width: number; height: number }) => {
        const width = Math.min(n.width, screen.width), height = Math.min(n.height, screen.height);
        return { width, height, left: Math.max(screen.left, Math.min(n.left, screen.width - width)), top: Math.max(screen.top, Math.min(n.top, screen.height - height)) };
      };
      for (const w of [win({ state: "maximized", left: -7, top: -7, width: 2575, height: 1407 }), win({ left: 1280, top: 0, width: 1280, height: 1392 }), win({ left: 1960, top: 892, width: 600, height: 500 })]) {
        const n = onScreen(newWindowBounds(w)), seen = { left: Math.max(w.left, 0), top: Math.max(w.top, 0), right: Math.min(w.left + w.width, 2560), bottom: Math.min(w.top + w.height, 1392) };
        const covers = n.left <= seen.left && n.top <= seen.top && n.left + n.width >= seen.right && n.top + n.height >= seen.bottom;
        expect(covers).toBe(false);
      }
    });
    it("never moves off that window's area by more than half (a small window moves less)", () => {
      for (const [width, height] of [[60, 60], [10, 10], [80, 2000], [1, 1], [79, 81]] as const) {
        const w = win({ width, height });
        const nb = newWindowBounds(w);
        expect(overlap(w, nb)).toBeGreaterThanOrEqual(0.5);
        expect(nb.left - w.left).toBe(nb.top - w.top);
        expect(nb.left - w.left).toBeLessThanOrEqual(40);
        expect([nb.width, nb.height]).toEqual([width, height]);
      }
      expect(newWindowBounds(win({ width: 60, height: 60 })).left).toBe(117);   // 17 px: (60 - 17)^2 >= 1800
    });
    it("without a last focused window (or a minimized one, whose bounds are off the screen): the default bounds", () => {
      expect(newWindowBounds(undefined)).toEqual(DEFAULT_WINDOW_BOUNDS);
      expect(newWindowBounds(win({ state: "minimized", left: -32000, top: -32000 }))).toEqual(DEFAULT_WINDOW_BOUNDS);
    });
    it("tabsCreate with no normal window at all uses the default bounds", async () => {
      await control.tabsCreate({ url: PAGE });
      expect(b.chrome.windows.create).toHaveBeenCalledWith({ url: "about:blank", focused: false, ...DEFAULT_WINDOW_BOUNDS });
    });
  });
});

describe("ControlOps: site settings", () => {
  it("popupsAllow and popupsClear call contentSettings.popups.set and clear with those patterns; <all_urls> is accepted", async () => {
    const A = "https://shop.example.com/*", B = "*://*.example.org/*";
    await control.popupsAllow([A, B, "<all_urls>"]);
    expect(b.chrome.contentSettings.popups.set.mock.calls.map((c) => c[0])).toEqual([
      { primaryPattern: A, setting: "allow" }, { primaryPattern: B, setting: "allow" }, { primaryPattern: "<all_urls>", setting: "allow" },
    ]);
    b.chrome.contentSettings.popups.set.mockClear();
    await control.popupsClear([A, "<all_urls>"]);
    // Chrome clears all of the extension's rules at once: the other one is set again.
    expect(b.chrome.contentSettings.popups.clear).toHaveBeenCalledTimes(1);
    expect(b.chrome.contentSettings.popups.set.mock.calls.map((c) => c[0])).toEqual([{ primaryPattern: B, setting: "allow" }]);
    expect(b.contentRules.get("popups")).toEqual([{ primaryPattern: B, setting: "allow" }]);
  });

  it("a list sent again writes only the rules Chrome does not have: each one written keeps every open tab busy", async () => {
    const list = ["*://example.org/*", "*://*.example.org/*", "http://127.0.0.1:8731/*"];
    await control.popupsAllow(list);
    b.chrome.contentSettings.popups.set.mockClear();
    setup();   // the daemon started again: the whole list comes once more
    await control.popupsAllow([...list, "*://new.example/*"]);
    expect(b.chrome.contentSettings.popups.set.mock.calls.map((c) => c[0])).toEqual([{ primaryPattern: "*://new.example/*", setting: "allow" }]);
    // Rules Chrome lost are written again.
    b.contentRules.delete("popups");
    await control.popupsAllow(list);
    expect(b.contentRules.get("popups")!.map((r) => r.primaryPattern)).toEqual(list);
  });

  it("popupsClear with all clears every pattern the extension set (also ones the daemon does not name) and its record", async () => {
    const A = "https://shop.example.com/*", B = "*://*.example.org/*";
    await control.popupsAllow([A, B]);
    b.chrome.contentSettings.popups.set.mockClear();
    await control.popupsClear([A], { all: true });
    expect(b.contentRules.get("popups") ?? []).toEqual([]);
    expect(b.chrome.contentSettings.popups.set).not.toHaveBeenCalled();
    setup();   // a new worker reads the record again: nothing is left to set back
    await control.popupsClear([]);
    expect(b.contentRules.get("popups") ?? []).toEqual([]);
    // The daemon's request: popups.clear {patterns, all: true}.
    await control.popupsAllow([B]);
    const sent: unknown[] = [];
    await answerControlRequest(control, { sendLarge: (m: unknown) => { sent.push(m); return true; } }, { id: "c1", op: "popups.clear", patterns: [], all: true });
    expect(sent).toEqual([{ id: "c1", ok: true, result: {} }]);
    expect(b.contentRules.get("popups") ?? []).toEqual([]);
  });

  it("the allowed pop-up patterns survive a service worker restart (a clear after it keeps the others)", async () => {
    const A = "https://shop.example.com/*", B = "https://pay.example.com/*";
    await control.popupsAllow([A, B]);
    setup();   // a new worker: the content settings and storage.local stay
    await control.popupsClear([A]);
    expect(b.contentRules.get("popups")).toEqual([{ primaryPattern: B, setting: "allow" }]);
  });

  it("permsSet maps geolocation, notifications, audioCapture, videoCapture and clipboardReadWrite to their contentSettings", async () => {
    await control.permsSet("https://example.com:8443", ["geolocation", "notifications", "audioCapture", "videoCapture", "clipboardReadWrite"], "ask");
    const want = { primaryPattern: "https://example.com:8443/*", setting: "ask" };
    for (const name of ["location", "notifications", "microphone", "camera", "clipboard"] as const) {
      expect(b.chrome.contentSettings[name].set).toHaveBeenCalledWith(want);
    }
    expect(b.chrome.contentSettings.popups.set).not.toHaveBeenCalled();
  });

  it("permsGet reads the content setting in force for the origin (ask when no rule matches)", async () => {
    await control.permsSet("https://example.com", ["notifications"], "block");
    expect(await control.permsGet("https://example.com", ["notifications", "geolocation"])).toEqual({ notifications: "block", geolocation: "ask" });
    expect(b.chrome.contentSettings.notifications.get).toHaveBeenCalledWith({ primaryUrl: "https://example.com/" });
    expect(await control.permsGet("https://other.example.com", ["notifications"])).toEqual({ notifications: "ask" });
  });

  it("permsGet with an unknown permission or a non-web origin reads nothing", async () => {
    await expect(control.permsGet("https://example.com", ["midi"])).rejects.toMatchObject({ cause: "bad_request" });
    await expect(control.permsGet("file:///C:/", ["geolocation"])).rejects.toMatchObject({ cause: "bad_request" });
  });

  it("the perms.get request answers the settings and checks its fields", async () => {
    const sent: unknown[] = [];
    const link = { sendLarge: (m: unknown) => { sent.push(m); return true; } };
    await control.permsSet("https://example.com", ["geolocation"], "allow");
    await answerControlRequest(control, link, { id: "1", op: "perms.get", origin: "https://example.com", permissions: ["geolocation"] });
    await answerControlRequest(control, link, { id: "2", op: "perms.get", origin: "https://example.com", permissions: "geolocation" });
    expect(sent[0]).toEqual({ id: "1", ok: true, result: { geolocation: "allow" } });
    expect(sent[1]).toMatchObject({ id: "2", ok: false });
  });

  it("I2: permsSet default drops only Sonbal's own rule for that origin (clear, then its other rules set again): no extension rule is left where the user had none", async () => {
    await control.permsSet("https://a.example", ["geolocation", "notifications"], "allow");
    await control.permsSet("https://b.example", ["geolocation"], "allow");
    await control.permsSet("https://a.example", ["geolocation"], "default");
    // The type's rules were cleared and the other origin's set again; nothing of a.example is left for location.
    expect(b.chrome.contentSettings.location.clear).toHaveBeenCalledWith({});
    expect(b.contentRules.get("location")).toEqual([{ primaryPattern: "https://b.example/*", setting: "allow" }]);
    expect(b.contentRules.get("notifications")).toEqual([{ primaryPattern: "https://a.example/*", setting: "allow" }]);
    // The record survives a service worker restart.
    setup();
    await control.permsSet("https://b.example", ["geolocation"], "default");
    expect(b.contentRules.get("location") ?? []).toEqual([]);
    expect(b.contentRules.get("notifications")).toEqual([{ primaryPattern: "https://a.example/*", setting: "allow" }]);
    expect(b.local.get(PERMISSION_RULES_KEY)).toEqual({ notifications: { "https://a.example/*": "allow" } });
  });

  it("I2: the perms.set request takes default as a setting", async () => {
    const sent: unknown[] = [];
    const link = { sendLarge: (m: unknown) => { sent.push(m); return true; } };
    await control.permsSet("https://a.example", ["geolocation"], "allow");
    await answerControlRequest(control, link, { id: "1", op: "perms.set", origin: "https://a.example", permissions: ["geolocation"], setting: "default" });
    expect(sent[0]).toEqual({ id: "1", ok: true, result: {} });
    expect(b.contentRules.get("location") ?? []).toEqual([]);
  });

  it("permsSet with an unknown permission or a non-web origin sets nothing", async () => {
    await expect(control.permsSet("https://example.com", ["geolocation", "midi"], "allow")).rejects.toMatchObject({ cause: "bad_request" });
    await expect(control.permsSet("file:///C:/", ["geolocation"], "allow")).rejects.toMatchObject({ cause: "bad_request" });
    expect(b.chrome.contentSettings.location.set).not.toHaveBeenCalled();
  });
});

describe("ControlOps: the daemon goes away", () => {
  /** Three attached tabs: an alert open in the first, a prompt in the second, and in the third a confirm that closed again and a beforeunload in a child session. */
  async function withDialogs(): Promise<number[]> {
    const userWin = b.userWindow();
    const tabs = [await tabAt(userWin, "https://a.example/"), await tabAt(userWin, "https://b.example/"), await tabAt(userWin, "https://c.example/")];
    for (const t of tabs) await dbg.attach(t.id);
    const [a, p, c] = tabs.map((t) => t.id) as [number, number, number];
    b.debugger.emit(a, "Page.javascriptDialogOpening", { url: "https://a.example/", message: "hi", type: "alert", hasBrowserHandler: false, defaultPrompt: "" });
    b.debugger.emit(p, "Page.javascriptDialogOpening", { url: "https://b.example/", message: "name?", type: "prompt", hasBrowserHandler: false, defaultPrompt: "seven" });
    b.debugger.emit(c, "Page.javascriptDialogOpening", { url: "https://c.example/", message: "sure?", type: "confirm", hasBrowserHandler: false });
    b.debugger.emit(c, "Page.javascriptDialogClosed", { result: true, userInput: "" });
    b.debugger.emit(c, "Page.javascriptDialogOpening", { url: "https://c.example/frame", message: "", type: "beforeunload", hasBrowserHandler: false }, "S9");
    b.debugger.log.length = 0;
    return [a, p, c];
  }

  it("offline for 60 s answers the open dialogs as DEFAULT_ANSWERS say (a prompt with its default), then detaches everything; no tab or window is closed", async () => {
    const [a, p, c] = await withDialogs();
    const tabsBefore = [...b.tabs.keys()];
    control.offline();
    await vi.advanceTimersByTimeAsync(OFFLINE_DETACH_MS - 1);
    await settle();
    expect(b.debugger.log).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    await settle();
    expect(DEFAULT_ANSWERS).toEqual({ alert: "accept", confirm: "accept", beforeunload: "accept", prompt: "default" });
    expect(handled()).toEqual([[`${a}`, { accept: true }], [`${p}`, { accept: true, promptText: "seven" }], [`${c}/S9`, { accept: true }]]);
    expect(b.debugger.calls("detach").sort()).toEqual([`${a}`, `${p}`, `${c}`].sort());
    const firstDetach = b.debugger.log.findIndex((x) => x.fn === "detach");
    expect(b.debugger.log.slice(firstDetach).some((x) => x.method === "Page.handleJavaScriptDialog")).toBe(false);
    expect(dbg.attached()).toEqual([]);
    expect([...b.tabs.keys()]).toEqual(tabsBefore);
    expect(b.chrome.windows.remove).not.toHaveBeenCalled();
  });

  it("the answers are the daemon's policy as control.sessions last sent it", async () => {
    control.sessions([], { alert: "accept", confirm: "dismiss", beforeunload: "dismiss", prompt: "dismiss" });
    const [a, p, c] = await withDialogs();
    control.offline();
    await vi.advanceTimersByTimeAsync(OFFLINE_DETACH_MS);
    await settle();
    expect(handled()).toEqual([[`${a}`, { accept: true }], [`${p}`, { accept: false }], [`${c}/S9`, { accept: false }]]);
  });

  it("a confirm is dismissed when the policy says so; with no policy received it is accepted", async () => {
    const userWin = b.userWindow();
    const t = await tabAt(userWin, "https://pay.example/");
    await dbg.attach(t.id);
    b.debugger.emit(t.id, "Page.javascriptDialogOpening", { url: "https://pay.example/", message: "Cancel the payment?", type: "confirm", hasBrowserHandler: false });
    control.offline();
    await vi.advanceTimersByTimeAsync(OFFLINE_DETACH_MS);
    await settle();
    expect(handled()).toEqual([[`${t.id}`, { accept: true }]]);

    b.debugger.log.length = 0;
    control.sessions([], { alert: "accept", confirm: "dismiss", beforeunload: "accept", prompt: "default" });
    await dbg.attach(t.id);
    b.debugger.emit(t.id, "Page.javascriptDialogOpening", { url: "https://pay.example/", message: "Cancel the payment?", type: "confirm", hasBrowserHandler: false });
    control.offline();
    await vi.advanceTimersByTimeAsync(OFFLINE_DETACH_MS);
    await settle();
    expect(handled()).toEqual([[`${t.id}`, { accept: false }]]);
  });

  it("a prompt answered under an accept policy gets its default text too", async () => {
    control.sessions([], { alert: "dismiss", confirm: "accept", beforeunload: "accept", prompt: "accept" });
    const [a, p, c] = await withDialogs();
    control.offline();
    await vi.advanceTimersByTimeAsync(OFFLINE_DETACH_MS);
    await settle();
    expect(handled()).toEqual([[`${a}`, { accept: false }], [`${p}`, { accept: true, promptText: "seven" }], [`${c}/S9`, { accept: true }]]);
  });

  it("a service worker restart keeps the daemon's dialog policy and the session list (its tabs stay owned)", async () => {
    const userWin = b.userWindow();
    const t = await tabAt(userWin, "https://pay.example/");
    const u = await tabAt(userWin, "https://shop.example/");
    control.sessions([{ sessionId: S1, label: "cli / default", tabs: [t.id, u.id] }], { alert: "accept", confirm: "dismiss", beforeunload: "accept", prompt: "default" });
    await settle();
    setup();   // a new worker
    await control.start();
    expect(control.owns(t.id)).toBe(true);
    expect(control.owns(u.id)).toBe(true);
    expect(control.popupSessions()).toEqual([{ sessionId: S1, label: "cli / default", tabs: 2, paused: false }]);
    await dbg.attach(t.id);
    b.debugger.emit(t.id, "Page.javascriptDialogOpening", { url: "https://pay.example/", message: "Cancel the payment?", type: "confirm", hasBrowserHandler: false });
    b.debugger.log.length = 0;
    control.offline();
    await vi.advanceTimersByTimeAsync(OFFLINE_DETACH_MS);
    await settle();
    expect(handled()).toEqual([[`${t.id}`, { accept: false }]]);
  });

  it("online() before 60 s cancels it", async () => {
    await withDialogs();
    control.offline();
    await vi.advanceTimersByTimeAsync(30_000);
    control.online();
    await vi.advanceTimersByTimeAsync(OFFLINE_DETACH_MS * 2);
    await settle();
    expect(b.debugger.log).toEqual([]);
    expect(dbg.attached()).toHaveLength(3);
  });

  it("a second offline() does not move the 60 s on", async () => {
    await withDialogs();
    control.offline();
    await vi.advanceTimersByTimeAsync(30_000);
    control.offline();
    await vi.advanceTimersByTimeAsync(30_000);
    await settle();
    expect(dbg.attached()).toEqual([]);
  });

  describe("a service worker the browser stopped (no close event)", () => {
    it("starts with a debugger still attached from before: the 60 s run from the start and detach it", async () => {
      b.debugger.attachedTabs.add(7);   // attached by this extension's earlier worker
      await control.start();
      await vi.advanceTimersByTimeAsync(OFFLINE_DETACH_MS - 1);
      expect(b.debugger.calls("detach")).toEqual([]);
      await vi.advanceTimersByTimeAsync(1);
      await settle();
      expect(b.debugger.calls("detach")).toEqual(["7"]);
    });

    it("a welcome within the 60 s keeps the leftover attached", async () => {
      b.debugger.attachedTabs.add(7);
      await control.start();
      await vi.advanceTimersByTimeAsync(5_000);
      control.online();
      await vi.advanceTimersByTimeAsync(OFFLINE_DETACH_MS * 2);
      await settle();
      expect(b.debugger.calls("detach")).toEqual([]);
    });

    it("no welcome within a short time of the start starts the same 60 s timer", async () => {
      const userWin = b.userWindow();
      await control.start();
      const t = await tabAt(userWin, "https://a.example/");
      await dbg.attach(t.id);
      await vi.advanceTimersByTimeAsync(STARTUP_ONLINE_MS + OFFLINE_DETACH_MS - 1);
      await settle();
      expect(b.debugger.calls("detach")).toEqual([]);
      await vi.advanceTimersByTimeAsync(1);
      await settle();
      expect(b.debugger.calls("detach")).toEqual([`${t.id}`]);
    });

    it("the first session list after the welcome detaches the leftovers no session names; a later list that still names one keeps it, one that drops it detaches it", async () => {
      b.debugger.attachedTabs.add(7);
      b.debugger.attachedTabs.add(8);
      await control.start();
      control.online();
      control.sessions([{ sessionId: S1, label: "cli / default", tabs: [8] }]);
      await settle();
      expect(b.debugger.calls("detach")).toEqual(["7"]);
      control.sessions([{ sessionId: S1, label: "cli / default", tabs: [8] }]);
      await settle();
      expect(b.debugger.calls("detach")).toEqual(["7"]);
      control.sessions([]);
      await settle();
      expect(b.debugger.calls("detach")).toEqual(["7", "8"]);
    });

    it("a leftover a session names but this worker did not attach again is still detached when the daemon then stays away 60 s", async () => {
      b.debugger.attachedTabs.add(7);
      b.debugger.attachedTabs.add(8);
      await control.start();
      control.online();
      control.sessions([{ sessionId: S1, label: "cli / default", tabs: [8] }]);
      await settle();
      expect(b.debugger.calls("detach")).toEqual(["7"]);
      control.offline();
      await vi.advanceTimersByTimeAsync(OFFLINE_DETACH_MS);
      await settle();
      expect(b.debugger.calls("detach")).toEqual(["7", "8"]);
    });

    it("a session list that comes before start() has listed the targets still gets the leftovers swept when start() ends", async () => {
      b.debugger.attachedTabs.add(7);
      const started = control.start();
      control.online();
      control.sessions([]);   // before getTargets answered
      await started;
      await settle();
      expect(b.debugger.calls("detach")).toEqual(["7"]);
    });

    it("a leftover this worker attached again is not detached by the first list", async () => {
      b.debugger.attachedTabs.add(7);
      await control.start();
      control.online();
      b.debugger.attachedTabs.delete(7);   // the daemon took it again through this worker
      await dbg.attach(7);
      control.sessions([]);
      await settle();
      expect(b.debugger.calls("detach")).toEqual([]);
    });

    it("a welcome soon after the start starts nothing", async () => {
      const userWin = b.userWindow();
      await control.start();
      const t = await tabAt(userWin, "https://a.example/");
      await dbg.attach(t.id);
      await vi.advanceTimersByTimeAsync(2_000);
      control.online();
      await vi.advanceTimersByTimeAsync(STARTUP_ONLINE_MS + OFFLINE_DETACH_MS * 2);
      await settle();
      expect(b.debugger.calls("detach")).toEqual([]);
    });
  });
});

describe("ControlOps: pause from the popup", () => {
  it("Pause sends ev paused {sessionId, label}, detaches its tabs and fails their attach paused_by_user until Resume; another session named default is not touched", async () => {
    const userWin = b.userWindow();
    const [a, p, c] = [await tabAt(userWin, "https://a.example/"), await tabAt(userWin, "https://b.example/"), await tabAt(userWin, "https://c.example/")];
    control.sessions([{ sessionId: S1, label: "claude-code / default", tabs: [a.id, p.id] }, { sessionId: S2, label: "claude-desktop / default", tabs: [c.id] }]);
    await dbg.attach(a.id);
    await dbg.attach(c.id);
    expect(control.popupSessions()).toEqual([
      { sessionId: S1, label: "claude-code / default", tabs: 2, paused: false },
      { sessionId: S2, label: "claude-desktop / default", tabs: 1, paused: false },
    ]);
    expect(await control.pause(S1)).toBe(true);
    await settle();
    expect(events("paused")).toEqual([{ op: "ev", kind: "paused", sessionId: S1, label: "claude-code / default" }]);
    expect(dbg.attached()).toEqual([c.id]);
    await expect(dbg.attach(a.id)).rejects.toMatchObject({ cause: "paused_by_user" });
    await expect(dbg.attach(p.id)).rejects.toMatchObject({ cause: "paused_by_user" });
    await expect(control.tabsUpdate(a.id, { url: PAGE })).rejects.toMatchObject({ cause: "paused_by_user" });
    expect(control.popupSessions()[0]).toMatchObject({ sessionId: S1, paused: true });
    // A newer list keeps the pause, also for a tab it adds.
    const d = await tabAt(userWin, "https://d.example/");
    control.sessions([{ sessionId: S1, label: "claude-code / default", tabs: [a.id, p.id, d.id] }, { sessionId: S2, label: "claude-desktop / default", tabs: [c.id] }]);
    await expect(dbg.attach(d.id)).rejects.toMatchObject({ cause: "paused_by_user" });

    expect(await control.resume(S1)).toBe(true);
    expect(events("resumed")).toEqual([{ op: "ev", kind: "resumed", sessionId: S1, label: "claude-code / default" }]);
    expect(await dbg.attach(a.id)).toMatchObject({ armed: true });
    expect(await dbg.attach(d.id)).toMatchObject({ armed: true });
    expect(await control.pause("ffffffffffff")).toBe(false);
  });

  it("a 51st pause lets the oldest paused session go, with ev resumed for it", async () => {
    const ids = Array.from({ length: 51 }, (_, i) => i.toString(16).padStart(12, "0"));
    control.sessions(ids.map((sessionId, i) => ({ sessionId, label: `cli / s${i}`, tabs: [200 + i] })));
    for (const id of ids.slice(0, 50)) await control.pause(id);
    expect(events("resumed")).toEqual([]);
    await control.pause(ids[50]!);
    expect(events("resumed")).toEqual([{ op: "ev", kind: "resumed", sessionId: ids[0], label: "cli / s0" }]);
    expect(control.pausedSessions()).toHaveLength(50);
    expect(control.pausedSessions()).not.toContain(ids[0]);
    expect(await dbg.attach(200)).toMatchObject({ armed: true });
  });

  it("a paused session's pop-up is refused too, and the pause outlives a service worker restart", async () => {
    const userWin = b.userWindow();
    const a = await tabAt(userWin, "https://a.example/");
    control.sessions([{ sessionId: S1, label: "cli / default", tabs: [a.id] }]);
    await control.pause(S1);
    b.web.set(POP1, { html: "<p>ad</p>" });
    const pop = b.openPopup(a.id, POP1);
    await settle();
    await expect(dbg.attach(pop.id)).rejects.toMatchObject({ cause: "paused_by_user" });
    expect(events("tab")[0]).not.toHaveProperty("armed");

    setup();   // a new worker
    await control.start();
    control.sessions([{ sessionId: S1, label: "cli / default", tabs: [a.id] }]);
    await expect(dbg.attach(a.id)).rejects.toMatchObject({ cause: "paused_by_user" });
    expect(control.pausedSessions()).toEqual([S1]);
  });

  it("the popup lists the sessions with Pause and Resume buttons, which send pause and resume", async () => {
    const html = readFileSync(new URL("../../extension/src/popup.html", import.meta.url), "utf8");
    const { document } = parseHTML(html);
    vi.stubGlobal("document", document);
    const status = {
      state: "connected", reading: [],
      sessions: [{ sessionId: S1, label: "claude-code / default", tabs: 2, paused: false }, { sessionId: S2, label: "claude-desktop / default", tabs: 1, paused: true }],
    };
    const asked: Msg[] = [];
    b.chrome.runtime.sendMessage = vi.fn(async (m: Msg) => { asked.push(m); return m.type === "status" ? status : { ok: true }; }) as never;
    vi.resetModules();
    await import("../../extension/src/popup.js");
    await settle();
    const items = [...document.querySelectorAll("#sessions li")];
    expect(items.map((li) => li.querySelector(".label")!.textContent)).toEqual(["claude-code / default", "claude-desktop / default"]);
    const buttons = items.map((li) => li.querySelector("button")!);
    expect(buttons.map((x) => x.textContent)).toEqual(["Pause", "Resume"]);
    buttons[0]!.dispatchEvent(new document.defaultView!.Event("click"));
    buttons[1]!.dispatchEvent(new document.defaultView!.Event("click"));
    await settle();
    expect(asked.filter((m) => m.type !== "status")).toEqual([{ type: "pause", sessionId: S1 }, { type: "resume", sessionId: S2 }]);
  });

  it("the background answers the popup's status with the sessions, and pauses and resumes for it", async () => {
    b.userWindow();
    vi.useRealTimers();
    vi.resetModules();
    await import("../../extension/src/background.js");
    await settle();
    const ws = b.socket();
    ws.accept();
    await ws.handshake();
    ws.receive({ op: "welcome", admin_origins: [ADMIN], build: "0.1.0+test", tabs: 4 });
    ws.receive({ id: "s1", op: "control.sessions", sessions: [{ sessionId: S1, label: "cli / default", tabs: [5] }], answers: { alert: "accept", confirm: "dismiss", beforeunload: "accept", prompt: "default" } });
    await settle();
    expect(ws.messages().find((m) => m.id === "s1")).toEqual({ id: "s1", ok: true, result: { paused: [] } });
    const popup = { id: "abcdefghijklmnopabcdefghijklmnop", url: `${EXTENSION_BASE}popup.html` };
    const ask = async (msg: unknown): Promise<unknown> => {
      let answer: unknown;
      b.chrome.runtime.onMessage.emit(msg, popup, (r: unknown) => { answer = r; });
      await settle();
      return answer;
    };
    expect(await ask({ type: "status" })).toEqual({ state: "connected", reading: [], sessions: [{ sessionId: S1, label: "cli / default", tabs: 1, paused: false }] });
    expect(await ask({ type: "pause", sessionId: S1 })).toEqual({ ok: true });
    expect(ws.messages().filter((m) => m.op === "ev")).toEqual([{ op: "ev", kind: "paused", sessionId: S1, label: "cli / default" }]);
    expect(await ask({ type: "status" })).toMatchObject({ sessions: [{ sessionId: S1, paused: true }] });
    expect(await ask({ type: "resume", sessionId: S1 })).toEqual({ ok: true });
    expect(ws.messages().filter((m) => m.op === "ev").at(-1)).toEqual({ op: "ev", kind: "resumed", sessionId: S1, label: "cli / default" });
    expect(await ask({ type: "pause", sessionId: "not-an-id" })).toEqual({ ok: false });
  });
});

describe("ControlOps: requests", () => {
  const answers = (): Msg[] => sent.filter((m) => "id" in m);
  it("answers each op, null for a window that is gone, bad_request for a malformed one", async () => {
    b.userWindow();
    await answerControlRequest(control, link, { id: "1", op: "tabs.list" });
    await answerControlRequest(control, link, { id: "2", op: "windows.get", windowId: 99_999 });
    await answerControlRequest(control, link, { id: "3", op: "tabs.update", tabId: "x" });
    await answerControlRequest(control, link, { id: "4", op: "control.sessions", sessions: [{ sessionId: "default", label: "x", tabs: [] }] });
    await answerControlRequest(control, link, { id: "5", op: "control.sessions", sessions: [], answers: { alert: "accept", confirm: "maybe", beforeunload: "accept", prompt: "default" } });
    await answerControlRequest(control, link, { id: "6", op: "control.sessions", sessions: [{ sessionId: S1, label: "cli / default", tabs: [3] }] });
    await answerControlRequest(control, link, { id: "7", op: "windows.update", windowId: 1, state: "minimized" });
    await answerControlRequest(control, link, { id: "8", op: "popups.allow", patterns: ["<all_urls>"] });
    await answerControlRequest(control, link, { id: "9", op: "tabs.nonsense" });
    const got = answers();
    expect(got[0]).toMatchObject({ id: "1", ok: true, result: [expect.objectContaining({ url: "https://user.example.net/" })] });
    expect(got[1]).toEqual({ id: "2", ok: true, result: null });
    for (const i of [2, 3, 4, 6, 8]) expect(got[i]).toMatchObject({ ok: false, error: { cause: "bad_request" } });
    expect(got[5]).toEqual({ id: "6", ok: true, result: { paused: [] } });
    expect(got[7]).toEqual({ id: "8", ok: true, result: {} });
  });
});

describe("shared with the Reader: openers, HTTP authentication, windows and session rules", () => {
  beforeEach(() => setup(true));
  const read = (id: string, r: Partial<ReadReq> = {}): void => reader!.handle({ id, op: "read", req: readReq(r) });

  it("openers: a read's pop-up goes to the Reader only, a control tab's pop-up to ControlOps only; both browser events give one report", async () => {
    const userWin = b.userWindow();
    const opener = userTabOf(userWin);
    await dbg.attach(opener.id);
    b.web.set(PAGE, { html: HTML, title: "A", popups: [POP1], loadMs: 300 });
    b.web.set(POP1, { html: "<p>ad</p>" });
    b.web.set(POP2, { html: "<p>ad</p>" });
    read("r1");
    await runUntil(() => [...b.tabs.values()].some((t) => t.url === POP1 || (t.openerTabId !== undefined && t.openerTabId !== opener.id)));
    const readPop = [...b.tabs.values()].find((t) => t.openerTabId !== undefined && t.openerTabId !== opener.id)!;
    const ctlPop = b.openPopup(opener.id, POP2);
    await settle();
    expect(reader!.owns(readPop.id)).toBe(true);
    expect(reader!.owns(ctlPop.id)).toBe(false);
    expect(control.owns(readPop.id)).toBe(false);
    expect(control.owns(ctlPop.id)).toBe(true);
    await runUntil(() => answerOf("r1") !== undefined);
    expect(answerOf("r1")).toMatchObject({ ok: true, result: { popups: 1 } });
    expect(events("tab").filter((e) => e.what === "created").map((e) => e.tab.tabId)).toEqual([ctlPop.id]);
    expect(b.debugger.calls("attach")).toEqual([`${opener.id}`, `${ctlPop.id}`]);
    expect(b.tabs.has(ctlPop.id)).toBe(true);   // not closed with the read
  });

  it("tabs.list never lists the Reader's work window", async () => {
    b.userWindow();
    b.web.set(PAGE, { html: HTML, title: "A", loadMs: 3_000 });
    read("r2");
    await runUntil(() => [...b.tabs.values()].some((t) => t.url === PAGE));
    const listed = await control.tabsList({ all: true });
    expect(listed.map((t) => t.url)).toEqual(["https://user.example.net/"]);
  });

  it("HTTP auth on a control tab is cancelled with one nav_error; on a user tab it is left alone; a read tab's still fails the read", async () => {
    const AUTH = "https://auth.example.com/private";
    b.web.set(AUTH, { html: HTML, httpAuth: true });
    const userWin = b.userWindow();
    const r = await control.tabsCreate({ url: AUTH });
    await vi.advanceTimersByTimeAsync(100);
    await settle();
    expect(b.authDialogs).toEqual([]);
    expect(events("nav_error")).toEqual([{ op: "ev", kind: "nav_error", tabId: r.tabId, frameId: 0, url: AUTH, error: "net::ERR_INVALID_AUTH_CREDENTIALS" }]);
    // A frame's challenge is cancelled too, without a nav_error.
    expect(await b.askAuth(r.tabId, "https://frames.example.com/x", 3)).toEqual({ cancel: true });
    expect(events("nav_error")).toHaveLength(1);
    expect(b.chrome.webRequest.onAuthRequired.listeners).toHaveLength(1);

    const user = userTabOf(userWin);
    expect(await b.askAuth(user.id)).toEqual({});
    expect(b.authDialogs).toEqual([user.id]);

    read("r3", { url: AUTH });
    await runUntil(() => answerOf("r3") !== undefined);
    expect(answerOf("r3")).toMatchObject({ ok: false, error: { cause: "upstream_error", message: TEXT.httpAuth } });
  });

  it("a paused session's tab is the user's for HTTP auth: no cancel, the dialog shows, no nav_error", async () => {
    const AUTH = "https://auth.example.com/private";
    const userWin = b.userWindow();
    const t = await tabAt(userWin, AUTH);
    control.sessions([{ sessionId: S1, label: "cli / default", tabs: [t.id] }]);
    await control.pause(S1);
    expect(await b.askAuth(t.id, AUTH)).toEqual({});
    expect(b.authDialogs).toEqual([t.id]);
    control.authCancelled({ tabId: t.id, frameId: 0, url: AUTH });   // even if asked directly
    expect(events("nav_error")).toEqual([]);
  });

  it("a read tab is never control's, even while a debugger is attached to it", async () => {
    b.userWindow();
    b.web.set(PAGE, { html: HTML, title: "A", loadMs: 3_000 });
    read("r6");
    await runUntil(() => [...b.tabs.values()].some((t) => t.url === PAGE));
    const tab = [...b.tabs.values()].find((t) => t.url === PAGE)!;
    await dbg.attach(tab.id);
    expect(reader!.owns(tab.id)).toBe(true);
    expect(control.owns(tab.id)).toBe(false);
  });

  it("browser_open never opens in a control session's window, even the last focused one", async () => {
    const userWin = b.userWindow();
    const r = await control.tabsCreate({ url: PAGE });
    await b.chrome.windows.update(r.windowId, { focused: true });
    reader!.handle({ id: "o1", op: "open", url: "https://example.com/" });
    await settle();
    expect(rlink.answers).toEqual([{ id: "o1", ok: true, result: { opened: "https://example.com/" } }]);
    // The control window was the last focused one; the address still opens in the user's window, which gets the focus.
    expect(b.chrome.tabs.create).toHaveBeenCalledWith({ windowId: userWin, url: "https://example.com/", active: true });
    expect(b.chrome.windows.create).toHaveBeenCalledTimes(1);   // only the control window: no new one for the open
    expect(b.windows.get(userWin)!.focused).toBe(true);
  });

  it("a control window is still not the user's after a service worker restart", async () => {
    const userWin = b.userWindow();
    const r = await control.tabsCreate({ url: PAGE });
    await settle();
    setup(true);   // a new worker
    await control.start();
    expect(control.ownsWindow(r.windowId)).toBe(true);
    await b.chrome.windows.update(r.windowId, { focused: true });
    reader!.handle({ id: "o2", op: "open", url: "https://example.com/" });
    await settle();
    expect(b.chrome.tabs.create).toHaveBeenCalledWith({ windowId: userWin, url: "https://example.com/", active: true });
    b.closeWindow(r.windowId);
    await settle();
    expect(b.session.get("control_windows")).toEqual([]);
  });

  it("the session rules list no control tab: a control tab may open the admin page (J9) while a read tab still may not", async () => {
    b.userWindow();
    b.web.set(`${ADMIN}/`, { html: "<p>admin</p>" });
    b.web.set(PAGE, { html: HTML, title: "A", loadMs: 3_000 });
    b.web.set("https://news.example.com/b", { html: HTML, title: "B" });
    const r = await control.tabsCreate({ url: "https://news.example.com/b" });
    read("r4");
    await runUntil(() => [...b.sessionRules.values()].some((x) => x.action.type === "block"));
    await control.tabsUpdate(r.tabId, { url: `${ADMIN}/` });
    await vi.advanceTimersByTimeAsync(100);
    await settle();
    const ruled = [...b.sessionRules.values()].flatMap((x) => x.condition.tabIds ?? []);
    expect(ruled.length).toBeGreaterThan(0);
    expect(ruled).not.toContain(r.tabId);
    expect(b.tabs.get(r.tabId)!.url).toBe(`${ADMIN}/`);
    expect(b.served).toContain(`${ADMIN}/`);
    expect(events("nav_error")).toEqual([]);

    read("r5", { url: `${ADMIN}/approve` });
    await runUntil(() => answerOf("r5") !== undefined);
    expect(answerOf("r5")).toMatchObject({ ok: false, error: { cause: "blocked_by_policy" } });
  });
});

describe("browser.block_admin: the extension's admin rule for control tabs (9.4, design 4 R23 style, P10)", () => {
  beforeEach(() => setup(true));
  const read = (id: string, r: Partial<ReadReq> = {}): void => reader!.handle({ id, op: "read", req: readReq(r) });
  const blockOf = (): chrome.declarativeNetRequest.Rule[] => [...b.sessionRules.values()].filter((r) => r.action.type === "block" && r.condition.urlFilter === `|${ADMIN}/`);
  const idsOf = (): number[] => blockOf().flatMap((r) => r.condition.tabIds ?? []).sort((x, y) => x - y);
  const block = async (origins: string[]): Promise<void> => {
    await answerControlRequest(control, link, { id: `ab${Math.random()}`, op: "admin.block", origins });
    await vi.advanceTimersByTimeAsync(50);
    await settle();
  };

  it("on: one rule lists the control tabs, follows tabs joining and leaving, and a control tab cannot reach the admin page; off: no rule", async () => {
    const userWin = b.userWindow();
    b.web.set(`${ADMIN}/`, { html: "<p>admin</p>" });
    b.web.set(PAGE, { html: HTML, title: "A" });
    const first = await control.tabsCreate({ url: PAGE });
    await block([ADMIN]);
    expect(blockOf()).toHaveLength(1);
    expect(blockOf()[0]).toMatchObject({ action: { type: "block" }, condition: { tabIds: [first.tabId], resourceTypes: ["main_frame", "sub_frame"] } });

    // A tab the session creates joins the rule.
    const second = await control.tabsCreate({ url: PAGE, windowId: first.windowId });
    await settle();
    expect(idsOf()).toEqual([first.tabId, second.tabId].sort((x, y) => x - y));
    // A tab the daemon's list names joins it too (a user tab the session took); the user's other tabs do not.
    const taken = userTabOf(userWin);
    control.sessions([{ sessionId: S1, label: "cli / default", tabs: [first.tabId, second.tabId, taken.id] }]);
    await settle();
    expect(idsOf()).toContain(taken.id);
    control.sessions([{ sessionId: S1, label: "cli / default", tabs: [first.tabId, second.tabId] }]);
    await settle();
    expect(idsOf()).not.toContain(taken.id);
    // A tab that closes leaves it.
    await b.chrome.tabs.remove(second.tabId);
    await settle();
    expect(idsOf()).toEqual([first.tabId]);

    // The rule works: the control tab is stopped before the request leaves, as a read's work tab is.
    await control.tabsUpdate(first.tabId, { url: `${ADMIN}/` });
    await vi.advanceTimersByTimeAsync(100);
    await settle();
    expect(b.served).not.toContain(`${ADMIN}/`);

    // Off: no rule at all.
    await block([]);
    expect(b.sessionRules.size).toBe(0);
    await control.tabsUpdate(first.tabId, { url: `${ADMIN}/` });
    await vi.advanceTimersByTimeAsync(100);
    await settle();
    expect(b.served).toContain(`${ADMIN}/`);
  });

  it("read tabs keep their own rule whatever the setting says, and a read that starts while block_admin is on keeps the admin rule", async () => {
    b.userWindow();
    b.web.set(PAGE, { html: HTML, title: "A", loadMs: 3_000 });
    const ctl = await control.tabsCreate({ url: "about:blank" });
    await block([ADMIN]);
    expect(idsOf()).toEqual([ctl.tabId]);
    read("r1");
    await runUntil(() => [...b.tabs.values()].some((t) => t.url === PAGE));
    await runUntil(() => idsOf().length === 2);
    const readTab = [...b.tabs.values()].find((t) => t.url === PAGE)!;
    // The read's own rule and the control tab's one: the read's work tab and the control tab are both listed.
    expect(idsOf()).toEqual([ctl.tabId, readTab.id].sort((x, y) => x - y));
    // Off: the control tab leaves, the read tab stays blocked (design 4's own rule).
    await block([]);
    expect(idsOf()).toEqual([readTab.id]);
    expect(control.owns(readTab.id)).toBe(false);
    await runUntil(() => answerOf("r1") !== undefined);
    expect(answerOf("r1")).toMatchObject({ ok: true });
    await settle();
    expect(blockOf()).toEqual([]);
  });

  it("the daemon going away for good takes the rule off; a malformed op is bad_request", async () => {
    b.userWindow();
    await control.tabsCreate({ url: "about:blank" });
    await block([ADMIN]);
    expect(blockOf()).toHaveLength(1);
    await answerControlRequest(control, link, { id: "bad", op: "admin.block", origins: "nope" });
    expect(sent.find((m) => m.id === "bad")).toMatchObject({ ok: false, error: { cause: "bad_request" } });
    control.offline();
    await vi.advanceTimersByTimeAsync(OFFLINE_DETACH_MS + 100);
    await settle();
    expect(blockOf()).toEqual([]);
  });
});

describe("downloads of control tabs (7.5, F3): tied by the tab's Page.downloadWillBegin, the user's left alone", () => {
  const FILE = "https://files.example.com/export/data.csv";
  const downloads = (): Msg[] => events("download");
  /** A control tab of session S1 that navigates to FILE, which the server answers as a download. */
  async function controlTabDownloads(): Promise<{ tabId: number; id: number }> {
    b.userWindow();
    b.web.set(FILE, { download: { mime: "text/csv", filename: "data.csv" }, body: "a,b\n" });
    const r = await control.tabsCreate({ url: "about:blank" });
    control.sessions([{ sessionId: S1, label: "cli / default", tabs: [r.tabId] }]);
    await control.tabsUpdate(r.tabId, { url: FILE });
    await vi.advanceTimersByTimeAsync(100);
    await settle();
    const item = [...b.downloads.values()].find((d) => d.url === FILE)!;
    return { tabId: r.tabId, id: item.id };
  }

  it("an owned tab's download is suggested under Sonbal/<session>/ and reported done with its path, then erased", async () => {
    const { tabId, id } = await controlTabDownloads();
    expect(b.downloads.get(id)!.suggested).toEqual({ filename: `Sonbal/${S1}/data.csv`, conflictAction: "uniquify" });
    expect(downloads()).toEqual([{ op: "ev", kind: "download", tabId, id: String(id), sessionId: S1, state: "started", url: FILE, name: "data.csv", mime: "text/csv" }]);
    expect(b.chrome.downloads.erase).not.toHaveBeenCalled();

    b.completeDownload(id, { fileSize: 4 });
    await settle();
    expect(downloads()[1]).toEqual({
      op: "ev", kind: "download", tabId, id: String(id), sessionId: S1, state: "done", url: FILE, name: "data.csv", mime: "text/csv", size: 4, path: `${FAKE_DOWNLOADS_DIR}/Sonbal/${S1}/data.csv`,
    });
    // The history entry goes, not the file (the daemon moves the file).
    expect(b.chrome.downloads.erase).toHaveBeenCalledWith({ id });
    expect(b.chrome.downloads.cancel).not.toHaveBeenCalled();
    expect(b.downloads.has(id)).toBe(false);
  });

  it("the item may come before the tab's Page.downloadWillBegin (the order is not measured): it is tied within 5 s, not after", async () => {
    b.userWindow();
    const r = await control.tabsCreate({ url: "about:blank" });
    control.sessions([{ sessionId: S1, label: "cli / default", tabs: [r.tabId] }]);
    await settle();
    const early = b.startDownload({ url: FILE, filename: "early.csv", mime: "text/csv" });
    expect(early.suggested).toBeNull();   // nothing tied it yet: suggested nothing at once
    expect(downloads()).toEqual([]);
    b.debugger.emit(r.tabId, "Page.downloadWillBegin", { frameId: `TARGET-${r.tabId}`, guid: "G1", url: FILE, suggestedFilename: "early.csv" });
    expect(downloads()).toEqual([{ op: "ev", kind: "download", tabId: r.tabId, id: String(early.id), sessionId: S1, state: "started", url: FILE, name: "early.csv", mime: "text/csv" }]);

    // An item older than 5 s is not tied by a later Page.downloadWillBegin of the same address.
    const old = b.startDownload({ url: "https://files.example.com/other.zip", filename: "other.zip" });
    await vi.advanceTimersByTimeAsync(5_100);
    b.debugger.emit(r.tabId, "Page.downloadWillBegin", { frameId: `TARGET-${r.tabId}`, guid: "G2", url: "https://files.example.com/other.zip", suggestedFilename: "other.zip" });
    expect(downloads().map((d) => d.id)).toEqual([String(early.id)]);
    b.completeDownload(old.id);
    await settle();
    expect(b.chrome.downloads.erase).not.toHaveBeenCalledWith({ id: old.id });
  });

  it("a failed download of an owned tab is reported failed with Chrome's error, and erased", async () => {
    const { tabId, id } = await controlTabDownloads();
    b.interruptDownload(id, "NETWORK_FAILED");
    await settle();
    expect(downloads()[1]).toEqual({ op: "ev", kind: "download", tabId, id: String(id), sessionId: S1, state: "failed", url: FILE, name: "data.csv", mime: "text/csv", error: "NETWORK_FAILED" });
    expect(b.chrome.downloads.erase).toHaveBeenCalledWith({ id });
  });

  it("a user tab's download is suggested nothing and not reported", async () => {
    const userWin = b.userWindow();
    const user = userTabOf(userWin);
    const ctl = await control.tabsCreate({ url: "about:blank" });
    control.sessions([{ sessionId: S1, label: "cli / default", tabs: [ctl.tabId] }]);
    b.web.set(FILE, { download: { mime: "text/csv", filename: "data.csv" } });
    await b.chrome.tabs.update(user.id, { url: FILE });
    await vi.advanceTimersByTimeAsync(100);
    await settle();
    const item = [...b.downloads.values()].find((d) => d.url === FILE)!;
    expect(item.suggested).toBeNull();
    // A Page.downloadWillBegin of another (control) tab for another address ties nothing of the user's.
    b.debugger.emit(ctl.tabId, "Page.downloadWillBegin", { frameId: `TARGET-${ctl.tabId}`, guid: "G9", url: "https://files.example.com/mine.bin", suggestedFilename: "mine.bin" });
    b.completeDownload(item.id, { fileSize: 9 });
    await settle();
    expect(downloads()).toEqual([]);
    expect(b.chrome.downloads.erase).not.toHaveBeenCalled();
    expect(b.downloads.get(item.id)).toMatchObject({ state: "complete", filename: `${FAKE_DOWNLOADS_DIR}/data.csv` });
  });

  it("a user tab on the same page as a control tab downloads: suggested nothing, not reported, not erased (no referrer rule)", async () => {
    const PAGE_DL = "https://files.example.com/export/";
    b.web.set(PAGE_DL, { html: "<p>exports</p>" });
    const userWin = b.userWindow();
    const user = userTabOf(userWin);
    const ctl = await control.tabsCreate({ url: PAGE_DL });
    control.sessions([{ sessionId: S1, label: "cli / default", tabs: [ctl.tabId] }]);
    await b.chrome.tabs.update(user.id, { url: PAGE_DL });
    await vi.advanceTimersByTimeAsync(200);
    await settle();
    expect(b.tabs.get(ctl.tabId)!.doc).toBe(PAGE_DL);   // the control tab shows the page the user's download comes from
    const item = b.startDownload({ url: FILE, referrer: PAGE_DL, filename: "data.csv", mime: "text/csv" });
    expect(item.suggested).toBeNull();
    b.completeDownload(item.id, { fileSize: 4 });
    await settle();
    expect(downloads()).toEqual([]);
    expect(b.chrome.downloads.erase).not.toHaveBeenCalled();
    expect(b.downloads.get(item.id)).toMatchObject({ state: "complete", filename: `${FAKE_DOWNLOADS_DIR}/data.csv` });
  });

  it("a user's item in the 5 s before a control tab's Page.downloadWillBegin is not caught: the name must match, and only one item may", async () => {
    b.userWindow();
    const r = await control.tabsCreate({ url: "about:blank" });
    control.sessions([{ sessionId: S1, label: "cli / default", tabs: [r.tabId] }]);
    await settle();
    // Same address, another file name than the tab's download reports.
    const other = b.startDownload({ url: FILE, filename: "users-own.csv", mime: "text/csv" });
    b.debugger.emit(r.tabId, "Page.downloadWillBegin", { frameId: `TARGET-${r.tabId}`, guid: "G3", url: FILE, suggestedFilename: "data.csv" });
    // Two items of the same address and name: which one is the tab's cannot be told, so neither is taken.
    const twinA = b.startDownload({ url: "https://files.example.com/twin.zip", filename: "twin.zip" });
    const twinB = b.startDownload({ url: "https://files.example.com/twin.zip", filename: "twin.zip" });
    b.debugger.emit(r.tabId, "Page.downloadWillBegin", { frameId: `TARGET-${r.tabId}`, guid: "G4", url: "https://files.example.com/twin.zip", suggestedFilename: "twin.zip" });
    for (const d of [other, twinA, twinB]) b.completeDownload(d.id);
    await settle();
    expect(downloads()).toEqual([]);
    expect(b.chrome.downloads.erase).not.toHaveBeenCalled();
  });

  it("Chrome's final name may differ from suggestedFilename (report -> report.pdf): tied when the tab's event came first, not on the late tie", async () => {
    b.userWindow();
    const r = await control.tabsCreate({ url: "about:blank" });
    control.sessions([{ sessionId: S1, label: "cli / default", tabs: [r.tabId] }]);
    await settle();
    const PDF = "https://files.example.com/export/report";
    b.debugger.emit(r.tabId, "Page.downloadWillBegin", { frameId: `TARGET-${r.tabId}`, guid: "G5", url: PDF, suggestedFilename: "report" });
    const first = b.startDownload({ url: PDF, filename: "report.pdf", mime: "application/pdf" });
    expect(first.suggested).toEqual({ filename: `Sonbal/${S1}/report.pdf`, conflictAction: "uniquify" });
    expect(downloads()).toEqual([{ op: "ev", kind: "download", tabId: r.tabId, id: String(first.id), sessionId: S1, state: "started", url: PDF, name: "report.pdf", mime: "application/pdf" }]);

    // The item before the event: its name is all that tells it from a user's item of the same address, and it differs.
    const PDF2 = "https://files.example.com/export/summary";
    const early = b.startDownload({ url: PDF2, filename: "summary.pdf", mime: "application/pdf" });
    b.debugger.emit(r.tabId, "Page.downloadWillBegin", { frameId: `TARGET-${r.tabId}`, guid: "G6", url: PDF2, suggestedFilename: "summary" });
    expect(early.suggested).toBeNull();
    expect(downloads()).toHaveLength(1);
  });

  it("a read tab's download still goes to the reader; a control tab's download of the same address is the control tab's", async () => {
    setup(true);
    b.userWindow();
    const READ = "https://news.example.com/files/data.csv";
    b.web.set(PAGE, { html: "<p>your file is coming</p>", then: { url: READ, afterMs: 50 } });
    b.web.set(READ, { download: { mime: "text/csv", filename: "data.csv" }, body: "a,b\n1,2\n" });
    reader!.handle({ id: "r1", op: "read", req: readReq() });
    await runUntil(() => answerOf("r1") !== undefined);
    expect(answerOf("r1")).toMatchObject({ ok: true, result: { kind: "file", file: { name: "data.csv", mime: "text/csv", size: 8 } } });
    expect(downloads()).toEqual([]);
    const readItem = b.chrome.downloads.cancel.mock.calls[0]![0];
    expect(b.chrome.downloads.erase).toHaveBeenCalledWith({ id: readItem });

    // A control tab's download that the reader's own rule would take (its referrer is the page the read is on): the control
    // tab's Page.downloadWillBegin ties it first, so the read never takes it, and the read still gets its own file.
    b.web.set(PAGE, { html: "<p>your file is coming</p>", then: { url: READ, afterMs: 2_000 } });
    reader!.handle({ id: "r2", op: "read", req: readReq() });
    await runUntil(() => [...b.tabs.values()].some((t) => t.doc === PAGE));
    const ctl = await control.tabsCreate({ url: "about:blank" });
    control.sessions([{ sessionId: S1, label: "cli / default", tabs: [ctl.tabId] }]);
    await settle();
    b.debugger.emit(ctl.tabId, "Page.downloadWillBegin", { frameId: `TARGET-${ctl.tabId}`, guid: "G7", url: READ, suggestedFilename: "data.csv" });
    const ctlItem = b.startDownload({ url: READ, referrer: PAGE, filename: "data.csv", mime: "text/csv" });
    await settle();
    expect(ctlItem.suggested).toEqual({ filename: `Sonbal/${S1}/data.csv`, conflictAction: "uniquify" });
    expect(downloads()).toHaveLength(1);
    expect(b.chrome.downloads.cancel).not.toHaveBeenCalledWith(ctlItem.id);
    await runUntil(() => answerOf("r2") !== undefined);
    expect(answerOf("r2")).toMatchObject({ ok: true, result: { kind: "file" } });
  });
});
