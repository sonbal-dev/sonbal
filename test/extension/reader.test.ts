import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BRAND } from "../../src/brand.js";
import type { Answer, ReadReq } from "../../src/web/extension/wire.js";
import type { LinkWelcome } from "../../extension/src/connection.js";
import { DANGER, NO_DIALOG, workWindowTitle } from "../../src/web/extension/wire.js";
import { PASS_WINDOWS_KEY, POPUPS_OPEN_MAX, certWarned, DIALOG_KEY, DIALOG_SHOW_MS, notPassed, PASS_HOLD_MAX_MS, PASS_NAV_MS, PASS_WHY, readMarkRule, Reader, TEXT, WORK_IDLE_MS, WORK_TAB_KEY, WORK_WINDOW_KEY, type ReaderLink } from "../../extension/src/reader.js";
import { FRAME_LIST_NOTE, stagesText } from "../../src/web/render-types.js";
import { answerDialogs, snapshot } from "../../extension/src/page-scripts.js";
import { EXTENSION_BASE, installFakeBrowser, settle, type FakeBrowser } from "./fake-browser.js";

/** This file's install token: the built files keep the slot, which marks nothing, so the reader gets one as an install would. */
const TOKEN = vi.hoisted(() => "0123456789abcdef01234567");
vi.mock("../../extension/src/page-scripts.js", async (original) => ({ ...(await original<typeof import("../../extension/src/page-scripts.js")>()), DIALOG_TOKEN: TOKEN }));

/** How long the reader waits for a blocked tab's warning title at most (BLOCK_TITLE_WAIT_MS). */
const BLOCK_WAIT_MS = 2_000;

type Msg = Record<string, any>;   // eslint-disable-line @typescript-eslint/no-explicit-any

const ADMIN = "http://127.0.0.1:7662";
const PAGE = "https://news.example.com/a";
// Long enough (over 200 characters of text) not to count as a thin page that is still being filled in.
const HTML = `<html><head><title>A</title></head><body><p>An article about something. ${"It goes on for a while. ".repeat(10)}</p></body></html>`;
const MIB = 1024 * 1024;

let b: FakeBrowser;
let link: ReturnType<typeof fakeLink>;
let reader: Reader;
let userWin: number;

function fakeLink(tabs = 4) {
  const l = {
    welcome: { op: "welcome", admin_origins: [ADMIN], build: "0.1.0", tabs } as LinkWelcome | undefined,
    answers: [] as Answer[],
    sent: [] as Msg[],
    open: true,
    /** How the daemon answers an assist (default: as on a computer that is not Windows); undefined: it never answers. */
    assist: ((): { ok: boolean; why?: string } | undefined => ({ ok: false, why: "only on Windows" })) as (m: Msg) => { ok: boolean; why?: string } | undefined,
    answer(a: Answer): boolean { if (!l.open) return false; l.answers.push(a); return true; },
    send(m: unknown): boolean {
      if (!l.open) return false;
      const msg = m as Msg;
      l.sent.push(msg);
      if (msg.op === "assist") {
        const a = l.assist(msg);
        if (a) queueMicrotask(() => reader.handle({ id: msg.id, op: "assist_done", ...a }));
      }
      return true;
    },
  };
  return l satisfies ReaderLink;
}

/** Runs the fake time on in 10 ms steps until `done` holds (at most `maxMs`). */
async function runUntil(done: () => boolean, maxMs = 120_000): Promise<number> {
  const start = Date.now();
  while (!done() && Date.now() - start < maxMs) await vi.advanceTimersByTimeAsync(10);
  await settle();
  return Date.now() - start;
}
const answerOf = (id: string): Answer | undefined => link.answers.find((a) => a.id === id);
const answered = (id: string) => () => answerOf(id) !== undefined;
const req = (over: Partial<ReadReq> = {}): ReadReq => ({ url: PAGE, timeout_ms: 30_000, max_bytes: 10 * MIB, exclude: [], ...over });
const read = (id: string, r: Partial<ReadReq> = {}): void => reader.handle({ id, op: "read", req: req(r) });
/** Reads and waits for the answer. */
async function readNow(id: string, r: Partial<ReadReq> = {}, maxMs?: number): Promise<Answer> {
  read(id, r);
  await runUntil(answered(id), maxMs);
  const a = answerOf(id);
  if (!a) throw new Error(`no answer to ${id}`);
  return a;
}
const workWindows = () => [...b.windows.values()].filter((w) => w.id !== userWin);
const workTabs = () => [...b.tabs.values()].filter((t) => t.windowId !== userWin && t.url !== "about:blank" && !t.url.startsWith(EXTENSION_BASE));

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
  b = installFakeBrowser();
  userWin = b.userWindow();
  link = fakeLink();
  reader = new Reader(link);
  b.web.set(PAGE, { html: HTML, title: "A" });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("Reader: page dialogs", () => {
  it("answers the page's dialogs from the moment it commits, in its own world, and reports them with the page", async () => {
    b.web.set(PAGE, { html: HTML, title: "A", dialogs: [{ type: "confirm", message: "Continue?" }, { type: "alert", message: "Welcome" }] });
    const a = await readNow("d1");
    expect(b.chrome.scripting.executeScript).toHaveBeenCalledWith(expect.objectContaining({
      target: expect.objectContaining({ frameIds: [0] }), world: "MAIN", injectImmediately: true, func: answerDialogs, args: [DIALOG_KEY],
    }));
    expect(a).toMatchObject({ ok: true, result: { dialogs: [{ type: "confirm", message: "Continue?" }, { type: "alert", message: "Welcome" }] } });
  });

  it("a page without dialogs carries no dialogs field", async () => {
    const a = await readNow("d2");
    expect((a as { result: Record<string, unknown> }).result.dialogs).toBeUndefined();
  });
});

describe("Reader: the work window and its tabs", () => {
  it("reads in a tab of an unfocused, normal work window, closes the tab after, and leaves the user's window focused", async () => {
    read("r1");
    await runUntil(() => workTabs().length > 0);
    expect(b.chrome.windows.create).toHaveBeenCalledWith(expect.objectContaining({ focused: false, state: "normal", url: b.chrome.runtime.getURL("work.html") }));
    const tab = workTabs()[0]!;
    expect(b.groups.size).toBe(0);   // no tab group: Chrome would save each one
    expect(reader.reading()).toEqual([PAGE]);
    await runUntil(answered("r1"));
    expect(answerOf("r1")).toEqual({
      id: "r1", ok: true, result: { final_url: PAGE, status: 200, title: "A", challenge: "none", kind: "html", html: HTML, meaningfulImages: 0, stages: expect.any(Array) },
    });
    expect(b.tabs.has(tab.id)).toBe(false);
    expect(workWindows()).toHaveLength(1);   // kept for the next read
    expect(b.windows.get(userWin)!.focused).toBe(true);
    expect(b.windows.get(workWindows()[0]!.id)!.focused).toBe(false);
    expect(reader.reading()).toEqual([]);
  });

  it("reuses the work window for the next read", async () => {
    await readNow("r1");
    await readNow("r2");
    expect(b.chrome.windows.create).toHaveBeenCalledTimes(1);
    expect(answerOf("r2")).toMatchObject({ ok: true });
  });

  it("closes the work window after 2 min without reads; a read in between keeps it", async () => {
    await readNow("r1");
    await vi.advanceTimersByTimeAsync(WORK_IDLE_MS - 10_000);
    await readNow("r2");
    await vi.advanceTimersByTimeAsync(WORK_IDLE_MS - 10_000);
    expect(workWindows()).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(10_000);
    await settle();
    expect(workWindows()).toHaveLength(0);
    expect(WORK_IDLE_MS).toBe(120_000);
    await readNow("r3");
    expect(answerOf("r3")).toMatchObject({ ok: true });
    expect(b.chrome.windows.create).toHaveBeenCalledTimes(2);
  });

  it("makes a new work window when the user closed it", async () => {
    await readNow("r1");
    b.closeWindow(workWindows()[0]!.id);
    await readNow("r2");
    expect(answerOf("r2")).toMatchObject({ ok: true });
    expect(workWindows()).toHaveLength(1);
  });

  it("keeps the work window's id across a service worker restart and closes it when idle", async () => {
    await readNow("r1");
    const id = workWindows()[0]!.id;
    expect(b.session.get(WORK_WINDOW_KEY)).toBe(id);
    const again = new Reader(link);
    await again.restore();
    again.handle({ id: "r2", op: "read", req: req() });
    await runUntil(answered("r2"));
    expect(answerOf("r2")).toMatchObject({ ok: true });
    expect(workWindows().map((w) => w.id)).toEqual([id]);
  });

  it("at idle, a tab the user opened in the work window stays: only the extension's tabs close, and the next read makes a new window", async () => {
    await readNow("r1");
    const work = workWindows()[0]!.id;
    const mine = await b.chrome.tabs.create({ windowId: work, url: "https://user.example.net/notes" });   // the user's Ctrl+T there
    await vi.advanceTimersByTimeAsync(WORK_IDLE_MS);
    await settle();
    expect(b.windows.has(work)).toBe(true);
    expect([...b.tabs.values()].filter((t) => t.windowId === work).map((t) => t.id)).toEqual([mine.id]);
    expect(b.session.has(WORK_WINDOW_KEY)).toBe(false);
    await readNow("r2");
    expect(answerOf("r2")).toMatchObject({ ok: true });
    expect(b.chrome.windows.create).toHaveBeenCalledTimes(2);
    expect(b.tabs.has(mine.id)).toBe(true);
  });

  it("at idle, the work window's first tab is the user's once they navigated it: it and the window stay", async () => {
    await readNow("r1");
    const work = workWindows()[0]!.id;
    const first = b.session.get(WORK_TAB_KEY) as number;
    await b.chrome.tabs.update(first, { url: "https://user.example.net/typed" });   // the user typed an address there
    await vi.advanceTimersByTimeAsync(WORK_IDLE_MS);
    await settle();
    expect(b.windows.has(work)).toBe(true);
    expect(b.tabs.get(first)).toMatchObject({ url: "https://user.example.net/typed" });
    await readNow("r2");
    expect(b.chrome.windows.create).toHaveBeenCalledTimes(2);
    expect(b.tabs.has(first)).toBe(true);
  });

  it("after a service worker restart, the idle close still knows the extension's own tab from the user's", async () => {
    for (const userTab of [false, true]) {
      const w = await b.chrome.windows.create({ focused: false, state: "normal", url: "about:blank" });
      const first = w.tabs[0]!.id;
      b.session.set(WORK_WINDOW_KEY, w.id);
      b.session.set(WORK_TAB_KEY, first);
      const mine = userTab ? await b.chrome.tabs.create({ windowId: w.id, url: "https://user.example.net/notes" }) : undefined;
      await new Reader(link).restore();
      await vi.advanceTimersByTimeAsync(WORK_IDLE_MS);
      await settle();
      expect(b.windows.has(w.id)).toBe(userTab);
      expect(b.tabs.has(first)).toBe(false);
      if (mine) expect(b.tabs.has(mine.id)).toBe(true);
    }
  });

  it("closes the work window for the popup", async () => {
    await readNow("r1");
    await reader.closeWindow();
    expect(workWindows()).toHaveLength(0);
  });
});

describe("Reader: windows the page opens", () => {
  const POP1 = "https://ads.example.org/one", POP2 = "https://ads.example.org/two";
  beforeEach(() => { b.web.set(POP1, { html: "<p>ad</p>" }); b.web.set(POP2, { html: "<p>ad</p>" }); });
  const popupTabs = () => [...b.tabs.values()].filter((t) => t.openerTabId !== undefined);

  it("a page that opens 2 windows on load is read; both are closed after, and the answer counts them", async () => {
    b.web.set(PAGE, { html: HTML, title: "A", popups: [POP1, POP2] });
    let seen = 0;
    const popupIds: number[] = [];
    b.chrome.tabs.onCreated.addListener((t: { id: number }) => { seen++; popupIds.push(t.id); });
    const a = await readNow("p1");
    expect(seen).toBe(2);
    expect(a).toMatchObject({ ok: true, result: { title: "A", popups: 2 } });
    expect(popupTabs()).toEqual([]);
    expect(workTabs()).toEqual([]);
    for (const c of b.chrome.scripting.executeScript.mock.calls) expect(popupIds).not.toContain((c[0] as { target: { tabId: number } }).target.tabId);   // their content is never read
  });

  it("a window a popup opens is counted and closed too", async () => {
    b.web.set(PAGE, { html: HTML, title: "A", popups: [POP1] });
    b.web.set(POP1, { html: "<p>ad</p>", popups: [POP2] });
    const a = await readNow("p2");
    expect(a).toMatchObject({ ok: true, result: { popups: 2 } });
    expect(popupTabs()).toEqual([]);
  });

  it("a page that opens no window carries no popups field", async () => {
    const a = await readNow("p3");
    expect((a as { result: Record<string, unknown> }).result.popups).toBeUndefined();
  });

  it("a popup to the admin page still stops the read, and the popup is closed", async () => {
    b.web.set(PAGE, { html: HTML, title: "A", popups: [`${ADMIN}/approve`] });
    b.web.set(`${ADMIN}/approve`, { html: "<p>admin</p>" });
    const a = await readNow("p4");
    expect(a).toMatchObject({ ok: false, error: { cause: "blocked_by_policy" } });
    expect(popupTabs()).toEqual([]);
  });

  it("a popup's tab gets its read's block rules while it is open, so its requests to excluded hosts never leave", async () => {
    b.web.set(PAGE, { html: HTML, title: "A", popups: [POP1], loadMs: 3_000 });
    read("p9", { exclude: ["blocked.example.net"] });
    await runUntil(() => popupTabs().length > 0);
    await settle();
    const pop = popupTabs()[0]!.id;
    const ruled = (): boolean => [...b.sessionRules.values()].some((r) => r.condition.tabIds?.includes(pop) === true);
    expect(ruled()).toBe(true);
    // Its dialogs are not answered for it: the mark is the read's own tab's.
    expect([...b.sessionRules.values()].filter((r) => r.action.type === "modifyHeaders").flatMap((r) => r.condition.tabIds)).not.toContain(pop);
    await runUntil(answered("p9"));
    await settle();
    expect(ruled()).toBe(false);   // closed with the read, and its rules with it
  });

  it("a popup over the open-window cap is still checked: one to an excluded host stops the read", async () => {
    const many = Array.from({ length: 20 }, (_, i) => `https://ads.example.org/p${i}`);
    for (const u of many) b.web.set(u, { html: "<p>ad</p>" });
    b.web.set(PAGE, { html: HTML, title: "A", popups: [...many, "https://blocked.example.net/x"] });
    const a = await readNow("p10", { exclude: ["blocked.example.net"] });
    expect(a).toMatchObject({ ok: false, error: { cause: "blocked_by_policy" } });
  });

  it("a popup to an excluded host stops the read", async () => {
    b.web.set(PAGE, { html: HTML, title: "A", popups: [POP1] });
    const a = await readNow("p5", { exclude: ["ads.example.org"] });
    expect(a).toMatchObject({ ok: false, error: { cause: "blocked_by_policy" } });
    expect(popupTabs()).toEqual([]);
  });

  it("a user's own new tab (no opener in the work window) is not touched, and nor is a window the user's tab opens", async () => {
    b.web.set(PAGE, { html: HTML, title: "A", commitMs: 500 });
    read("p6");
    await vi.advanceTimersByTimeAsync(100);
    const mine = await b.chrome.tabs.create({ windowId: userWin, url: POP1 });
    const userTab = [...b.tabs.values()].find((t) => t.windowId === userWin)!;
    const theirs = b.openPopup(userTab.id, POP2);
    await runUntil(answered("p6"));
    expect(answerOf("p6")).toMatchObject({ ok: true });
    expect((answerOf("p6") as { result: Record<string, unknown> }).result.popups).toBeUndefined();
    expect(b.tabs.has(mine.id)).toBe(true);
    expect(b.tabs.has(theirs.id)).toBe(true);
  });

  it("with two reads at once, a popup goes to the read whose tab opened it", async () => {
    const OTHER = "https://other.example.com/b";
    b.web.set(PAGE, { html: HTML, title: "A", popups: [POP1] });
    b.web.set(OTHER, { html: HTML, title: "B" });
    read("p7a");
    read("p7b", { url: OTHER });
    await runUntil(() => answered("p7a")() && answered("p7b")());
    expect(answerOf("p7a")).toMatchObject({ ok: true, result: { popups: 1 } });
    expect((answerOf("p7b") as { result: Record<string, unknown> }).result.popups).toBeUndefined();
    expect(popupTabs()).toEqual([]);
  });

  it("a popup the page already closed does not fail the read", async () => {
    b.web.set(PAGE, { html: HTML, title: "A", popups: [POP1], loadMs: 200 });
    read("p8");
    await vi.advanceTimersByTimeAsync(50);
    for (const t of popupTabs()) b.closeTab(t.id);
    await runUntil(answered("p8"));
    expect(answerOf("p8")).toMatchObject({ ok: true, result: { popups: 1 } });
  });
  it("a popup the user drags into their own window leaves the read and stays open", async () => {
    b.web.set(PAGE, { html: HTML, title: "A", popups: [POP1], loadMs: 300 });
    read("p9");
    await vi.advanceTimersByTimeAsync(100);
    const [pop] = popupTabs();
    b.moveTab(pop!.id, userWin);
    await runUntil(answered("p9"));
    expect(answerOf("p9")).toMatchObject({ ok: true, result: { popups: 1 } });
    expect(b.tabs.has(pop!.id)).toBe(true);
  });

  it("at most POPUPS_OPEN_MAX popups stay open; the rest close at once, and all are counted", async () => {
    const urls = Array.from({ length: POPUPS_OPEN_MAX + 5 }, (_, i) => `https://ads.example.org/p${i}`);
    for (const u of urls) b.web.set(u, { html: "<p>ad</p>", loadMs: 5_000 });
    b.web.set(PAGE, { html: HTML, title: "A", popups: urls, loadMs: 300 });
    read("p10");
    await vi.advanceTimersByTimeAsync(100);
    expect(popupTabs().length).toBe(POPUPS_OPEN_MAX);
    await runUntil(answered("p10"));
    expect(answerOf("p10")).toMatchObject({ ok: true, result: { popups: POPUPS_OPEN_MAX + 5 } });
    expect(popupTabs()).toEqual([]);
  });

  it("a popup reported by webNavigation alone is taken, and one reported by both events is counted once (openers.ts)", async () => {
    b.web.set(PAGE, { html: HTML, title: "A", loadMs: 300 });
    read("p12");
    await vi.advanceTimersByTimeAsync(50);
    const src = [...b.tabs.values()].find((t) => t.url === PAGE)!;
    const one = await b.chrome.tabs.create({ windowId: src.windowId, url: "about:blank", active: false });
    b.chrome.webNavigation.onCreatedNavigationTarget.emit({ sourceTabId: src.id, sourceFrameId: 0, tabId: one.id, url: POP1, timeStamp: 0 });
    const two = await b.chrome.tabs.create({ windowId: src.windowId, url: "about:blank", active: false });
    b.chrome.webNavigation.onCreatedNavigationTarget.emit({ sourceTabId: src.id, sourceFrameId: 0, tabId: two.id, url: POP2, timeStamp: 0 });
    b.chrome.tabs.onCreated.emit({ ...two, openerTabId: src.id, pendingUrl: POP2 });
    await runUntil(answered("p12"));
    expect(answerOf("p12")).toMatchObject({ ok: true, result: { popups: 2 } });
    expect(b.tabs.has(one.id) || b.tabs.has(two.id)).toBe(false);
  });

  it("a popup whose tabs.onCreated had no address and whose webNavigation report goes to the admin page stops the read (openers' second report)", async () => {
    b.web.set(PAGE, { html: HTML, title: "A", loadMs: 300 });
    read("p13");
    await vi.advanceTimersByTimeAsync(50);
    const src = [...b.tabs.values()].find((t) => t.url === PAGE)!;
    const pop = await b.chrome.tabs.create({ windowId: src.windowId, url: "about:blank", active: false });
    b.chrome.tabs.onCreated.emit({ ...pop, openerTabId: src.id, pendingUrl: "" });
    b.chrome.webNavigation.onCreatedNavigationTarget.emit({ sourceTabId: src.id, sourceFrameId: 0, tabId: pop.id, url: `${ADMIN}/approve`, timeStamp: 0 });
    await runUntil(answered("p13"));
    expect(answerOf("p13")).toMatchObject({ ok: false, error: { cause: "blocked_by_policy" } });
    expect(b.tabs.has(pop.id)).toBe(false);
  });

  it("a popup opened after the read failed is closed too", async () => {
    b.web.set(PAGE, { html: HTML, title: "A", popups: [POP1], loadMs: 5_000 });
    read("p11");
    await vi.advanceTimersByTimeAsync(100);
    const src = [...b.tabs.values()].find((t) => t.url === PAGE)!;
    b.openPopup(src.id, POP2);
    reader.handle({ id: "p11c", op: "cancel", target: "p11" });
    await settle();
    expect(popupTabs()).toEqual([]);
  });
});

