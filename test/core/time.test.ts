import { describe, expect, it } from "vitest";
import { localDate, stamp, systemTimeZone } from "../../src/core/time.js";

describe("time", () => {
  it("formats UTC and local with offset", () => {
    expect(stamp(0, "Asia/Seoul")).toEqual({ utc: "1970-01-01T00:00:00Z", local: "1970-01-01T09:00:00+09:00" });
    expect(stamp(Date.UTC(2026, 6, 1, 12), "America/New_York").local).toBe("2026-07-01T08:00:00-04:00");
  });
  it("UTC keeps an explicit offset", () => {
    expect(stamp(0, "UTC").local).toBe("1970-01-01T00:00:00+00:00");
  });
  it("localDate follows the time zone", () => {
    expect(localDate(Date.UTC(2026, 10, 17, 15, 30), "Asia/Seoul")).toBe("2026-11-18");
  });
  it("systemTimeZone returns a usable zone", () => {
    const tz = systemTimeZone();
    expect(typeof tz).toBe("string");
    expect(tz.length).toBeGreaterThan(0);
    expect(stamp(0, tz).local).toMatch(/[+-]\d{2}:\d{2}$/);
    expect(() => stamp(0, systemTimeZone())).not.toThrow();
  });
});
