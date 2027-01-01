import { describe, expect, it } from "vitest";
import { narrow } from "../../src/core/envelope.js";
import { whereProblem } from "../../src/core/where.js";

const data = [["2026-11-30", 90], ["2026-12-01", 100], ["2026-12-04", 130], ["2026-12-05", 120], ["2027-01-02", 110]].map(([date, close]) => ({ date, close, grade: "B", tel: "010-1234" }));
const days = (where: Record<string, unknown>, rows: unknown[] = data): string[] => { expect(whereProblem(where), JSON.stringify(where)).toBeUndefined(); return ((narrow({ ok: true, data: rows }, undefined, where) as any).data as Array<{ date: string }>).map((r) => r.date.slice(5)); };
const hint = (where: Record<string, unknown>): string => (narrow({ ok: true, data }, undefined, where) as any).narrowed.where_hint ?? "";

describe("a filter written in the ways of other languages", () => {
  it("from the one to the other", () => {
    for (const date of ["2026-12-01~2026-12-04", "2026-12-01..2026-12-04", "2026-12-01 to 2026-12-04", { from: "2026-12-01", to: "2026-12-04" }, { start: "2026-12-01", end: "2026-12-04" }]) expect(days({ date }), JSON.stringify(date)).toEqual(["12-01", "12-04"]);
    expect(days({ close: "100~120" })).toEqual(["12-01", "12-05", "01-02"]);
    expect(days({ name: "1~2" }, [{ date: "2026-01-01", name: "1~2" }])).toEqual(["01-01"]);
  });
  it("a month of days, a star, and not", () => {
    expect(days({ date: "2026-12" })).toEqual(["12-01", "12-04", "12-05"]); expect(days({ date: "2026-12-*" })).toEqual(["12-01", "12-04", "12-05"]);
    expect(days({ date: "2026-12" }, [{ date: "20261205" }, { date: "20270102" }])).toEqual(["205"]);
    expect(days({ tel: "*1234" })).toHaveLength(5); expect(days({ tel: "%10-1%" })).toHaveLength(5); expect(days({ tel: "1234*" })).toEqual([]);
    expect(days({ close: "!=100" })).toHaveLength(4); expect(days({ close: ["!=100", "!=130"] })).toHaveLength(3); expect(days({ close: { $ne: 100 } })).toHaveLength(4); expect(days({ date: "!~2026" })).toEqual(["01-02"]);
  });
  it("the largest, in a column of numbers only", () => {
    expect(days({ close: "max" })).toEqual(["12-04"]); expect(days({ close: "top 2" })).toEqual(["12-04", "12-05"]); expect(days({ close: "lowest" })).toEqual(["11-30"]); expect(days({ date: "latest" })).toEqual(["01-02"]);
    expect(days({ grade: "top" })).toEqual([]);
  });
  it("an operator in the name, a name in other capitals, an order as a list", () => {
    for (const w of [{ "close >": 110 }, { "close.gt": 110 }, { close__gt: 110 }, { Close: ">110" }]) expect(days(w), JSON.stringify(w)).toEqual(["12-04", "12-05"]);
    expect(days({ "close >=": 100, "close <=": 120 })).toEqual(["12-01", "12-05", "01-02"]);
    expect(days({ order_by: ["close", "desc", 1] })).toEqual(["12-04"]); expect(days({ order_by: { close: "asc" } })[0]).toBe("11-30");
  });
  it("a value no row has is answered with what the column holds", () => {
    expect(hint({ close: "100-120" })).toMatch(/none of the 5 rows looked at has close "100-120"; it holds values such as "90", "100", "130".*>=<from> <=<to>/);
    expect(hint({ close: ">500" })).toBe("");
  });
});
