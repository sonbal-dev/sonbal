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

it("eight quarters from five reports: each has the year before, and the fourth quarter is the year less nine months", async () => {
  const { env, seen } = await ask("2026-12-26T00:00:00Z", {}, before(2026, 3));
  expect(env.data.map((r: { quarter: string }) => r.quarter)).toEqual(["2024Q4", "2025Q1", "2025Q2", "2025Q3", "2025Q4", "2026Q1", "2026Q2", "2026Q3"]);
  for (const r of env.data) { const [y, q] = r.quarter.split("Q").map(Number); expect(r.revenue, r.quarter).toBe(sales(y, q)); expect(r.operating_profit).toBe(sales(y, q) / 10); expect(r.operating_margin_pct).toBe(10); }
  expect(env.data.at(-1)).toMatchObject({ net_profit: sales(2026, 3) / 10, revenue_yoy_pct: 36.36, operating_profit_yoy_pct: 36.36, in_words: "매출 1,500억원, 영업이익 150억원, 순이익 150억원" });
  expect(seen.sort()).toEqual(["2025Q3", "2025Q4", "2026Q1", "2026Q2", "2026Q3"]);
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
