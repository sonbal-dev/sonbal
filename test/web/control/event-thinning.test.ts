import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ENGINE_EVENTS_BURST, ENGINE_EVENTS_PER_S, EventThinning, THINNING_REPORT_MS, thinningHint,
} from "../../../src/web/control/event-thinning.js";

describe("EventThinning", () => {
  let now = 0;
  let reports: { tabId: number; owner: string; held: Record<string, number> }[];
  let thin: EventThinning;
  beforeEach(() => {
    vi.useFakeTimers();
    now = 1_000_000;
    reports = [];
    thin = new EventThinning(() => now, (tabId, owner, held) => reports.push({ tabId, owner, held }));
  });
  afterEach(() => { thin.clear(); vi.useRealTimers(); });

  const flood = (n: number, method = "Runtime.consoleAPICalled", owner = "c1", tab = 7): number => {
    let heard = 0;
    for (let i = 0; i < n; i++) if (thin.allow(owner, tab, method)) heard++;
    return heard;
  };

  it("passes every event that drives a command, however many", () => {
    expect(flood(5000, "Page.frameNavigated")).toBe(5000);
    expect(flood(5000, "Runtime.executionContextCreated")).toBe(5000);
    vi.advanceTimersByTime(THINNING_REPORT_MS);
    expect(reports).toEqual([]);
  });

  it("passes a burst, then holds back the rest and reports it once the window ends", () => {
    expect(flood(ENGINE_EVENTS_BURST + 300)).toBe(ENGINE_EVENTS_BURST);
    expect(reports).toEqual([]);
    vi.advanceTimersByTime(THINNING_REPORT_MS);
    expect(reports).toEqual([{ tabId: 7, owner: "c1", held: { "Runtime.consoleAPICalled": 300 } }]);
  });

  it("refills at the rate: a second later the engine hears that second's share", () => {
    flood(ENGINE_EVENTS_BURST);
    expect(flood(10)).toBe(0);
    now += 1000;
    expect(flood(ENGINE_EVENTS_PER_S + 50)).toBe(ENGINE_EVENTS_PER_S);
  });

  it("counts by method, and keeps owners and tabs apart", () => {
    flood(ENGINE_EVENTS_BURST);
    flood(4, "Log.entryAdded");
    flood(2, "Network.dataReceived");
    expect(flood(ENGINE_EVENTS_BURST, "Runtime.consoleAPICalled", "c2")).toBe(ENGINE_EVENTS_BURST);
    expect(flood(ENGINE_EVENTS_BURST, "Runtime.consoleAPICalled", "c1", 8)).toBe(ENGINE_EVENTS_BURST);
    vi.advanceTimersByTime(THINNING_REPORT_MS);
    expect(reports).toEqual([{ tabId: 7, owner: "c1", held: { "Log.entryAdded": 4, "Network.dataReceived": 2 } }]);
  });

  it("reports what a client held back when it goes, and forgets it", () => {
    flood(ENGINE_EVENTS_BURST + 5);
    flood(ENGINE_EVENTS_BURST + 1, "Runtime.consoleAPICalled", "c1#S9", 7);
    thin.clientGone("c1");
    expect(reports).toEqual([
      { tabId: 7, owner: "c1", held: { "Runtime.consoleAPICalled": 5 } },
      { tabId: 7, owner: "c1#S9", held: { "Runtime.consoleAPICalled": 1 } },
    ]);
    vi.advanceTimersByTime(THINNING_REPORT_MS);
    expect(reports).toHaveLength(2);
    expect(flood(ENGINE_EVENTS_BURST)).toBe(ENGINE_EVENTS_BURST);
  });

  it("clear drops everything without a report", () => {
    flood(ENGINE_EVENTS_BURST + 5);
    thin.clear();
    vi.advanceTimersByTime(THINNING_REPORT_MS);
    expect(reports).toEqual([]);
  });

  it("a reporter that throws does not break the counting", () => {
    const t = new EventThinning(() => now, () => { throw new Error("x"); });
    for (let i = 0; i < ENGINE_EVENTS_BURST + 2; i++) t.allow("c", 1, "Runtime.consoleAPICalled");
    expect(() => vi.advanceTimersByTime(THINNING_REPORT_MS)).not.toThrow();
    t.clear();
  });
});

describe("thinningHint", () => {
  it("names the totals and what they mean", () => {
    const h = thinningHint({ "Runtime.consoleAPICalled": 1200, "Log.entryAdded": 0 });
    expect(h).toContain("1200 Runtime.consoleAPICalled");
    expect(h).not.toContain("Log.entryAdded");
    expect(h).toContain(`${ENGINE_EVENTS_PER_S} a second`);
  });
  it("says nothing without held-back events", () => {
    expect(thinningHint({})).toBeUndefined();
    expect(thinningHint({ "Runtime.consoleAPICalled": 0 })).toBeUndefined();
  });
});
