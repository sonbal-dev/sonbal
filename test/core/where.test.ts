import { describe, expect, it } from "vitest";
import { filtered, narrow, render, rowsForSave } from "../../src/core/envelope.js";
import { narrowTables } from "../../src/core/text-rows.js";
import { groupOf, whereProblem } from "../../src/core/where.js";
import { Redactor } from "../../src/core/redact.js";

const data = [
  { name: "가", cap: "1,234", chg: "-3.5%", day: "20261224" }, { name: "나", cap: "98", chg: "12.1%", day: "2026-12-23" },
  { name: "다", cap: 5600, chg: null, day: "2026.12.01" }, { name: "라", cap: "", chg: "0%", day: "2025-01-02T09:00:00Z" },
];
const left = (where: Record<string, unknown>, rows: unknown[] = data): string => (narrow({ ok: true, data: rows }, undefined, where).data as Array<{ name: string }>).map((r) => r.name).join("");
const said = (where: Record<string, unknown>, more: object = {}): any => narrow({ ok: true, data, ...more } as never, undefined, where).narrowed;

describe("where: greater and less than", () => {
  it("numbers, with thousands commas and a percent sign; an empty cell is never larger or smaller", () => {
    expect(left({ cap: ">1000" })).toBe("가다");
    expect(left({ cap: "<=98" })).toBe("나");
    expect(left({ cap: ">= 98 < 5,600" })).toBe("가나");
    expect(left({ chg: "<0" })).toBe("가");
    expect(left({ chg: ">=0%" })).toBe("나라");
  });
  it("dates, however they are written", () => {
    expect(left({ day: ">=2026-12-01 <2026-12-24" })).toBe("나다");
    expect(left({ day: ">=20261224" })).toBe("가");
    expect(left({ day: "<2026-01" })).toBe("라");
  });
  it("with other conditions, in a list, and in the forms other query languages use", () => {
    expect(left({ cap: ">90", name: ["가", "나"] })).toBe("가나");
    expect(left({ cap: ["<100", ">5000"] })).toBe("나다");
    for (const op of ["gt", "$gt", ">"]) expect(left({ cap: { [op]: 1000 } })).toBe("가다");
    expect(left({ cap: { gte: 98, lt: 5600 } })).toBe("가나");
  });
  it("a sign before a text that is no number or date is only text", () => {
    expect(left({ name: ">b" }, [{ name: ">b" }, { name: "c" }])).toBe(">b");
  });
  it("what cannot be read is named", () => {
    expect(whereProblem({ cap: ">5", day: { gte: "2026-01-01" }, order_by: "cap desc 3" })).toBeUndefined();
    expect(whereProblem({ url: { contains: "pdf" } })).toContain('"~pdf"');
    expect(whereProblem({ cap: { between: [1, 2] } })).toContain('">=1 <=2"');
    expect(whereProblem({ order_by: 3 })).toContain("order_by");
    expect(whereProblem({ order_by: "" })).toContain("order_by");
  });
});

describe("where: order_by", () => {
  it("sorts by number, keeps the first N, and puts empty cells last either way", () => {
    expect(left({ order_by: "cap desc 2" })).toBe("다가");
    expect(left({ order_by: "cap desc" })).toBe("다가나라");
    expect(left({ order_by: "cap" })).toBe("나가다라");
    expect(left({ order_by: "-cap 1" })).toBe("다");
    expect(left({ order_by: "day desc" })).toBe("가나다라");
    expect(left({ order_by: "name desc 2" })).toBe("라다");
    expect(said({ order_by: "cap desc 2" })).toMatchObject({ returned: 2, total_before_filter: 4 });
  });
  it("after the conditions, and on a column whose name has spaces", () => {
    expect(left({ cap: "<5000", order_by: "cap desc 1" })).toBe("가");
    expect(left({ order_by: "시가 총액 desc 1" }, [{ name: "a", "시가 총액": 1 }, { name: "b", "시가 총액": 3 }])).toBe("b");
  });
  it("a column no row has is said, and nothing is cut", () => {
    expect(said({ order_by: "capp desc 2" })).toMatchObject({ returned: 4, missing_where: ["capp"] });
  });
  it("says the order is only of the rows here when the provider has more pages", () => {
    expect(said({ order_by: "cap desc 2" }, { pages: { complete: false } }).order_note).toContain("all: true");
    expect(said({ order_by: "cap desc 2" }, { pages: { complete: true } }).order_note).toBeUndefined();
  });
  it("in an answer shown and in a file saved", () => {
    const out = JSON.parse(render({ ok: true, data }, { where: { order_by: "cap desc 2" }, fields: ["name"], fmt: "json" }, new Redactor()));
    expect(out.data.map((r: { name: string }) => r.name)).toEqual(["다", "가"]);
    expect(out.page).toMatchObject({ total: 2, total_before_filter: 4 });
    expect((rowsForSave({ ok: true, data }, { where: { order_by: "cap 1" } }).data as unknown[])).toHaveLength(1);
  });
});

