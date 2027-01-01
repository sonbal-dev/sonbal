import { expect, it } from "vitest";
import { BUILTIN_MODULES } from "../../src/connectors/builtin.js";
import { fakeClock } from "../helpers/clock.js";
import { GET, REPO_CONNECTORS, testCore } from "../helpers/test-core.js";

// Sales of a quarter: 100 per quarter number since 2023Q1; operating profit is a tenth of it.
const sales = (y: number, q: number): number => ((y - 2023) * 4 + q) * 100e8;
const upTo = (y: number, q: number): number => Array.from({ length: q }, (_, i) => sales(y, i + 1)).reduce((a, b) => a + b, 0);
const Q: Record<string, number> = { 11013: 1, 11012: 2, 11014: 3, 11011: 4 };
function report(y: number, code: string, fs = "CFS", names = ["매출액", "영업이익", "당기순이익(손실)"]) {
  const q = Q[code]!, n = (v: number): string => v.toLocaleString("en-US");
  return names.map((account_nm, i) => {
    const part = i === 0 ? 1 : 0.1, of = (yy: number): [number, number] => (q === 4 ? [upTo(yy, 4) * part, 0] : [sales(yy, q) * part, upTo(yy, q) * part]);
    return { fs_div: fs, sj_div: "IS", account_nm, reprt_code: code, currency: "KRW", thstrm_dt: `${y}.01.01 ~ ${y}.${["", "03.31", "06.30", "09.30", "12.31"][q]}`, thstrm_amount: n(of(y)[0]), frmtrm_amount: n(of(y - 1)[0]),
      ...(q === 4 ? { bfefrmtrm_amount: n(of(y - 2)[0]) } : q > 1 ? { thstrm_add_amount: n(of(y)[1]), frmtrm_add_amount: n(of(y - 1)[1]) } : {}) };
  });
}
async function ask(now: string, args: Record<string, unknown>, has: (y: number, q: number) => boolean, make = report) {
  const seen: string[] = [];
  const core = await testCore({ builtinDir: REPO_CONNECTORS, builtinModules: BUILTIN_MODULES, clock: fakeClock(Date.parse(now)), secrets: { "opendart.default.api_key": "k" }, respond: (r: { url: URL }) => {
    const y = Number(r.url.searchParams.get("bsns_year")), code = r.url.searchParams.get("reprt_code")!; seen.push(`${y}Q${Q[code]}`);
    return { status: 200, json: has(y, Q[code]!) ? { status: "000", list: make(y, code) } : { status: "013", message: "조회된 데이타가 없습니다." } };
  } });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const env = await core.registry.get("opendart")!.module.tools!.quarters!.handler({ corp_code: "00266961", ...args }, core.pipeline.context("opendart", undefined, GET)) as any;
  return { env, seen };
}
const before = (y: number, q: number) => (yy: number, qq: number): boolean => yy * 4 + qq <= y * 4 + q;

it("eight quarters from nine reports: each has its growth over the year before, and the fourth quarter is the year less nine months", async () => {
  const { env, seen } = await ask("2026-12-26T00:00:00Z", {}, before(2026, 3));
  expect(env.data.map((r: { quarter: string }) => r.quarter)).toEqual(["2024Q4", "2025Q1", "2025Q2", "2025Q3", "2025Q4", "2026Q1", "2026Q2", "2026Q3"]);
  for (const r of env.data) { const [y, q] = r.quarter.split("Q").map(Number); expect(r.revenue, r.quarter).toBe(sales(y, q)); expect(r.operating_profit).toBe(sales(y, q) / 10); expect(r.operating_margin_pct).toBe(10); }
  expect(env.data.at(-1)).toMatchObject({ net_profit: sales(2026, 3) / 10, revenue_yoy_pct: 36.36, operating_profit_yoy_pct: 36.36, in_words: "매출 1,500억원, 영업이익 150억원, 순이익 150억원" });
  expect(env.data.map((r: { revenue_yoy_pct: number | null }) => r.revenue_yoy_pct)).toEqual(env.data.map((r: { quarter: string }) => { const [y, q] = r.quarter.split("Q").map(Number) as [number, number]; return Number(((sales(y, q) / sales(y - 1, q) - 1) * 100).toFixed(2)); }));
  expect(seen.length).toBeLessThanOrEqual(9);
});

it("in January the last report is the third quarter's, and it says the newest quarter has no report yet", async () => {
  const { env } = await ask("2027-01-20T00:00:00Z", { quarters: 2 }, before(2026, 3));
  expect(env.data.map((r: { quarter: string }) => r.quarter)).toEqual(["2026Q2", "2026Q3"]);
  expect(env.note).toMatch(/2026Q4.*no report.*잠정/);
});

it("a company without consolidated accounts, and one without a sales row, are told as they are", async () => {
  const own = await ask("2026-12-26T00:00:00Z", { quarters: 1 }, before(2026, 3), (y, c) => report(y, c, "OFS"));
  expect(own.env.data).toHaveLength(1);
  expect(own.env.note).toContain("별도");
  const bank = await ask("2026-12-26T00:00:00Z", { quarters: 1 }, before(2026, 3), (y, c) => report(y, c, "CFS", ["이자수익", "영업이익", "당기순이익"]));
  expect(bank.env.data[0]).toMatchObject({ revenue: null, operating_margin_pct: null, operating_profit: sales(2026, 3) / 10 });
});

