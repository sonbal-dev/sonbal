// applyhome_results: the official 청약홈 opens a complex by a number that only the raw page of its list carries.
// The pages were read on 2026-12-31 (래미안 레벤투스 2024000371; 84A is the one 아실 shows with 0 applicants).
import { describe, expect, it } from "vitest";
import { BUILTIN_MODULES } from "../../src/connectors/builtin.js";
import { GET, REPO_CONNECTORS, testCore } from "../helpers/test-core.js";

const line = (n: string, name: string) => `<tr data-pbno="${n}" data-hmno="${n}" data-honm="${name}"> <td>서울</td> <td>민영</td> <td>분양주택</td> <td class="txt_l"><a href="#b"><b>${name}</b></a></td> <td>삼성물산(주)</td> <td><a href="tel:02-1">☎ 02-1</a></td> <td>2023-07-26</td> <td>2023-08-05 ~ 2023-08-08</td> <td>2023-08-14</td> <td><button>신청현황</button></td> <td><button>경쟁률</button></td> </tr>`;
const NAMES: Array<[string, string]> = [["2024000371", "래미안 레벤투스"], ["2025000001", "래미안 원페를라"], ["2024000100", "래미안 원베일리"], ["2024000101", "래미안 원베일리(조합원 취소분)"], ...Array.from({ length: 9 }, (_, i): [string, string] => [`20230000${10 + i}`, `둘째 마을 ${i}단지`])];
const LEFT = (n: string, name: string, days: string) => `<tr data-pbno="${n}" data-hmno="${n}" data-hsecd="04" data-honm="${name}"> <td>경북</td> <td>무순위(사후)</td> <td><b>${name}<img src="x"/></b></td> <td>시행사</td> <td>2023-11-08</td> <td> ${days} </td> <td>2099-01-07</td> <td>경쟁률</td> </tr>`;
const DETAIL = `<div>입주자모집공고 주요정보 <table><tr><th>래미안 레벤투스</th></tr><tr><th>공급위치</th><td>서울특별시 강남구 도곡동 540번지 일대</td></tr><tr><th>공급규모</th><td>133세대</td></tr></table>
<table><tr><th>모집공고일</th><td>2024-07-26 (매일경제 )</td></tr><tr><th rowspan="3">청약접수</th><td>특별공급</td><td>2024-08-05</td><td>2024-08-05</td></tr><tr><td>2순위</td><td>2024-08-08</td><td>2024-08-08</td></tr><tr><th>당첨자 발표일</th><td>2024-08-14</td></tr></table>
<table><tr><th>주택 구분</th></tr><tr><td rowspan="2">민영</td><td>084.9200A</td><td>116.3200</td><td>4</td><td>0</td><td>4</td><td>2024000371(06)</td></tr><tr><td>084.9800B</td><td>115.9000</td><td>5</td><td>2</td><td>7</td><td>2024000371(07)</td></tr></table>
<table><tr><td>084.9200A</td><td>0</td><td>0</td><td>0</td><td>0</td><td>0</td><td>0</td><td>0</td><td>0</td><td>0</td><td>0</td></tr></table>
<table><tr><td>084.9200A</td><td>227,680</td><td rowspan="2">청약통장으로 청약(청약금 없음)</td></tr><tr><td>084.9800B</td><td>222,210</td></tr></table> * 입주예정월 : 2026.10 </div>`;
const row = (ty: string, homes: number, rank: string, where: string, applied: string, rate: string, tail: string) => `<tr data-ty="x" data-sem="${where}"><td>${ty}</td><td>${homes}</td><td>${rank}</td><td>${where}</td><td>${applied}</td><td>${rate}</td>${tail}</tr>`;
const RESULT = `<table>${row("084.9200A", 4, "1순위", "해당지역", "4,139", "1034.75", '<td>1순위 해당지역 마감(청약 접수 종료)</td><td rowspan="2">해당지역</td><td rowspan="2">74</td><td rowspan="2">74</td><td rowspan="2">74</td>')}${row("084.9200A", 4, "1순위", "기타지역", "0", "-", "<td>1순위 해당지역 마감(청약 접수 종료)</td><td>-</td><td>-</td><td>-</td><td>-</td>")}
${row("084.9800B", 5, "1순위", "해당지역", "2", "(&Delta;3)", "<td>청약 접수 종료</td><td>해당지역</td><td>0</td><td>0</td><td>0</td>")}</table>`;
const SOON = `<table>${row("084.9200A", 4, "1순위", "해당지역", "0", "", '<td colspan="5">청약 접수일 미도래</td>')}</table>`;
// Read on 2026-12-31: 더샵 퍼스트월드 2026950099, two of its five types; the days are moved before the clock of the tests.
const OTHER = `<div>입주자모집공고 주요정보 <table><tr><th colspan="2">더샵 퍼스트월드</th></tr><tr><th>공급위치</th><td>서울특별시 중랑구 상봉동 83-1번지 일대</td></tr><tr><th>공급규모</th><td>308세대</td></tr></table><a href="https://static.applyhome.co.kr/ai/aia/getAtchmnfl.do?houseManageNo=2026950099&amp;pblancNo=2026950099&amp;atchmnflSeqNo=2038048&amp;atchmnflSn=4">모집공고문 보기</a>
<table><tr><th>모집공고일</th><td>2023-10-26 (헤럴드경제신문)</td></tr><tr><th>청약접수</th><td>2023-11-01 ~ 2023-11-01</td></tr><tr><th>당첨자 발표일</th><td>2023-11-04(https://example.com)</td></tr></table>
<table><tr><td rowspan="2">오피스텔</td><td>1</td><td>84OA</td><td>84.9758</td><td>44</td><td>2026950099(01)</td></tr><tr><td>2</td><td>84OB</td><td>84.9657</td><td>88</td><td>2026950099(04)</td></tr></table>
<table><tr><td>1</td><td>84OA</td><td>98,040</td><td>300</td></tr><tr><td>2</td><td>84OB</td><td>105,650</td><td>300</td></tr></table> * 입주예정월 : 2029-08 </div>`;
const OTHER_RESULT = `<table><tr><td>1</td><td>176</td><td>거주자우선</td><td>184</td><td>5.26</td></tr><tr><td>2</td><td>132</td><td>기타</td><td>20</td><td>(△112)</td></tr></table>`;
// Read on 2026-12-31: 위례자이 더 시티 2024930031, homes of a 특별공급 given back: in the list of 무순위, with the tables of a first sale.
const GIVEN_BACK = `<div>입주자모집공고 주요정보 <table><tr><th colspan="2">위례자이 더 시티</th></tr><tr><th>공급위치</th><td>경기도 성남시 수정구 창곡동 512</td></tr><tr><th>공급규모</th><td>8세대</td></tr></table>
<table><tr><th>모집공고일</th><td>2024-07-01</td></tr><tr><th rowspan="3">청약접수</th><th>구분</th><th>접수기간</th><th>접수장소</th></tr><tr><td>특별공급</td><td>2024-07-08</td><td>인터넷</td></tr><tr><td>일반공급</td><td>-</td><td>인터넷</td></tr><tr><th>당첨자 발표일</th><td>2024-07-11</td></tr></table>
<table><tr><td rowspan="2">국민</td><td>074.9700B</td><td>101.2294</td><td>0</td><td>1</td><td>1</td><td>2024930031(01)</td></tr><tr><td>084.9600A</td><td>114.0884</td><td>0</td><td>3</td><td>3</td><td>2024930031(02)</td></tr><tr><td>계</td><td></td><td></td><td>0</td><td>4</td><td>4</td><td></td></tr></table>
<table><tr><th>주택형</th><th>공급금액(최고가 기준)</th><th>입주예정월</th></tr><tr><td>074.9700B</td><td>70,740</td><td>2024.08</td></tr><tr><td>084.9600A</td><td>80,090</td><td>2024.08</td></tr></table></div>`;
async function run(args: Record<string, unknown>, result: string | ((number: string) => string) = RESULT, tool = "results", detail = DETAIL) {
  const c = await testCore({ builtinDir: REPO_CONNECTORS, builtinModules: BUILTIN_MODULES, respond: (r) => {
    const q = r.url.searchParams, html = (text: string) => ({ status: 200, text, headers: { "content-type": "text/html;charset=UTF-8" } });
    if (r.url.hostname === "asil.kr") return { status: 200, json: [{ idx: "1", seq: "2018000718", name: "항동3단지", movein: "19년 03월", household: "732", addr: "구로구" }] };
    if (r.url.pathname.endsWith("selectAPTLttotPblancDetail.do")) return html(detail); if (r.url.pathname.endsWith("selectAPTCompetitionPopup.do")) return html(typeof result === "string" ? result : result(q.get("houseManageNo")!));
    if (r.url.pathname.endsWith("selectPRMOLttotPblancDetailView.do")) return html(OTHER); if (r.url.pathname.endsWith("selectPRMOCompetitionPopup.do")) return html(OTHER_RESULT);
    if (r.url.pathname.endsWith("selectAPTRemndrLttotPblancDetailView.do") && q.get("houseManageNo") === "2024930031") return html(GIVEN_BACK);
    if (r.url.pathname.endsWith("selectAPTRemndrLttotPblancListView.do") && q.get("beginPd") === "202101") return html("<table><tbody></tbody></table>");
    if (r.url.pathname.endsWith("selectAPTRemndrLttotPblancDetailView.do")) return html(`<table><tr><th>공급위치</th><td>경상북도 구미시 도량동</td></tr><tr><th>공급규모</th><td>217세대</td></tr></table><table><tr><td>098.9841A</td><td>217</td></tr></table> * 입주예정월 : 2030.02`);
    if (r.url.pathname.endsWith("selectAPTRemndrLttotPblancListView.do")) return html(`<table><tbody>${LEFT("2023910001", "구미 파크원 데시앙", "2099-01-04 ~ 2099-01-04")}${LEFT("2023910002", "지난 것", "2023-11-01 ~ 2023-11-02")}</tbody></table>`);
    if (r.url.pathname.endsWith("selectOtherLttotPblancListView.do")) return html(`<table><tbody><tr data-pbno="2023850060" data-hmno="2023850060" data-hsecd="03" data-honm="서면 지원 더뷰"> <td>부산</td> <td>공공지원민간임대</td> <td><b>서면 지원 더뷰</b></td> <td>(주)지원홀딩스</td> <td><a href="tel:051-1">☎ 051-1</a></td> <td>2023-11-10</td> <td>2023-11-01 ~ 2099-01-06</td> <td>2099-01-12</td> <td>경쟁률</td> </tr></tbody></table>`);
    const found = NAMES.filter(([, n]) => n.includes(q.get("houseNm") ?? "")), p = Number(q.get("pageIndex") ?? 1); return html(`<table><tbody>${found.slice(p * 10 - 10, p * 10).map(([n, name]) => line(n, name)).join("")}</tbody></table>`);
  } });
  const env = await c.registry.get("applyhome")!.module.tools![tool]!.handler(args, c.pipeline.context("applyhome", undefined, GET));
  return { env, data: env.data as Record<string, any>, asked: c.requests };
}