describe("Reader: HTTP authentication", () => {
  const AUTH = "https://auth.example.com/private";
  const MSG = "the page did not load (net::ERR_INVALID_AUTH_CREDENTIALS)";
  it("a work tab's auth challenge is cancelled and the read fails with the daemon's HTTP_AUTH match; the user's tab is not answered", async () => {
    b.web.set(AUTH, { html: HTML, title: "A", httpAuth: true });
    const a = await readNow("h1", { url: AUTH });
    expect(a).toMatchObject({ ok: false, error: { cause: "upstream_error", message: MSG } });
    expect(b.authDialogs).toEqual([]);   // the challenge was cancelled: no dialog
    expect(workTabs()).toEqual([]);
    const user = [...b.tabs.values()].find((t) => t.windowId === userWin)!;
    expect(await b.askAuth(user.id)).toEqual({});   // the user's own dialog is left alone
    expect(b.authDialogs).toEqual([user.id]);
  });

  it("registers one blocking listener for every address", () => {
    expect(b.chrome.webRequest.onAuthRequired.listeners).toHaveLength(1);
  });

  it("a read's challenge fails that read only; a tab of a read that has ended is not answered", async () => {
    const OTHER = "https://other.example.com/slow";
    b.web.set(OTHER, { html: HTML, title: "B", loadMs: 2_000 });
    b.web.set(AUTH, { html: HTML, title: "A", httpAuth: true });
    read("h2a", { url: OTHER });
    await runUntil(() => workTabs().some((t) => t.url === OTHER));
    const other = workTabs().find((t) => t.url === OTHER)!;
    read("h2b", { url: AUTH });
    await runUntil(answered("h2b"));
    expect(answerOf("h2b")).toMatchObject({ ok: false, error: { message: MSG } });
    expect(answerOf("h2a")).toBeUndefined();   // the other read is still going
    await runUntil(answered("h2a"));
    expect(answerOf("h2a")).toMatchObject({ ok: true });
    expect(await b.askAuth(other.id, OTHER)).toEqual({});   // its tab closed with it
  });

  it("a challenge of a work tab's frame is cancelled and does not fail the read", async () => {
    read("h3");
    await runUntil(() => workTabs().length > 0);
    const tab = workTabs()[0]!;
    expect(await b.askAuth(tab.id, "https://frames.example.com/x", 3)).toEqual({ cancel: true });
    await runUntil(answered("h3"));
    expect(answerOf("h3")).toMatchObject({ ok: true });
  });

  it("a 401 of a sub-resource of the top frame is cancelled and does not fail the read", async () => {
    read("h5");
    await runUntil(() => workTabs().length > 0);
    const tab = workTabs()[0]!;
    expect(await b.askAuth(tab.id, "https://news.example.com/api", 0, { type: "xmlhttprequest" })).toEqual({ cancel: true });
    await runUntil(answered("h5"));
    expect(answerOf("h5")).toMatchObject({ ok: true });
  });

  it("a proxy's 407 for the top document fails the read with its own message, not the HTTP_AUTH one", async () => {
    read("h6");
    await runUntil(() => workTabs().length > 0);
    const tab = workTabs()[0]!;
    expect(await b.askAuth(tab.id, PAGE, 0, { isProxy: true })).toEqual({ cancel: true });
    await runUntil(answered("h6"));
    expect(answerOf("h6")).toMatchObject({ ok: false, error: { cause: "upstream_error", message: TEXT.proxyAuth } });
    expect(TEXT.proxyAuth).toContain(BRAND.product);
    expect(TEXT.proxyAuth).not.toContain("ERR_INVALID_AUTH_CREDENTIALS");
  });

  it("a tab of the work window that no read owns (after a service worker restart) is cancelled; a tab of another window is not", async () => {
    await readNow("h7");
    const win = [...b.windows.values()].find((w) => w.id !== userWin)!;
    const left = b.chrome.tabs.create({ windowId: win.id, url: "about:blank" });
    const t = await left;
    expect(await b.askAuth(t.id)).toEqual({ cancel: true });
    const user = [...b.tabs.values()].find((x) => x.windowId === userWin)!;
    expect(await b.askAuth(user.id)).toEqual({});
  });

  it("an exception in the handler still answers the callback", async () => {
    b.chrome.tabs.get = vi.fn(async () => { throw new Error("boom"); });
    reader.handle({ id: "x", op: "cancel", target: "none" });
    const got = await new Promise<unknown>((ok) => {
      b.chrome.webRequest.onAuthRequired.listeners[0]!({ tabId: 99999, frameId: 0, type: "main_frame" }, ok);
    });
    expect(got).toEqual({});
  });

  it("a popup's challenge is cancelled and fails nothing", async () => {
    const POP = "https://ads.example.org/one";
    b.web.set(POP, { html: "<p>ad</p>" });
    b.web.set(PAGE, { html: HTML, title: "A", popups: [POP], loadMs: 300 });
    read("h4");
    await vi.advanceTimersByTimeAsync(100);
    const pop = [...b.tabs.values()].find((t) => t.openerTabId !== undefined)!;
    expect(await b.askAuth(pop.id, POP)).toEqual({ cancel: true });
    await runUntil(answered("h4"));
    expect(answerOf("h4")).toMatchObject({ ok: true, result: { popups: 1 } });
    expect(await b.askAuth(pop.id, POP)).toEqual({});   // gone with the read: no longer a work tab
  });
});

describe("Reader: concurrency", () => {
  it("two reads of one host both get a tab (the line is the daemon's now); the tab slots still cap them", async () => {
    b.web.set(PAGE, { html: HTML, loadMs: 1_000 });
    read("r1");
    read("r2", { url: `${PAGE}?n=2` });
    b.web.set(`${PAGE}?n=2`, { html: HTML, loadMs: 1_000 });
    await runUntil(() => workTabs().length >= 2, 500);
    expect(workTabs()).toHaveLength(2);   // no same-site line here: the daemon sends one read of a host at a time
    await runUntil(() => answered("r1")() && answered("r2")());
    expect(link.answers.map((a) => a.ok)).toEqual([true, true]);
    // With one tab slot the second read of the host waits for the slot, not for a host line.
    link.welcome = { ...link.welcome!, tabs: 1 };
    read("r3");
    read("r4", { url: `${PAGE}?n=2` });
    await runUntil(() => workTabs().length > 0, 500);
    await vi.advanceTimersByTimeAsync(100);
    expect(workTabs()).toHaveLength(1);
    await runUntil(() => answered("r3")() && answered("r4")());
    expect([answerOf("r3")?.ok, answerOf("r4")?.ok]).toEqual([true, true]);
  });

  it("a read with deadline_ms under 10 s away is not refused as busy here (the daemon's line decides that)", async () => {
    b.web.set(PAGE, { html: HTML, loadMs: 2_000 });
    read("r1");
    await runUntil(() => workTabs().length > 0);
    b.web.set(`${PAGE}?n=2`, { html: HTML });
    const a = await readNow("r2", { url: `${PAGE}?n=2`, deadline_ms: Date.now() + 9_000 });
    expect(a).toMatchObject({ ok: true });
    await runUntil(answered("r1"));
    expect(answerOf("r1")).toMatchObject({ ok: true });
  });

  it("other hosts read at the same time, up to the welcome's tab count", async () => {
    link.welcome = { ...link.welcome!, tabs: 2 };
    for (const h of ["a", "b", "c"]) b.web.set(`https://${h}.example.com/`, { html: `<p>${h}</p>`, loadMs: 1_000 });
    for (const h of ["a", "b", "c"]) read(h, { url: `https://${h}.example.com/` });
    await runUntil(() => workTabs().length >= 2, 500);
    await vi.advanceTimersByTimeAsync(100);
    expect(workTabs()).toHaveLength(2);
    await runUntil(() => ["a", "b", "c"].every((h) => answerOf(h)));
    expect(["a", "b", "c"].map((h) => answerOf(h)?.ok)).toEqual([true, true, true]);
  });
});

describe("Reader: waiting for the page", () => {
  beforeEach(() => { b.web.set(PAGE, { html: HTML, dclMs: 100, loadMs: 5_000, idleMs: 2_000 }); });

  it("domcontentloaded answers at DOMContentLoaded", async () => {
    read("r1", { wait: { until: "domcontentloaded" } });
    const t = await runUntil(answered("r1"));
    expect(t).toBeLessThan(1_000);
    expect(answerOf("r1")).toMatchObject({ ok: true });
  });

  it("load answers after the load event", async () => {
    read("r1", { wait: { until: "load" } });
    const t = await runUntil(answered("r1"));
    expect(t).toBeGreaterThanOrEqual(5_100);
    expect(t).toBeLessThan(6_000);
  });

  it("networkidle answers after the load and the idle probe", async () => {
    read("r1", { wait: { until: "networkidle" } });
    const t = await runUntil(answered("r1"));
    expect(t).toBeGreaterThanOrEqual(7_100);
    expect(b.chrome.scripting.executeScript).toHaveBeenCalledWith(expect.objectContaining({ args: [500, expect.any(Number)] }));
  });

  it("extra_ms is waited on top", async () => {
    read("r1", { wait: { until: "load", extra_ms: 3_000 } });
    const t = await runUntil(answered("r1"));
    expect(t).toBeGreaterThanOrEqual(8_100);
  });

  it("a page that does not start within timeout_ms: unreachable", async () => {
    b.web.set(PAGE, { html: HTML, commitMs: 60_000 });
    const a = await readNow("r1", { timeout_ms: 5_000 });
    expect(a).toEqual({ id: "r1", ok: false, error: { cause: "unreachable", message: "the page did not load within 5 s" } });
    expect(workTabs()).toHaveLength(0);
  });

  it("a page that committed but never finished loading is read as it is", async () => {
    b.web.set(PAGE, { html: HTML, loadMs: 60_000 });
    const a = await readNow("r1", { timeout_ms: 5_000 });
    expect(a).toMatchObject({ ok: true, result: { kind: "html", html: HTML } });
  });

  it("a navigation error: unreachable with the browser's error", async () => {
    b.web.set(PAGE, { error: "net::ERR_NAME_NOT_RESOLVED" });
    const a = await readNow("r1");
    expect(a).toEqual({ id: "r1", ok: false, error: { cause: "unreachable", message: "the page did not load (net::ERR_NAME_NOT_RESOLVED)" } });
  });

  it("a script redirect after the load is followed", async () => {
    b.web.set(PAGE, { html: "<p>moving</p>", then: { url: "https://news.example.com/b", afterMs: 100 } });
    b.web.set("https://news.example.com/b", { html: "<p>arrived</p>", title: "B" });
    const a = await readNow("r1");
    expect(a).toMatchObject({ ok: true, result: { final_url: "https://news.example.com/b", html: "<p>arrived</p>" } });
  });
});

