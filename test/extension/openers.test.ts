import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { OPENED_KEPT_MAX, Openers } from "../../extension/src/openers.js";
import { installFakeBrowser, type FakeBrowser } from "./fake-browser.js";

let b: FakeBrowser;
let openers: Openers;
let calls: unknown[][];

beforeEach(() => {
  b = installFakeBrowser();
  openers = new Openers();
  calls = [];
  openers.onOpened((...args) => { calls.push(args); });
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const created = (id: number, openerTabId: number | undefined, pendingUrl = ""): void => { b.chrome.tabs.onCreated.emit({ id, openerTabId, pendingUrl, url: "" }); };
const target = (tabId: number, sourceTabId: number, url: string): void => { b.chrome.webNavigation.onCreatedNavigationTarget.emit({ tabId, sourceTabId, sourceFrameId: 0, url, timeStamp: 0 }); };

describe("Openers", () => {
  it("reports a tab once for both browser events, with the first event's way", () => {
    created(7, 6, "https://a.example/");
    target(7, 6, "https://a.example/");
    target(8, 6, "https://b.example/");
    created(8, 6, "https://b.example/");
    expect(calls).toEqual([[7, 6, "https://a.example/", "tabs.onCreated", false], [8, 6, "https://b.example/", "webNavigation", false]]);
  });

  it("reports a second time, marked again, only when the first event had no address and the second has one", () => {
    created(7, 6, "");
    target(7, 6, "about:blank");   // still no address
    target(7, 6, "https://a.example/");
    created(7, 6, "https://a.example/");
    expect(calls).toEqual([[7, 6, undefined, "tabs.onCreated", false], [7, 6, "https://a.example/", "webNavigation", true]]);
  });

  it("a tab without an opener is not reported", () => {
    created(9, undefined, "https://a.example/");
    expect(calls).toEqual([]);
  });

  it("forgets a tab when it closes", () => {
    created(7, 6, "https://a.example/");
    b.chrome.tabs.onRemoved.emit(7, { windowId: 1, isWindowClosing: false });
    created(7, 6, "https://a.example/");
    expect(calls).toHaveLength(2);
    expect(calls[1]![4]).toBe(false);
  });

  it(`keeps at most ${OPENED_KEPT_MAX} tabs: the oldest is forgotten`, () => {
    expect(OPENED_KEPT_MAX).toBe(1_000);
    for (let id = 1; id <= OPENED_KEPT_MAX + 1; id++) created(id, 0, `https://a.example/${id}`);
    expect(calls).toHaveLength(OPENED_KEPT_MAX + 1);
    created(2, 0, "https://a.example/2");   // still remembered
    expect(calls).toHaveLength(OPENED_KEPT_MAX + 1);
    created(1, 0, "https://a.example/1");   // forgotten: reported anew
    expect(calls).toHaveLength(OPENED_KEPT_MAX + 2);
  });

  it("one listener's failure does not keep the tab from the others", () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const o = new Openers();
    const seen: number[] = [];
    o.onOpened(() => { throw new Error("boom"); });
    o.onOpened((tabId) => { seen.push(tabId); });
    created(7, 6, "https://a.example/");
    expect(seen).toEqual([7]);
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining("boom"));
  });
});