describe("applyhome_results", () => {
  it("looks for a name among 무순위 and 오피스텔 too, and opens the only one there is", async () => {
    const { env, data } = await run({ name: "구미 파크원" }); expect(env.error).toBeUndefined(); expect(data).toMatchObject({ kind: "무순위", number: "2023910001" });
    const lets = await run({ name: "서면 지원 더뷰" }); expect(lets.data).toMatchObject({ kind: "민간임대", number: "2023850060" });
    const none = await run({ name: "없는이름" }); expect(none.env.note).toContain("have none of that name either");
  });
  it("reads an 오피스텔 by its number from the page of its own kind, with 군, price and competition", async () => {
    const { env, data, asked } = await run({ number: "2026950099" }); expect(env.error).toBeUndefined();
    expect(asked[0]!.url.searchParams.get("houseSecd")).toBe("02"); expect(asked.some((r) => r.url.pathname.endsWith("selectAPTLttotPblancDetail.do"))).toBe(false);
    expect(data).toMatchObject({ kind: "오피스텔", name: "더샵 퍼스트월드", noticed: "2023-10-26", winners_announced: "2023-11-04", movein: "2029-08", notice: "https://static.applyhome.co.kr/ai/aia/getAtchmnfl.do?houseManageNo=2026950099&pblancNo=2026950099&atchmnflSeqNo=2038048&atchmnflSn=4" });
    expect(data.types).toEqual([{ group: "1군", type: "84OA", "exclusive_㎡": 84.9758, homes: 44, "price_만원": 98040, "fee_만원": 300 }, { group: "2군", type: "84OB", "exclusive_㎡": 84.9657, homes: 88, "price_만원": 105650, "fee_만원": 300 }]);
    expect(data.competition).toEqual([{ for: "1군", homes: 176, who: "거주자우선", applied: 184, competition: 5.26 }, { for: "2군", homes: 132, who: "기타", applied: 20, competition: "미달 112세대" }]);
  });
  it("calls the price of a 민간임대 a deposit", async () => { const { data } = await run({ number: "2026850060" }); expect(data.kind).toBe("민간임대"); expect(data.types[0]).toMatchObject({ "deposit_만원": 98040 }); expect(data.types[0]["price_만원"]).toBeUndefined(); });
  it("gives the types of a 무순위 by its number and says that the price is not on the site", async () => {
    const { env, data } = await run({ number: "2026910329" }); expect(env.error).toBeUndefined();
    expect(data).toMatchObject({ kind: "무순위", homes_offered: 217, types: [{ type: "98.9841A", homes: 217 }] }); expect(env.note).toContain("무순위");
  });
  it("reads homes given back whose notice has the tables of a first sale, with their price", async () => {
    const { env, data } = await run({ number: "2024930031" }); expect(env.error).toBeUndefined();
    expect(data).toMatchObject({ kind: "무순위", name: "위례자이 더 시티", homes_offered: 8, apply: "2024-07-08 ~ 2024-07-08", movein: "2024-08", types: [{ type: "74.97B", homes: 1, special: 1, "price_만원": 70740 }, { type: "84.96A", homes: 3, "price_만원": 80090 }] });
    expect(env.note).not.toContain("notice alone");
  });
  it("a name that is not in the months asked is looked for in all of them, and the answer says so", async () => {
    const { env, data } = await run({ name: "구미 파크원", from: "2021-01", to: "2021-12" }); expect(data).toMatchObject({ number: "2023910001" }); expect(env.note).toMatch(/^NOT from 202101 to 202112, .*of other months/);
    expect((await run({ name: "없는이름", from: "2021-01", to: "2021-12" })).data).toMatchObject({ total: 0 });
  });
  it("finds a complex by a name written together, and gives price, competition and scores by type", async () => {
    const { env, data, asked } = await run({ name: "래미안레벤투스" });
    expect(env.error).toBeUndefined(); expect(asked.at(-1)!.url.searchParams.get("houseManageNo")).toBe("2024000371");
    expect(data).toMatchObject({ page: "https://www.applyhome.co.kr/ai/aia/selectAPTLttotPblancDetail.do?houseManageNo=2024000371&pblancNo=2024000371", name: "래미안 레벤투스", address: "서울특별시 강남구 도곡동 540번지 일대", homes_offered: 133, noticed: "2024-07-26", winners_announced: "2024-08-14", movein: "2026-10" });
    expect(data.types).toEqual([
      { type: "84.92A", "supply_㎡": 116.32, pyeong: 35, homes: 4, general: 4, special: 0, "price_만원": 227680, applied: { "1순위 해당지역": 4139 }, competition: { "1순위 해당지역": 1034.75 }, result: "1순위 해당지역 마감(청약 접수 종료)", winning_score: { 해당지역: { low: 74, high: 74, average: 74 } } },
      { type: "84.98B", "supply_㎡": 115.9, pyeong: 35, homes: 7, general: 5, special: 2, "price_만원": 222210, applied: { "1순위 해당지역": 2 }, competition: { "1순위 해당지역": "미달 3세대" }, result: "청약 접수 종료" },
    ]);
  });
  it("by number the name and the days come from the notice itself, and nothing is said of a round not opened", async () => {
    const { env, data } = await run({ number: "2024000371" }, SOON);
    expect(data).toMatchObject({ name: "래미안 레벤투스", apply: "2024-08-05 ~ 2024-08-08" }); expect(data.types[0].competition).toBeUndefined(); expect(env.note).toContain("have not opened yet");
  });
  it("a public home whose builder takes the applications: who does, that a day here can be wrong, and only the homes left to the public", async () => {
    // Read on 2026-12-31: 시흥거모 A-10, 1순위 "from 21 December", which LH takes on 5 January.
    const lh = DETAIL.replace("133세대", "301세대").replace("<td>2024-08-05</td><td>2024-08-05</td></tr>", "<td>2024-08-05</td><td>2024-08-05</td><td>사업주체문의</td></tr>").replace("<td>2024-08-14</td>", '<td>2024-08-14 ( <a href="https://apply.lh.or.kr">https://apply.lh.or.kr</a> )</td>').replace("2024000371(07)</td></tr>", "2024000371(07)</td></tr><tr><td>계</td><td></td><td></td><td>9</td><td>2</td><td>11</td><td></td></tr>");
    const { env, data } = await run({ number: "2024000371" }, SOON, "results", lh);
    expect(env.error).toBeUndefined(); expect(data).toMatchObject({ homes_offered: 11, homes_with_presubscribed: 301, applications_taken_by: expect.stringContaining("https://apply.lh.or.kr") });
    expect(env.note).toContain("can be WRONG for a rank"); expect(env.note).toContain("naverpresale_schedule_list");
    const usual = await run({ number: "2024000371" }, SOON); expect(usual.data).toMatchObject({ homes_offered: 133 }); expect(usual.data).not.toHaveProperty("applications_taken_by"); expect(usual.env.note).not.toContain("WRONG");
  });
  it("several of a name are listed with their numbers; the one called exactly so is taken, the other named", async () => {
    const many = await run({ name: "래미안" }); expect(many.data).toMatchObject({ total: 4 }); expect(many.data.rows[0]).toMatchObject({ number: "2024000371", name: "래미안 레벤투스" });
    expect((await run({ name: "래미안 원베일리" })).env.note).toContain("래미안 원베일리(조합원 취소분) (2024000101");
  });
  it("reads every page of a list, and says so when it stops before the end", async () => {
    const all = await run({ region: "서울", from: "2023-01", size: 50 }); expect(all.data.total).toBe(13); expect(all.asked[0]!.url.searchParams.get("beginPd")).toBe("202301");
    const some = await run({ region: "서울", from: "2023-01", size: 5 }); expect(some.data).toMatchObject({ more: true }); expect(some.data.total).toBeUndefined();
  });
  it("of a notice older than the list the number comes from 아실, the prices from the notice, and the competition is said to be gone", async () => {
    const { env, data, asked } = await run({ name: "항동3단지" }, "<p>죄송합니다. 해당 데이터가 없습니다.</p>");
    expect(env.error).toBeUndefined(); expect(asked.at(-1)!.url.searchParams.get("houseManageNo")).toBe("2018000718"); expect(data.types[0]).toMatchObject({ "price_만원": 227680 }); expect(data.apply).toBe("2024-08-05 ~ 2024-08-08"); expect(env.note).toContain("no longer gives");
  });
  it("a name it has not is an empty list with the reason; without a name, region or month nothing is sent", async () => {
    expect((await run({ name: "헬리오시티" })).env.note).toContain("five years"); const none = await run({}); expect(none.env.ok).toBe(false); expect(none.asked).toHaveLength(0);
  });
});

