// The order of pre-sales by interest, as Naver ranks them, on a made-up site.
import { describe, expect, it } from "vitest";
import { naverpresale } from "../../connectors/naverpresale.js";
import type { ConnectorContext } from "../../src/connectors/api.js";

const sale = (id: number, name: string, step: string, code = "4100000000"): object => ({ build_dtl_cd: id, supp_cd: 1, build_nm: name, address: code.startsWith("41") ? "경기도 수원시" : "서울시 서초구", bubdong_code: code, bclass_nm: "아파트", supp_proc_step_nm: step, total_house_cnt: 100, min_price: 500000000, max_price: 600000000, schdl_info: {} });
const ALL = [sale(1, "가단지", "분양중"), sale(2, "나단지", "분양중"), sale(3, "다단지", "입주예정"), sale(4, "라단지", "분양계획"), sale(5, "마단지", "분양중", "1165000000")];
function site(hot: (body: Record<string, string>) => object) {
  const asked: Array<Record<string, string>> = [];
  const ctx = { now: () => Date.parse("2026-12-31T03:00:00Z"), usable: () => false, use: async () => ({ ok: false }),
    get: async (_: string, path: string, o: { body: Record<string, string> }) => { if (path.endsWith("/map/complex")) return { ok: true, data: { result: { list: ALL } } }; asked.push(o.body); return hot(o.body); } } as unknown as ConnectorContext;
  return { ctx, asked };
}
const list = (ids: number[], more = false): object => ({ ok: true, data: { result: { has_next_page: more, list: ids.map((id) => ({ build_dtl_cd: id })) } } });

describe("naverpresale_schedule_list by popularity", () => {
  it("puts them in Naver's order with the place each has, those without one last", async () => {
    const { ctx, asked } = site((b) => (b.page === "1" ? list([3, 2, 90, 91, 92, 93, 94, 95, 96, 97], true) : list([1])));
    const env = await naverpresale.tools!.schedule_list!.handler({ region: "경기", sort: "popular" }, ctx);
    expect(env).toMatchObject({ ok: true, data: { rows: [{ build_nm: "나단지", popular_rank: 2 }, { build_nm: "가단지", popular_rank: 11 }, { build_nm: "라단지" }] }, note: expect.stringContaining("by interest at Naver") });
    expect(asked[0]).toMatchObject({ type: "hot", bubdong_code: "4100000000", page: "1" }); expect(asked).toHaveLength(2);
  });
  it("a list that cannot be read is no order made up", async () => {
    const { ctx } = site(() => ({ ok: false, cause: "rate_limited", error: "429" }));
    expect(await naverpresale.tools!.schedule_list!.handler({ sort: "popular" }, ctx)).toMatchObject({ ok: false, cause: "rate_limited" });
  });
});
