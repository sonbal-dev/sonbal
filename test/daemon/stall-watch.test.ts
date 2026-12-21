import { describe, expect, it } from "vitest";
import { watchStalls } from "../../src/daemon/stall-watch.js";

describe("watchStalls", () => {
  it("logs once when a tick comes late by more than the threshold, with the snapshot", () => {
    let now = 0;
    let tick: (() => void) | undefined;
    const lines: string[] = [];
    const stop = watchStalls({
      now: () => now, every: (fn) => { tick = fn; return () => { tick = undefined; }; },
      warn: (m) => lines.push(m), snapshot: () => "64 MCP sessions, 3 requests running",
      intervalMs: 1000, thresholdMs: 2000,
    });
    now = 1000; tick!();
    now = 2100; tick!();
    expect(lines).toEqual([]);
    now = 7100; tick!();   // 5 s late
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("stalled for 4.0 s");
    expect(lines[0]).toContain("64 MCP sessions, 3 requests running");
    stop();
    expect(tick).toBeUndefined();
  });
});
