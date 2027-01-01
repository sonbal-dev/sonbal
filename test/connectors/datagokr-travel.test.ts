import { expect, it } from "vitest";
import { ordinaryPassport } from "../../connectors/datagokr-travel.js";
import { BUILTIN_MODULES } from "../../src/connectors/builtin.js";
import { GET, REPO_CONNECTORS, testCore } from "../helpers/test-core.js";

const answer = (item: unknown) => ({ response: { header: { resultCode: "0", resultMsg: "정상" }, body: { dataType: "JSON", items: { item }, numOfRows: 300, pageNo: 1, totalCount: 1 } } });
const visa = (nm: string, cn: string) => ({ country_nm: nm, have_yn: "Y", gnrl_pspt_visa_yn: "Y", gnrl_pspt_visa_cn: cn });
const start = async (special: { status?: number; items?: unknown[] }) => {
  const core = await testCore({ builtinDir: REPO_CONNECTORS, builtinModules: BUILTIN_MODULES, secrets: { "datagokr.default.service_key": "k" }, respond: (req) => {
    const p = req.url.pathname;
    if (p.includes("EntranceVisa")) return { status: 200, json: answer([visa("미얀마", "X"), visa("인도", ""), visa("일본", "90일")]) };
    if (p.includes("Sptravel")) return special.items === undefined ? { status: special.status ?? 500, json: {} } : { status: 200, json: answer(special.items) };
    return { status: 200, json: answer({ alarm_lvl: "1", country_nm: "태국", country_iso_alp2: "TH", region_ty: "일부", remark: "그 외 전역&amp;nbsp;&amp;nbsp;" }) };
  } });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const use = async (tool: string, args: Record<string, unknown>): Promise<any> => core.registry.get("datagokr")!.module.tools![tool]!.handler(args, core.pipeline.context("datagokr", undefined, GET));
  return { core, use };
};

it("a country that asks for a visa is not told as visa-free by its Y", async () => {
  const env = await (await start({ items: [] })).use("entry_visa", {});
  expect(env.data.response.body.items.item.map((x: { ordinary_passport: string }) => x.ordinary_passport)).toEqual([
    "a visa (or electronic visa) is needed before going", expect.stringContaining("does not say"), "no visa needed: 90일",
  ]);
  expect(env.note).toContain("ESTA");
});

it("reads the ministry's ways of writing it", () => {
  for (const t of ["복수:O(90일) 단수:해당없음", "복수여권:인정", "30일(한시적 일방조치~28.12.31까지)", "복수여권: O(30일) 단수여권: X", "복수여권:O (6개월) 단수여권:인정"]) expect(ordinaryPassport(t)).toMatch(/^no visa needed/);
  expect(ordinaryPassport("X 2019.7.18.(목)부터 협정 중지")).toBe("a visa (or electronic visa) is needed before going: 2019.7.18.(목)부터 협정 중지");
  expect(ordinaryPassport("-")).toContain("does not say");
});

it("special advisories in force stand beside the levels; those the ministry no longer shows do not", async () => {
  const row = (iso: string, ty: string | null, remark: string) => ({ country_nm: "태국", country_iso_alp2: iso, evacuate_region_ty: ty, evacuate_rcmnd_remark: remark });
  const { core, use } = await start({ items: [row("TH", "일부", "치앙센, 매싸이 국경검문소"), row("TH", null, "옛 지역")] });
  const env = await use("travel_alert", { country: "TH" });
  expect(env.special_advisories).toEqual([{ country_nm: "태국", country_iso_alp2: "TH", region_ty: "일부", remark: "치앙센, 매싸이 국경검문소" }]);
  expect(env.data.response.body.items.item[0].remark).toBe("그 외 전역");
  expect(core.requests.find((r) => r.url.pathname.includes("Sptravel"))!.url.searchParams.get("cond[country_iso_alp2::EQ]")).toBe("TH");
  const without = await (await start({})).use("travel_alert", { country: "TH" });
  expect(without.ok).toBe(true);
  expect(without.special_advisories).toBeUndefined();
  expect(without.note).toContain("could not be read");
});