describe("applyhome_ranking", () => {
  it("orders the closed notices by all applicants of the first round over the homes, or by the scores that won; one that cannot be read is told", async () => {
    const result = (n: string) => (n === "2024000371" ? RESULT : n === "2024000100" ? SOON : n === "2025000001" ? "<p>죄송합니다.</p>" : `<table>${row("084.0000A", 10, "1순위", "해당지역", "900", "50", '<td>마감</td><td>해당지역</td><td>60</td><td>80</td><td>70</td>')}${row("084.0000A", 10, "1순위", "기타지역", "100", "-", "<td>마감</td><td>-</td><td>-</td><td>-</td><td>-</td>")}</table>`);
    const { env, data, asked } = await run({ region: "서울", from: "2023-01", size: 2 }, result, "ranking"); expect(env.error).toBeUndefined(); expect(asked[0]!.url.searchParams.get("suplyAreaCode")).toBe("서울");
    expect(data.rows[0]).toMatchObject({ name: "래미안 레벤투스", general_homes: 9, applied_1st: 4141, competition: 460.11, hardest_type: { type: "84.92A", competition: 1034.75 }, score_high: 74, score_low: 74 });
    expect(data.rows[1]).toMatchObject({ competition: 100 }); expect(env.note).toContain("1 could not be read"); expect(data.total).toBe(11);
    expect((await run({ region: "서울", from: "2023-01", by: "score", size: 1 }, result, "ranking")).data.rows[0]).toMatchObject({ score_high: 80, score_low: 60 });
  });
  it("the whole country and 미달: the emptiest first; one that LH took itself has no count and is no 미달", async () => {
    const lh = `<table>${row("061.9800A", 10, "1순위", "해당지역", "0", "", "<td>청약 접수중</td><td>해당없음</td>")}${row("061.9800A", 10, "2순위", "해당지역", "0", "", "<td>청약 접수중</td><td>해당없음</td>")}</table>`;
    const few = (n: string, homes: number) => `<table>${row("084.7256A", homes, "1순위", "해당지역", n, "(&Delta;3)", "<td>청약 접수 종료</td><td>당첨자발표일 이후 공개</td>")}</table>`;
    const { env, data, asked } = await run({ from: "2023-01", by: "unfilled" }, (n: string) => (n === "2024000371" ? few("2", 10) : n === "2025000001" ? few("9", 10) : n === "2024000100" ? lh : few("50", 10)), "ranking"); expect(env.error).toBeUndefined();
    expect(asked[0]!.url.searchParams.has("suplyAreaCode")).toBe(false); expect(data).toMatchObject({ total: 2, rows: [{ name: "래미안 레벤투스", region: "서울", competition: 0.2 }, { competition: 0.9 }] });
    expect(env.note).toContain("has no count: 래미안 원베일리"); const own = await run({ number: "2024000371" }, lh); expect(JSON.stringify(own.data)).toContain("접수중");   // still open by the clock of the tests
    const past = await run({ number: "2024000371" }, lh, "results", DETAIL.replaceAll("2024-", "2022-")); expect(JSON.stringify(past.data)).not.toContain("접수중"); expect(past.env.note).toContain("has no count of them");
  });
});

