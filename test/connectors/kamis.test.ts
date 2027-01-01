// kamis_prices: a holiday's page names the last survey day; the tables' spans; names people use; meat by its own pages.
import { expect, it } from "vitest";
import { cutsOf, tableRows } from "../../connectors/kamis.js";
import { BUILTIN_MODULES } from "../../src/connectors/builtin.js";
import { GET, REPO_CONNECTORS, testCore } from "../helpers/test-core.js";

const th = (s: string) => `<th scope="row" class="lvl1">${s}</th>`, td = (s: string) => `<td>${s}</td>`;
const produce = (rows: string[][]) => `<table id="itemTable_1"><thead><tr>${["품목", "품종", "단위", "등급", "당일 (12/24)", "1일전", "1주일전", "2주일전", "1년전", "평년"].map((h) => `<th>${h}<button><i></i></button></th>`).join("")}</tr></thead><tbody>${rows.map((r) => `<tr>${r.slice(0, 4).map(th).join("")}${r.slice(4).map(td).join("")}</tr>`).join("")}</tbody></table>`;
const none = `<table id="itemTable_1"><tr><td colspan="4">검색조건에 해당하는 데이터가 없습니다. 가장 최근 조사일은 <a href="#">2026.12.24</a>일 입니다.</td></tr></table>`;
const FISH = `<table class="wtable3" id="itemTable_1"><tr><th colspan="3">구분</th><th>당일</th><th>1일전</th><th>1주일전</th><th>2주일전</th><th>일평년</th></tr>
<tr><td rowspan="3">고등어</td><td rowspan="1">국산(염장)(1손)</td><td>-</td><td>5,822</td><td>5,048</td><td>5,025</td><td>5,436</td><td>-</td></tr>
<tr><td rowspan="2">국산(냉장)(1마리)</td><td>大</td><td>4,745</td><td>4,746</td><td>4,688</td><td>4,336</td><td>-</td></tr>
<tr><td>中</td><td>-</td><td>3,123</td><td>-</td><td>-</td><td>-</td></tr></table>`;
const cut = (n: number, grade: string, avg: string[]) => `<span id="title_${n}"> 축산물 / 소 / 등심, 등급 : ${grade} , 단위 : 100g </span><script>if (a < b) x();</script><table class="tbl col" id="itemTable_${n}"><thead><tr><th>구분</th>${avg.map((_, i) => `<th>12월 ${23 + i}일<button></button></th>`).join("")}</tr></thead><tr><th>평균</th>${avg.map(td).join("")}</tr><tr><th>최고</th>${avg.map(() => td("9")).join("")}</tr></table>`;
const MEAT = `<ul><li>농산물 / 축산물 / 수산물</li></ul>${cut(2, "1등급", ["12,000", "12,100", "-"])}${cut(1, "1++등급", ["16,000", "16,400", "16,500"])}`;
const MEAT_LAST_YEAR = `${cut(2, "1등급", ["10,000"])}`;

it("reads a table whose cells span rows", () => {
  expect(tableRows(FISH)[3]).toEqual(["고등어", "국산(냉장)(1마리)", "中", "-", "3,123", "-", "-", "-"]);
  expect(cutsOf(MEAT).map((c) => [c.grade, c.average[0]])).toEqual([["1등급", 12000], ["1++등급", 16000]]);
});

