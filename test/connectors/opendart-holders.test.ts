// opendart_holder_changes: the last holding report of a span against the last one before it, for every company the holder filed on.
import { describe, expect, it } from "vitest";
import { BUILTIN_MODULES } from "../../src/connectors/builtin.js";
import { fakeClock } from "../helpers/clock.js";
import { GET, REPO_CONNECTORS, testCore } from "../helpers/test-core.js";

const filing = (corp_code: string, corp_name: string, flr_nm = "국민연금공단") => ({ corp_code, corp_name, stock_code: corp_code.slice(2), corp_cls: "Y", report_nm: "x", rcept_no: "1", flr_nm, rcept_dt: "20261201" });
const big = (no: string, day: string, pct: string, shares: string, repror = "국민연금공단") => ({ rcept_no: no, rcept_dt: day, repror, stkqy: shares, stkqy_irds: shares, stkrt: pct, stkrt_irds: pct });
const own = (no: string, day: string, pct: string, shares: string, repror = "국민연금공단") => ({ rcept_no: no, rcept_dt: day, repror, sp_stock_lmp_cnt: shares, sp_stock_lmp_irds_cnt: shares, sp_stock_lmp_rate: pct, sp_stock_lmp_irds_rate: pct });
const REPORTS: Record<string, { major: unknown[]; own: unknown[] }> = {
  // Back over 10%: its own change column says 10.06 points and all its shares.
  "00000001": { major: [big("20260401000001", "2026-04-01", "9.90", "8,000,000")], own: [own("20260810000001", "2026-08-10", "9.44", "7,876,390"), own("20260811000009", "2026-08-11", "0.10", "10", "김임원"), own("20261222000001", "2026-12-22", "10.06", "8,398,348")] },
  "00000002": { major: [big("20260702000001", "2026-07-02", "8.12", "7,916,541"), big("20261002000001", "2026-10-02", "7.08", "6,899,941")], own: [] },
  "00000003": { major: [big("20261105000001", "2026-11-05", "5.02", "1,000")], own: [] },
};
async function changes(args: Record<string, unknown>) {
  const pages: string[] = [];
  const core = await testCore({ builtinDir: REPO_CONNECTORS, builtinModules: BUILTIN_MODULES, secrets: { "opendart.default.api_key": "k" }, clock: fakeClock(Date.UTC(2026, 11, 25, 3)), respond: (r) => {
    const q = r.url.searchParams, ok = (list: unknown[], more = {}) => ({ status: 200, json: list.length ? { status: "000", message: "정상", ...more, list } : { status: "013", message: "조회된 데이타가 없습니다." } });
    if (r.url.pathname === "/api/list.json") {
      const page = q.get("page_no")!;
      pages.push(`${q.get("corp_cls")}${page} ${q.get("bgn_de")}-${q.get("end_de")}`);
      if (q.get("corp_cls") === "K") return ok([]);
      return ok(page === "1" ? [filing("00000001", "가"), filing("00000009", "남", "다른운용")] : [filing("00000002", "나"), filing("00000003", "다"), filing("00000001", "가")], { total_page: 2 });
    }
    const of = REPORTS[q.get("corp_code")!]!;
    return ok(r.url.pathname.includes("majorstock") ? of.major : of.own);
  } });
  const env = await core.registry.get("opendart")!.module.tools!.holder_changes!.handler(args, core.pipeline.context("opendart", undefined, GET));
  return { env, pages, core };
}

describe("opendart_holder_changes", () => {
  it("compares with the last report before the span, not with the filing's own change", async () => {
    const { env, pages } = await changes({ holder: "국민연금" });
    expect(pages.sort()).toEqual(["K1 20260927-20261225", "Y1 20260927-20261225", "Y2 20260927-20261225"]);
    expect(env).toMatchObject({ ok: true, companies: 3, raised: 1, cut: 1, note: expect.stringContaining("No earlier report, so no change is known: 다.") });
    expect(env.note).toContain("The holder files as 국민연금공단.");
    expect(env.data).toEqual([
      { company: "가", code: "000001", market: "KOSPI", reported: "2026-12-22", stake_pct: 10.06, shares: 8398348, before_pct: 9.44, before_reported: "2026-08-10", change_pp: 0.62, shares_change: 521958 },
      { company: "나", code: "000002", market: "KOSPI", reported: "2026-10-02", stake_pct: 7.08, shares: 6899941, before_pct: 8.12, before_reported: "2026-07-02", change_pp: -1.04, shares_change: -1016600 },
      expect.objectContaining({ company: "다", change_pp: null, first_report: true }),
    ]);
  });

  it("the cuts first; a holder without filings and a span that is too long are said", async () => {
    const fall = await changes({ holder: "국민연금공단", market: "kospi", order: "fall", limit: 1 });
    expect((fall.env.data as { company: string }[]).map((r) => r.company)).toEqual(["나"]);
    expect(fall.env.note).toContain("Shown: 1 of 3 companies");
    expect((await changes({ holder: "국민연금" })).env.note).not.toContain("Shown:");
    expect(fall.pages.some((p) => p.startsWith("K"))).toBe(false);
    expect((await changes({ holder: "없는펀드" })).env).toMatchObject({ ok: true, data: [], note: expect.stringMatching(/no holding report .* Holders that filed on several companies then \(number of companies\): 국민연금공단 \(3\)\.$/) });
    const long = await changes({ holder: "국민연금", start: "20260101" });
    expect(long.env).toMatchObject({ ok: false, cause: "bad_request" });
    expect(long.core.requests).toHaveLength(0);
  });
});

it("two holders with the asked word in their names are compared each with its own reports", async () => {
  REPORTS["00000004"] = { major: [big("20260601000001", "2026-06-01", "5.00", "500", "미래에셋자산운용"), big("20261001000001", "2026-10-01", "6.00", "600", "미래에셋자산운용"), big("20261101000001", "2026-11-01", "9.00", "900", "미래에셋증권 주식회사")], own: [own("20261201000001", "2026-12-01", "9.50", "950", "미래에셋증권")] };
  const core = await testCore({ builtinDir: REPO_CONNECTORS, builtinModules: BUILTIN_MODULES, secrets: { "opendart.default.api_key": "k" }, clock: fakeClock(Date.UTC(2026, 11, 25, 3)), respond: (r) => {
    const list = r.url.pathname === "/api/list.json" ? (r.url.searchParams.get("corp_cls") === "Y" ? [filing("00000004", "라", "미래에셋자산운용")] : []) : r.url.pathname.includes("majorstock") ? REPORTS["00000004"]!.major : REPORTS["00000004"]!.own;
    return { status: 200, json: { status: "000", message: "정상", total_page: 1, list } };
  } });
  const env = await core.registry.get("opendart")!.module.tools!.holder_changes!.handler({ holder: "미래에셋" }, core.pipeline.context("opendart", undefined, GET));
  expect(env.data).toEqual([
    expect.objectContaining({ company: "라", holder: "미래에셋자산운용", stake_pct: 6, before_pct: 5, change_pp: 1 }),
    expect.objectContaining({ company: "라", holder: "미래에셋증권 주식회사", stake_pct: 9.5, change_pp: null, first_report: true }),
  ]);
  expect(env).toMatchObject({ companies: 1, note: expect.stringContaining("2 holders") });
});
