// The focus goes back to the user's window when a page Sonbal drives opens one of its own.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FocusKeeper } from "../../extension/src/focus.js";
import { installFakeBrowser, type FakeBrowser } from "./fake-browser.js";

let b: FakeBrowser;
beforeEach(() => { vi.useFakeTimers(); b = installFakeBrowser(); });
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

const open = async (focused: boolean): Promise<{ window: number; tab: number }> => {
  const w = await b.chrome.windows.create({ url: "https://a.example/", focused });
  return { window: w.id as number, tab: (w.tabs as Array<{ id: number }>)[0]!.id };
};
const front = async (): Promise<number | undefined> => (await b.chrome.windows.getAll()).find((w: { focused: boolean }) => w.focused)?.id;
const settled = async (p: Promise<void>): Promise<void> => { await vi.advanceTimersByTimeAsync(3_000); await p; };

describe("FocusKeeper", () => {
  it("gives the focus back to the window the user was in, also when the pop-up takes it a moment later", async () => {
    const k = new FocusKeeper();
    const work = await open(false), user = await open(true), popup = await open(true);
    await settled(k.giveBack(popup.tab, work.tab));
    expect(await front()).toBe(user.window);
    const late = await open(false);
    const back = k.giveBack(late.tab, work.tab);
    await vi.advanceTimersByTimeAsync(100);
    await b.chrome.windows.update(late.window, { focused: true });
    await settled(back);
    expect(await front()).toBe(user.window);
  });

  it("gives it back too when a link opens a tab in the session's own window, but not where the user pressed it there", async () => {
    const k = new FocusKeeper();
    const work = await open(false), user = await open(true); await vi.advanceTimersByTimeAsync(5_000);
    const tab = (await b.chrome.tabs.create({ windowId: work.window, url: "https://a.example/2" })).id as number;
    const back = k.giveBack(tab, work.tab);
    await b.chrome.windows.update(work.window, { focused: true });   // Chrome brings it up right after
    await settled(back);
    expect(await front()).toBe(user.window);

    await b.chrome.windows.update(work.window, { focused: true });
    await vi.advanceTimersByTimeAsync(90);   // the press, then the tab
    await settled(k.giveBack(tab, work.tab));
    expect(await front()).toBe(work.window);
  });

  it("leaves a pop-up alone where the user works in the session's window, came from another app, or it has no window of its own", async () => {
    const k = new FocusKeeper();
    const work = await open(true), popup = await open(true);
    await settled(k.giveBack(popup.tab, work.tab));
    expect(await front()).toBe(popup.window);

    const user = await open(true);
    b.chrome.windows.onFocusChanged.emit(-1);   // another app
    await vi.advanceTimersByTimeAsync(5_000);
    const second = await open(false);
    for (const w of [second.window]) { b.chrome.windows.onFocusChanged.emit(w); }
    b.windows.get(user.window)!.focused = false; b.windows.get(second.window)!.focused = true;
    await settled(k.giveBack(second.tab, work.tab));
    expect(await front()).toBe(second.window);

    await b.chrome.windows.update(user.window, { focused: true });
    await settled(k.giveBack(work.tab, work.tab));
    expect(await front()).toBe(user.window);
  });
});
