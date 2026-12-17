import { describe, expect, it } from "vitest";
import { TtlCache } from "../../src/core/cache.js";
import { fakeClock } from "../helpers/clock.js";

describe("TtlCache", () => {
  it("hits within ttl and misses after it", () => {
    const clock = fakeClock(); const c = new TtlCache<number>(10, clock); c.set("a", 1, 60);
    expect(c.get("a")).toBe(1); clock.advance(61_000); expect(c.get("a")).toBeUndefined();
  });
  it("evicts the oldest entry past maxEntries", () => {
    const c = new TtlCache<number>(2, fakeClock()); c.set("a", 1, 60); c.set("b", 2, 60); c.set("c", 3, 60);
    expect(c.get("a")).toBeUndefined(); expect(c.get("c")).toBe(3);
  });
  it("keeps recently read entries and ignores non-positive ttl", () => {
    const c = new TtlCache<number>(2, fakeClock()); c.set("a", 1, 60); c.set("b", 2, 60);
    c.get("a"); c.set("c", 3, 60); c.set("z", 9, 0);
    expect(c.get("a")).toBe(1); expect(c.get("b")).toBeUndefined(); expect(c.get("z")).toBeUndefined();
  });
});

describe("TtlCache byte budget", () => {
  const sized = (maxBytes: number, clock = fakeClock()) => new TtlCache<string>(100, clock, { maxBytes, sizeOf: (v) => v.length });

  it("evicts the oldest entries first when over the budget, keeping recently read ones", () => {
    const c = sized(10);
    c.set("a", "xxxx", 60); c.set("b", "xxxx", 60);
    c.get("a");                       // a is now the most recent
    c.set("c", "xxxx", 60);           // 12 bytes: b (oldest) goes
    expect(c.get("b")).toBeUndefined();
    expect(c.get("a")).toBe("xxxx"); expect(c.get("c")).toBe("xxxx");
    c.set("d", "xxxxxxxx", 60);       // 16 bytes: a then c go
    expect(c.get("a")).toBeUndefined(); expect(c.get("c")).toBeUndefined(); expect(c.get("d")).toBe("xxxxxxxx");
  });

  it("does not cache a value larger than the budget, and replacing a key with one drops the old value", () => {
    const c = sized(10);
    c.set("a", "xxxx", 60);
    c.set("big", "x".repeat(11), 60);
    expect(c.get("big")).toBeUndefined(); expect(c.get("a")).toBe("xxxx");
    c.set("a", "x".repeat(11), 60);
    expect(c.get("a")).toBeUndefined();
  });

  it("clear empties the cache and its byte count", () => {
    const c = sized(10);
    c.set("a", "xxxxxxxx", 60); c.clear();
    expect(c.get("a")).toBeUndefined();
    c.set("b", "xxxxxxxxxx", 60);    // the whole budget is free again
    expect(c.get("b")).toBe("xxxxxxxxxx");
  });

  it("counts the bytes of a replaced value once and frees expired entries before evicting live ones", () => {
    const clock = fakeClock();
    const c = sized(10, clock);
    c.set("a", "xxxx", 60); c.set("a", "xxxx", 60); c.set("b", "xxxx", 60);   // 8 bytes, not 12
    expect(c.get("a")).toBe("xxxx"); expect(c.get("b")).toBe("xxxx");
    c.set("old", "xx", 1);
    clock.advance(2000);
    c.set("c", "xx", 60);             // 10 bytes once the expired one is gone: nothing live is evicted
    expect(c.get("a")).toBe("xxxx"); expect(c.get("b")).toBe("xxxx"); expect(c.get("c")).toBe("xx");
  });
});