describe("an answer that is cut says how to get the top rows instead of reading on", () => {
  const rows = Array.from({ length: 400 }, (_, i) => ({ name: `종목${i}`, code: `0${10000 + i}`, cap: String(1000 + i), pad: "x".repeat(40) }));
  const env = { ok: true, endpoint: "GET https://x.test/list", data: rows } as never;
  const page = (view: object): any => JSON.parse(render(env, { max_chars: 5000, ...view }, new Redactor())).page;
  it("with a column of the answer", () => {
    const p = page({});
    expect(p.next_offset).toBeGreaterThan(0);
    expect(p.top_rows).toContain('where: {"order_by":"cap desc 10"}');
    expect(page({ where: JSON.parse(/where: (\{"order_by[^}]*\})/.exec(p.top_rows)![1]!) })).toMatchObject({ total: 10 });
  });
  it("not once the rows are in order, in a later part, or when all fits", () => {
    expect(page({ where: { order_by: "cap desc" } }).top_rows).toBeUndefined();
    expect(page({ offset: 50 }).top_rows).toBeUndefined();
    expect(page({ where: { order_by: "cap desc 3" } }).top_rows).toBeUndefined();
  });
});

it("a filtered list says how many different names its rows have, when some name comes twice", () => {
  const rows = [["A", "buy", "x"], ["B", "buy", "y"], ["A", "buy", "z"], ["C", "sell", "w"]].map(([corp_name, kind, report_nm]) => ({ corp_name, kind, report_nm, stock: 1 }));
  const page = (where: Record<string, unknown>, data: unknown[] = rows) => JSON.parse(render({ ok: true, data } as never, { where, fmt: "json" }, new Redactor())).page;
  expect(page({ kind: "buy" })).toMatchObject({ total: 3, different_names: { corp_name: 2 } });
  expect(page({ kind: "sell" }).different_names).toBeUndefined();
  expect(page({ order_by: "corp_name desc" }).different_names).toBeUndefined();
  expect(page({ kind: "buy" }, rows.slice(0, 2)).different_names).toBeUndefined();
  expect(narrow({ ok: true, data: rows } as never, undefined, { kind: "buy" }).narrowed).toMatchObject({ returned: 3, different_names: { corp_name: 2 } });
});

describe("where: group_by", () => {
  const trades = [
    { apt: "가", size: 84.9, price: "120,000", day: "20261103" }, { apt: "나", size: 59.8, price: "90,000", day: "2026-11-20" },
    { apt: "가", size: 84.9, price: "130,000", day: "2026-12-01" }, { apt: "가", size: 59.9, price: "", day: "2026-12-05" },
  ];
  const rows = (where: Record<string, unknown>, fields?: string[]): unknown => narrow({ ok: true, data: trades } as never, fields, where).data;
  it("adds up by name, the largest first, and counts the rows", () => {
    expect(rows({ group_by: "apt sum price" })).toEqual([{ apt: "가", rows: 3, sum_price: 250000 }, { apt: "나", rows: 1, sum_price: 90000 }]);
    expect(rows({ group_by: "apt" })).toEqual([{ apt: "가", rows: 3 }, { apt: "나", rows: 1 }]);
    expect(rows({ group_by: "apt sum price" }, ["apt", "price"])).toEqual(rows({ group_by: "apt sum price" }));
  });
  it("several columns and several figures; an empty cell is in none of them", () => {
    expect(rows({ group_by: "apt, size mean price, max price" })).toEqual([
      { apt: "가", size: 84.9, rows: 2, mean_price: 125000, max_price: 130000 }, { apt: "나", size: 59.8, rows: 1, mean_price: 90000, max_price: 90000 }, { apt: "가", size: 59.9, rows: 1, mean_price: null, max_price: null }]);
    expect(rows({ group_by: "apt median price, size" })).toMatchObject([{ apt: "가", median_price: 125000, median_size: 84.9 }, { apt: "나" }]);
  });
  it("by month of a date, in time; after the conditions, before the order", () => {
    expect(rows({ group_by: "month(day) mean price" })).toEqual([{ month_day: "2026-11", rows: 2, mean_price: 105000 }, { month_day: "2026-12", rows: 2, mean_price: 130000 }]);
    expect(rows({ apt: "가", group_by: "year(day) count" })).toEqual([{ year_day: "2026", rows: 3 }]);
    for (const order of ["price desc 1", "sum_price desc 1", "sum(price) desc 1", "rows desc 1", "count desc 1"]) expect(rows({ group_by: "apt sum price", order_by: order }), order).toEqual([{ apt: "가", rows: 3, sum_price: 250000 }]);
    expect(rows({ group_by: "apt sum price", order_by: "price asc 1" })).toMatchObject([{ apt: "나" }]);
  });
  it("in the forms a model writes it", () => {
    const want = { by: [{ field: "apt" }], of: [{ how: "sum", field: "price" }] };
    for (const g of ["apt sum price", "apt sum(price)", "apt, sum(price)", "apt: total price", { by: "apt", sum: "price" }, { by: ["apt"], sum: ["price"] }]) expect(groupOf({ group_by: g }), JSON.stringify(g)).toEqual(want);
    expect(groupOf({ group_by: "거래 월, 단지 평균" })).toEqual({ by: [{ field: "거래 월" }, { field: "단지 평균" }], of: [] });
    for (const g of ["", 5, { sum: "price" }, { by: "apt", ratio: "price" }, "apt sum"]) expect(whereProblem({ group_by: g }), JSON.stringify(g)).toContain("where.group_by is a text");
    expect(whereProblem({ group_by: "apt sum price", order_by: "price desc 5", day: ">=2026-01" })).toBeUndefined();
  });
  it("says a column nobody has, keeps the rows then, and says when only some rows were there", () => {
    const wrong = narrow({ ok: true, data: trades } as never, undefined, { group_by: "name sum price" });
    expect(wrong.data).toEqual(trades);
    expect(wrong.narrowed).toMatchObject({ missing_where: ["name"] });
    expect(narrow({ ok: true, data: trades, pages: { complete: false } } as never, undefined, { group_by: "apt sum price" }).narrowed).toMatchObject({ order_note: expect.stringContaining("groups are of the rows fetched") });
  });
  it("in a file, and in a table of a text", () => {
    expect(rowsForSave({ ok: true, data: { list: trades } } as never, { where: { group_by: "apt sum price", order_by: "price desc 1" } }).data).toEqual({ list: [{ apt: "가", rows: 3, sum_price: 250000 }] });
  });
});

describe("where: changes", () => {
  const day = (t: string, v: unknown, c = "KR") => ({ TIME: t, RATE: v, c });
  const rate = [day("20250101", "3.00"), day("20250102", 3), day("20250225", "2.75"), day("20250226", "2.75"), day("20260827", "3"), day("20260828", "3")];
  const at = (where: Record<string, unknown>, rows: unknown[] = rate): string[] => (narrow({ ok: true, data: rows } as never, undefined, where).data as Array<{ TIME: string }>).map((r) => r.TIME);
  it("keeps the first row and those whose value is another than the row before; 3.00 and 3 are one number", () => {
    expect(at({ changes: "RATE" })).toEqual(["20250101", "20250225", "20260827"]);
    expect(at({ changes: "RATE", TIME: ">=20250226" })).toEqual(["20250226", "20260827"]);
    expect(at({ changes: "RATE", order_by: "TIME desc 2" })).toEqual(["20260827", "20250225"]);
  });
  it("with the newest first it is still the day of the change that is kept, and the order stays", () => {
    expect(at({ changes: "RATE" }, [...rate].reverse())).toEqual(["20260827", "20250225", "20250101"]);
  });
  it("of several names at once, each by itself", () => {
    expect(at({ changes: "RATE by c" }, [day("20250101", 3, "KR"), day("20250101", 4, "US"), day("20250102", 3, "KR"), day("20250102", 5, "US")])).toEqual(["20250101", "20250101", "20250102"]);
  });
  it("in a file and in a table of a text; a column nobody has is said, and what cannot be read is named", () => {
    expect(rowsForSave({ ok: true, data: { list: rate } } as never, { where: { changes: "RATE" } }).data).toEqual({ list: [rate[0], rate[2], rate[4]] });
    expect(narrowTables("| day | rate |\n| --- | --- |\n| 2025-01-01 | 3 |\n| 2025-01-02 | 3 |\n| 2025-02-25 | 2.75 |", { changes: "Rate" }, undefined, (r, w) => filtered(r, w) as never)).toMatchObject({ kept: 2, of: 3 });
    expect(at({ changes: "nope" })).toHaveLength(6);
    expect(JSON.stringify(narrow({ ok: true, data: rate } as never, undefined, { changes: "nope" }))).toContain("nope");
    expect(whereProblem({ changes: 3 })).toContain('{"changes": "DATA_VALUE"}');
    expect(whereProblem({ changes: "RATE", group_by: "c" })).toContain("not both");
  });
  it("a long answer whose number hardly ever moves says how to get only the days it did", () => {
    const long = Array.from({ length: 900 }, (_, i) => ({ TIME: `2025-${String(1 + Math.floor(i / 28) % 12).padStart(2, "0")}-${String(1 + (i % 28)).padStart(2, "0")}`, RATE: i < 400 ? 3 : 2.75, NAME: "base rate" }));
    const page = (rows: unknown[]): string => JSON.parse(render({ ok: true, endpoint: "GET https://x.test/list", data: rows } as never, { max_chars: 3000 }, new Redactor())).page.top_rows;
    expect(page(long)).toContain('where: {"changes":"RATE"}');
    expect(page(long.map((r, i) => ({ ...r, RATE: i })))).not.toContain("changes");
  });
});

describe("where: what could not be compared is told", () => {
  const rows = [{ name: "가", cap: "1조 2,000억원" }, { name: "나", cap: "150" }, { name: "다", cap: "-" }, { name: "라", cap: "" }];
  const info = (where: Record<string, unknown>): any => narrow({ ok: true, data: rows } as never, undefined, where).narrowed;
  it("cells that are no number for a comparison, not empty ones", () => {
    expect(info({ cap: ">100" }).not_compared).toMatch(/1 of 4 rows.*cap.*1조 2,000억원/);
    expect(info({ cap: "150" }).not_compared).toBeUndefined();
    expect(info({ name: "나", cap: ">100" }).not_compared).toMatch(/1 of 4/);
  });
  it("rows a sum or a mean has no number of", () => {
    expect(info({ group_by: "name sum cap" }).not_counted).toMatch(/cap: 3 of 4 rows/);
    expect(narrow({ ok: true, data } as never, undefined, { group_by: "name sum cap" }).narrowed).toMatchObject({ not_counted: expect.stringContaining("cap: 1 of 4 rows") });
    expect(info({ group_by: "name" }).not_counted).toBeUndefined();
  });
});