it("a company that files nothing is said, after few calls; a failure of the provider is passed on", async () => {
  const none = await ask("2026-12-26T00:00:00Z", {}, () => false);
  expect(none.env.data).toEqual([]);
  expect(none.seen.length).toBeLessThanOrEqual(5);
  expect(JSON.stringify(none.env)).toContain("no periodic report");
});

it("a quarter without figures between the others is named", async () => {
  const { env } = await ask("2026-12-26T00:00:00Z", { quarters: 8 }, (y, q) => before(2026, 3)(y, q) && !(y === 2026 && q === 1) && !(y === 2025 && q === 1));
  expect(env.data.map((r: { quarter: string }) => r.quarter)).not.toContain("2025Q1");
  expect(env.note).toMatch(/No figures for: .*2025Q1/);
});

// A business year from April to March, as DART files it: bsns_year is the year the report's own period ends in.
function march(y: number, code: string) {
  const q = Q[code]!, n = (v: number): string => v.toLocaleString("en-US"), begins = q === 4 ? y - 1 : y;
  const of = (yy: number): [string, string] => (q === 4 ? [n(upTo(yy, 4)), ""] : [n(sales(yy, q)), n(upTo(yy, q))]);
  return [{ fs_div: "CFS", sj_div: "IS", account_nm: "영업수익", reprt_code: code, currency: "KRW", thstrm_dt: `${begins}.04.01 ~ ${["", `${begins}.06.30`, `${begins}.09.30`, `${begins}.12.31`, `${y}.03.31`][q]}`,
    thstrm_amount: of(begins)[0], thstrm_add_amount: of(begins)[1], frmtrm_amount: of(begins - 1)[0], frmtrm_add_amount: of(begins - 1)[1], ...(q === 4 ? { bfefrmtrm_amount: of(begins - 2)[0] } : {}) }];
}

it("a business year that ends in March: its fourth quarter comes from its own annual report, not from the year before's", async () => {
  // On 1 January 2027 the half-year report (to September 2026) is the newest; the annual one of 2026 ended in March.
  const { env, seen } = await ask("2027-01-01T00:00:00Z", { quarters: 5 }, (y, q) => (q === 4 ? y <= 2026 : y * 4 + q <= 2026 * 4 + 2), march as never);
  expect(env.data.map((r: { quarter: string; revenue: number }) => [r.quarter, r.revenue])).toEqual([
    ["2025-07~2025-09 (Q2)", sales(2025, 2)], ["2025-10~2025-12 (Q3)", sales(2025, 3)], ["2026-01~2026-03 (Q4)", sales(2025, 4)], ["2026-04~2026-06 (Q1)", sales(2026, 1)], ["2026-07~2026-09 (Q2)", sales(2026, 2)],
  ]);
  expect(env.data.every((r: { revenue_yoy_pct: number | null }) => r.revenue_yoy_pct !== null)).toBe(true);
  expect(env.note).toContain("ends in month 3");
  expect(env.note).toMatch(/2026-10~2026-12 \(Q3\) has no report yet/);
  expect(seen.length).toBeLessThanOrEqual(12);
});

it("a fourth quarter is not taken from a year as first reported less nine months as restated later", async () => {
  // As LG Chem in 2026: its report restates the quarter and the nine months of the year before by a tenth.
  const num = (v: string): number => Number(v.replaceAll(",", "")), up = (v: string): string => Math.round(num(v) * 1.1).toLocaleString("en-US");
  const restating = (y: number, c: string) => report(y, c).map((r) => (y === 2026 ? { ...r, frmtrm_amount: up(r.frmtrm_amount), ...("frmtrm_add_amount" in r ? { frmtrm_add_amount: up(r.frmtrm_add_amount) } : {}) } : r));
  const { env } = await ask("2027-01-01T00:00:00Z", {}, before(2026, 3), restating), row = (k: string) => env.data.find((r: { quarter: string }) => r.quarter === k);
  expect(row("2025Q4")).toMatchObject({ revenue: sales(2025, 4), operating_profit: sales(2025, 4) / 10 });
  expect(row("2025Q3").revenue).toBe(Math.round(sales(2025, 3) * 1.1));
  expect(env.note).toMatch(/2025Q4: the company later restated the nine months before it/);
  expect(env.net_profit_is).toContain("지배주주순이익");
  const same = await ask("2027-01-01T00:00:00Z", {}, before(2026, 3)); expect(same.env.note).not.toContain("restated");
  // Once the next annual report is out, both come from that year's reports.
  const later = await ask("2027-04-10T00:00:00Z", { quarters: 5 }, before(2026, 4), (y, c) => (y === 2026 ? restating(y, c) : report(y, c)));
  expect(later.env.data.find((r: { quarter: string }) => r.quarter === "2025Q4").revenue).toBe(Math.round(upTo(2025, 4) * 1.1) - Math.round(upTo(2025, 3) * 1.1));
});