it("kamis_prices falls back to the last survey day, finds items by the names people use, and reads meat", async () => {
  const core = await testCore({ builtinDir: REPO_CONNECTORS, builtinModules: BUILTIN_MODULES, respond: (q) => {
    const p = q.url.searchParams, day = p.get("regday") === "2026-12-24";
    if (q.url.pathname.includes("livestock")) return { status: 200, text: Date.parse(p.get("endday")!) < Date.now() - 300 * 864e5 ? MEAT_LAST_YEAR : MEAT, headers: { "content-type": "text/html" } };
    return { status: 200, headers: { "content-type": "text/html" }, text: !day ? none : q.url.pathname.includes("fisheries") ? FISH
      : produce([["배추", "월동", "1포기", "상품", "3,179", "3,218", "3,236", "3,300", "4,837", "3,728"], ["알배기배추", "알배기배추", "1포기", "상품", "2,000", "-", "-", "-", "-", "-"], ["파", "대파", "1kg", "상품", "2,500", "-", "-", "-", "-", "-"]]) };
  } });
  const ask = (args: Record<string, unknown>) => core.registry.get("kamis")!.module.tools!.prices!.handler(args, core.pipeline.context("kamis", undefined, GET));
  const r = await ask({ item: "대파, 고등어, 등심" });
  expect(r.ok, String(r.error)).toBe(true);
  expect(r.data).toMatchObject([{ item: "파", won: 2500, day_before: null }, { item: "고등어", kind: "국산(염장)", unit: "1손", won: 5822 }, { grade: "大", won: 4745 }, { grade: "中", won: null, day_before: 3123 }, { item: "소", kind: "등심", grade: "1등급", unit: "100g", won: 12100, day_before: 12000, year_ago: 10000 }, { grade: "1++등급", won: 16500, day_before: 16400, year_ago: null }]);
  expect(r.survey_day).toBe("2026-12-24");
  expect(String(r.note)).toMatch(/the last survey/);
  expect(((await ask({ item: "배추" })).data as { item: string }[]).map((x) => x.item)).toContain("배추");
  expect(String((await ask({ item: "두리안" })).hints)).toContain("It has: 배추, 알배기배추, 파, 고등어");
  expect(String((await ask({ date: "2026-12-25" })).hints)).toContain("the last one is 2026-12-24");
  expect(await ask({ date: "2999-01-01" })).toMatchObject({ ok: false });
});

it("a holiday's page, and that of a week after one, lack a column: every price keeps its own day", async () => {
  const page = (heads: string[], rows: string[][]) => `<table id="itemTable_1"><thead><tr>${heads.map((h) => `<th>${h}<button>x</button></th>`).join("")}</tr></thead>${rows.map((r) => `<tr>${r.map(td).join("")}</tr>`).join("")}</table>`;
  const fish = (heads: string[], row: string[]) => `<table id="itemTable_1"><tr><th colspan="3">구분</th>${heads.map((h) => `<th>${h}</th>`).join("")}</tr><tr>${row.map(td).join("")}</tr></table>`;
  const four = ["품목", "품종", "단위", "등급"], apple = ["사과", "후지", "10개", "상품"], mackerel = ["고등어", "국산(냉장)(1마리)", "大"], days: string[] = [];
  const core = await testCore({ builtinDir: REPO_CONNECTORS, builtinModules: BUILTIN_MODULES, respond: (q) => {
    const day = q.url.searchParams.get("regday")!, sea = q.url.pathname.includes("fisheries"); days.push(day);
    const text = day === "2023-01-01" ? (sea ? fish(["1일전 (12/31)", "2주일전 (12/18)", "일평년"], [...mackerel, "4,598", "4,736", "-"]) : page([...four, "1일전 (12/31)", "2주일전 (12/18)", "1년전", "평년"], [[...apple, "17,265", "19,288", "27,923", "26,845"]]))
      : sea ? fish(["당일 (12/31)", "1일전 (12/30)", "2주일전 (12/17)", "일평년"], [...mackerel, "4,598", "4,635", "4,688", "-"]) : page([...four, "당일 (12/31)", "1일전 (12/30)", "2주일전 (12/17)", "1년전", "평년"], [[...apple, "17,265", "19,716", "19,335", "27,823", "26,771"]]);
    return { status: 200, headers: { "content-type": "text/html" }, text };
  } });
  const ask = (args: Record<string, unknown>) => core.registry.get("kamis")!.module.tools!.prices!.handler(args, core.pipeline.context("kamis", undefined, GET));
  const r = await ask({ item: "사과, 고등어", date: "2022-12-31" });
  expect(r.data).toMatchObject([{ won: 17265, day_before: 19716, week_ago: null, two_weeks_ago: 19335, year_ago: 27823, usual_year: 26771 }, { grade: "大", won: 4598, day_before: 4635, week_ago: null, two_weeks_ago: 4688, usual_year: null }]);
  const h = await ask({ item: "사과", date: "2023-01-01" }); expect(h.data).toEqual([]); expect(String(h.hints)).toContain("the last one is 2022-12-31");
});
