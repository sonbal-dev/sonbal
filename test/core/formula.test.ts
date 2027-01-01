import { describe, expect, it } from "vitest";
import { belowZero, formulaOf } from "../../src/core/formula.js";

const rows = [{ date: "2025-11", a: 100, b: 4, "US-10Y": 4.5 }, { date: "2025-12", a: 110, b: 0, "US-10Y": 4 }, { date: "2026-11", a: 105, b: 5, "US-10Y": 3 }, { date: "2026-12", a: null, b: 2, "US-10Y": 2 }];
const names = ["a", "b", "US-10Y"];
const run = (text: string, yearly = true) => { const f = formulaOf(text, names, yearly); return "problem" in f ? f.problem : rows.map((_, i) => f.at(rows, i)); };

describe("formula", () => {
  it("goes by the rules of arithmetic; a gap or a division by zero gives no value", () => {
    expect(run("a / b")).toEqual([25, null, 21, null]);
    expect(run("a - b * 2 + 1")).toEqual([93, 111, 96, null]); expect(run("(a - b) * 2")).toEqual([192, 220, 200, null]); expect(run("10 - 2 - 3 + 0*b")).toEqual([5, 5, 5, 5]);
    expect(run("-b ÷ 2 × 1.5e1")).toEqual([-30, -0, -37.5, -15]); expect(run("A/B")).toEqual(run("a / b"));
  });
  it("a name may have signs of its own, or quotes around it", () => {
    expect(run("US-10Y - b")).toEqual([0.5, 4, -2, 0]); expect(run('"US-10Y" * 2')).toEqual([9, 8, 6, 4]);
  });
  it("yoy is against the same month a year before by its date, whatever months are missing between", () => {
    const at = run("yoy(a)") as Array<number | null>; expect(at[0]).toBeNull(); expect(at[1]).toBeNull(); expect(at[2]).toBeCloseTo(5, 10); expect(at[3]).toBeNull();
    expect(run("yoy(a)", false)).toMatch(/every: month/);
  });
  it("what it cannot read is said with the names there are", () => {
    for (const bad of ["a / c", "a +", "(a", "a b", "1 + 2", "a; process.exit()", "constructor", "a ** b", ""]) expect(typeof run(bad), bad).toBe("string");
    expect(run("a / gold")).toMatch(/"gold" is no series.*"a", "b", "US-10Y"/);
  });
});

it("the stretches below zero, and none for a column that is never above", () => {
  const r = [1, -1, -3, null, -2, 2, -1].map((x, i) => ({ date: `2026-0${i + 1}`, x }));
  expect(belowZero(r, "x")).toEqual([{ from: "2026-02", to: "2026-05", rows: 3, lowest: -3 }, { from: "2026-07", to: "2026-07", rows: 1, lowest: -1 }]);
  expect(belowZero(r.map((y) => ({ ...y, x: -1 })), "x")).toEqual([]);
});