describe("Reader: a page its scripts fill in after the load", () => {
  it("a thin page is read again until its text arrives and stops growing", async () => {
    b.web.set(PAGE, { html: "<html><body><div id=app></div></body></html>", loadMs: 100 });
    read("r1");
    await runUntil(() => workTabs().length > 0 && b.chrome.scripting.executeScript.mock.calls.length > 0);
    await vi.advanceTimersByTimeAsync(1_500);
    b.web.set(PAGE, { html: HTML, title: "A" });
    const t = await runUntil(answered("r1"));
    expect(t).toBeGreaterThanOrEqual(2_000);   // after the change: 2 s of the same text
    expect(t).toBeLessThan(3_500);
    expect(answerOf("r1")).toMatchObject({ ok: true, result: { html: HTML, challenge: "none" } });
  });

  it("a page taller than its window is scrolled through once, and the sections that came into view are read", async () => {
    const lazy = HTML.replace("</body>", "<section><h2>More deals</h2><p>Loaded when it came into view.</p></section></body>");
    b.web.set(PAGE, { html: HTML, title: "A", scrollSteps: 4, afterScroll: lazy });
    read("r1");
    const t = await runUntil(answered("r1"));
    expect(b.chrome.scripting.executeScript).toHaveBeenCalledWith(expect.objectContaining({ func: expect.objectContaining({ name: "scrollThrough" }), args: [{ steps: 10, stepMs: 150 }] }));
    expect(answerOf("r1")).toMatchObject({ ok: true, result: { html: lazy } });
    expect(t).toBeGreaterThanOrEqual(600);   // 4 windows, 150 ms apart
  });

  it("a page that filled in only after it was scrolled through is scrolled through once more", async () => {
    const long = HTML.replace("</body>", `<p>${"A part put in by the page's scripts. ".repeat(80)}</p></body>`);
    b.web.set(PAGE, { html: "<p>tiny</p>", title: "A" });
    read("r1");
    const scrolls = () => b.chrome.scripting.executeScript.mock.calls.filter((c) => (c[0] as { func?: { name: string } }).func?.name === "scrollThrough").length;
    await runUntil(() => scrolls() === 1);
    await vi.advanceTimersByTimeAsync(1_500);
    b.web.set(PAGE, { html: long, title: "A", scrollSteps: 2 });
    await runUntil(answered("r1"));
    expect(scrolls()).toBe(2);
    expect(answerOf("r1")).toMatchObject({ ok: true, result: { html: long } });
  });

  it("a page with a little text whose own request for the rest has no answer yet is waited for; only its tab is listened to", async () => {
    const full = HTML.replace("</body>", `<ul>${"<li>One line of the list that came late.</li>".repeat(20)}</ul></body>`), request = b.chrome.webRequest;
    b.web.set(PAGE, { html: HTML, title: "A" });
    read("r1");
    await runUntil(() => request.onBeforeRequest.listeners.length > 0 && workTabs().length > 0);
    const tabId = workTabs()[0]!.id;
    request.onBeforeRequest.emit({ requestId: "7", url: `${new URL(PAGE).origin}/api/list`, frameId: 0, tabId, type: "xmlhttprequest" });
    await vi.advanceTimersByTimeAsync(2_500);
    expect(answered("r1")()).toBe(false);
    b.web.set(PAGE, { html: full, title: "A" });
    request.onCompleted.emit({ requestId: "7", url: "", frameId: 0, tabId });
    await runUntil(answered("r1"));
    expect(answerOf("r1")).toMatchObject({ ok: true, result: { html: full } });
    expect([request.onBeforeRequest, request.onCompleted, request.onErrorOccurred].map((e) => e.listeners.length)).toEqual([0, 0, 0]);
  });

  it("a large frame that is still empty is waited for, and read once it has its text", async () => {
    const F = "https://tool.example.net/view";
    const text = `<body>The tool's own text, which came after the page around it was done.</body>`;
    b.web.set(PAGE, { html: HTML, title: "A", largeFrames: 1, frames: [{ url: F, html: "<body></body>" }] });
    read("r1");
    const probes = () => b.chrome.scripting.executeScript.mock.calls.filter((c) => (c[0] as { func?: { name: string } }).func?.name === "frameProbe").length;
    await runUntil(() => probes() === 2);
    b.web.set(PAGE, { html: HTML, title: "A", largeFrames: 1, frames: [{ url: F, html: text }] });
    await runUntil(answered("r1"));
    expect(answerOf("r1")).toMatchObject({ ok: true, result: { frames: [{ url: F, html: text }] } });
    expect(probes()).toBeLessThanOrEqual(4);
  });

  it("a large frame that stays empty holds the answer 5 s at most", async () => {
    b.web.set(PAGE, { html: HTML, title: "A", largeFrames: 1, frames: [] });
    read("r1");
    const t = await runUntil(answered("r1"));
    expect(t).toBeGreaterThanOrEqual(5_000);
    expect(t).toBeLessThan(7_000);
    expect(answerOf("r1")).toMatchObject({ ok: true });
  });

  it("a page that stays thin is answered after the 8 s wait, as it is", async () => {
    b.web.set(PAGE, { html: "<p>tiny</p>", loadMs: 100 });
    read("r1");
    const t = await runUntil(answered("r1"));
    expect(t).toBeGreaterThanOrEqual(8_000);
    expect(t).toBeLessThan(9_500);
    expect(answerOf("r1")).toMatchObject({ ok: true, result: { html: "<p>tiny</p>" } });
  });
});

describe("Reader: bot checks", () => {
  const CHECK = { html: "<title>Just a moment...</title><p>Checking your browser</p>", title: "Just a moment..." };

  it("a bot check that clears by itself at 5 s: waited, with the cleared page", async () => {
    b.web.set(PAGE, CHECK);
    read("r1");
    await runUntil(() => workTabs().length > 0 && b.chrome.scripting.executeScript.mock.calls.length > 0);
    await vi.advanceTimersByTimeAsync(5_000);
    b.web.set(PAGE, { html: HTML, title: "A" });
    const t = await runUntil(answered("r1"));
    expect(t).toBeLessThan(3_000);
    expect(answerOf("r1")).toMatchObject({ ok: true, result: { challenge: "waited", html: HTML, title: "A" } });
  });

  it("a bot check that stays: unresolved after 30 s, never clicked", async () => {
    b.web.set(PAGE, CHECK);
    read("r1");
    const t = await runUntil(answered("r1"));
    expect(t).toBeGreaterThanOrEqual(30_000);
    expect(t).toBeLessThan(32_000);
    expect(answerOf("r1")).toMatchObject({ ok: true, result: { challenge: "unresolved", title: "Just a moment..." } });
    // Polled about once a second.
    const polls = b.chrome.scripting.executeScript.mock.calls.length;
    expect(polls).toBeGreaterThanOrEqual(25);
    expect(polls).toBeLessThanOrEqual(35);
  });

  it("a challenge address marks a bot check", async () => {
    b.web.set(PAGE, { redirect: "https://news.example.com/cdn-cgi/challenge-platform/x" });
    b.web.set("https://news.example.com/cdn-cgi/challenge-platform/x", { html: "<p>ok</p>" });
    const a = await readNow("r1");
    expect(a).toMatchObject({ ok: true, result: { challenge: "unresolved" } });
  });
});

describe("Reader: stage timings and the daemon's deadline", () => {
  const CHECK = { html: "<title>Just a moment...</title><p>Checking your browser</p>", title: "Just a moment..." };

  it("a read reports each stage with chars", async () => {
    b.web.set(PAGE, { html: HTML, title: "A", dclMs: 100, loadMs: 1_200 });
    const a = await readNow("r1");
    expect(a).toMatchObject({ ok: true });
    const stages = (a as { ok: true; result: { stages: { stage: string; ms: number; chars?: number }[] } }).result.stages;
    expect(stages.map((s) => s.stage)).toEqual(["navigate", "load", "bot_wait", "scroll", "wait_text", "collect"]);
    expect(stages.find((s) => s.stage === "load")!.ms).toBeGreaterThanOrEqual(1_100);
    expect(stages.find((s) => s.stage === "wait_text")!.chars).toBeGreaterThan(100);
    expect(stages.filter((s) => s.stage !== "wait_text").every((s) => s.chars === undefined)).toBe(true);
  });

  it("deadline_ms ends the read with its stages so far in the failure message", async () => {
    b.web.set(PAGE, CHECK);
    const a = await readNow("r1", { deadline_ms: Date.now() + 10_000 });
    expect(a.ok).toBe(false);
    if (a.ok) return;
    expect(a.error.cause).toBe("unreachable");
    expect(a.error.message).toMatch(/^the read did not finish within 8 s; stages: nav 0 s, load .*, bot [0-9.]+ s/);
    expect(a.error.stages).toEqual(expect.arrayContaining([expect.objectContaining({ stage: "bot_wait" })]));
    expect(workTabs()).toHaveLength(0);
  });

  it("a request without deadline_ms keeps today's limit", async () => {
    b.web.set(PAGE, CHECK);
    const t = await runUntil(() => { read("r1"); return true; });
    expect(t).toBeLessThan(100);
    await runUntil(answered("r1"));
    expect(answerOf("r1")).toMatchObject({ ok: true, result: { challenge: "unresolved" } });   // the 30 s bot wait ran in full
  });

  it("a deadline_ms that is not a positive number is ignored", async () => {
    b.web.set(PAGE, CHECK);
    read("r1", { deadline_ms: -5 });
    read("r2", { url: "https://other.example.com/b", deadline_ms: Number.NaN });
    b.web.set("https://other.example.com/b", CHECK);
    await runUntil(() => answered("r1")() && answered("r2")());
    expect(answerOf("r1")).toMatchObject({ ok: true, result: { challenge: "unresolved" } });
    expect(answerOf("r2")).toMatchObject({ ok: true, result: { challenge: "unresolved" } });
  });
});

describe("Reader: frames and size", () => {
  it("counts the content images of the page and of the frames it sends (not of one that is left out)", async () => {
    b.web.set(PAGE, {
      html: HTML, images: 1,
      frames: [
        { url: "https://blog.example.com/post", html: "<p>post</p>", images: 3 },
        { url: "about:blank", html: "<p></p>", images: 9 },
        { url: `${ADMIN}/approve`, html: "<p>admin</p>", images: 9 },
      ],
    });
    expect(await readNow("r1")).toMatchObject({ ok: true, result: { meaningfulImages: 4 } });
  });

  it("collects the child frames' HTML, without about:blank and admin-page frames", async () => {
    b.web.set(PAGE, {
      html: HTML,
      frames: [
        { url: "https://blog.example.com/post", html: "<p>post</p>" },
        { url: "about:blank", html: "<p></p>" },
        { url: `${ADMIN}/approve`, html: "<p>admin</p>" },
      ],
    });
    const a = await readNow("r1");
    expect(a).toMatchObject({ ok: true, result: { html: HTML, frames: [{ url: "https://blog.example.com/post", html: "<p>post</p>" }] } });
    // Per frame (the main frame first, then each child by its id), never one allFrames call that a slow frame holds back.
    expect(b.chrome.scripting.executeScript).toHaveBeenCalledWith(expect.objectContaining({ target: { tabId: expect.any(Number), frameIds: [1] }, injectImmediately: true, func: snapshot }));
    expect(b.chrome.scripting.executeScript).not.toHaveBeenCalledWith(expect.objectContaining({ target: expect.objectContaining({ allFrames: true }), func: snapshot }));
  });

  it("a 5 MB page goes as 1 MiB chunks (its page first, then its frame), never as one frame over the link's 4 MiB", async () => {
    const big = `<html><head><title>A</title></head><body><p>${"가나다 abc ".repeat(400_000)}</p></body></html>`;
    const frame = "<p>post</p>";
    b.web.set(PAGE, { html: big, title: "A", frames: [{ url: "https://blog.example.com/post", html: frame }] });
    const a = await readNow("r1");
    expect(a).toEqual({
      id: "r1", ok: true,
      result: {
        final_url: PAGE, status: 200, title: "A", challenge: "none", kind: "html", meaningfulImages: 0, stages: expect.any(Array),
        html_chunks: Math.ceil(Buffer.byteLength(big) / MIB), frames: [{ url: "https://blog.example.com/post", html_chunks: 1 }],
      },
    });
    const chunks = link.sent.filter((m) => m.op === "chunk" && m.id === "r1");
    expect(chunks.map((m) => m.seq)).toEqual(chunks.map((_, i) => i));
    for (const c of chunks) expect(Buffer.from(c.data, "base64").length).toBeLessThanOrEqual(MIB);
    for (const m of [...link.sent, a]) expect(Buffer.byteLength(JSON.stringify(m))).toBeLessThan(4 * MIB);
    const n = (a as { result: { html_chunks: number } }).result.html_chunks;
    const text = (from: number, to: number): string => Buffer.concat(chunks.slice(from, to).map((m) => Buffer.from(m.data, "base64"))).toString("utf8");
    expect(text(0, n)).toBe(big);
    expect(text(n, n + 1)).toBe(frame);
  });

  it("a page whose answer fits the inline limit keeps its HTML in the answer", async () => {
    const page = `<html><body>${"x".repeat(900_000)}</body></html>`;
    b.web.set(PAGE, { html: page });
    const a = await readNow("r1");
    expect(a).toMatchObject({ ok: true, result: { html: page } });
    expect(link.sent.filter((m) => m.op === "chunk")).toEqual([]);
  });

  it("a page and its frames larger than max_bytes together: bad_request", async () => {
    b.web.set(PAGE, { html: "x".repeat(600), frames: [{ url: "https://blog.example.com/post", html: "y".repeat(600) }] });
    const a = await readNow("r1", { max_bytes: 1_000 });
    expect(a).toEqual({ id: "r1", ok: false, error: { cause: "bad_request", message: "the page is larger than web.max_bytes" } });
  });
});

describe("Reader: files", () => {
  const PDF = "https://docs.example.com/report.pdf";
  const bytes = (n: number): Uint8Array => Uint8Array.from({ length: n }, (_, i) => i % 251);
  /** The file the chunks carry, put together. */
  const joined = (id: string): Uint8Array => {
    const parts = link.sent.filter((m) => m.op === "chunk" && m.id === id).sort((x, y) => x.seq - y.seq).map((m) => Buffer.from(m.data, "base64"));
    return new Uint8Array(Buffer.concat(parts));
  };

  it("a PDF shown in the tab is fetched again with the user's cookies and sent in 1 MiB chunks", async () => {
    const body = bytes(2.5 * MIB);
    b.web.set(PDF, { contentType: "application/pdf", body, html: "<embed type=application/pdf>" });
    const a = await readNow("r1", { url: PDF });
    const chunks = link.sent.filter((m) => m.op === "chunk");
    expect(chunks.map((c) => [c.seq, Buffer.from(c.data, "base64").length])).toEqual([[0, MIB], [1, MIB], [2, 0.5 * MIB]]);
    expect(a).toEqual({
      id: "r1", ok: true,
      result: { final_url: PDF, status: 200, challenge: "none", kind: "file", file: { name: "report.pdf", mime: "application/pdf", size: body.length, chunks: 3 } },
    });
    expect(joined("r1")).toEqual(body);
    expect(b.fetches.at(-1)).toMatchObject({ url: PDF, init: { credentials: "include" } });
  });

  it("a viewer that scripts cannot run in is fetched as a file too", async () => {
    b.web.set(PDF, { contentType: "application/pdf", body: bytes(10), noScripts: true });
    const a = await readNow("r1", { url: PDF });
    expect(a).toMatchObject({ ok: true, result: { kind: "file", file: { mime: "application/pdf", size: 10, chunks: 1 } } });
  });

  it("a file larger than max_bytes: bad_request", async () => {
    b.web.set(PDF, { contentType: "application/pdf", body: bytes(5_000) });
    const a = await readNow("r1", { url: PDF, max_bytes: 4_000 });
    expect(a).toEqual({ id: "r1", ok: false, error: { cause: "bad_request", message: "the file is larger than web.max_bytes" } });
  });

  it("the read's download is cancelled and erased and fetched again; the user's download at the same moment is not touched", async () => {
    const FILE = "https://news.example.com/files/data.csv";
    b.web.set(PAGE, { html: "<p>your file is coming</p>", then: { url: FILE, afterMs: 50 } });
    b.web.set(FILE, { download: { mime: "text/csv", filename: "" }, body: "a,b\n1,2\n" });
    let users: number[] = [];
    b.chrome.downloads.onCreated.addListener((d: { url: string }) => {
      // The user downloads another file of the same site right then.
      if (d.url === FILE) users = [b.startDownload({ url: "https://news.example.com/files/other.csv", referrer: "https://news.example.com/list" }).id];
    });
    const a = await readNow("r1");
    expect(a).toEqual({
      id: "r1", ok: true,
      result: { final_url: FILE, status: 200, challenge: "none", kind: "file", file: { name: "data.csv", mime: "text/csv", size: 8, chunks: 1 } },
    });
    const taken = b.chrome.downloads.cancel.mock.calls.map((c) => c[0]);
    expect(taken).toHaveLength(1);
    expect(b.chrome.downloads.erase).toHaveBeenCalledWith({ id: taken[0] });
    expect(b.downloads.has(taken[0]!)).toBe(false);
    expect(users).toHaveLength(1);
    expect(b.downloads.get(users[0]!)).toMatchObject({ state: "in_progress" });
  });

  it("a download whose referrer is the reading tab's exact address is taken; one from the same site's other page is not", async () => {
    b.web.set(PAGE, { html: HTML, loadMs: 2_000 });
    b.web.set("https://news.example.com/export", { body: "x", download: { mime: "text/plain" } });
    read("r1");
    await runUntil(() => workTabs().some((t) => t.doc === PAGE));
    const user = b.startDownload({ url: "https://news.example.com/export", referrer: "https://news.example.com/other" });
    const page = b.startDownload({ url: "https://news.example.com/export", referrer: PAGE });
    await runUntil(answered("r1"));
    expect(b.downloads.has(page.id)).toBe(false);
    expect(b.downloads.get(user.id)).toMatchObject({ state: "in_progress" });
    expect(answerOf("r1")).toMatchObject({ ok: true, result: { kind: "file" } });
  });

  it("while the read fetches its file again, the user's download of the same file, or from the same page, is not touched", async () => {
    const FILE = "https://news.example.com/files/data.csv";
    b.web.set(PAGE, { html: "<p>your file is coming</p>", then: { url: FILE, afterMs: 50 } });
    b.web.set(FILE, { download: { mime: "text/csv" }, body: "a,b" });
    const real = vi.mocked(fetch).getMockImplementation()!;
    let release: (() => void) | undefined;
    vi.mocked(fetch).mockImplementationOnce(async (u, init) => {
      await new Promise<void>((r) => { release = r; });
      return real(u, init);
    });
    read("r1");
    await runUntil(() => release !== undefined);
    expect(b.chrome.downloads.cancel).toHaveBeenCalledTimes(1);   // the read's own download
    const same = b.startDownload({ url: FILE, referrer: "https://news.example.com/list" });
    const fromPage = b.startDownload({ url: "https://news.example.com/files/other.csv", referrer: PAGE });
    await settle();
    expect(b.chrome.downloads.cancel).toHaveBeenCalledTimes(1);
    expect(b.downloads.get(same.id)).toMatchObject({ state: "in_progress" });
    expect(b.downloads.get(fromPage.id)).toMatchObject({ state: "in_progress" });
    release!();
    await runUntil(answered("r1"));
    expect(answerOf("r1")).toMatchObject({ ok: true, result: { kind: "file", file: { name: "data.csv" } } });
    expect(b.downloads.get(same.id)).toMatchObject({ state: "in_progress" });
  });

  for (const [mime, answer] of [
    ["text/csv", "text/html; charset=utf-8"],
    ["application/octet-stream", "text/html"],
    ["", "text/html"],
    ["", "application/xhtml+xml"],
    ["text/csv", "application/json"],
  ] as const) {
    it(`a POST's download (${mime || "no type"}) whose address answers a GET with 200 ${answer} is not handed back as the file`, async () => {
      const FORM = "https://news.example.com/export";
      b.web.set(PAGE, { html: "<form>", then: { url: FORM, afterMs: 50 } });
      b.web.set(FORM, { download: { mime }, fetchType: answer, body: "<html><form>Export</form></html>" });
      const a = await readNow("r1");
      expect(a).toEqual({ id: "r1", ok: false, error: { cause: "upstream_error", message: "the browser started a download that cannot be fetched again" } });
      expect(link.sent.filter((m) => m.op === "chunk")).toEqual([]);
    });
  }

  for (const [mime, answer] of [["application/octet-stream", "application/zip"], ["", "application/pdf"], ["text/html", "text/html"]] as const) {
    it(`a download (${mime || "no type"}) whose refetch answers ${answer} is the file`, async () => {
      const FILE = "https://news.example.com/get";
      b.web.set(PAGE, { html: "<p>x</p>", then: { url: FILE, afterMs: 50 } });
      b.web.set(FILE, { download: { mime }, fetchType: answer, body: "bytes" });
      const a = await readNow("r1");
      expect(a).toMatchObject({ ok: true, result: { kind: "file", file: { mime: answer, size: 5 } } });
    });
  }

  it("a download that ended on an excluded host is not fetched again there (the cookies stay)", async () => {
    b.web.set(PAGE, { html: HTML, loadMs: 2_000 });
    read("r1", { exclude: ["mail.example.org"] });
    await runUntil(() => workTabs().some((t) => t.doc === PAGE));
    b.startDownload({ url: "https://news.example.com/get?id=1", finalUrl: "https://files.mail.example.org/x.csv", referrer: PAGE, mime: "text/csv" });
    await runUntil(answered("r1"));
    expect(answerOf("r1")).toEqual({ id: "r1", ok: false, error: { cause: "blocked_by_policy", message: "files.mail.example.org is in web.browser.exclude; the extension does not read it" } });
    expect(b.fetches).toEqual([]);
  });

  it("a refetch redirected to the admin page: its answer is not read", async () => {
    const PDF = "https://docs.example.com/report.pdf";
    b.web.set(PDF, { contentType: "application/pdf", body: "%PDF", fetchRedirect: `${ADMIN}/x.pdf` });
    b.web.set(`${ADMIN}/x.pdf`, { contentType: "application/pdf", body: "admin" });
    const a = await readNow("r1", { url: PDF });
    expect(a).toEqual({ id: "r1", ok: false, error: { cause: "blocked_by_policy", message: `${ADMIN} is this computer's ${BRAND.product} admin page; the extension does not read it` } });
    expect(link.sent.filter((m) => m.op === "chunk")).toEqual([]);
  });

  it("no read in progress: a download is never touched", async () => {
    await readNow("r1");
    const d = b.startDownload({ url: PAGE, referrer: PAGE });
    await settle();
    expect(b.chrome.downloads.cancel).not.toHaveBeenCalled();
    expect(b.downloads.get(d.id)).toMatchObject({ state: "in_progress" });
  });

  it("a download that cannot be fetched again fails with that reason", async () => {
    const FORM = "https://news.example.com/export";
    b.web.set(PAGE, { html: "<form>", then: { url: FORM, afterMs: 50 } });
    b.web.set(FORM, { download: { mime: "text/csv" }, status: 405 });
    const a = await readNow("r1");
    expect(a).toEqual({ id: "r1", ok: false, error: { cause: "upstream_error", message: "the browser started a download that cannot be fetched again" } });
  });

  it("a navigation that ended in a download the reader did not see: the page ended with nothing to read", async () => {
    const FILE = "https://news.example.com/files/data.csv";
    b.web.set(PAGE, { redirect: FILE });
    b.web.set(FILE, { download: { mime: "text/csv" } });
    // The browser reports the download under an address the reader cannot match (another redirect, a blob).
    b.chrome.downloads.onCreated.listeners.splice(0);
    const a = await readNow("r1");
    expect(a).toEqual({ id: "r1", ok: false, error: { cause: "upstream_error", message: "the page ended with nothing to read" } });
  });
});