describe("applyhome_open", () => {
  it("puts the three lists together, leaves out what has closed, and opens a leftover notice for its homes", async () => {
    const { env, data } = await run({}, RESULT, "open"); expect(env.error).toBeUndefined();
    expect(data.rows).toEqual([
      { what: "오피스텔", name: "서면 지원 더뷰", region: "부산", kind: "공공지원민간임대", from: "2023-11-01", to: "2099-01-06", open_now: true, winners: "2099-01-12", number: "2023850060" },
      { what: "무순위", name: "구미 파크원 데시앙", region: "경북", kind: "무순위(사후)", from: "2099-01-04", to: "2099-01-04", open_now: false, winners: "2099-01-07", number: "2023910001", address: "경상북도 구미시 도량동", homes: "98.9841A 217세대", movein: "2030-02", notice: null },
    ]);
  });
  it("opens the notice of each apartment too: homes and prices by size in the list itself", async () => {
    const list = `<table><tbody><tr data-pbno="2023000900" data-hmno="2023000900" data-honm="래미안 레벤투스"> <td>서울</td> <td>민영</td> <td>분양주택</td> <td><b>래미안 레벤투스</b></td> <td>시공</td> <td>☎ 02-1</td> <td>2023-11-10</td> <td>2099-01-04 ~ 2099-01-07</td> <td>2099-01-13</td></tr></tbody></table>`;
    const go = async (detail: string) => { const c = await testCore({ builtinDir: REPO_CONNECTORS, builtinModules: BUILTIN_MODULES, respond: (r) => ({ status: 200, text: r.url.pathname.endsWith("selectAPTLttotPblancListView.do") ? list : r.url.pathname.endsWith("selectAPTLttotPblancDetail.do") ? detail : "<table></table>", headers: { "content-type": "text/html;charset=UTF-8" } }) }); return c.registry.get("applyhome")!.module.tools!.open!.handler({ kind: "아파트" }, c.pipeline.context("applyhome", undefined, GET)); };
    const env = await go(DETAIL); expect((env.data as { rows: unknown[] }).rows).toEqual([expect.objectContaining({ name: "래미안 레벤투스", address: "서울특별시 강남구 도곡동 540번지 일대", homes: "84㎡ 11세대", prices: "84㎡ 22.22억~22.77억", movein: "2026-10" })]); expect(env.note).toContain("no other call is needed for them");
    const none = await go("closed"); expect((none.data as { rows: Array<Record<string, unknown>> }).rows[0]).not.toHaveProperty("prices"); expect(none.note).not.toContain("no other call is needed");
  });
  it("수도권 is three provinces, asked in one call", async () => {
    const codes = async (args: Record<string, unknown>, tool: string) => [...new Set((await run(args, RESULT, tool)).asked.map((r) => r.url.searchParams.get("suplyAreaCode")).filter((x) => x !== null))].sort();
    expect(await codes({ region: "수도권", kind: "아파트" }, "open")).toEqual(["경기", "서울", "인천"]); expect(await codes({ region: "수도권", from: "2023-10" }, "results")).toEqual(["경기", "서울", "인천"]);
  });
  it("광주 and 전남 are one province now and two at the site: both are asked", async () => {
    const both = await run({ region: "전남광주", kind: "아파트" }, RESULT, "open"); expect(both.asked.map((r) => r.url.searchParams.get("suplyAreaCode")).sort()).toEqual(expect.arrayContaining(["광주", "전남"]));
    expect((await run({ region: "광주", from: "2023-01" })).asked.every((r) => r.url.searchParams.get("suplyAreaCode") === "광주")).toBe(true);
  });
});