describe("Reader: what a read tab may not visit", () => {
  it("a navigation of the read tab to the admin page: the tab is closed, blocked_by_policy", async () => {
    b.web.set(PAGE, { html: "<p>x</p>", then: { url: `${ADMIN}/approve?id=1`, afterMs: 50 } });
    b.web.set(`${ADMIN}/approve?id=1`, { html: "<p>admin</p>" });
    const a = await readNow("r1");
    expect(a).toEqual({ id: "r1", ok: false, error: { cause: "blocked_by_policy", message: `${ADMIN} is this computer's ${BRAND.product} admin page; the extension does not read it` } });
    expect(workTabs()).toHaveLength(0);
  });

  it("a server redirect to an excluded host (a subdomain of an entry): the tab is closed, blocked_by_policy", async () => {
    b.web.set(PAGE, { redirect: "https://box.mail.example.org/inbox" });
    b.web.set("https://box.mail.example.org/inbox", { html: "<p>mail</p>" });
    const a = await readNow("r1", { exclude: ["mail.example.org"] });
    expect(a).toEqual({ id: "r1", ok: false, error: { cause: "blocked_by_policy", message: "box.mail.example.org is in web.browser.exclude; the extension does not read it" } });
    expect(workTabs()).toHaveLength(0);
  });

  for (const at of ["target", "original"] as const) {
    it(`a server redirect to an excluded host is blocked by the work tab's rule before its request (the error names the ${at} address)`, async () => {
      b.world.blockedErrorAt = at;
      b.web.set(PAGE, { redirect: "https://box.mail.example.org/inbox" });
      b.web.set("https://box.mail.example.org/inbox", { html: "<p>mail</p>" });
      const a = await readNow("r1", { exclude: ["Mail.Example.org."] });
      expect(a).toEqual({ id: "r1", ok: false, error: { cause: "blocked_by_policy", message: "box.mail.example.org is in web.browser.exclude; the extension does not read it" } });
      expect(b.served).toEqual([PAGE]);   // the mail page was never requested
      expect(workTabs()).toHaveLength(0);
    });
  }

  it("a server redirect to the admin page is blocked before its request", async () => {
    b.web.set(PAGE, { redirect: `${ADMIN}/approve?id=1` });
    b.web.set(`${ADMIN}/approve?id=1`, { html: "<p>admin</p>" });
    const a = await readNow("r1");
    expect(a).toEqual({ id: "r1", ok: false, error: { cause: "blocked_by_policy", message: `${ADMIN} is this computer's ${BRAND.product} admin page; the extension does not read it` } });
    expect(b.served).toEqual([PAGE]);
  });

  describe("a block that is the browser's own (ERR_BLOCKED_BY_CLIENT)", () => {
    const HTTP = "http://plain.example.com/a";
    it("on an excluded host stays blocked_by_policy, also on an http address", async () => {
      const url = "http://box.mail.example.org/inbox";
      b.web.set(url, { html: "<p>mail</p>" });
      const a = await readNow("r1", { url, exclude: ["mail.example.org"] });
      expect(a).toEqual({ id: "r1", ok: false, error: { cause: "blocked_by_policy", message: "box.mail.example.org is in web.browser.exclude; the extension does not read it" } });
    });

    it("on another http address is the HTTPS-First failure (not passed off Windows)", async () => {
      b.web.set(HTTP, { blockedByBrowser: {} });
      const a = await readNow("r1", { url: HTTP });
      expect(a).toEqual({ id: "r1", ok: false, error: { cause: "upstream_error", message: notPassed(TEXT.httpsFirst, "only on Windows") } });
      expect(workTabs()).toHaveLength(0);
    });

    it("on another https address names another extension or policy", async () => {
      b.web.set(PAGE, { blockedByBrowser: {} });
      const a = await readNow("r1");
      expect(a).toEqual({ id: "r1", ok: false, error: { cause: "blocked_by_policy", message: TEXT.blocked } });
    });

    it("a host-name title on http is still HTTPS-First (it is read for the wait, not given up on)", async () => {
      b.web.set(HTTP, { blockedByBrowser: { title: "plain.example.com" } });
      const a = await readNow("r1", { url: HTTP });
      expect(a).toEqual({ id: "r1", ok: false, error: { cause: "upstream_error", message: notPassed(TEXT.httpsFirst, "only on Windows") } });
    });

    it("Chrome's title without the address's www. (www.x shown as x) is the default title: HTTPS-First, not blocked by Chrome", async () => {
      const www = "http://www.plain.example.com/";
      b.web.set(www, { blockedByBrowser: { title: "plain.example.com" } });
      const a = await readNow("r1", { url: www });
      expect(a).toEqual({ id: "r1", ok: false, error: { cause: "upstream_error", message: notPassed(TEXT.httpsFirst, "only on Windows") } });
    });

    for (const url of [HTTP, PAGE]) {
      it(`an unknown title (a language the reader does not know) on ${url.slice(0, 5)} is final: Chrome blocked it`, async () => {
        b.web.set(url, { blockedByBrowser: { title: "セキュリティ エラー" } });
        const a = await readNow("r1", { url });
        expect(a).toEqual({ id: "r1", ok: false, error: { cause: "blocked_by_policy", message: TEXT.blockedByChrome, final: true } });
      });
    }

    it("a title that turns into the danger title 500 ms after the error is final (dangerous)", async () => {
      b.web.set(HTTP, { blockedByBrowser: { title: "plain.example.com", later: { title: "Security error", afterMs: 500 } } });
      const a = await readNow("r1", { url: HTTP });
      expect(a).toEqual({ id: "r1", ok: false, error: { cause: "blocked_by_policy", message: TEXT.dangerous, final: true } });
    });

    it("the block comes 1 s before the navigation's end and the title changes late: still final (the read waits for the verdict)", async () => {
      b.web.set(HTTP, { blockedByBrowser: { title: "plain.example.com", later: { title: "Security error", afterMs: 1_500 } } });
      const a = await readNow("r1", { url: HTTP, timeout_ms: 1_000 });
      expect(a).toEqual({ id: "r1", ok: false, error: { cause: "blocked_by_policy", message: TEXT.dangerous, final: true } });
    });

    it("the read's deadline fires during the title wait: final (blocked by Chrome), not unreachable", async () => {
      b.web.set(HTTP, { blockedByBrowser: { title: "plain.example.com", later: { title: "Security error", afterMs: 1_500 } } });
      const a = await readNow("r1", { url: HTTP, deadline_ms: Date.now() + 2_500 });
      expect(a).toMatchObject({ id: "r1", ok: false, error: { cause: "blocked_by_policy", message: TEXT.blockedByChrome, final: true } });
    });

    it("the wait does not end on a change from one default title to another (about:blank, the address, then the danger title)", async () => {
      b.web.set(HTTP, { blockedByBrowser: { title: "about:blank", later: [{ title: "plain.example.com", afterMs: 200 }, { title: "Security error", afterMs: 900 }] } });
      const a = await readNow("r1", { url: HTTP });
      expect(a).toEqual({ id: "r1", ok: false, error: { cause: "blocked_by_policy", message: TEXT.dangerous, final: true } });
    });

    for (const [url, title] of [[HTTP, "Security error"], [HTTP, "보안 오류"], [PAGE, "보안 오류"], [PAGE, "Security error"]] as const) {
      it(`${url.slice(0, url.indexOf(":"))} with the Safe Browsing title "${title}" fails dangerous, final for the whole read`, async () => {
        b.web.set(url, { blockedByBrowser: { title } });
        const a = await readNow("r1", { url });
        expect(a).toEqual({ id: "r1", ok: false, error: { cause: "blocked_by_policy", message: TEXT.dangerous, final: true } });
        expect(workTabs()).toHaveLength(0);
      });
    }
  });

  it("without the block rules (they could not be set), the commit check still stops the read", async () => {
    b.chrome.declarativeNetRequest.updateSessionRules.mockRejectedValue(new Error("rules quota"));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    b.web.set(PAGE, { redirect: "https://box.mail.example.org/inbox" });
    b.web.set("https://box.mail.example.org/inbox", { html: "<p>mail</p>" });
    const a = await readNow("r1", { exclude: ["mail.example.org"] });
    expect(a).toMatchObject({ ok: false, error: { cause: "blocked_by_policy" } });
    expect(b.served).toContain("https://box.mail.example.org/inbox");   // the request did go out
    expect(warn).toHaveBeenCalled();
  });

  it("the mark rule carries the install's token, and no rule at all without a token (files not installed) or without a reading tab", () => {
    expect(readMarkRule([5, 6], 3, TOKEN)).toEqual([{
      id: 3, priority: 1,
      action: { type: "modifyHeaders", responseHeaders: [{ header: "Server-Timing", operation: "append", value: TOKEN }] },
      condition: { tabIds: [5, 6], resourceTypes: ["main_frame", "sub_frame"] },
    }]);
    expect(readMarkRule([5], 1, "@@DIALOG_TOKEN@@")).toEqual([]);
    expect(readMarkRule([5], 1, `${BRAND.cli}-read`)).toEqual([]);
    expect(readMarkRule([], 1, TOKEN)).toEqual([]);
  });

  it("the block rules name only the reading work tabs, never a user tab, and are gone after the reads", async () => {
    const userTab = [...b.tabs.values()].find((t) => t.windowId === userWin)!.id;
    b.web.set(PAGE, { html: HTML, loadMs: 1_000 });
    b.web.set("https://shop.example.com/", { html: "<p>s</p>", loadMs: 1_000 });
    read("r1", { exclude: ["mail.example.org"] });
    read("r2", { url: "https://shop.example.com/", exclude: ["bank.example.net", "mail.example.org"] });
    await runUntil(() => workTabs().length === 2);
    const reading = workTabs().map((t) => t.id).sort();
    const all = [...b.sessionRules.values()];
    // The mark the dialogs content script looks for: on the reading tabs' responses only.
    const marks = all.filter((r) => r.action.type === "modifyHeaders");
    expect(marks).toHaveLength(1);
    expect(marks[0]!.action).toEqual({ type: "modifyHeaders", responseHeaders: [{ header: "Server-Timing", operation: "append", value: TOKEN }] });
    expect(marks[0]!.condition.resourceTypes).toEqual(["main_frame", "sub_frame"]);
    expect([...marks[0]!.condition.tabIds!].sort()).toEqual(reading);
    expect(new Set(all.map((r) => r.id)).size).toBe(all.length);
    const rules = all.filter((r) => r.action.type === "block");
    for (const r of rules) {
      expect(r.action).toEqual({ type: "block" });
      expect(r.condition.resourceTypes).toEqual(["main_frame", "sub_frame"]);
      expect(r.condition.tabIds!.every((id) => reading.includes(id))).toBe(true);
      expect(r.condition.tabIds).not.toContain(userTab);
    }
    expect(rules.find((r) => r.condition.urlFilter)?.condition).toMatchObject({ urlFilter: `|${ADMIN}/` });
    expect([...rules.find((r) => r.condition.urlFilter)!.condition.tabIds!].sort()).toEqual(reading);
    expect(rules.filter((r) => r.condition.requestDomains).map((r) => r.condition.requestDomains).sort()).toEqual([
      ["bank.example.net", "mail.example.org"], ["mail.example.org"],
    ]);
    await runUntil(() => answered("r1")() && answered("r2")());
    expect(b.sessionRules.size).toBe(0);
  });

  it("the block rules go with the work window, and a restarted service worker clears what was left", async () => {
    b.web.set(PAGE, { html: HTML, loadMs: 10_000 });
    read("r1", { exclude: ["mail.example.org"] });
    await runUntil(() => workTabs().length > 0);
    expect(b.sessionRules.size).toBeGreaterThan(0);
    await reader.closeWindow();
    await runUntil(answered("r1"), 1_000);
    expect(b.sessionRules.size).toBe(0);
    b.sessionRules.set(7, { id: 7, priority: 1, action: { type: "block" }, condition: { tabIds: [999], requestDomains: ["x.example"] } });
    await new Reader(link).restore();
    expect(b.sessionRules.size).toBe(0);
  });

  it("an excluded or admin address asked for directly opens no tab", async () => {
    expect(await readNow("r1", { url: "https://mail.example.org/", exclude: ["mail.example.org"] })).toMatchObject({ ok: false, error: { cause: "blocked_by_policy" } });
    expect(await readNow("r2", { url: `${ADMIN}/` })).toMatchObject({ ok: false, error: { cause: "blocked_by_policy" } });
    expect(b.chrome.tabs.create).not.toHaveBeenCalled();
  });

  it("a request that is not a read of an http(s) address: bad_request", async () => {
    reader.handle({ id: "r1", op: "read", req: { url: "file:///etc/hosts", timeout_ms: 1000, max_bytes: 10, exclude: [] } });
    reader.handle({ id: "r2", op: "read", req: { url: PAGE } });
    reader.handle({ id: "r3", op: "status" });
    await settle();
    expect(answerOf("r1")).toMatchObject({ ok: false, error: { cause: "bad_request" } });
    expect(answerOf("r2")).toMatchObject({ ok: false, error: { cause: "bad_request" } });
    expect(answerOf("r3")).toMatchObject({ ok: false, error: { cause: "bad_request" } });
  });
});

describe("Reader: ends", () => {
  it("the user closes the read tab mid-read: the read fails with a cause and the window stays usable", async () => {
    b.web.set(PAGE, { html: HTML, loadMs: 10_000 });
    read("r1");
    await runUntil(() => workTabs().length > 0);
    b.closeTab(workTabs()[0]!.id);
    const t = await runUntil(answered("r1"));
    expect(t).toBeLessThan(100);
    expect(answerOf("r1")).toEqual({ id: "r1", ok: false, error: { cause: "upstream_error", message: "the read tab was closed" } });
  });

  it("the user closes the work window mid-read: the read fails, and the next read makes a new work window", async () => {
    b.web.set(PAGE, { html: HTML, loadMs: 10_000 });
    read("r1");
    await runUntil(() => workTabs().length > 0);
    b.closeWindow(workWindows()[0]!.id);
    await runUntil(answered("r1"), 1_000);
    expect(answerOf("r1")).toEqual({ id: "r1", ok: false, error: { cause: "upstream_error", message: "the read tab was closed" } });
    b.web.set(PAGE, { html: HTML });
    expect(await readNow("r2")).toMatchObject({ ok: true });
    expect(b.chrome.windows.create).toHaveBeenCalledTimes(2);
  });

  it("cancel closes the tab and sends no answer", async () => {
    b.web.set(PAGE, { html: HTML, loadMs: 10_000 });
    read("r1");
    await runUntil(() => workTabs().length > 0);
    reader.handle({ id: "c1", op: "cancel", target: "r1" });
    await runUntil(() => workTabs().length === 0, 1_000);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(workTabs()).toHaveLength(0);
    expect(link.answers).toEqual([]);
    expect(reader.reading()).toEqual([]);
  });

  it("a cancelled read waiting for a tab slot leaves at once and its tab is never opened", async () => {
    link.welcome = { ...link.welcome!, tabs: 1 };
    b.web.set(PAGE, { html: HTML, loadMs: 1_000 });
    read("r1");
    read("r2");
    reader.handle({ id: "c1", op: "cancel", target: "r2" });
    read("r3");
    await runUntil(() => answered("r1")() && answered("r3")());
    expect(answerOf("r3")).toMatchObject({ ok: true });
    expect(answerOf("r2")).toBeUndefined();
    expect(b.chrome.tabs.create.mock.calls.length).toBe(2);   // r1's and r3's, none for r2
  });

  it("the read's deadline (timeout_ms + extra_ms + 30 s + 15 s + 2 s + 5 s) ends a read that hangs, and closes its tab", async () => {
    const PDF = "https://docs.example.com/slow.pdf";
    b.web.set(PDF, { contentType: "application/pdf", body: "x" });
    vi.mocked(fetch).mockImplementationOnce(() => new Promise<Response>(() => {}));
    read("r1", { url: PDF, timeout_ms: 5_000, wait: { until: "load", extra_ms: 1_000 } });
    const t = await runUntil(answered("r1"), 200_000);
    expect(t).toBeGreaterThanOrEqual(58_000);
    expect(t).toBeLessThan(58_200);
    expect(answerOf("r1")).toEqual({
      id: "r1", ok: false,
      error: { cause: "unreachable", message: expect.stringMatching(/^the read did not finish within 58 s; stages: nav 0 s, load /), stages: expect.any(Array) },
    });
    expect(workTabs()).toHaveLength(0);
  });

  it("the link to the daemon closes: every read stops and its tab is closed", async () => {
    b.web.set(PAGE, { html: HTML, loadMs: 10_000 });
    read("r1");
    await runUntil(() => workTabs().length > 0);
    link.open = false;
    reader.stopAll();
    await runUntil(() => workTabs().length === 0, 1_000);
    expect(workTabs()).toHaveLength(0);
  });
});

describe("Reader: open", () => {
  it("opens the address in a focused tab of the user's window, not the work window", async () => {
    await readNow("r1");
    const work = workWindows()[0]!.id;
    // The work window was the last one focused (the user clicked it).
    b.chrome.windows.update(work, { focused: true });
    reader.handle({ id: "o1", op: "open", url: "https://signin.example.com/" });
    await runUntil(answered("o1"));
    expect(answerOf("o1")).toEqual({ id: "o1", ok: true, result: { opened: "https://signin.example.com/" } });
    const opened = [...b.tabs.values()].find((t) => t.url === "https://signin.example.com/" || t.doc === "https://signin.example.com/")!;
    expect(opened.windowId).toBe(userWin);
    expect(opened.active).toBe(true);
    expect(b.windows.get(userWin)!.focused).toBe(true);
    expect(b.windows.get(work)!.focused).toBe(false);
  });

  it("without a window of the user's: a new focused window", async () => {
    b.closeWindow(userWin);
    reader.handle({ id: "o1", op: "open", url: "https://signin.example.com/" });
    await runUntil(answered("o1"));
    expect(answerOf("o1")).toMatchObject({ ok: true });
    expect(b.chrome.windows.create).toHaveBeenCalledWith(expect.objectContaining({ url: "https://signin.example.com/", focused: true }));
  });

  it("refuses an address that is not http(s)", async () => {
    reader.handle({ id: "o1", op: "open", url: "javascript:alert(1)" });
    await settle();
    expect(answerOf("o1")).toMatchObject({ ok: false, error: { cause: "bad_request" } });
  });
});

describe("Reader: fixes for the measured causes (W6 task 18)", () => {
  it("a page whose load never fires is read 10 s after DOMContentLoaded, with the document it has", async () => {
    b.web.set(PAGE, { html: HTML, dclMs: 100, loadMs: 600_000 });
    const t = await runUntil(() => { read("r1", { timeout_ms: 60_000 }); return true; }).then(async () => runUntil(answered("r1")));
    expect(t).toBeGreaterThanOrEqual(9_000);
    expect(t).toBeLessThan(13_000);   // dcl + 10 s, not the 60 s navigation limit
    expect(answerOf("r1")).toMatchObject({ ok: true, result: { html: HTML } });
  });

  it("a page whose text is there and stays the same is read before a load event that never comes; one that asks for the load waits", async () => {
    const full = HTML.replace("</body>", `<p>${"A sentence of the article. ".repeat(150)}</p></body>`);
    b.web.set(PAGE, { html: full, dclMs: 100, loadMs: 600_000 });
    read("r1", { timeout_ms: 60_000 });
    expect(await runUntil(answered("r1"))).toBeLessThan(4_000);
    expect(answerOf("r1")).toMatchObject({ ok: true, result: { html: full } });
    read("r2", { timeout_ms: 60_000, wait: { until: "load" } });
    expect(await runUntil(answered("r2"))).toBeGreaterThanOrEqual(9_000);
  });

  it("text that is still growing before the load is waited for", async () => {
    const part = (n: number) => HTML.replace("</body>", `<p>${"A sentence of the article. ".repeat(n)}</p></body>`);
    b.web.set(PAGE, { html: part(150), dclMs: 100, loadMs: 600_000 });
    read("r1", { timeout_ms: 60_000 });
    await vi.advanceTimersByTimeAsync(1_200);
    b.web.set(PAGE, { html: part(300), dclMs: 100, loadMs: 600_000 });
    await runUntil(answered("r1"));
    expect(answerOf("r1")).toMatchObject({ ok: true, result: { html: part(300) } });
  });

  it("a static refusal page is judged a block page at once, without the 30 s bot-check wait", async () => {
    const DENY = `<html><head><title>Access Denied</title></head><body><h1>Access Denied</h1><p>You don't have permission to access "http://shop.example.test/item" on this server.</p><p>Reference #18.2f4e1b02.1700000000.1a2b3c4d</p></body></html>`;
    b.web.set(PAGE, { html: DENY, title: "Access Denied", status: 403 });
    const t = await runUntil(() => { read("r1"); return true; }).then(async () => runUntil(answered("r1")));
    expect(t).toBeLessThan(3_000);
    expect(answerOf("r1")).toMatchObject({ ok: true, result: { challenge: "unresolved", title: "Access Denied", refused: true } });
  });

  it("a real challenge that never clears is not marked refused", async () => {
    b.web.set(PAGE, { html: "<title>Just a moment...</title><p>Checking your browser</p>", title: "Just a moment..." });
    await readNow("r1");
    expect((answerOf("r1") as { result: Record<string, unknown> }).result.refused).toBeUndefined();
  });

  it("a page whose document never becomes idle is read within its limits: every script after the load is injected at once", async () => {
    b.web.set(PAGE, { html: HTML, neverIdle: true, dclMs: 600_000, loadMs: 600_000, scrollSteps: 2 });
    const t = await runUntil(() => { read("r1", { timeout_ms: 5_000, deadline_ms: Date.now() + 60_000 }); return true; }).then(async () => runUntil(answered("r1")));
    expect(answerOf("r1")).toMatchObject({ ok: true, result: { html: HTML } });
    expect(t).toBeLessThan(20_000);
    for (const name of ["scrollThrough", "snapshot"]) {
      for (const c of b.chrome.scripting.executeScript.mock.calls.filter((x) => x[0].func.name === name)) expect(c[0].injectImmediately).toBe(true);
    }
  });

  it("a networkidle read injects its idle probe at once too", async () => {
    b.web.set(PAGE, { html: HTML, neverIdle: true });
    await readNow("r1", { wait: { until: "networkidle" } });
    expect(answerOf("r1")).toMatchObject({ ok: true });
    for (const c of b.chrome.scripting.executeScript.mock.calls.filter((x) => x[0].func.name === "idleProbe")) expect(c[0].injectImmediately).toBe(true);
  });

  it("a frame whose dialogs do not come back, or that is gone, does not lose the main frame's dialogs", async () => {
    b.web.set(PAGE, {
      html: HTML, dialogs: [{ type: "alert", message: "Welcome" }],
      frames: [
        { url: "https://blog.example.com/a", html: "<p>a</p>", dialogs: [{ type: "confirm", message: "From a frame" }] },
        { url: "https://blog.example.com/b", html: "<p>b</p>", hangDialogs: true },
      ],
    });
    const t = await runUntil(() => { read("r1"); return true; }).then(async () => runUntil(answered("r1")));
    expect(t).toBeLessThan(6_000);
    const a = answerOf("r1") as { result: { dialogs: unknown[] } };
    expect(a.result.dialogs).toEqual([{ type: "alert", message: "Welcome" }, { type: "confirm", message: "From a frame" }]);
  });

  it("frames that cannot be listed in time are told in a note, and the main frame is still read", async () => {
    b.web.set(PAGE, { html: HTML, hangFrameList: true, frames: [{ url: "https://blog.example.com/a", html: "<p>a</p>" }] });
    const t = await runUntil(() => { read("r1"); return true; }).then(async () => runUntil(answered("r1")));
    expect(t).toBeLessThan(5_000);
    expect(answerOf("r1")).toMatchObject({ ok: true, result: { html: HTML, notes: [FRAME_LIST_NOTE] } });
    expect((answerOf("r1") as { result: Record<string, unknown> }).result.frames).toBeUndefined();
  });

  it("the main frame is read first with injectImmediately, and a child frame that never answers does not stall the read", async () => {
    b.web.set(PAGE, {
      html: HTML, title: "A",
      frames: [
        { url: "https://blog.example.com/post", html: "<p>post</p>", images: 2 },
        { url: "https://ads.example.net/slot", html: "", hang: true },
        { url: "https://ads.example.net/other", html: "", hang: true },
      ],
    });
    const t = await runUntil(() => { read("r1"); return true; }).then(async () => runUntil(answered("r1")));
    expect(t).toBeGreaterThanOrEqual(2_900);   // the hanging frames get FRAME_CONTENT_MS
    expect(t).toBeLessThan(5_000);
    expect(b.chrome.scripting.executeScript).toHaveBeenCalledWith(expect.objectContaining({ target: { tabId: expect.any(Number), frameIds: [0] }, injectImmediately: true, func: snapshot }));
    const a = answerOf("r1") as { ok: true; result: Record<string, unknown> };
    expect(a.result).toMatchObject({
      html: HTML, frames: [{ url: "https://blog.example.com/post", html: "<p>post</p>" }], meaningfulImages: 2,
      notes: ["2 frames did not answer in 3 s"],
    });
  });

  it("a read whose frames all answer carries no notes", async () => {
    b.web.set(PAGE, { html: HTML, frames: [{ url: "https://blog.example.com/post", html: "<p>post</p>" }] });
    const a = await readNow("r1");
    expect((a as { result: Record<string, unknown> }).result.notes).toBeUndefined();
  });

  it("a main frame that never answers fails the read at its deadline, with the stages", async () => {
    b.web.set(PAGE, { html: HTML, hangMain: true });
    const a = await readNow("r1", { deadline_ms: Date.now() + 12_000 });
    expect(a.ok).toBe(false);
    if (a.ok) return;
    expect(a.error.cause).toBe("unreachable");
    expect(a.error.message).toMatch(/^the read did not finish within 10 s; stages: /);
    expect(a.error.stages).toEqual(expect.arrayContaining([expect.objectContaining({ stage: "load" })]));
  });
});

describe("Reader: Chrome's HTTPS-First and certificate warnings are passed through the daemon (W6 Task 20)", () => {
  const HTTP = "http://plain.example.com/a";
  const HTTP_HTML = `<html><head><title>Plain</title></head><body><p>A page served over plain http. ${"It has enough words to read. ".repeat(10)}</p></body></html>`;
  const CERT = "https://shop.example.org/item";
  const assists = (): Msg[] => link.sent.filter((m) => m.op === "assist");
  /** The daemon passes the warning: the work tab's host is remembered and its page loads again. An HTTPS-First ask that only proves the window answers NO_DIALOG. */
  const daemonPasses = (m: Msg): { ok: boolean; why?: string } => { if (m.prove) return proved(); b.passWarning(m.host); return { ok: true }; };
  /** The daemon's answer to an ask that only proves the work window. */
  const proved = (): { ok: boolean; why: string } => ({ ok: false, why: NO_DIALOG });
  /** The pass windows the reader asked for (unfocused, its marker with the pass's nonce as their only address). */
  const passWindowCalls = () => b.chrome.windows.create.mock.calls.map((c) => c[0] as { url?: string; focused?: boolean }).filter((o) => o.url?.includes("work.html?n="));
  /** The pass window open now, its marker (first tab) and its tabs; undefined when none is open. */
  const passWindow = (): { id: number; marker: number; tabs: number[] } | undefined => {
    const work = b.session.get(WORK_WINDOW_KEY);
    const w = [...b.windows.values()].find((x) => x.id !== userWin && x.id !== work);
    if (!w) return undefined;
    const tabs = [...b.tabs.values()].filter((t) => t.windowId === w.id).map((t) => t.id);
    return { id: w.id, marker: tabs[0]!, tabs };
  };
  /** The id of the n-th tab the reader made with tabs.create (the reads' tabs, in order). */
  const createdTab = async (n: number): Promise<number> => (await (b.chrome.tabs.create.mock.results[n]!.value as Promise<{ id: number }>)).id;

  it("an HTTPS-First block is passed once, and the read returns the page with warningPassed https_first", async () => {
    b.web.set(HTTP, { httpsFirst: true, html: HTTP_HTML, title: "Plain" });
    link.assist = daemonPasses;
    const a = await readNow("r1", { url: HTTP });
    expect(a).toMatchObject({ id: "r1", ok: true, result: { final_url: HTTP, kind: "html", html: HTTP_HTML, title: "Plain", warningPassed: { kind: "https_first" } } });
    // Two asks of one pass: the first only proves the work window, the second presses with the dialog showing.
    const ask = { id: "r1", op: "assist", kind: "https_first", title: "plain.example.com", host: "plain.example.com", redirects: [], wait_ms: expect.any(Number), nonce: expect.stringMatching(/^[0-9a-f]{24}$/) };
    expect(assists()).toEqual([{ ...ask, prove: true }, { ...ask, retry: true }]);
    expect(assists()[1]!.nonce).toBe(assists()[0]!.nonce);
    // The daemon is told how long the answer is waited for: within ASSIST_WAIT_MS and the read's time.
    expect(assists()[0]!.wait_ms).toBeLessThanOrEqual(20_000);
    // The pass ran in a window of its own, unfocused, made with its marker (the pass's nonce) and the read's tab moved in:
    // its marker was shown for the proof, then the read's tab, whose warning was loaded again there. It closed after.
    expect(passWindowCalls()).toEqual([expect.objectContaining({ url: `${EXTENSION_BASE}work.html?n=${assists()[0]!.nonce}`, focused: false })]);
    const readTab = await createdTab(0);
    expect(b.chrome.tabs.move).toHaveBeenCalledWith(readTab, expect.objectContaining({ windowId: expect.any(Number) }));
    const activated = b.chrome.tabs.update.mock.calls.filter((c) => (c[1] as { active?: boolean }).active).map((c) => c[0]);
    expect(activated).toHaveLength(2);
    expect(activated[1]).toBe(readTab);
    expect(b.tabs.has(activated[0] as number)).toBe(false);   // the marker closed with its window
    expect(passWindow()).toBeUndefined();
    expect(workTabs()).toHaveLength(0);
  });

  it("passes never overlap: a read that leaves the line while waiting for its turn does not let the next one start early", async () => {
    const urls = ["https://a.example.org/x", "https://b.example.org/x", "https://c.example.org/x"];
    for (const u of urls) b.web.set(u, { certError: "net::ERR_CERT_DATE_INVALID", html: HTML, title: "A" });
    const asked: Msg[] = [];
    link.assist = (m) => { asked.push(m); return undefined; };   // answered by hand below
    read("ta", { url: urls[0]! }); read("tb", { url: urls[1]! }); read("tc", { url: urls[2]! });
    await runUntil(() => asked.length >= 1, 10_000);
    const first = asked[0]!;
    const waiting = ["ta", "tb", "tc"].filter((id) => id !== first.id);
    reader.handle({ id: "cancel-1", op: "cancel", target: waiting[0]! });   // leaves the line while the first pass runs
    await runUntil(() => false, 3_000);
    expect(asked).toHaveLength(1);   // the third waits for the first pass, not for the one that left
    b.passWarning(first.host as string);
    reader.handle({ id: first.id, op: "assist_done", ok: true });
    await runUntil(() => asked.length >= 2, 10_000);
    expect(asked.map((m) => m.id)).toEqual([first.id, waiting[1]]);
  });

  it("another read's tab is opened only after a running pass ends, so the pass's tab stays the active one", async () => {
    b.web.set(CERT, { certError: "net::ERR_CERT_DATE_INVALID", html: HTML, title: "A" });
    const asked: Msg[] = [];
    link.assist = (m) => { asked.push(m); return undefined; };   // answered by hand below
    read("r1", { url: CERT });
    await runUntil(() => asked.length >= 1, 10_000);
    const passTab = [...b.tabs.values()].find((t) => t.url === CERT)!;
    expect(passTab.active).toBe(true);
    const created = b.chrome.tabs.create.mock.calls.length;
    read("r2");
    await runUntil(() => false, 3_000);
    // r2 waits: no new tab in the work window while the daemon looks for the pass's tab.
    expect(b.chrome.tabs.create.mock.calls.length).toBe(created);
    expect(passTab.active).toBe(true);
    b.passWarning(asked[0]!.host as string);
    reader.handle({ id: "r1", op: "assist_done", ok: true });
    await runUntil(() => answered("r1")() && answered("r2")(), 30_000);
    expect(answerOf("r1")).toMatchObject({ ok: true, result: { warningPassed: { kind: "certificate" } } });
    expect(answerOf("r2")).toMatchObject({ ok: true, result: { html: HTML } });
    expect(b.chrome.tabs.create.mock.calls.length).toBe(created + 1);
    // The wait is a stage of its own (pass_hold, "hold" in the stage list) before navigate; a read with no pass running has none.
    const stages = (answerOf("r2") as { result: { stages: { stage: string; ms: number }[] } }).result.stages;
    expect(stages.map((x) => x.stage).slice(0, 2)).toEqual(["pass_hold", "navigate"]);
    expect(stages[0]!.ms).toBeGreaterThanOrEqual(3_000);
    expect((answerOf("r1") as { result: { stages: { stage: string }[] } }).result.stages.map((x) => x.stage)).not.toContain("pass_hold");
    expect(stagesText([{ stage: "pass_hold", ms: 3_200 }])).toBe("hold 3.2 s");
  });

  it("a pass that runs on longer than PASS_HOLD_MAX_MS holds another read's tab for that long at most", async () => {
    b.web.set(HTTP, { httpsFirst: true, html: HTTP_HTML, title: "Plain" });
    // The first ask is answered NO_DIALOG late, and the second never: the pass holds the work window for over 35 s.
    link.assist = (m) => {
      if (!m.retry) setTimeout(() => reader.handle({ id: m.id, op: "assist_done", ok: false, why: NO_DIALOG }), 15_000);
      return undefined;
    };
    read("ta", { url: HTTP, timeout_ms: 120_000 });
    await runUntil(() => assists().length >= 1, 10_000);
    const created = b.chrome.tabs.create.mock.calls.length;
    const started = Date.now();
    read("r2");
    await runUntil(() => b.chrome.tabs.create.mock.calls.length > created, 60_000);
    const held = Date.now() - started;
    expect(assists()).toHaveLength(2);   // the pass's second ask was still waiting when r2's tab opened
    expect(held).toBeGreaterThanOrEqual(PASS_HOLD_MAX_MS - 100);
    expect(held).toBeLessThanOrEqual(PASS_HOLD_MAX_MS + 100);
    await runUntil(answered("r2"), 60_000);
    expect(answerOf("r2")).toMatchObject({ ok: true });
  });

  it("a read's new tab whose creation began before a pass started is made before the pass shows its tab, never during it", async () => {
    b.web.set(HTTP, { httpsFirst: true, html: HTTP_HTML, title: "Plain" });
    const workActive = (): number | undefined => { const w = passWindow(); return [...b.tabs.values()].find((t) => t.windowId === w?.id && t.active)?.id; };
    const seen: (number | undefined)[] = [];
    // Each ask takes the daemon 3 s; the active tab is looked at when it starts and when it ends.
    link.assist = (m) => { seen.push(workActive()); setTimeout(() => { seen.push(workActive()); reader.handle({ id: m.id, op: "assist_done", ...daemonPasses(m) }); }, 3_000); return undefined; };
    // r2's tab is asked for together with r1's, before r1's pass starts, and the browser takes 4.5 s to make it (a busy browser).
    const create = b.chrome.tabs.create.getMockImplementation()!;
    let calls = 0;
    b.chrome.tabs.create.mockImplementation(async (o) => { if (++calls === 2) await new Promise((r) => setTimeout(r, 4_500)); return create(o); });
    const OTHER = "https://other.example.net/p";
    b.web.set(OTHER, { html: HTML, title: "Other", loadMs: 8_000 });   // its tab stays open through r1's pass
    read("r1", { url: HTTP });
    read("r2", { url: OTHER, timeout_ms: 60_000 });
    await runUntil(() => answered("r1")() && answered("r2")(), 60_000);
    expect(answerOf("r1")).toMatchObject({ ok: true, result: { warningPassed: { kind: "https_first" } } });
    expect(answerOf("r2")).toMatchObject({ ok: true });
    // While the daemon looked (from each ask until its answer), the pass window's active tab was the pass's: its marker
    // for the proof, the read's tab for the press. r2's late tab opened in the work window.
    const readTab = await createdTab(0);
    expect(seen[0]).toBeDefined();
    expect(seen).toEqual([seen[0], seen[0], readTab, readTab]);
    expect(seen[0]).not.toBe(readTab);
  });

  it("a tab that becomes active in the pass window and is not the pass's is put back at once, and counted; the work window is left alone", async () => {
    const OTHER = "https://other.example.net/p";
    b.web.set(OTHER, { html: HTML, title: "Other", loadMs: 60_000 });   // still loading while r1's warning is passed
    b.web.set(HTTP, { httpsFirst: true, html: HTTP_HTML, title: "Plain" });
    const asked: Msg[] = [];
    link.assist = (m) => { asked.push(m); return undefined; };   // answered by hand below
    read("r2", { url: OTHER, timeout_ms: 120_000 });
    await runUntil(() => workTabs().some((t) => t.url === OTHER), 10_000);
    read("r1", { url: HTTP });
    await runUntil(() => asked.length >= 1, 10_000);
    const pw = passWindow()!;
    const readTab = await createdTab(1);
    const otherTab = [...b.tabs.values()].find((t) => t.url === OTHER)!;
    expect(asked[0]).toMatchObject({ prove: true });
    expect(pw.tabs).toEqual([pw.marker, readTab]);
    expect(b.tabs.get(pw.marker)!.active).toBe(true);
    // A popup of r2's page opens in the work window: the pass window is not touched, nothing is put back.
    const pop = b.openPopup(otherTab.id, "https://pop.example.net/");
    await runUntil(() => false, 200);
    expect(b.tabs.get(pop.id)!.active).toBe(true);
    expect(b.tabs.get(pw.marker)!.active).toBe(true);
    // A tab dragged into the pass window and selected there: the marker is put back at once.
    b.moveTab(otherTab.id, pw.id);
    b.selectTab(otherTab.id);
    await runUntil(() => false, 200);
    expect(b.tabs.get(pw.marker)!.active).toBe(true);
    b.moveTab(otherTab.id, b.session.get(WORK_WINDOW_KEY) as number);
    reader.handle({ id: "r1", op: "assist_done", ok: false, why: NO_DIALOG });
    await runUntil(() => asked.length >= 2, 10_000);
    expect(b.tabs.get(readTab)!.active).toBe(true);
    b.passWarning(asked[1]!.host as string);
    reader.handle({ id: "r1", op: "assist_done", ok: true });
    await runUntil(answered("r1"), 30_000);
    expect(answerOf("r1")).toMatchObject({ ok: true, result: { warningPassed: { kind: "https_first" } } });
    expect(link.sent.filter((m) => m.op === "assist_note")).toEqual([{ id: "r1", op: "assist_note", put_back: 1 }]);
    expect(passWindow()).toBeUndefined();
  });

  it("no read focuses a window: the work and pass windows are made unfocused, and no read path focuses one", async () => {
    b.web.set(HTTP, { httpsFirst: true, html: HTTP_HTML });
    b.web.set(CERT, { certError: "net::ERR_CERT_DATE_INVALID", html: HTML });
    link.assist = daemonPasses;
    await readNow("r1", { url: HTTP });
    await readNow("r2", { url: CERT });
    await readNow("r3");
    const creates = b.chrome.windows.create.mock.calls.map((c) => c[0] as { focused?: boolean; url?: string });
    expect(creates.length).toBeGreaterThanOrEqual(3);   // the work window and a pass window per pass
    expect(creates.every((o) => o.focused === false)).toBe(true);
    expect(b.chrome.windows.update.mock.calls.filter((c) => (c[1] as { focused?: boolean }).focused === true)).toEqual([]);
    expect(b.windows.get(userWin)!.focused).toBe(true);
  });

  it("warning_pass skip: neither warning is passed, the read fails not final (the dedicated window reads next), Safe Browsing stays final", async () => {
    b.web.set(HTTP, { httpsFirst: true, html: HTTP_HTML });
    b.web.set(CERT, { certError: "net::ERR_CERT_DATE_INVALID", html: HTML });
    link.assist = daemonPasses;
    expect(await readNow("r1", { url: HTTP, warning_pass: "skip" })).toEqual({ id: "r1", ok: false, error: { cause: "upstream_error", message: notPassed(TEXT.httpsFirst, PASS_WHY.leftToWindow) } });
    expect(await readNow("r2", { url: CERT, warning_pass: "skip" })).toEqual({ id: "r2", ok: false, error: { cause: "upstream_error", message: notPassed(certWarned("expired"), PASS_WHY.leftToWindow) } });
    expect(PASS_WHY.leftToWindow).toBe("left to the dedicated window (the site is not a signed-in one)");
    b.web.set("http://danger.example.com/a", { blockedByBrowser: { title: "Security error" } });
    expect(await readNow("r3", { url: "http://danger.example.com/a", warning_pass: "skip" })).toEqual({ id: "r3", ok: false, error: { cause: "blocked_by_policy", message: TEXT.dangerous, final: true } });
    expect(assists()).toEqual([]);
    expect(passWindowCalls()).toEqual([]);
    // "allow" (or no field, an older daemon) passes as before.
    b.web.set("http://ok.example.com/a", { httpsFirst: true, html: HTTP_HTML });
    expect(await readNow("r4", { url: "http://ok.example.com/a", warning_pass: "allow" })).toMatchObject({ ok: true, result: { warningPassed: { kind: "https_first" } } });
  });

  it("a press that takes effect after the daemon answered not passed (a busy browser) counts once the page commits", async () => {
    b.web.set(HTTP, { httpsFirst: true, html: HTTP_HTML, title: "Plain" });
    // The daemon pressed, but did not see it work in time (pressed: true); the page loads a little later.
    link.assist = (m) => {
      if (m.prove) return proved();
      setTimeout(() => b.passWarning(m.host as string), 300);
      return { ok: false, why: "the warning's buttons were not found", pressed: true } as { ok: boolean; why: string };
    };
    const a = await readNow("r1", { url: HTTP });
    expect(a).toMatchObject({ id: "r1", ok: true, result: { final_url: HTTP, html: HTTP_HTML, warningPassed: { kind: "https_first" } } });
    expect(assists()).toHaveLength(2);
    // Without the press and without a navigation it is not waited for (next test); with a navigation already begun it is.
    b.web.set("http://late.example.com/a", { httpsFirst: true, html: HTTP_HTML, title: "Plain" });
    link.assist = (m) => {
      if (m.prove) return proved();
      b.passWarning(m.host as string);   // the page starts loading before the answer comes
      setTimeout(() => reader.handle({ id: m.id, op: "assist_done", ok: false, why: "the warning's buttons were not found" }), 200);
      return undefined;
    };
    expect(await readNow("r2", { url: "http://late.example.com/a" })).toMatchObject({ ok: true, result: { warningPassed: { kind: "https_first" } } });
  });

  it("not passed and no navigation after the ask: the read fails at once with the daemon's cause (no wait for a load)", async () => {
    b.web.set(HTTP, { httpsFirst: true, html: HTTP_HTML });
    let answeredAt = 0;
    link.assist = () => { answeredAt = Date.now(); return { ok: false, why: "the warning's buttons were not found" }; };
    const a = await readNow("r1", { url: HTTP });
    expect(a).toEqual({ id: "r1", ok: false, error: { cause: "upstream_error", message: notPassed(TEXT.httpsFirst, "the warning's buttons were not found") } });
    expect(Date.now() - answeredAt).toBeLessThan(1_000);
  });

  it("Safe Browsing's answer stays final even when the tab navigates after it", async () => {
    b.web.set(HTTP, { httpsFirst: true, html: HTTP_HTML });
    link.assist = (m) => { setTimeout(() => b.passWarning(m.host as string), 100); return { ok: false, why: DANGER }; };
    expect(await readNow("r1", { url: HTTP })).toEqual({ id: "r1", ok: false, error: { cause: "blocked_by_policy", message: TEXT.dangerous, final: true } });
  });

  it("a popup whose page the browser blocks is closed at once (popups are never read, their warnings never passed)", async () => {
    const OTHER = "https://other.example.net/p";
    b.web.set(OTHER, { html: HTML, title: "Other", loadMs: 3_000 });
    b.web.set("http://popup-only.example.net/", { httpsFirst: true, html: HTTP_HTML });
    read("r1", { url: OTHER });
    await runUntil(() => workTabs().some((t) => t.url === OTHER), 10_000);
    const otherTab = [...b.tabs.values()].find((t) => t.url === OTHER)!;
    const pop = b.openPopup(otherTab.id, "http://popup-only.example.net/");
    await runUntil(() => !b.tabs.has(pop.id), 5_000);
    expect(b.tabs.has(pop.id)).toBe(false);
    await runUntil(answered("r1"), 30_000);
    expect(answerOf("r1")).toMatchObject({ ok: true });
    expect(assists()).toEqual([]);
  });

  it("an HTTPS-First read's tab waits for its pass at about:blank; in its turn its warning is loaded again there, active", async () => {
    const OTHER = "http://second.example.com/a";
    b.web.set(HTTP, { httpsFirst: true, html: HTTP_HTML, title: "Plain" });
    b.web.set(OTHER, { httpsFirst: true, html: HTTP_HTML, title: "Plain" });
    const asked: Msg[] = [];
    link.assist = (m) => { asked.push(m); return undefined; };   // answered by hand below
    read("r1", { url: HTTP });
    read("r2", { url: OTHER });
    await runUntil(() => asked.length >= 1, 10_000);
    const tabOf = async (i: number): Promise<number> => (await (b.chrome.tabs.create.mock.results[i]!.value as Promise<{ id: number }>)).id;
    const [t1, t2] = asked[0]!.id === "r1" ? [await tabOf(0), await tabOf(1)] : [await tabOf(1), await tabOf(0)];
    const url1 = `http://${asked[0]!.host}/a`;
    // While the window is proven, both reads' tabs wait at about:blank: no warning, so no dialog in the window's UI.
    expect(asked[0]).toMatchObject({ prove: true });
    for (const t of [t1, t2]) expect(b.tabs.get(t)).toMatchObject({ url: "about:blank", error: false });
    reader.handle({ id: asked[0]!.id, op: "assist_done", ok: false, why: NO_DIALOG });
    // Then the pass's own tab is made active and its warning loaded again; the other read still waits, parked.
    await runUntil(() => asked.length >= 2, 10_000);
    expect(asked[1]).toMatchObject({ id: asked[0]!.id, retry: true });
    expect(b.tabs.get(t1)).toMatchObject({ active: true, error: true });
    expect(b.chrome.tabs.update.mock.calls.filter((c) => c[0] === t1).map((c) => (c[1] as { url?: string }).url).filter(Boolean)).toEqual([url1, "about:blank", url1]);
    expect(b.tabs.get(t2)).toMatchObject({ url: "about:blank", error: false });
    b.passWarning(asked[1]!.host as string);
    reader.handle({ id: asked[1]!.id, op: "assist_done", ok: true });
    // The second read's pass comes next, the same way.
    await runUntil(() => asked.length >= 3, 30_000);
    reader.handle({ id: asked[2]!.id, op: "assist_done", ok: false, why: NO_DIALOG });
    await runUntil(() => asked.length >= 4, 30_000);
    b.passWarning(asked[3]!.host as string);
    reader.handle({ id: asked[3]!.id, op: "assist_done", ok: true });
    await runUntil(() => answered("r1")() && answered("r2")(), 30_000);
    expect(answerOf("r1")).toMatchObject({ ok: true, result: { warningPassed: { kind: "https_first" } } });
    expect(answerOf("r2")).toMatchObject({ ok: true, result: { warningPassed: { kind: "https_first" } } });
  });

  it("the parked tab's page loads when it is loaded again (Chrome let it through meanwhile): the read goes on, no press", async () => {
    b.web.set(HTTP, { httpsFirst: true, html: HTTP_HTML, title: "Plain" });
    link.assist = daemonPasses;
    // The host is let through while the tab is parked.
    const update = b.chrome.tabs.update.getMockImplementation()!;
    b.chrome.tabs.update.mockImplementation(async (id, o) => { if ((o as { url?: string }).url === "about:blank") b.passed.add("plain.example.com"); return update(id, o); });
    const a = await readNow("r1", { url: HTTP });
    expect(a).toMatchObject({ ok: true, result: { final_url: HTTP, html: HTTP_HTML } });
    // The window was proven, then the page loaded: nothing was pressed, so the read does not say a warning was passed,
    // and the daemon's log gets a line of its own.
    expect(assists()).toEqual([expect.objectContaining({ prove: true })]);
    expect((a as { result: Record<string, unknown> }).result.warningPassed).toBeUndefined();
    expect(link.sent.filter((m) => m.op === "assist_note")).toEqual([{ id: "r1", op: "assist_note", put_back: 0, loaded: true }]);
  });

  it("right before a press the pass window must hold only its marker and the read's tab: otherwise nothing is pressed (noDialog)", async () => {
    b.web.set(HTTP, { httpsFirst: true, html: HTTP_HTML, title: "Plain" });
    link.assist = (m) => {
      if (!m.prove) return daemonPasses(m);
      // While the window is proven, a third tab lands in the pass window (the user dragged one in).
      const extra = b.chrome.tabs.create({ windowId: passWindow()!.id, url: "about:blank", active: false });
      void extra;
      return proved();
    };
    const a = await readNow("r1", { url: HTTP });
    expect(a).toEqual({ id: "r1", ok: false, error: { cause: "upstream_error", message: notPassed(TEXT.httpsFirst, PASS_WHY.noDialog) } });
    expect(assists().map((m) => (m.prove ? "prove" : "press"))).toEqual(["prove"]);
    // The user's tab is never closed: only the marker goes, and the window stays theirs (no pass window any more).
    const left = passWindow()!;
    expect(left.tabs).toHaveLength(1);
    expect(b.tabs.get(left.tabs[0]!)!.url).toBe("about:blank");
    expect(b.session.get(PASS_WINDOWS_KEY)).toEqual([]);
  });

  it("a read that ends while its pass window is being made still gets that window closed, and it is never the user's window", async () => {
    b.web.set(HTTP, { httpsFirst: true, html: HTTP_HTML });
    link.assist = daemonPasses;
    const create = b.chrome.windows.create.getMockImplementation()!;
    let made: number | undefined;
    // The pass window takes the browser 2 s to make; the read is cancelled meanwhile.
    b.chrome.windows.create.mockImplementation(async (o) => {
      if (!(o as { url?: string }).url?.includes("?n=")) return create(o);
      await new Promise((r) => setTimeout(r, 2_000));
      const w = await create(o);
      made = w.id;
      return w;
    });
    read("r1", { url: HTTP });
    await runUntil(() => b.chrome.windows.create.mock.calls.some((c) => (c[0] as { url?: string }).url?.includes("?n=")), 10_000);
    // An open while the window is being made goes to the user's window.
    b.windows.get(userWin)!.focused = false;
    reader.handle({ id: "c1", op: "cancel", target: "r1" });
    reader.handle({ id: "o1", op: "open", url: "https://open.example.net/" });
    await runUntil(() => made !== undefined && !b.windows.has(made), 10_000);
    expect(made).toBeDefined();
    expect(b.windows.has(made!)).toBe(false);
    expect(b.session.get(PASS_WINDOWS_KEY)).toEqual([]);
    expect([...b.tabs.values()].find((t) => t.url === "https://open.example.net/")?.windowId).toBe(userWin);
  });

  it("a read that ends while the pass window's marker is awaited still gets that window closed", async () => {
    b.web.set(HTTP, { httpsFirst: true, html: HTTP_HTML });
    b.world.workTitle = false;   // the marker never shows: the pass waits MARKER_WAIT_MS for it
    link.assist = daemonPasses;
    read("r1", { url: HTTP });
    await runUntil(() => passWindow() !== undefined, 10_000);
    const pw = passWindow()!;
    expect(b.session.get(PASS_WINDOWS_KEY)).toEqual([pw.id]);   // recorded before the wait
    reader.handle({ id: "c1", op: "cancel", target: "r1" });
    await runUntil(() => !b.windows.has(pw.id), 10_000);
    expect(b.windows.has(pw.id)).toBe(false);
    expect(b.session.get(PASS_WINDOWS_KEY)).toEqual([]);
  });

  it("without a work window to go back to, the read's tab stays in the pass window and closes with the read (no new window for it)", async () => {
    b.web.set(HTTP, { httpsFirst: true, html: HTTP_HTML, title: "Plain" });
    let windowsBefore = 0;
    link.assist = (m) => {
      if (m.prove) {
        b.closeWindow(b.session.get(WORK_WINDOW_KEY) as number);   // the user closed the work window during the pass
        windowsBefore = b.chrome.windows.create.mock.calls.length;
        return proved();
      }
      return daemonPasses(m);
    };
    const a = await readNow("r1", { url: HTTP });
    expect(a).toMatchObject({ ok: true, result: { warningPassed: { kind: "https_first" } } });
    expect(b.chrome.windows.create.mock.calls.length).toBe(windowsBefore);   // no work window made just to take the tab back
    expect([...b.windows.keys()]).toEqual([userWin]);   // the read's tab closed with the read, and its window with it
  });

  it("a leftover pass window after a service worker restart: only the extension's marker pages are closed; a window with another tab stays", async () => {
    const w1 = await b.chrome.windows.create({ focused: false, url: `${EXTENSION_BASE}work.html?n=00112233445566778899aabb` });
    const w2 = await b.chrome.windows.create({ focused: false, url: `${EXTENSION_BASE}work.html?n=ffeeddccbbaa998877665544` });
    const userTab = await b.chrome.tabs.create({ windowId: w2.id, url: "https://mine.example.net/", active: false });
    b.session.set(PASS_WINDOWS_KEY, [w1.id, w2.id]);
    await new Reader(link).restore();
    expect(b.windows.has(w1.id)).toBe(false);
    expect(b.windows.has(w2.id)).toBe(true);
    expect([...b.tabs.values()].filter((t) => t.windowId === w2.id).map((t) => t.id)).toEqual([userTab.id]);
    expect(b.session.has(PASS_WINDOWS_KEY)).toBe(false);
  });

  it("right before a press no popup of the read may show a block: otherwise nothing is pressed", async () => {
    b.web.set(HTTP, { httpsFirst: true, html: HTTP_HTML, title: "Plain" });
    link.assist = (m) => {
      if (!m.prove) return daemonPasses(m);
      // A popup of the read's tab (opened before its block) is blocked by the browser now, and its close is slow.
      const remove = b.chrome.tabs.remove.getMockImplementation()!;
      b.chrome.tabs.remove.mockImplementationOnce(async (id) => { await new Promise((r) => setTimeout(r, 10_000)); return remove(id); });
      const readTab = [...b.tabs.values()].find((t) => t.windowId === passWindow()!.id && t.id !== passWindow()!.marker)!;
      b.web.set("http://blocked-popup.example.net/", { httpsFirst: true, html: HTTP_HTML });
      b.openPopup(readTab.id, "http://blocked-popup.example.net/");
      return proved();
    };
    const a = await readNow("r1", { url: HTTP });
    expect(a).toEqual({ id: "r1", ok: false, error: { cause: "upstream_error", message: notPassed(TEXT.httpsFirst, PASS_WHY.noDialog) } });
    expect(assists().filter((m) => !m.prove)).toEqual([]);
  });

  it("a tab that could not be seen at about:blank is not passed: the read fails as noPark", async () => {
    b.web.set(HTTP, { httpsFirst: true, html: HTTP_HTML, title: "Plain" });
    link.assist = daemonPasses;
    const update = b.chrome.tabs.update.getMockImplementation()!;
    b.chrome.tabs.update.mockImplementation(async (id, o) => ((o as { url?: string }).url === "about:blank" ? b.chrome.tabs.get(id) : update(id, o)));
    const a = await readNow("r1", { url: HTTP });
    expect(a).toEqual({ id: "r1", ok: false, error: { cause: "upstream_error", message: notPassed(TEXT.httpsFirst, PASS_WHY.noPark) } });
    expect(assists()).toEqual([]);
    expect(passWindowCalls()).toEqual([]);
  });

  it("a press that was made but not seen to work is never made again: no reload, no second press, the page is waited for", async () => {
    b.web.set(HTTP, { httpsFirst: true, html: HTTP_HTML, title: "Plain" });
    link.assist = (m) => (m.prove ? proved() : { ok: false, why: "the warning's buttons were not found", pressed: true } as { ok: boolean; why: string });
    const a = await readNow("r1", { url: HTTP });
    expect(a).toEqual({ id: "r1", ok: false, error: { cause: "upstream_error", message: notPassed(TEXT.httpsFirst, "the warning's buttons were not found") } });
    expect(assists().map((m) => (m.prove ? "prove" : "press"))).toEqual(["prove", "press"]);
    expect(b.chrome.tabs.reload).not.toHaveBeenCalled();
  });

  it("the read's tab dragged out of the pass window into the user's window is never activated there", async () => {
    b.web.set(HTTP, { httpsFirst: true, html: HTTP_HTML, title: "Plain" });
    let readTab = 0;
    link.assist = (m) => {
      if (!m.prove) return daemonPasses(m);
      readTab = [...b.tabs.values()].find((t) => t.windowId === passWindow()!.id && t.id !== passWindow()!.marker)!.id;
      b.moveTab(readTab, userWin);   // the user drags it out while the window is proven
      return proved();
    };
    const before = b.chrome.tabs.update.mock.calls.length;
    await readNow("r1", { url: HTTP });
    const activatedLater = b.chrome.tabs.update.mock.calls.slice(before).filter((c) => (c[1] as { active?: boolean }).active).map((c) => c[0]);
    expect(activatedLater).not.toContain(readTab);
    expect(b.windows.get(userWin)!.focused).toBe(true);
  });

  it("the pass window is no window of the user's: an open during a pass goes to the user's window", async () => {
    b.web.set(HTTP, { httpsFirst: true, html: HTTP_HTML, title: "Plain" });
    let opened = false;
    link.assist = (m) => {
      if (m.prove && !opened) { opened = true; b.windows.get(userWin)!.focused = false; b.windows.get(passWindow()!.id)!.focused = true; reader.handle({ id: "o1", op: "open", url: "https://open.example.net/" }); }
      return daemonPasses(m);
    };
    await readNow("r1", { url: HTTP });
    const tab = [...b.tabs.values()].find((t) => t.url === "https://open.example.net/");
    expect(tab?.windowId).toBe(userWin);
  });

  it("the read's tab is made active for its warning to load again, also when another read's tab took its place", async () => {
    b.web.set(HTTP, { httpsFirst: true, html: HTTP_HTML, title: "Plain" });
    const OTHER = "https://other.example.net/p";
    b.web.set(OTHER, { html: HTML, title: "Other", loadMs: 60_000 });
    const asked: Msg[] = [];
    link.assist = (m) => { asked.push(m); return m.prove ? proved() : undefined; };
    // r1's tab is made, then r2's (active): r1's tab is in the background when its warning shows.
    read("r1", { url: HTTP });
    read("r2", { url: OTHER, timeout_ms: 120_000 });
    await runUntil(() => asked.length >= 2, 10_000);
    const readTab = await createdTab(0);
    const pw = passWindow()!;
    const activated = b.chrome.tabs.update.mock.calls.filter((c) => (c[1] as { active?: boolean }).active).map((c) => c[0]);
    expect(activated).toEqual([pw.marker, readTab]);
    expect(b.tabs.get(readTab)).toMatchObject({ active: true, error: true, windowId: pw.id });
  });

  it("an expired-certificate error is passed, with warningPassed certificate/expired", async () => {
    b.web.set(CERT, { certError: "net::ERR_CERT_DATE_INVALID", html: HTML, title: "A" });
    link.assist = daemonPasses;
    const a = await readNow("r1", { url: CERT });
    expect(a).toMatchObject({ id: "r1", ok: true, result: { final_url: CERT, html: HTML, warningPassed: { kind: "certificate", cert: "expired" } } });
    expect(assists()).toEqual([{ id: "r1", op: "assist", kind: "certificate", title: "Privacy error", host: "shop.example.org", redirects: [], wait_ms: expect.any(Number), nonce: expect.stringMatching(/^[0-9a-f]{24}$/) }]);
    // A certificate warning is a page: the read's own tab is made the active one.
    const first = b.session.get(WORK_TAB_KEY) as number;
    const activated = b.chrome.tabs.update.mock.calls.filter((c) => (c[1] as { active?: boolean }).active).map((c) => c[0]);
    expect(activated).toHaveLength(1);
    expect(activated[0]).not.toBe(first);
  });

  for (const [error, cert] of [["net::ERR_CERT_COMMON_NAME_INVALID", "name_mismatch"], ["net::ERR_CERT_AUTHORITY_INVALID", "untrusted"]] as const) {
    it(`${error} is passed as ${cert}, also with the Korean title`, async () => {
      b.web.set(CERT, { certError: error, certTitle: "개인 정보 보호 오류", html: HTML, title: "A" });
      link.assist = daemonPasses;
      const a = await readNow("r1", { url: CERT });
      expect(a).toMatchObject({ ok: true, result: { warningPassed: { kind: "certificate", cert } } });
      expect(assists()).toEqual([expect.objectContaining({ kind: "certificate", title: "개인 정보 보호 오류" })]);
    });
  }

  it("a Safe Browsing-like error (Task 1's code with its title) is not passed and fails, final", async () => {
    link.assist = daemonPasses;
    for (const [id, title] of [["r1", "Security error"], ["r2", "보안 오류"]] as const) {
      b.web.set(HTTP, { blockedByBrowser: { title } });
      const a = await readNow(id, { url: HTTP });
      expect(a).toEqual({ id, ok: false, error: { cause: "blocked_by_policy", message: TEXT.dangerous, final: true } });
    }
    expect(assists()).toEqual([]);
  });

  it("a certificate error that is never passed (revoked, pinning) asks for no pass", async () => {
    link.assist = daemonPasses;
    b.web.set(CERT, { certError: "net::ERR_CERT_REVOKED" });
    const a = await readNow("r1", { url: CERT });
    expect(a).toEqual({ id: "r1", ok: false, error: { cause: "unreachable", message: "the page did not load (net::ERR_CERT_REVOKED)" } });
    expect(assists()).toEqual([]);
  });

  it("a pass that does not work (the warning shows again) does not loop: final for HTTPS-First, the sentence for a certificate", async () => {
    b.web.set(HTTP, { httpsFirst: true, html: HTTP_HTML });
    // The daemon says it pressed, but Chrome did not take it: the tab loads its address again and warns again.
    link.assist = (m) => {
      if (m.prove) return proved();
      const t = [...b.tabs.values()].find((x) => x.error && x.url.includes(m.host)); if (t) void b.chrome.tabs.update(t.id, { url: t.url }); return { ok: true };
    };
    // A block of the same host after its HTTPS-First pass is not that warning again: final, though its title is the host's.
    const a = await readNow("r1", { url: HTTP });
    expect(a).toEqual({ id: "r1", ok: false, error: { cause: "blocked_by_policy", message: TEXT.blockedByChrome, final: true } });
    expect(assists()).toHaveLength(2);
    b.web.set(CERT, { certError: "net::ERR_CERT_AUTHORITY_INVALID" });
    const c = await readNow("r2", { url: CERT });
    expect(c).toEqual({ id: "r2", ok: false, error: { cause: "upstream_error", message: notPassed(certWarned("untrusted"), PASS_WHY.again) } });
    expect(assists()).toHaveLength(3);
  });

  it("a JavaScript navigation of the page to a third http host is not passed (the page cannot steer a pass)", async () => {
    b.web.set(PAGE, { html: HTML, title: "A", then: { url: "http://third.example.net/x", afterMs: 100 } });
    b.web.set("http://third.example.net/x", { httpsFirst: true, html: HTTP_HTML });
    link.assist = daemonPasses;
    const a = await readNow("r1");
    expect(a).toEqual({ id: "r1", ok: false, error: { cause: "upstream_error", message: notPassed(TEXT.httpsFirst, PASS_WHY.otherSite) } });
    expect(assists()).toEqual([]);
    expect(b.passed.size).toBe(0);
  });

  it("a JavaScript navigation to a third host's certificate warning is not passed either", async () => {
    b.web.set(PAGE, { html: HTML, title: "A", then: { url: "https://third.example.net/x", afterMs: 100 } });
    b.web.set("https://third.example.net/x", { certError: "net::ERR_CERT_DATE_INVALID", html: HTML });
    link.assist = daemonPasses;
    const a = await readNow("r1");
    expect(a).toEqual({ id: "r1", ok: false, error: { cause: "upstream_error", message: notPassed(certWarned("expired"), PASS_WHY.otherSite) } });
    expect(assists()).toEqual([]);
  });

  it("a server redirect of the read to an http host is passed, and the daemon is told that host is a redirect's", async () => {
    b.web.set(PAGE, { redirect: HTTP });
    b.web.set(HTTP, { httpsFirst: true, html: HTTP_HTML, title: "Plain" });
    link.assist = daemonPasses;
    const a = await readNow("r1");
    expect(a).toMatchObject({ id: "r1", ok: true, result: { final_url: HTTP, html: HTTP_HTML, warningPassed: { kind: "https_first" } } });
    const ask = { kind: "https_first", host: "plain.example.com", redirects: ["plain.example.com"] };
    expect(assists()).toEqual([expect.objectContaining({ ...ask, prove: true }), expect.objectContaining({ ...ask, retry: true })]);
  });

  it("a server redirect of the read to a host with a certificate warning is passed", async () => {
    b.web.set(PAGE, { redirect: CERT });
    b.web.set(CERT, { certError: "net::ERR_CERT_AUTHORITY_INVALID", html: HTML, title: "A" });
    link.assist = daemonPasses;
    const a = await readNow("r1");
    expect(a).toMatchObject({ id: "r1", ok: true, result: { final_url: CERT, warningPassed: { kind: "certificate", cert: "untrusted" } } });
    expect(assists()).toEqual([expect.objectContaining({ kind: "certificate", host: "shop.example.org", redirects: ["shop.example.org"] })]);
  });

  it("after an HTTPS-First pass, another block of the same host with the host's own title is final (blocked by Chrome)", async () => {
    b.web.set(HTTP, { httpsFirst: true, dangerAfterPass: "plain.example.com", html: HTTP_HTML });
    link.assist = daemonPasses;
    const a = await readNow("r1", { url: HTTP });
    expect(a).toEqual({ id: "r1", ok: false, error: { cause: "blocked_by_policy", message: TEXT.blockedByChrome, final: true } });
    expect(assists()).toHaveLength(2);   // one pass: the proof and the press
  });

  it("the work window's first tab is not the marker any more: a pass works when the user typed an address into it", async () => {
    b.web.set(HTTP, { httpsFirst: true, html: HTTP_HTML });
    link.assist = daemonPasses;
    await readNow("r0", { url: PAGE });
    b.tabs.get(b.session.get(WORK_TAB_KEY) as number)!.url = "https://typed.example.net/";
    const a = await readNow("r1", { url: HTTP });
    expect(a).toMatchObject({ ok: true, result: { warningPassed: { kind: "https_first" } } });
    expect(b.tabs.get(b.session.get(WORK_TAB_KEY) as number)!.url).toBe("https://typed.example.net/");
  });

  it("the pass window's first tab carries the pass's nonce in its title, which the assist names; a new nonce and window for each pass", async () => {
    b.web.set(HTTP, { httpsFirst: true, html: HTTP_HTML });
    const markers: { title?: string; url: string }[] = [];
    link.assist = (m) => { const pw = passWindow()!; const t = b.tabs.get(pw.marker)!; markers.push({ title: t.title, url: t.url }); return daemonPasses(m); };
    await readNow("r1", { url: HTTP });
    const nonce = assists()[0]!.nonce as string;
    expect(markers[0]).toEqual({ title: workWindowTitle(nonce), url: `${EXTENSION_BASE}work.html?n=${nonce}` });
    b.web.set("http://other.example.com/a", { httpsFirst: true, html: HTTP_HTML });
    await readNow("r2", { url: "http://other.example.com/a" });
    expect(assists()[1]!.nonce).toBe(nonce);   // the same pass's press
    expect(assists()[2]!.nonce).not.toBe(nonce);
    expect(passWindowCalls()).toHaveLength(2);
    expect(passWindow()).toBeUndefined();
  });

  it("a work page that does not take the nonce (an older one) marks nothing: no pass is asked for", async () => {
    b.world.workTitle = false;
    b.web.set(HTTP, { httpsFirst: true, html: HTTP_HTML });
    link.assist = daemonPasses;
    const a = await readNow("r1", { url: HTTP });
    expect(a).toEqual({ id: "r1", ok: false, error: { cause: "upstream_error", message: notPassed(TEXT.httpsFirst, PASS_WHY.noMarker) } });
    expect(assists()).toEqual([]);
  });

  it("after the proof the extension loads its parked tab's warning again (a navigation, not a reload) and asks once more (same nonce, same pass)", async () => {
    b.web.set(HTTP, { httpsFirst: true, html: HTTP_HTML, title: "Plain" });
    link.assist = (m) => (m.retry ? daemonPasses(m) : { ok: false, why: NO_DIALOG });
    const a = await readNow("r1", { url: HTTP });
    expect(a).toMatchObject({ id: "r1", ok: true, result: { final_url: HTTP, html: HTTP_HTML, warningPassed: { kind: "https_first" } } });
    expect(assists()).toHaveLength(2);
    expect(assists()[0]).toMatchObject({ prove: true });
    expect(assists()[1]).toMatchObject({ retry: true, nonce: assists()[0]!.nonce });
    expect(assists()[1]!.prove).toBeUndefined();
    expect(b.chrome.tabs.reload).not.toHaveBeenCalled();
  });

  for (const [shown, message] of [["Security error", "dangerous"], ["보안 오류", "dangerous"], ["Some other page", "blockedByChrome"]] as const) {
    it(`the block of the pass's own load of its warning is told apart too: the title "${shown}" is final (${message})`, async () => {
      b.web.set(HTTP, { httpsFirst: true, html: HTTP_HTML });
      link.assist = (m) => {
        if (m.retry) return daemonPasses(m);
        // The load the extension makes next shows another warning page.
        b.web.set(HTTP, { blockedByBrowser: { title: shown } });
        return { ok: false, why: NO_DIALOG };
      };
      const a = await readNow("r1", { url: HTTP });
      expect(a).toEqual({ id: "r1", ok: false, error: { cause: "blocked_by_policy", message: TEXT[message], final: true } });
      expect(assists()).toHaveLength(1);   // the proof; no press
    });
  }

  it("no dialog at the press, nor after the reload: the read fails with the sentence, and there is no fourth ask", async () => {
    b.web.set(HTTP, { httpsFirst: true, html: HTTP_HTML });
    link.assist = () => ({ ok: false, why: NO_DIALOG });
    const a = await readNow("r1", { url: HTTP });
    expect(a).toEqual({ id: "r1", ok: false, error: { cause: "upstream_error", message: notPassed(TEXT.httpsFirst, PASS_WHY.noDialog) } });
    // The proof, the press, and the press's one retry after the tab was loaded again where it is.
    expect(assists().map((m) => (m.prove ? "prove" : m.retry ? "press" : "?"))).toEqual(["prove", "press", "press"]);
    expect(b.chrome.tabs.reload).toHaveBeenCalledTimes(1);
  });

  it("no dialog at the press (a popup took the active tab for a moment): the tab is loaded again where it is, and the retry passes", async () => {
    b.web.set(HTTP, { httpsFirst: true, html: HTTP_HTML, title: "Plain" });
    let presses = 0;
    link.assist = (m) => (m.prove ? proved() : ++presses === 1 ? { ok: false, why: NO_DIALOG } : daemonPasses(m));
    const a = await readNow("r1", { url: HTTP });
    expect(a).toMatchObject({ id: "r1", ok: true, result: { warningPassed: { kind: "https_first" } } });
    expect(assists()).toHaveLength(3);
    expect(new Set(assists().map((m) => m.nonce)).size).toBe(1);
  });

  it("a second block while a pass runs (not the pass's own reload) is final", async () => {
    b.web.set(HTTP, { httpsFirst: true, html: HTTP_HTML });
    link.assist = (m) => {
      if (m.prove) return proved();
      const t = [...b.tabs.values()].find((x) => x.error && x.url.includes(m.host))!;
      void b.chrome.tabs.update(t.id, { url: t.url });   // the tab loads again by itself: the warning shows again
      return undefined;
    };
    const a = await readNow("r1", { url: HTTP });
    expect(a).toEqual({ id: "r1", ok: false, error: { cause: "blocked_by_policy", message: TEXT.blockedByChrome, final: true } });
    expect(assists()).toHaveLength(2);
  });

  it("after an HTTPS-First pass, an https block of the passed host is final too (not another extension's rule)", async () => {
    b.web.set(HTTP, { httpsFirst: true, html: HTTP_HTML, title: "Plain", then: { url: "https://plain.example.com/b", afterMs: 100 } });
    b.web.set("https://plain.example.com/b", { blockedByBrowser: {} });
    link.assist = daemonPasses;
    const a = await readNow("r1", { url: HTTP });
    expect(a).toEqual({ id: "r1", ok: false, error: { cause: "blocked_by_policy", message: TEXT.blockedByChrome, final: true } });
  });

  it("a pass after which the page does not load again fails with the sentence", async () => {
    b.web.set(HTTP, { httpsFirst: true, html: HTTP_HTML });
    link.assist = () => ({ ok: true });   // nothing happens in the browser
    const started = Date.now();
    const a = await readNow("r1", { url: HTTP });
    expect(a).toEqual({ id: "r1", ok: false, error: { cause: "upstream_error", message: notPassed(TEXT.httpsFirst, PASS_WHY.noLoad) } });
    // The block's title wait, then the parked tab's warning loaded again in the pass's turn (its own title wait).
    expect(Date.now() - started).toBeLessThan(2 * BLOCK_WAIT_MS + DIALOG_SHOW_MS + PASS_NAV_MS + 1_000);
  });

  it("a pass the daemon refuses or cannot do fails with its cause (not final: the dedicated window reads next)", async () => {
    b.web.set(CERT, { certError: "net::ERR_CERT_DATE_INVALID" });
    link.assist = () => ({ ok: false, why: "the warning offers no way on to this site (Chrome offers none for a site that uses HSTS)" });
    const a = await readNow("r1", { url: CERT });
    expect(a).toEqual({ id: "r1", ok: false, error: { cause: "upstream_error", message: notPassed(certWarned("expired"), "the warning offers no way on to this site (Chrome offers none for a site that uses HSTS)") } });
  });

  it("a pass UI Automation refused as Safe Browsing's warning (DANGER) ends the read final dangerous, certificate and HTTPS-First", async () => {
    b.web.set(CERT, { certError: "net::ERR_CERT_DATE_INVALID" });
    link.assist = () => ({ ok: false, why: DANGER });
    expect(await readNow("r1", { url: CERT })).toEqual({ id: "r1", ok: false, error: { cause: "blocked_by_policy", message: TEXT.dangerous, final: true } });
    b.web.set(HTTP, { httpsFirst: true, html: HTTP_HTML });
    expect(await readNow("r2", { url: HTTP })).toEqual({ id: "r2", ok: false, error: { cause: "blocked_by_policy", message: TEXT.dangerous, final: true } });
  });

  it("a daemon that never answers (an older one): the pass gives up and the read fails with the sentence", async () => {
    b.web.set(HTTP, { httpsFirst: true, html: HTTP_HTML });
    link.assist = () => undefined;
    const a = await readNow("r1", { url: HTTP });
    expect(a).toEqual({ id: "r1", ok: false, error: { cause: "upstream_error", message: notPassed(TEXT.httpsFirst, PASS_WHY.noAnswer) } });
  });

  it("without enough of the read's time left no pass is asked for", async () => {
    b.web.set(HTTP, { httpsFirst: true, html: HTTP_HTML });
    link.assist = daemonPasses;
    const a = await readNow("r1", { url: HTTP, deadline_ms: Date.now() + 7_000 });
    expect(a).toEqual({ id: "r1", ok: false, error: { cause: "upstream_error", message: notPassed(TEXT.httpsFirst, PASS_WHY.noTime) } });
    expect(assists()).toEqual([]);
  });

  it("Safe Browsing's warning after an HTTPS-First pass is final dangerous (the page is checked again; extension only: no page comes back)", async () => {
    b.web.set(HTTP, { httpsFirst: true, dangerAfterPass: "Security error", html: HTTP_HTML });
    link.assist = daemonPasses;
    const a = await readNow("r1", { url: HTTP });
    expect(a).toEqual({ id: "r1", ok: false, error: { cause: "blocked_by_policy", message: TEXT.dangerous, final: true } });
    expect(assists()).toHaveLength(2);   // one pass: the proof and the press
    expect(workTabs()).toHaveLength(0);
  });

  it("Chrome remembers the pass (branch C): the second read of the same host makes no assist call", async () => {
    b.web.set(HTTP, { httpsFirst: true, html: HTTP_HTML });
    link.assist = daemonPasses;
    expect(await readNow("r1", { url: HTTP })).toMatchObject({ ok: true, result: { warningPassed: { kind: "https_first" } } });
    const second = await readNow("r2", { url: HTTP });
    expect(second).toMatchObject({ ok: true, result: { html: HTTP_HTML } });
    expect((second as { result: Record<string, unknown> }).result.warningPassed).toBeUndefined();
    expect(assists()).toHaveLength(2);   // the first read's pass only: its proof and its press
  });

  it("a certificate pass the daemon does not answer before the read's end fails before the deadline, plainly (not Safe Browsing's, not final)", async () => {
    b.web.set(CERT, { certError: "net::ERR_CERT_DATE_INVALID" });
    link.assist = () => undefined;
    const started = Date.now();
    const a = await readNow("r1", { url: CERT, deadline_ms: started + 12_000 });
    expect(a).toEqual({ id: "r1", ok: false, error: { cause: "upstream_error", message: notPassed(certWarned("expired"), PASS_WHY.noAnswer) } });
    // The answer wait leaves the read's last seconds; the read ends before its own deadline (2 s before deadline_ms).
    expect(Date.now() - started).toBeLessThan(12_000 - 2_000);
  });

  it("an HTTPS-First pass that does nothing near the read's end fails as not passed, not closed at the deadline", async () => {
    b.web.set(HTTP, { httpsFirst: true, html: HTTP_HTML });
    // Pressed after 4.5 s (a slow UI Automation), but nothing loads: about 4 s of the read are left, less than PASS_NAV_MS.
    link.assist = (m) => { setTimeout(() => reader.handle({ id: m.id, op: "assist_done", ok: true }), 4_500); return undefined; };
    const a = await readNow("r1", { url: HTTP, deadline_ms: Date.now() + 16_000 });
    expect(a).toEqual({ id: "r1", ok: false, error: { cause: "upstream_error", message: notPassed(TEXT.httpsFirst, PASS_WHY.noLoad) } });
  });

  it("a read cancelled while its pass waits for the daemon ends at once and sends no answer", async () => {
    b.web.set(HTTP, { httpsFirst: true, html: HTTP_HTML });
    link.assist = () => undefined;
    read("r1", { url: HTTP });
    await runUntil(() => assists().length === 1, 10_000);
    reader.handle({ id: "c1", op: "cancel", target: "r1" });
    await runUntil(() => workTabs().length === 0, 5_000);
    expect(workTabs()).toHaveLength(0);
    expect(answerOf("r1")).toBeUndefined();
    // A late answer to the assist is dropped.
    reader.handle({ id: "r1", op: "assist_done", ok: true });
    await settle();
    expect(link.answers.filter((x) => x.id === "r1")).toEqual([]);
  });
});
